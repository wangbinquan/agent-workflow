// The skill use cases under the names and parameters the tests have always called them by. Where the code lives and
// which stores it is handed is this file's business; what a case says about a skill stays in the case.
//
// `{ appHome }` stands for a standalone deployment's content: the production binding over the files under that
// directory and the case's database. A case that replaces one store names it beside `appHome`, or hands in a whole
// binding.

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  parseSkillZipEntries,
  type CommitSkillZipResponse,
  type CreateManagedSkill,
  type FileNode,
  type ParseSkillZipResponse,
  type Skill,
  type SkillCandidate,
  type SkillContent,
  type SkillVersion,
  type SkillVersionContent,
  type SkillVersionDiff,
  type SkillZipDecisionMap,
  type UpdateSkillContent,
} from '@agent-workflow/shared'

import type { Actor } from '@/modules/resource-catalog/application/ports/actor'
import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import type { SkillVersionMutation } from '@/modules/resource-catalog/application/ports/skillMutation'
import type { SkillInitialContent } from '@/modules/resource-catalog/application/skills/creationContentStore'
import type {
  DeleteSkillFileCatalogReceipt,
  WriteSkillFileCatalogReceipt,
} from '@/modules/resource-catalog/application/skills/operationContracts'
import { createSkillApplication } from '@/modules/resource-catalog/application/skills/skillApplication'
import { createSkillContentQueries } from '@/modules/resource-catalog/application/skills/skillContentQueries'
import { createSkillVersions } from '@/modules/resource-catalog/application/skills/skillVersions'
import {
  createSkillWrites,
  currentSkillToken,
} from '@/modules/resource-catalog/application/skills/skillWrites'
import { commitSkillZip } from '@/modules/resource-catalog/application/skills/skillZipCommit'
import { previewSkillZip } from '@/modules/resource-catalog/application/skills/skillZipPreview'
import { skillTextBytes } from '@/modules/resource-catalog/application/skills/textView'
import type {
  SkillVersionContentChange,
  SkillVersionContentStore,
} from '@/modules/resource-catalog/application/skills/versionContentStore'
import type { SkillVersionCompositeExpectation } from '@/modules/resource-catalog/domain/skills/skillVersionCommit'
import { renderSkillMarkdown } from '@/modules/resource-catalog/domain/skills/skillMarkdown'
import { encodeSkillToken } from '@/modules/resource-catalog/domain/skills/skillToken'
import { decodeZip } from '@/modules/resource-catalog/domain/zipArchive'
import type { SkillOperationContext } from '@/modules/resource-catalog/public/participants'
import { resourceAuthorizationFor } from '@/modules/resource-catalog/infrastructure/databaseResourceAuthorization'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'
import { createAgentSkillReferenceLookup } from '@/modules/resource-catalog/infrastructure/referenceLookup'
import {
  createSkillApplyScene,
  type SkillVersionWriteRequest,
} from '@/modules/resource-catalog/infrastructure/skills/skillAtomicApply'
import { createSkillRowReads } from '@/modules/resource-catalog/infrastructure/skills/skillRowReads'
import {
  createSkillWriteStore,
  type SkillRestoreMembershipPort,
} from '@/modules/resource-catalog/infrastructure/skills/skillWriteStore'
import { listWritableGrantedResourceIds } from '@/modules/resource-catalog/infrastructure/writableGrantReads'
import { NotFoundError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { buildActor } from './auth/actor'

// --- content -----------------------------------------------------------------

export type SkillTestContent =
  | SkillContentBinding
  | ({ readonly appHome: string } & Partial<SkillContentBinding>)

/** The binding a case means. */
export function skillContentOf(db: PersistenceDb, content: SkillTestContent): SkillContentBinding {
  if (!('appHome' in content)) return content
  const { appHome, ...replaced } = content
  const given = Object.entries(replaced).filter(([, store]) => store !== undefined)
  return { ...createFileSkillContentBinding(db, appHome), ...Object.fromEntries(given) }
}

type Store = Exclude<keyof SkillContentBinding, 'contentKind'>
type Step<S extends Store> = Extract<keyof SkillContentBinding[S], string>
type Moment = () => void | Promise<void>

function around<S extends Store>(
  content: SkillContentBinding,
  store: S,
  step: Step<S>,
  moments: { readonly before?: Moment; readonly after?: Moment },
): SkillContentBinding {
  const original = content[store][step] as (...input: unknown[]) => unknown
  return {
    ...content,
    [store]: {
      ...content[store],
      async [step](...input: unknown[]) {
        await moments.before?.()
        const answer = await original(...input)
        await moments.after?.()
        return answer
      },
    },
  }
}

/** The same content, with something happening right before one of its steps. Throw there, and the step never runs. */
export const beforeStep = <S extends Store>(
  content: SkillContentBinding,
  store: S,
  step: Step<S>,
  before: Moment,
): SkillContentBinding => around(content, store, step, { before })

/** The same content, with something happening right after one of its steps has run. */
export const afterStep = <S extends Store>(
  content: SkillContentBinding,
  store: S,
  step: Step<S>,
  after: Moment,
): SkillContentBinding => around(content, store, step, { after })

// --- writes given as a function over a directory -------------------------------

/** Leaves the tree a version should have in the directory it is given: a copy of the live one, empty for a new skill. */
export type SkillTreeProducer = (directory: string) => void

function treeOf(directory: string): SkillVersionContentChange {
  const files: { path: string; content: Uint8Array }[] = []
  let mainContent: Uint8Array | null = null
  const walk = (relative: string): void => {
    for (const name of readdirSync(join(directory, relative)).sort()) {
      const path = relative === '' ? name : `${relative}/${name}`
      const stat = lstatSync(join(directory, path))
      if (stat.isDirectory()) walk(path)
      else if (!stat.isFile()) throw new Error(`skill-use-cases: '${path}' is not a regular file`)
      else {
        const content = new Uint8Array(readFileSync(join(directory, path)))
        if (path === 'SKILL.md') mainContent = content
        else files.push({ path, content })
      }
    }
  }
  walk('')
  if (mainContent === null) throw new Error('skill-use-cases: the producer left no SKILL.md')
  return { kind: 'replace-files', files, mainContent }
}

/** A producer runs where the store stages the version, so that one that fails does so at the same point of a write. */
function stagedBy(content: SkillContentBinding, produce: SkillTreeProducer): SkillContentBinding {
  const store = content.versionContent
  const stage: SkillVersionContentStore['stage'] = async (publication, _change, compareLive) => {
    const directory = mkdtempSync(join(tmpdir(), 'aw-skill-producer-'))
    try {
      if (existsSync(publication.liveRef))
        cpSync(publication.liveRef, directory, { recursive: true })
      let change: SkillVersionContentChange
      try {
        produce(directory)
        change = treeOf(directory)
      } catch (error) {
        // What a store that fails half-way leaves behind: a staged tree nobody will publish.
        await store.stage(publication, { kind: 'retain' }, compareLive)
        throw error
      }
      return await store.stage(publication, change, compareLive)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
  return { ...content, versionContent: { ...store, stage } }
}

// --- skills --------------------------------------------------------------------

const NOTHING_FUSED: SkillRestoreMembershipPort = { unfuseForRestore: () => [] }

/** What the use cases write through: for a case that hands it a fence of its own. */
export const skillWriteStoreOf = (
  db: PersistenceDb,
  content: SkillTestContent,
  restoreMembership: SkillRestoreMembershipPort = NOTHING_FUSED,
) => createSkillWriteStore({ db, content: skillContentOf(db, content), restoreMembership })

/** The use cases over a case's database and content. Who may do what is settled before them, so it is not asked here. */
function useCases(
  db: PersistenceDb,
  content: SkillTestContent,
  restoreMembership: SkillRestoreMembershipPort = NOTHING_FUSED,
) {
  const binding = skillContentOf(db, content)
  const authorization = resourceAuthorizationFor(db)
  const ports = {
    rows: createSkillRowReads(db),
    reader: binding.content,
    writes: skillWriteStoreOf(db, content, restoreMembership),
    access: {
      canView: (actor: Actor, row: Skill) => authorization.canViewResource(actor, 'skill', row),
      canEdit: (actor: Actor, row: Skill) => authorization.canEditResource(actor, 'skill', row),
      writableIds: (actor: Actor) => listWritableGrantedResourceIds(db, actor, 'skill'),
      discloseReferences: (
        actor: Actor,
        agents: Parameters<typeof authorization.discloseRefs>[2],
      ) => authorization.discloseRefs(actor, 'agent', agents),
    },
  }
  const pages = createSkillContentQueries(ports)
  const writes = createSkillWrites({
    ...ports,
    pages,
    liveFiles: binding.liveFiles,
    references: createAgentSkillReferenceLookup(db),
  })
  return {
    ports,
    pages,
    writes,
    versions: createSkillVersions({ ...ports, reader: binding.versionReader }),
  }
}

/**
 * The operations on one file as the transports call them, for a caller who may do everything: that is where a name
 * somebody typed becomes the file it means. `ownerUserId` as for `loaded`.
 */
function fileOperations(db: PersistenceDb, content: SkillTestContent, ownerUserId?: string | null) {
  const { ports } = useCases(db, content)
  return createSkillApplication({
    ...ports,
    rows: { ...ports.rows, get: (skillId) => loaded(db, skillId, ownerUserId) },
    content: skillContentOf(db, content),
    references: createAgentSkillReferenceLookup(db),
    access: {
      ...ports.access,
      filterVisible: async (_caller, rows) => rows,
      canView: async () => true,
      requireResourceEdit: async () => undefined,
      requireResourceGovern: async () => undefined,
    },
    confirmations: { assertResource: () => undefined, assertFile: () => undefined },
  })
}

/** A caller of whom only the id is looked at. */
function callerOf(userId: string | null | undefined): SkillOperationContext {
  const id = userId ?? 'someone'
  return buildActor({
    user: { id, username: id, displayName: id, role: 'user', status: 'active' },
    source: 'session',
  }) as unknown as SkillOperationContext
}

/** An actor a case built itself. */
const contextOf = (actor: Actor) => actor as unknown as SkillOperationContext

/** The row a write starts from. `ownerUserId`: whose it was when the caller was allowed to change it. */
async function loaded(
  db: PersistenceDb,
  skillId: string,
  ownerUserId?: string | null,
): Promise<Skill> {
  const skill = await getSkillById(db, skillId)
  if (skill === null) throw new NotFoundError('skill-not-found', `skill '${skillId}' not found`)
  return ownerUserId === undefined ? skill : { ...skill, ownerUserId }
}

const withToken = (expectedToken: string | undefined) =>
  expectedToken === undefined ? {} : { expectedToken }

export const listSkills = async (db: PersistenceDb): Promise<Skill[]> => [
  ...(await createSkillRowReads(db).list()),
]
export const getSkillById = (db: PersistenceDb, skillId: string): Promise<Skill | null> =>
  createSkillRowReads(db).get(skillId)
export const getSkillPreconditionTokenById = (
  db: PersistenceDb,
  skillId: string,
): Promise<string | null> => currentSkillToken(createSkillRowReads(db), skillId)
export const isSkillNameOccupiedForOwner = (
  db: PersistenceDb,
  name: string,
  ownerUserId: string | null,
): Promise<boolean> => createSkillRowReads(db).nameTaken(ownerUserId, name)

/** Where a standalone deployment keeps a skill's live tree. */
export const skillRoot = (row: Pick<Skill, 'id'>, content: { readonly appHome: string }): string =>
  join(content.appHome, 'skills', row.id, 'files')

export const createManagedSkill = (
  db: PersistenceDb,
  content: SkillTestContent,
  input: CreateManagedSkill,
  owner: { readonly ownerUserId?: string; readonly actor?: Actor | null } = {},
): Promise<Skill> =>
  createManagedSkillWithFiles(
    db,
    content,
    { name: input.name, description: input.description, ...owner },
    { kind: 'main', content: skillTextBytes(renderSkillMarkdown(input)) },
  )

export async function createManagedSkillWithFiles(
  db: PersistenceDb,
  content: SkillTestContent,
  meta: { name: string; description: string; ownerUserId?: string; actor?: Actor | null },
  initial: SkillInitialContent | SkillTreeProducer,
): Promise<Skill> {
  const produced = typeof initial === 'function'
  const { ports, writes } = useCases(
    db,
    produced ? stagedBy(skillContentOf(db, content), initial) : content,
  )
  const tree = produced ? { kind: 'main' as const, content: new Uint8Array() } : initial
  if (meta.ownerUserId !== undefined) {
    const caller = meta.actor ? contextOf(meta.actor) : callerOf(meta.ownerUserId)
    return writes.createWith(caller, meta, tree)
  }
  // A skill of nobody, as the first versions left them. No use case makes one any more; the store still can.
  const id = await ports.writes.create({
    name: meta.name,
    description: meta.description,
    ownerUserId: null,
    authorUserId: null,
    initial: tree,
  })
  return loaded(db, id)
}

export async function deleteSkill(
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  actor: Actor,
  expected?: { token: string; aclRevision: number; ownerUserId: string | null },
): Promise<void> {
  const skill = await loaded(db, skillId, expected?.ownerUserId)
  await useCases(db, content).writes.delete(contextOf(actor), skill, {
    expectedToken: expected?.token ?? (await getSkillPreconditionTokenById(db, skillId))!,
    expectedAclRevision: expected?.aclRevision ?? skill.aclRevision ?? 0,
  })
}

export const readSkillContent = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
): Promise<SkillContent> => useCases(db, content).pages.read(await loaded(db, skillId))

/** A save on top of whatever is current. */
export const writeSkillContent = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  patch: UpdateSkillContent,
  authorUserId?: string | null,
): Promise<SkillContent> => {
  const { id, contentVersion, metaRevision } = await loaded(db, skillId)
  const token = encodeSkillToken({ skillId: id, contentVersion, metaRevision: metaRevision ?? 0 })
  return saveSkillWithToken(db, content, skillId, patch, token, authorUserId)
}

export const saveSkillWithToken = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  patch: UpdateSkillContent,
  expectedToken: string,
  authorUserId?: string | null,
  expectedOwnerUserId?: string | null,
): Promise<SkillContent> =>
  useCases(db, content).writes.save(
    callerOf(authorUserId),
    await loaded(db, skillId, expectedOwnerUserId),
    { ...patch, expectedToken },
  )

export const listSkillFiles = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
): Promise<FileNode[]> => useCases(db, content).pages.listFiles(await loaded(db, skillId))

/** One file with the name it is stored by, which need not be the way it was asked for. */
export const openSkillFile = (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  path: string,
) => fileOperations(db, content).fileQueries.read(callerOf(null), { id: skillId, path })

export const readSkillFile = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  path: string,
): Promise<string> => (await openSkillFile(db, content, skillId, path)).content

export const writeSkillFile = (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  path: string,
  text: string,
  authorUserId?: string | null,
  expectedOwnerUserId?: string | null,
  expectedToken?: string,
): Promise<WriteSkillFileCatalogReceipt> =>
  fileOperations(db, content, expectedOwnerUserId).fileCommands.write(callerOf(authorUserId), {
    id: skillId,
    path,
    submission: {
      kind: 'json-body',
      body: JSON.stringify({ content: text, ...withToken(expectedToken) }),
    },
  })

export const deleteSkillFile = (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  path: string,
  authorUserId?: string | null,
  expectedOwnerUserId?: string | null,
  expectedToken?: string,
): Promise<DeleteSkillFileCatalogReceipt> =>
  fileOperations(db, content, expectedOwnerUserId).fileCommands.delete(callerOf(authorUserId), {
    id: skillId,
    path,
    ...withToken(expectedToken),
    submission: { kind: 'json-body', body: '' },
  })

// --- versions ------------------------------------------------------------------

export interface SkillVersionCommitOptions extends Omit<
  SkillVersionCompositeExpectation,
  'staleMessage'
> {
  readonly source: SkillVersionMutation['source']
  readonly authorUserId: string | null
  readonly summary?: string | null
  readonly fusionId?: string | null
  readonly restoredFromVersion?: number | null
  readonly setDescription?: string
  readonly hooks?: SkillVersionWriteRequest['hooks']
}

/** One version of any source through the skill write scene: an edit or an import that changes nothing adds none. */
export async function commitSkillVersion(
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  change: SkillVersionContentChange | SkillTreeProducer,
  commit: SkillVersionCommitOptions,
): Promise<SkillVersion> {
  const { source, authorUserId, summary, fusionId, restoredFromVersion, setDescription, hooks } =
    commit
  const binding = skillContentOf(db, content)
  const editor = source === 'editor'
  const written = await createSkillApplyScene({
    db,
    content: typeof change === 'function' ? stagedBy(binding, change) : binding,
  }).version({
    skillId,
    change: typeof change === 'function' ? { kind: 'retain' } : change,
    compareLive: editor,
    mutation: {
      fence: {
        expectedSkillId: commit.expectedSkillId,
        expectedVersion: commit.expectedVersion,
        expectedMetaRevision: commit.expectedMetaRevision,
        expectedOwnerUserId: commit.expectedOwnerUserId,
        expectedAclRevision: commit.expectedAclRevision,
        expectedVisibility: commit.expectedVisibility,
      },
      source,
      summary: summary ?? null,
      fusionId: fusionId ?? null,
      restoredFromVersion: restoredFromVersion ?? null,
      authorUserId,
      ...(setDescription === undefined ? {} : { description: setDescription }),
      advance: editor || source === 'import' ? 'on-change' : 'always',
    },
    ...(hooks === undefined ? {} : { hooks }),
  })
  const row = (await listSkillVersions(db, content, skillId)).find(
    ({ versionIndex }) => versionIndex === written.versionIndex,
  )
  if (row === undefined) throw new Error(`skill '${skillId}' has no version it just wrote`)
  return row
}

export const listSkillVersions = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
): Promise<SkillVersion[]> => useCases(db, content).versions.list(await loaded(db, skillId))

export const getSkillVersionContent = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  version: number,
): Promise<SkillVersionContent> =>
  useCases(db, content).versions.read(await loaded(db, skillId), version)

export const diffSkillVersions = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  from: number,
  to: number,
): Promise<SkillVersionDiff> =>
  useCases(db, content).versions.diff(await loaded(db, skillId), from, to)

export const restoreSkillVersion = async (
  db: PersistenceDb,
  content: SkillTestContent,
  skillId: string,
  version: number,
  authorUserId: string | null,
  restoreMembership: SkillRestoreMembershipPort,
  reason?: string,
  expectedOwnerUserId?: string | null,
  expectedToken?: string,
) =>
  useCases(db, content, restoreMembership).versions.restore(
    callerOf(authorUserId),
    await loaded(db, skillId, expectedOwnerUserId),
    version,
    { ...(reason === undefined ? {} : { reason }), ...withToken(expectedToken) },
  )

// --- ZIP -------------------------------------------------------------------------

/** The preview, and the candidates it was made from. */
export const parseSkillZipBuffer = async (
  db: PersistenceDb,
  actor: Actor,
  archive: Uint8Array,
): Promise<{ response: ParseSkillZipResponse; candidates: SkillCandidate[] }> => ({
  // A preview reads rows only: the content it is handed is never asked.
  response: await previewSkillZip(useCases(db, { appHome: '' }).ports, contextOf(actor), archive),
  candidates: parseSkillZipEntries(decodeZip(archive)).skills,
})

export async function commitSkillZipBuffer(
  db: PersistenceDb,
  content: SkillTestContent,
  archive: Uint8Array,
  decisions: SkillZipDecisionMap,
  { actor }: { readonly actor: Actor },
): Promise<CommitSkillZipResponse> {
  const { ports, writes } = useCases(db, content)
  return commitSkillZip(
    { ...ports, create: writes.createWith },
    contextOf(actor),
    archive,
    decisions,
  )
}
