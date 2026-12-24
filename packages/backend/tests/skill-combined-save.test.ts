// RFC-170 §2/T4 — combined save gated by the composite precondition token.
// A save with the token from the detail read succeeds and returns a fresh token;
// a stale token (another write advanced the version) → 409 with NO write applied;
// a malformed token → 400. This is the OCC that stops a paused editor from
// silently overwriting a concurrent change / a delete-recreate ABA.
// Also: a save completes the parts it does not bring from the old content, so an old content that
// cannot be read must fail the save (it used to count as empty, and the rest of the frontmatter went).

import { buildActor } from './helpers/auth/actor'
import { expect, test, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createManagedSkill,
  deleteSkill,
  getSkillPreconditionTokenById,
  listSkills,
  readSkillContent,
  saveSkillWithToken,
  skillWriteStoreOf,
  writeSkillContent,
} from './helpers/skillUseCases'
import type { SkillContentReference } from '../src/modules/resource-catalog/application/skills/contentReader'
import { renderSkillMarkdown } from '../src/modules/resource-catalog/domain/skills/skillMarkdown'
import { createFileSkillContentReader } from '../src/modules/resource-catalog/infrastructure/local/fileSkillContentReader'
import { describeEachProvider } from './helpers/eachProvider'
import { ConflictError, ValidationError } from '../src/platform/errors/domainErrors'

async function getSkill(db: PersistenceDb, name: string) {
  return (await listSkills(db)).find((skill) => skill.name === name) ?? null
}

// RFC-203 T6: reference-disclosure needs a principal — an admin actor keeps
// these service-level tests' original full-visibility expectations.
const T6_ACTOR = buildActor({
  user: { id: 'u-t6-test', username: 'u-t6', displayName: 'T6', role: 'admin', status: 'active' },
  source: 'session',
})

describeEachProvider('RFC-170 T4 — combined save with token OCC', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let fsOpts: { appHome: string }
  let skillId: string

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-combined-save-'))
    fsOpts = { appHome }
    db = harness.db
    const skill = await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: 'd0',
      bodyMd: 'body0',
      frontmatterExtra: {},
    })
    skillId = skill.id
  })
  afterEach(() => rmSync(appHome, { recursive: true, force: true }))

  test('save with the current token succeeds and returns a fresh (advanced) token', async () => {
    const read = await readSkillContent(db, fsOpts, skillId)
    const saved = await saveSkillWithToken(
      db,
      fsOpts,
      skillId,
      { bodyMd: 'body1' },
      read.token!,
      'u',
    )
    expect(saved.bodyMd).toBe('body1')
    // The returned token advanced (content_version bumped) — not the same string.
    expect(saved.token).toBeDefined()
    expect(saved.token).not.toBe(read.token)
  })

  test('a STALE token → 409 ConflictError and NO write is applied', async () => {
    const read = await readSkillContent(db, fsOpts, skillId)
    // Someone else advances the version out-of-band.
    await writeSkillContent(db, fsOpts, skillId, { bodyMd: 'other-writer' }, 'u2')
    // Our save still holds the pre-write token → must be rejected.
    await expect(
      saveSkillWithToken(db, fsOpts, skillId, { bodyMd: 'mine' }, read.token!, 'u'),
    ).rejects.toBeInstanceOf(ConflictError)
    // The other writer's content stands; our stale write did NOT apply.
    expect((await readSkillContent(db, fsOpts, skillId)).bodyMd).toBe('other-writer')
  })

  test('an old SKILL.md that cannot be read fails the save; it is not taken for an empty one', async () => {
    const skill = await createManagedSkill(db, fsOpts, {
      name: 'kept',
      description: 'd0',
      bodyMd: 'body0',
      frontmatterExtra: { license: 'MIT' },
    })
    const read = await readSkillContent(db, fsOpts, skill.id)
    const reader = createFileSkillContentReader(appHome, db)
    let failures = 1
    const flaky = {
      ...fsOpts,
      content: {
        ...reader,
        async readMain(reference: SkillContentReference) {
          if (failures-- > 0) throw new Error('the disk did not answer')
          return await reader.readMain(reference)
        },
      },
    }
    const patch = { description: 'd1', bodyMd: 'body1' }
    await expect(saveSkillWithToken(db, flaky, skill.id, patch, read.token!, 'u')).rejects.toThrow(
      'the disk did not answer',
    )
    expect(await readSkillContent(db, fsOpts, skill.id)).toEqual(read)
    // The same save, tried again, keeps what the page does not send.
    expect(await saveSkillWithToken(db, flaky, skill.id, patch, read.token!, 'u')).toMatchObject({
      ...patch,
      frontmatterExtra: { license: 'MIT' },
    })
  })

  test('a skill whose SKILL.md is gone is repaired by saving it', async () => {
    const root = join(appHome, 'skills', skillId)
    rmSync(join(root, 'files', 'SKILL.md'))
    rmSync(join(root, 'versions', 'v1', 'files', 'SKILL.md'))
    await expect(readSkillContent(db, fsOpts, skillId)).rejects.toMatchObject({
      code: 'skill-md-missing',
    })
    const token = await getSkillPreconditionTokenById(db, skillId)
    const saved = await saveSkillWithToken(db, fsOpts, skillId, { bodyMd: 'again' }, token!, 'u')
    expect(saved).toMatchObject({ description: 'd0', bodyMd: 'again', frontmatterExtra: {} })
  })

  test('a malformed token → 400 ValidationError', async () => {
    await expect(
      saveSkillWithToken(db, fsOpts, skillId, { bodyMd: 'x' }, 'not-a-valid-token!!', 'u'),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  test('the fresh token from a save is usable for the next save (chained edits)', async () => {
    const read = await readSkillContent(db, fsOpts, skillId)
    const s1 = await saveSkillWithToken(db, fsOpts, skillId, { bodyMd: 'v1' }, read.token!, 'u')
    // Immediately reuse the returned token — no reload needed.
    const s2 = await saveSkillWithToken(db, fsOpts, skillId, { bodyMd: 'v2' }, s1.token!, 'u')
    expect(s2.bodyMd).toBe('v2')
  })

  // RFC-170 T-BSAFE③ (Codex F1-review): comparing the token before the save is only a
  // pre-check; the ATOMIC guard is the fence the write store checks in its transaction.
  // These hand it a stale one — the state a request would resume with after a concurrent
  // write slipped between its pre-check and its own tx — and it is rejected, so the async
  // gap can't LWW-clobber / ABA-redirect.
  const writeMain = (
    bodyMd: string,
    fence: { expectedSkillId: string; expectedVersion: number; expectedMetaRevision: number },
  ) =>
    skillWriteStoreOf(db, fsOpts).advance({
      skillId: fenced,
      change: {
        kind: 'write-main',
        content: Buffer.from(
          renderSkillMarkdown({ name: 'foo', description: 'd0', bodyMd, frontmatterExtra: {} }),
        ),
      },
      authorUserId: 'u',
      fence,
    })
  let fenced: string

  test('a write with a stale content version → 409 (in-tx concurrent-save fence)', async () => {
    const foo = (await getSkill(db, 'foo'))!
    // Another writer advances the version out-of-band.
    await writeSkillContent(db, fsOpts, skillId, { bodyMd: 'other-writer' }, 'u2')
    // Request A resumes with its pre-drift fence (the old contentVersion).
    fenced = foo.id
    await expect(
      writeMain('mine', {
        expectedSkillId: foo.id,
        expectedVersion: foo.contentVersion,
        expectedMetaRevision: 0, // fresh skill; a body write does not bump meta_revision
      }),
    ).rejects.toBeInstanceOf(ConflictError)
    // B's content stands; A's stale write did NOT apply.
    expect((await readSkillContent(db, fsOpts, skillId)).bodyMd.trim()).toBe('other-writer')
  })

  test('a write with a stale skill id (delete→recreate ABA) → 409', async () => {
    const staleId = (await getSkill(db, 'foo'))!.id
    await deleteSkill(db, fsOpts, staleId, T6_ACTOR)
    await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: 'd0',
      bodyMd: 'body0',
      frontmatterExtra: {},
    })
    const recreated = (await getSkill(db, 'foo'))!
    // contentVersion + metaRevision are made to MATCH the recreated row so ONLY the
    // stale skillId differs — isolating the ABA leg of the fence.
    fenced = recreated.id
    await expect(
      writeMain('mine', {
        expectedSkillId: staleId,
        expectedVersion: recreated.contentVersion,
        expectedMetaRevision: 0, // recreated skill is fresh (meta_revision 0)
      }),
    ).rejects.toBeInstanceOf(ConflictError)
  })

  // RFC-170 (Codex re-review): the editor no-op short-circuit (identical content →
  // don't inflate history) must ALSO fence. A delete→recreate with byte-identical
  // content in the await window would otherwise hit the no-op and return the
  // substitute skill's row/token to the stale request. The prior ABA test writes
  // changed content (skips the no-op); this one writes IDENTICAL content.
  test('an IDENTICAL-content write with a stale skill id → 409 (no-op path is fenced too)', async () => {
    const staleId = (await getSkill(db, 'foo'))!.id
    await deleteSkill(db, fsOpts, staleId, T6_ACTOR)
    await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: 'd0',
      bodyMd: 'body0',
      frontmatterExtra: {},
    })
    const recreated = (await getSkill(db, 'foo'))!
    // Same description + body ⇒ the write is a NO-OP (hash matches the recreated
    // skill's SKILL.md). Only the stale skillId differs — must still 409.
    fenced = recreated.id
    await expect(
      writeMain('body0', {
        expectedSkillId: staleId,
        expectedVersion: recreated.contentVersion,
        expectedMetaRevision: 0,
      }),
    ).rejects.toBeInstanceOf(ConflictError)
  })
})
