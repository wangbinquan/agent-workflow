import { skillRowPath } from '../databaseSkillTrees'
// Skill service.
//
// Storage model (design.md §2):
//   ~/.agent-workflow/skills/{id}/files/SKILL.md      (+ support files)
//
// DB row holds only the index. RFC-178: skills are managed-only — the external
// (hand-imported) and parent-directory (skill_sources / RFC-017) source kinds
// were removed, so the platform owns every skill's files.
//
// Reference check: an agent's frontmatter.skills[] referencing this skill
// makes it un-deletable; same as agents <-> workflows in P-1-08.

import { skillTextBytes, skillTextView } from '../../application/skills/textView'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import {
  type CreateManagedSkill,
  type FileNode,
  type Skill,
  type SkillContent,
  type UpdateSkillContent,
  isProtectedSkillMainFile,
} from '@agent-workflow/shared'

import { and, asc, eq } from 'drizzle-orm'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  commitSkillVersion,
  type SkillVersionFsOptions,
} from '@/modules/resource-catalog/infrastructure/legacy/skillVersion'
import { skillBootAvailabilityOf } from '@/modules/resource-catalog/infrastructure/legacy/skillBootVerify'
import { skillFromPersistenceRow } from '@/modules/resource-catalog/infrastructure/skillPersistence'
import { tokenToVersionFence } from '@/modules/resource-catalog/infrastructure/legacy/skillToken'
import { parseFrontmatter } from '@/platform/content/frontmatter'
import { renderSkillMarkdown } from '../skillMarkdown'
import { safeJoin } from '@/platform/workspace/local/safePath'
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  staleConflictError,
} from '@/platform/errors/domainErrors'
import { assertInitialResourceOwner } from '@/modules/resource-catalog/application/resourceDefaults'
import { resourceAuthorizationFor } from '@/modules/resource-catalog/infrastructure/databaseResourceAuthorization'
import type { Actor } from '../../application/ports/actor'
import { skillFilesAbs } from '@/modules/resource-catalog/infrastructure/legacy/skillIdentityPaths'
import { findAgentsUsingManagedSkill } from '@/modules/resource-catalog/infrastructure/legacy/skillReferenceGuard'
import { createAgentSkillReferenceLookup } from '../referenceLookup'
import { SkillDeleteReferencedError, skillNameInUse } from '../skillMutationParticipant'
import { skillApplyContentFor } from '../skillApplyContent'
import { createSkillApplyScene } from '../skillAtomicApply'
import { ownerScopedNameWhere } from '../ownerScopedName'
import type {
  SkillContentReader,
  SkillContentReference,
} from '../../application/skills/contentReader'
import { createFileSkillContentReader } from '../local/fileSkillContentReader'

import type {
  SkillCreationContentStore,
  SkillInitialContent,
} from '../../application/skills/creationContentStore'

type SkillRow = PersistenceTables['skills']['$inferSelect']

export interface SkillFsOptions extends SkillVersionFsOptions {
  /** Selected reader; legacy history and recovery still use appHome. */
  content?: SkillContentReader
  creationContent?: SkillCreationContentStore
}

export interface SkillContentReadOptions {
  readonly content: SkillContentReader
}

function contentReaderFor(
  db: PersistenceDb,
  opts: SkillFsOptions | SkillContentReadOptions,
): SkillContentReader {
  return 'appHome' in opts
    ? (opts.content ?? createFileSkillContentReader(opts.appHome, db))
    : opts.content
}

function contentReferenceOf(
  skill: Pick<Skill, 'id' | 'name' | 'contentVersion'>,
): SkillContentReference {
  return { id: skill.id, name: skill.name, contentVersion: skill.contentVersion }
}

export interface SkillDeleteHooks {
  afterPhase?: (
    phase: 'intent' | 'fs-staged' | 'db-committed',
    skillId: string,
  ) => Promise<void> | void
}

// --- query helpers ---

export async function listSkills(db: PersistenceDb): Promise<Skill[]> {
  const { skills } = tablesOf(db)
  // RFC-170 §9: skills mid-creation (reservation_state='reserving') are not yet
  // published and must stay invisible until their reserve op reaches 'ready'.
  const rows = await db
    .select()
    .from(skills)
    .where(eq(skills.reservationState, 'ready'))
    .orderBy(asc(skills.createdAt), asc(skills.name), asc(skills.id))
  // RFC-170 §invariant④ (G8-2): also hide anything not available THIS boot — a
  // managed skill whose snapshot hasn't (yet) re-verified, or a quarantined one.
  // Inactive before the boot reverify runs (tests / pre-HTTP), so no filtering then.
  const availability = skillBootAvailabilityOf(db)
  return rows.filter((r) => availability.isAvailable(r)).map(rowToSkill)
}

export async function getSkillById(db: PersistenceDb, skillId: string): Promise<Skill | null> {
  const { skills } = tablesOf(db)
  const rows = await db
    .select()
    .from(skills)
    .where(and(eq(skills.id, skillId), eq(skills.reservationState, 'ready')))
    .limit(1)
  const row = rows[0]
  if (!row || !skillBootAvailabilityOf(db).isAvailable(row)) return null
  return rowToSkill(row)
}

/**
 * Resolve the absolute root directory holding files/ for a (managed) skill:
 * `${appHome}/skills/{id}/files`. RFC-178: skills are managed-only.
 */
export function skillRoot(skill: Skill, opts: SkillFsOptions): string {
  return skillFilesAbs(opts.appHome, skill.id)
}

/**
 * RFC-223 AC19 — raw occupancy inside one owner's namespace. Hidden reserving
 * and quarantined rows still occupy the slot; another owner's same-named row
 * does not.
 */
export async function isSkillNameOccupiedForOwner(
  db: PersistenceDb,
  name: string,
  ownerUserId: string | null,
): Promise<boolean> {
  const { skills } = tablesOf(db)
  // RFC-284 T11：NULL-safe owner+name 查询收编 ownerScopedNameWhere（0118
  // 表达式唯一索引的配套谓词，与 agent/mcp/plugin/workgroup 四域同源）。
  const rows = await db
    .select({ id: skills.id })
    .from(skills)
    .where(ownerScopedNameWhere(skills.ownerUserId, skills.name, ownerUserId, name))
    .limit(1)
  return rows.length > 0
}

// --- create ---

export async function createManagedSkill(
  db: PersistenceDb,
  opts: SkillFsOptions,
  input: CreateManagedSkill,
  aclOpts?: { ownerUserId?: string; actor?: Actor | null },
): Promise<Skill> {
  return createManagedSkillWithFiles(
    db,
    opts,
    {
      name: input.name,
      description: input.description,
      ownerUserId: aclOpts?.ownerUserId,
      actor: aclOpts?.actor,
    },
    {
      kind: 'main',
      content: skillTextBytes(
        renderSkillMarkdown({
          name: input.name,
          description: input.description,
          bodyMd: input.bodyMd,
          frontmatterExtra: input.frontmatterExtra,
        }),
      ),
    },
  )
}

/**
 * THE shared create pipeline. RFC-401 T5：经 skill 写入场景——取技能锁、把初始内容暂存为 v1 并固化快照，唯一 skill 写入参与者
 * 在提交事务里写入 ready 行与 v1 版本行（同一 owner 下重名 → 409 `skill-name-in-use`），提交后发布 live。没有 `reserving`
 * 中间态；提交前失败按工件补偿，提交后失败由 AtomicApply 恢复前滚。
 *
 * Used by POST /api/skills (single-SKILL.md producer above) AND the ZIP
 * import's create branch (whole candidate tree).
 */
export async function createManagedSkillWithFiles(
  db: PersistenceDb,
  opts: SkillFsOptions,
  meta: { name: string; description: string; ownerUserId?: string; actor?: Actor | null },
  produceFiles: SkillInitialContent | ((filesDir: string) => void),
  hooks: {
    /** Test-only fault seam after the database commit, before live publication. */
    __afterDbCommitForTest?: () => void
  } = {},
): Promise<Skill> {
  // Fast-path occupancy check — RAW inside the target owner's namespace (any
  // row, even gate-hidden), so a squatted owner/name slot 409s before any content
  // is staged. The participant re-checks in the committing transaction.
  const ownerUserId = meta.ownerUserId ?? null
  assertInitialResourceOwner(meta.actor, ownerUserId)
  if (await isSkillNameOccupiedForOwner(db, meta.name, ownerUserId)) throw skillNameInUse(meta.name)
  if (typeof produceFiles === 'function' && opts.versionContent !== undefined)
    throw new Error('legacy skill producer requires the local file creation store')
  const scene = createSkillApplyScene({
    db,
    content: skillApplyContentFor(
      db,
      {
        appHome: opts.appHome,
        ...(opts.contentKind === undefined ? {} : { contentKind: opts.contentKind }),
        ...(opts.versionContent === undefined ? {} : { versionContent: opts.versionContent }),
        ...(opts.creationContent === undefined ? {} : { creationContent: opts.creationContent }),
        ...(opts.deletionContent === undefined ? {} : { deletionContent: opts.deletionContent }),
      },
      typeof produceFiles === 'function' ? produceFiles : undefined,
    ),
  })
  const id = await scene.create({
    name: meta.name,
    description: meta.description,
    ownerUserId,
    authorUserId: ownerUserId,
    initial:
      typeof produceFiles === 'function'
        ? { kind: 'main', content: skillTextBytes('') }
        : produceFiles,
    ...(hooks.__afterDbCommitForTest === undefined
      ? {}
      : { faults: { afterCommit: hooks.__afterDbCommitForTest } }),
  })
  const created = await getSkillById(db, id)
  if (created === null) throw new Error('skill disappeared right after create')
  return created
}

// --- delete ---

export async function deleteSkill(
  db: PersistenceDb,
  opts: SkillFsOptions,
  skillId: string,
  actor: Actor,
  expected?: { token: string; aclRevision: number; ownerUserId: string | null },
  hooks: SkillDeleteHooks = {},
): Promise<void> {
  const existing = await getSkillById(db, skillId)
  if (existing === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  let deleteFence:
    | {
        skillId: string
        contentVersion: number
        metaRevision: number
        ownerUserId: string | null
        aclRevision: number
      }
    | undefined
  if (expected !== undefined) {
    const { decodeSkillToken } =
      await import('@/modules/resource-catalog/infrastructure/legacy/skillToken')
    const decoded = decodeSkillToken(expected.token)
    if (decoded === null) {
      throw new ValidationError(
        'skill-token-invalid',
        'malformed precondition token; reload and retry',
      )
    }
    const { skills } = tablesOf(db)
    const live = await db
      .select({
        id: skills.id,
        contentVersion: skills.contentVersion,
        metaRevision: skills.metaRevision,
        ownerUserId: skills.ownerUserId,
        aclRevision: skills.aclRevision,
      })
      .from(skills)
      .where(eq(skills.id, skillId))
      .limit(1)
    const current = live[0]
    if (
      current === undefined ||
      current.id !== decoded.skillId ||
      current.contentVersion !== decoded.contentVersion ||
      current.metaRevision !== decoded.metaRevision ||
      current.ownerUserId !== expected.ownerUserId ||
      current.aclRevision !== expected.aclRevision
    ) {
      throw staleConflictError(
        'skill',
        `skill '${skillId}' changed since this operation started; reload and retry`,
      )
    }
    deleteFence = {
      skillId: decoded.skillId,
      contentVersion: decoded.contentVersion,
      metaRevision: decoded.metaRevision,
      ownerUserId: expected.ownerUserId,
      aclRevision: expected.aclRevision,
    }
  }

  // RFC-223 (PR-1): agents.skills stores typed refs — match managed refs by id.
  const refs = await findAgentsUsingManagedSkill(
    {
      find: (skillId) => {
        return createAgentSkillReferenceLookup(db).find(skillId)
      },
    },
    existing.id,
  )
  if (refs.length > 0) {
    // RFC-203 T6: principal-aware disclosure (deleteWorkflow precedent).
    throw new ConflictError(
      'skill-in-use',
      `skill '${existing.name}' is referenced by ${refs.length} agent(s)`,
      await resourceAuthorizationFor(db).discloseRefs(actor, 'agent', refs),
    )
  }

  // RFC-401 T5：经 skill 写入场景删除——取技能锁、把整棵根移入 trash，唯一 skill 写入参与者在提交事务里复查引用并删除行，
  // 提交后清掉 trash。提交前失败（包括复查到新引用）把根移回。
  const scene = createSkillApplyScene({
    db,
    content: skillApplyContentFor(db, {
      appHome: opts.appHome,
      ...(opts.contentKind === undefined ? {} : { contentKind: opts.contentKind }),
      ...(opts.versionContent === undefined ? {} : { versionContent: opts.versionContent }),
      ...(opts.deletionContent === undefined ? {} : { deletionContent: opts.deletionContent }),
    }),
  })
  try {
    await scene.delete({
      skillId: existing.id,
      ...(deleteFence === undefined
        ? {}
        : {
            fence: {
              expectedSkillId: deleteFence.skillId,
              expectedVersion: deleteFence.contentVersion,
              expectedMetaRevision: deleteFence.metaRevision,
              expectedOwnerUserId: deleteFence.ownerUserId,
              expectedAclRevision: deleteFence.aclRevision,
            },
          }),
      ...(hooks.afterPhase === undefined ? {} : { afterPhase: hooks.afterPhase }),
    })
  } catch (error) {
    if (error instanceof SkillDeleteReferencedError) {
      // 场景已补偿（trash 移回根、锁随 failed 结算释放）；此时才按调用者可见性披露引用。
      throw new ConflictError(
        'skill-in-use',
        `skill '${existing.name}' is referenced by ${error.refs.length} agent(s)`,
        await resourceAuthorizationFor(db).discloseRefs(actor, 'agent', error.refs),
      )
    }
    throw error
  }
}

// --- SKILL.md content (parsed view) ---

/** 当前版本的 SKILL.md 原文；读不到（旧数据、缺文件）时为 null。 */
export async function readSkillMainText(
  db: PersistenceDb,
  opts: SkillFsOptions | SkillContentReadOptions,
  skill: Pick<Skill, 'id' | 'name' | 'contentVersion'>,
): Promise<string | null> {
  try {
    const reader = contentReaderFor(db, opts)
    return skillTextView(await reader.readMain(contentReferenceOf(skill)), reader)
  } catch {
    return null
  }
}

export async function readSkillContent(
  db: PersistenceDb,
  opts: SkillFsOptions | SkillContentReadOptions,
  skillId: string,
): Promise<SkillContent> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  // RFC-170 (G1-1): read the SKILL.md body + sign the token from the AUTHORITATIVE
  // version snapshot, not live — so the returned content always matches the token's
  // contentVersion and a torn live dir can't corrupt the read.
  const reader = contentReaderFor(db, opts)
  const raw = skillTextView(await reader.readMain(contentReferenceOf(skill)), reader)
  const parsed = parseFrontmatter(raw)
  const { name: _ignoredName, description: descRaw, ...rest } = parsed.data
  const { skills } = tablesOf(db)
  // RFC-170 §2/T3 + re-review-3: emit the composite precondition token AND the DB
  // description-fallback from ONE atomic row snapshot, keyed on the immutable id.
  // Reading skills.description and metaRevision in two separate queries let a
  // concurrent description save land between them → the response would pair an OLD
  // description with the NEW token, and the client's next save would pass OCC and
  // silently roll the concurrent edit back. If the row vanished (concurrent
  // delete), that is a 409 — NOT a fabricated metaRevision-0 token pointing at a
  // gone generation.
  const gen = (
    await db
      .select({ description: skills.description, metaRevision: skills.metaRevision })
      .from(skills)
      .where(eq(skills.id, skill.id))
      .limit(1)
  )[0]
  if (gen === undefined) {
    throw new ConflictError('skill-changed', `skill '${skill.name}' changed; reload and retry`)
  }
  const { encodeSkillToken } =
    await import('@/modules/resource-catalog/infrastructure/legacy/skillToken')
  const token = encodeSkillToken({
    skillId: skill.id,
    contentVersion: skill.contentVersion,
    metaRevision: gen.metaRevision,
  })
  // The SKILL.md frontmatter description is authoritative (contentVersion-tied via
  // the token); fall back to the DB row's description (read from the SAME snapshot
  // as the token's metaRevision above) when the frontmatter has none.
  const description = typeof descRaw === 'string' ? descRaw : gen.description
  return {
    name: skill.name,
    description,
    bodyMd: parsed.body,
    frontmatterExtra: rest,
    token,
    // 与 `token` 同一快照的数值形态：token 对前端不透明，前端要靠这两个数才能判断
    // 「手上这份正文与 metadata 查询是不是同一版」。
    contentVersion: skill.contentVersion,
    metaRevision: gen.metaRevision,
  }
}

/**
 * RFC-170 T6 (Codex re-review F11) — the composite precondition token for a skill
 * BY IMMUTABLE ID (not name), or null if that exact skill row is gone / not ready.
 * The fusion flow authorizes a skill row, then must bind its token to THAT row's
 * id: a by-NAME token re-read can silently pick up a same-name delete→recreate
 * replacement (a different, possibly private, skill). Binding by id makes an
 * A→B recreate resolve to null → the fusion is refused before any side effect.
 */
export async function getSkillPreconditionTokenById(
  db: PersistenceDb,
  skillId: string,
): Promise<string | null> {
  const { skills } = tablesOf(db)
  const row = await db
    .select({
      id: skills.id,
      contentVersion: skills.contentVersion,
      metaRevision: skills.metaRevision,
    })
    .from(skills)
    .where(and(eq(skills.id, skillId), eq(skills.reservationState, 'ready')))
    .limit(1)
  const r = row[0]
  if (r === undefined) return null
  const { encodeSkillToken } =
    await import('@/modules/resource-catalog/infrastructure/legacy/skillToken')
  return encodeSkillToken({
    skillId: r.id,
    contentVersion: r.contentVersion,
    metaRevision: r.metaRevision,
  })
}

export async function writeSkillContent(
  db: PersistenceDb,
  opts: SkillFsOptions,
  skillId: string,
  patch: UpdateSkillContent,
  authorUserId?: string | null,
  // RFC-170 T-BSAFE③ (Codex F1-review): when the caller holds a precondition token
  // (combined-save), thread the full expected {skillId, contentVersion, metaRevision}
  // into commitSkillVersion's IN-TX composite fence (F4). The token check in
  // saveSkillWithToken is a pre-check that is TOCTOU vs this write — without the
  // in-tx fence a concurrent save / delete-recreate ABA between them silently
  // LWW-clobbers. Omitted by non-OCC internal callers (tests, fusion base).
  // `ownerUserId` (4th-review [high]) is the owner the ROUTE authorized against
  // (requireResourceOwner); the funnel 409s if it drifted — closing the
  // owner-transfer-during-save race so a demoted ex-owner can't commit.
  expected?: {
    skillId: string
    contentVersion: number
    metaRevision: number
    ownerUserId?: string | null
  },
): Promise<SkillContent> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  // Only a missing SKILL.md counts as "nothing there yet": saving is how it gets repaired. Any other
  // failure to read reaches the caller. Taken for an empty skill, it would write the parts this save
  // does not bring as empty, and the page never brings the rest of the frontmatter.
  const current = await readSkillContent(db, opts, skillId).catch((error: unknown) => {
    if (!(error instanceof NotFoundError && error.code === 'skill-md-missing')) throw error
    return {
      name: skill.name,
      description: skill.description,
      bodyMd: '',
      frontmatterExtra: {} as Record<string, unknown>,
    }
  })

  const next: SkillContent = {
    // 裁决 D4（2026-08-12，详见 shared/schemas/skill.ts UpdateSkillContentSchema
    // 头注）：skill 不可改名是设计——名字即 FS 目录/registry key 身份，这里
    // 强制回写 skill.name 是该裁决的服务层执行点，不是遗漏。
    name: skill.name,
    description: patch.description ?? current.description,
    bodyMd: patch.bodyMd ?? current.bodyMd,
    frontmatterExtra: patch.frontmatterExtra ?? current.frontmatterExtra,
  }

  // RFC-401 T5：唯一字节合同（design §2.3）；与当前 SKILL.md 解析等价时保留原字节，内容不变即不推进版本。
  const md = renderSkillMarkdown(
    {
      name: next.name,
      description: next.description,
      bodyMd: next.bodyMd,
      frontmatterExtra: next.frontmatterExtra,
    },
    await readSkillMainText(db, opts, skill),
  )

  // RFC-101: route through the single versioning funnel — archives the prior
  // files/ as a version, writes the new SKILL.md, bumps content_version, and
  // (when description changed) syncs the DB description in the same tx.
  await commitSkillVersion(
    db,
    opts,
    skillId,
    { kind: 'write-main', content: skillTextBytes(md) },
    {
      source: 'editor',
      authorUserId: authorUserId ?? null,
      setDescription: patch.description !== undefined ? patch.description : undefined,
      // Fence the composite precondition + owner atomically with the version bump.
      ...(expected !== undefined
        ? {
            expectedSkillId: expected.skillId,
            expectedVersion: expected.contentVersion,
            expectedMetaRevision: expected.metaRevision,
            ...(expected.ownerUserId !== undefined
              ? { expectedOwnerUserId: expected.ownerUserId }
              : {}),
          }
        : {}),
    },
  )

  return next
}

/**
 * RFC-170 §2/T4 — combined save with composite-token OCC. One request carries the
 * description + body + the precondition token the client got from the detail read
 * (T3). The token is verified against the CURRENT (skillId, contentVersion,
 * metaRevision) inside the same load; a stale token (another writer advanced the
 * version, or a delete-recreate reused the name = ABA) → 409, no write. A
 * malformed token → 400 (fail-closed). On match, the write goes through
 * writeSkillContent (which bumps content_version) and returns the fresh token.
 */
export async function saveSkillWithToken(
  db: PersistenceDb,
  opts: SkillFsOptions,
  skillId: string,
  patch: UpdateSkillContent,
  expectedToken: string,
  authorUserId?: string | null,
  // RFC-170 (4th-review [high]): the owner the route authorized this actor against
  // (requireResourceOwner). Threaded into the version-bump tx so an owner transfer
  // in this call's await window 409s instead of committing a post-revocation version.
  expectedOwnerUserId?: string | null,
): Promise<SkillContent> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  const { skills } = tablesOf(db)
  const metaRow = await db
    .select({ metaRevision: skills.metaRevision })
    .from(skills)
    .where(eq(skills.id, skill.id))
    .limit(1)
  const current = {
    skillId: skill.id,
    contentVersion: skill.contentVersion,
    metaRevision: metaRow[0]?.metaRevision ?? 0,
  }
  const { decodeSkillToken, skillTokenMatches } =
    await import('@/modules/resource-catalog/infrastructure/legacy/skillToken')
  const decoded = decodeSkillToken(expectedToken)
  if (decoded === null) {
    throw new ValidationError(
      'skill-token-invalid',
      'malformed precondition token; reload and retry',
    )
  }
  if (!skillTokenMatches(decoded, current)) {
    throw staleConflictError(
      'skill',
      `skill '${skill.name}' changed since you loaded it; reload and retry`,
    )
  }

  // managed: the six-writer version funnel. Feed the decoded token into
  // commitSkillVersion's IN-TX composite fence (F4) so the OCC is atomic with the
  // version bump — the outer skillTokenMatches above is only a pre-check.
  await writeSkillContent(db, opts, skillId, patch, authorUserId, {
    skillId: decoded.skillId,
    contentVersion: decoded.contentVersion,
    metaRevision: decoded.metaRevision,
    ...(expectedOwnerUserId !== undefined ? { ownerUserId: expectedOwnerUserId } : {}),
  })
  // Re-read so the response carries the FRESH token (writeSkillContent's return
  // omits it) — the client reuses it for the next save without a reload.
  return readSkillContent(db, opts, skillId)
}

// --- file tree ---

export async function listSkillFiles(
  db: PersistenceDb,
  opts: SkillFsOptions | SkillContentReadOptions,
  skillId: string,
): Promise<FileNode[]> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  // RFC-170 (G1-1): the file tree reflects the AUTHORITATIVE snapshot, not live —
  // consistent with readSkillContent/readSkillFile.
  return await contentReaderFor(db, opts).listFiles(contentReferenceOf(skill))
}

export async function readSkillFile(
  db: PersistenceDb,
  opts: SkillFsOptions | SkillContentReadOptions,
  skillId: string,
  relPath: string,
): Promise<string> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  // RFC-170 (G1-1): read from the AUTHORITATIVE snapshot, not live.
  const reader = contentReaderFor(db, opts)
  return skillTextView(await reader.readFile(contentReferenceOf(skill), relPath), reader)
}

export async function writeSkillFile(
  db: PersistenceDb,
  opts: SkillFsOptions,
  skillId: string,
  relPath: string,
  content: string,
  authorUserId?: string | null,
  // RFC-170 (4th-review [high]): the owner the route authorized against — the
  // funnel 409s if it drifts before the version commits (owner-transfer race).
  expectedOwnerUserId?: string | null,
  // RFC-170 F3: composite precondition token (from the client's canonical token
  // store) — OCC-fenced in the version-bump tx. Malformed → 400, stale → 409.
  expectedToken?: string,
): Promise<void> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  // RFC-169: SKILL.md is edited exclusively through POST /save — the file tree
  // must never write it via an arbitrary path (before RFC-169 there was NO
  // check, so adding a file named `SKILL.md` / `./SKILL.md` truncated it).
  assertNotSkillMainFile(skillRoot(skill, opts), relPath)
  const fence = tokenToVersionFence(expectedToken)
  if (fence === null) {
    throw new ValidationError(
      'skill-token-invalid',
      'malformed precondition token; reload and retry',
    )
  }
  // RFC-101: support-file writes version the whole files/ tree too.
  await commitSkillVersion(
    db,
    opts,
    skillId,
    { kind: 'write-file', path: relPath, content: skillTextBytes(content) },
    {
      source: 'editor',
      authorUserId: authorUserId ?? null,
      ...(expectedOwnerUserId !== undefined ? { expectedOwnerUserId } : {}),
      ...(fence ?? {}),
    },
  )
}

export async function deleteSkillFile(
  db: PersistenceDb,
  opts: SkillFsOptions,
  skillId: string,
  relPath: string,
  authorUserId?: string | null,
  // RFC-170 (4th-review [high]): owner the route authorized against; funnel 409s on drift.
  expectedOwnerUserId?: string | null,
  // RFC-170 F3: composite precondition token — OCC-fenced in the version-bump tx.
  expectedToken?: string,
): Promise<void> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  // RFC-169: SKILL.md is special — refuse to delete it (users edit via /save).
  // The pre-RFC-169 raw `=== 'SKILL.md'` compare was bypassable via `./SKILL.md`,
  // a trailing separator, or a case variant on a case-insensitive filesystem.
  assertNotSkillMainFile(skillRoot(skill, opts), relPath)
  // Asked of the store that keeps the live tree: a hosted deployment has no local copy of it.
  const { versionContent } = skillApplyContentFor(db, {
    appHome: opts.appHome,
    ...(opts.versionContent === undefined ? {} : { versionContent: opts.versionContent }),
  })
  if (!(await versionContent.liveHas(skillId, relPath))) {
    throw new NotFoundError(
      'skill-file-not-found',
      `file '${relPath}' not found in skill '${skill.name}'`,
    )
  }
  const fence = tokenToVersionFence(expectedToken)
  if (fence === null) {
    throw new ValidationError(
      'skill-token-invalid',
      'malformed precondition token; reload and retry',
    )
  }
  // RFC-101: deletion versions the tree (the removal IS the change).
  await commitSkillVersion(
    db,
    opts,
    skillId,
    { kind: 'delete-file', path: relPath },
    {
      source: 'editor',
      authorUserId: authorUserId ?? null,
      ...(expectedOwnerUserId !== undefined ? { expectedOwnerUserId } : {}),
      ...(fence ?? {}),
    },
  )
}

// --- helpers ---

function rowToSkill(row: SkillRow): Skill {
  return skillFromPersistenceRow({ ...row, managedPath: skillRowPath(row, row.id, 'live') }, 'tail')
}

/**
 * RFC-169 — reject any file-tree write/delete that targets the skill's main
 * `SKILL.md`. Two layers (design §5.2):
 *   1. lexical (`isProtectedSkillMainFile`, shared front+back) — catches pure
 *      aliases: `SKILL.md`, `./SKILL.md`, `SKILL.md/`, `skill.md`, dot-segments;
 *   2. filesystem identity — catches names the lexical layer can't see because
 *      they only collide on the actual filesystem: APFS folding `ſKILL.md`
 *      (U+017F) onto SKILL.md's inode, or a symlink already pointing at it. We
 *      compare realpath, then dev+inode, of the resolved target vs root
 *      SKILL.md. On a case-sensitive filesystem these are genuinely different
 *      files and correctly fall through.
 */
function assertNotSkillMainFile(root: string, relPath: string): void {
  if (isProtectedSkillMainFile(relPath) || resolvesToSkillMainFile(root, relPath)) {
    throw new ConflictError(
      'skill-md-protected',
      'cannot write or delete SKILL.md; edit content via POST /api/skills/:id/save',
    )
  }
}

function resolvesToSkillMainFile(root: string, relPath: string): boolean {
  const mainFile = join(root, 'SKILL.md')
  let target: string
  try {
    target = safeJoin(root, relPath)
  } catch {
    // Traversal / absolute / backslash — handled (and rejected) elsewhere.
    return false
  }
  try {
    if (realpathSync(target) === realpathSync(mainFile)) return true
  } catch {
    // target or main not present yet — fall through to the inode check.
  }
  try {
    const st = statSync(target)
    const sm = statSync(mainFile)
    if (st.dev === sm.dev && st.ino === sm.ino) return true
  } catch {
    // not present on disk — nothing to collide with.
  }
  return false
}
