// RFC-370 H6: durable version metadata decides what recovery does with a version write that a crash cut off; the selected
// storage does it and must finish before the write's record and lock are let go.
//
// RFC-749: these cases used to lay down operations of older releases. That machinery is gone; the writes here are today's,
// stopped where a crash would stop them.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import type {
  SkillVersionRecoveryContentStore,
  SkillVersionRecoveryPlan,
} from '@/modules/resource-catalog/application/skills/versionRecoveryContentStore'
import { createSkillApplyRecoveryScene } from '@/modules/resource-catalog/infrastructure/skills/skillApplyRecovery'
import { skillApplyArtifactCodecs } from '@/modules/resource-catalog/infrastructure/skills/skillApplyJournal'
import { skillContentOfKind } from '@/modules/resource-catalog/infrastructure/skills/skillContentOfKind'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import {
  beforeStep,
  commitSkillVersion,
  createManagedSkill,
  skillContentOf,
} from './helpers/skillUseCases'
import { describeEachProvider } from './helpers/eachProvider'

function barrier() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}
async function reached(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([
    gate.pending,
    pending.then(() => {
      throw new Error('recovery completed before effect')
    }),
  ])
}
function storage(): SkillVersionRecoveryContentStore {
  return {
    plan(input) {
      return {
        skillId: input.skillId,
        operationId: input.operationId,
        version: input.version,
        publicationId: input.operationId,
        rootRef: `object:${input.skillId}`,
        liveRef: `object:${input.skillId}/live`,
        stagingRef: input.stagingReference,
        versionRef: input.versionReference,
      }
    },
    rollForward() {},
  }
}

describeEachProvider('RFC-370 skill version recovery content', (harness) => {
  let directory: string, skillId: string
  const files = () => skillContentOf(harness.db, { appHome: directory })
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'aw-version-recovery-'))
    const skill = await createManagedSkill(
      harness.db,
      { appHome: directory },
      {
        name: 'recovery-adapter',
        description: '',
        bodyMd: 'initial',
        frontmatterExtra: {},
      },
    )
    skillId = skill.id
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  /** A write of version 2 that ends at the first of these steps, and whatever comes after it, as a crash would end it. */
  async function crashedAt(...steps: ('captureVersion' | 'abort' | 'publish')[]) {
    let content: SkillContentBinding = files()
    for (const step of steps)
      content = beforeStep(content, 'versionContent', step, () => {
        throw new Error('the process died')
      })
    await expect(
      commitSkillVersion(
        harness.db,
        content,
        skillId,
        { kind: 'write-main', content: Buffer.from('second') },
        { source: 'editor', authorUserId: null },
      ),
    ).rejects.toThrow('the process died')
    return await write()
  }
  async function write() {
    const { skillApplyJournal, skillOperationLocks } = tablesOf(harness.db)
    const row = (await harness.db.select().from(skillApplyJournal)).find(
      (entry) => entry.operation === 'version',
    )!
    const artifact = skillApplyArtifactCodecs.decode(row.preparedArtifactsJson)[0]!
    if (artifact.kind !== 'skill-version') throw new Error('expected a version write')
    const locks = await harness.db.select().from(skillOperationLocks)
    return {
      id: row.id,
      state: row.state,
      error: row.error,
      artifact,
      locked: locks.some((lock) => lock.opId === row.id),
    }
  }
  const recoverWith = (selected: Partial<SkillContentBinding>) =>
    createAtomicApplyRecovery([
      createSkillApplyRecoveryScene({
        db: harness.db,
        content: (kind) => ({ ...skillContentOfKind(harness.db, directory)(kind), ...selected }),
      }),
    ]).converge({ skill: [] })
  const contentVersion = async () => {
    const { skills } = tablesOf(harness.db)
    return (await harness.db.select().from(skills).where(eq(skills.id, skillId)))[0]?.contentVersion
  }
  const live = () => readFileSync(join(directory, 'skills', skillId, 'files', 'SKILL.md'), 'utf8')

  test('a write that was not committed: recovery awaits the selected storage and keeps the original version', async () => {
    const left = await crashedAt('captureVersion', 'abort')
    expect(left).toMatchObject({ state: 'prepared', locked: true })
    const entered = barrier(),
      ready = barrier()
    const pending = recoverWith({
      versionContent: {
        ...files().versionContent,
        async abort(publication) {
          expect(publication).toMatchObject({
            skillId,
            version: 2,
            publicationId: left.artifact.publicationId,
          })
          entered.release()
          await ready.pending
        },
      },
      versionRecovery: {
        ...storage(),
        rollForward() {
          throw new Error('uncommitted version must never publish')
        },
      },
    })
    try {
      await reached(entered, pending)
      expect(await write()).toMatchObject({ state: 'prepared', locked: true })
    } finally {
      ready.release()
    }
    expect(await pending).toEqual({ failed: 1, rolledForward: 0 })
    expect(await write()).toMatchObject({ state: 'failed', locked: false })
    expect(await contentVersion()).toBe(1)
    expect(live()).toContain('initial')
  })

  test('committed recovery waits for publish with the recorded hash and same references', async () => {
    const left = await crashedAt('publish')
    expect(left).toMatchObject({ state: 'committed', locked: true })
    const { skillVersions } = tablesOf(harness.db)
    const versions = await harness.db
      .select()
      .from(skillVersions)
      .where(eq(skillVersions.skillId, skillId))
    expect(versions.map((row) => row.versionIndex).sort()).toEqual([1, 2])
    const recorded = versions.find((row) => row.versionIndex === 2)!.contentHash!
    const entered = barrier(),
      ready = barrier()
    const pending = recoverWith({
      versionRecovery: {
        ...storage(),
        async rollForward(plan, hash) {
          expect(plan).toMatchObject({
            skillId,
            version: 2,
            operationId: left.artifact.publicationId,
            stagingRef: left.artifact.stagingJournalRef,
            versionRef: left.artifact.versionJournalRef,
          })
          expect(hash).toBe(recorded)
          entered.release()
          await ready.pending
        },
      },
    })
    try {
      await reached(entered, pending)
      expect(await write()).toMatchObject({ state: 'committed', locked: true })
    } finally {
      ready.release()
    }
    expect(await pending).toEqual({ failed: 0, rolledForward: 1 })
    expect(await write()).toMatchObject({ state: 'committed', locked: false })
    expect(
      await harness.db.select().from(skillVersions).where(eq(skillVersions.skillId, skillId)),
    ).toEqual(versions)
  })

  test('failed storage publish retains evidence for retry; a missing version row never invokes it', async () => {
    const left = await crashedAt('publish')
    const failed = (message: string) => ({
      failed: 0,
      rolledForward: 0,
      failure: { piece: `skill ${left.id}`, code: 'job-failed', message },
    })
    const plans: SkillVersionRecoveryPlan[] = []
    const failing: SkillVersionRecoveryContentStore = {
      ...storage(),
      async rollForward(plan) {
        plans.push(plan)
        throw new Error('publication unavailable')
      },
    }
    expect(await recoverWith({ versionRecovery: failing })).toEqual(
      failed('publication unavailable'),
    )
    expect(await write()).toMatchObject({
      state: 'committed',
      locked: true,
      error: expect.stringContaining('publication unavailable'),
    })
    expect(plans).toHaveLength(1)

    const { skillVersions } = tablesOf(harness.db)
    const second = (await harness.db.select().from(skillVersions)).find(
      (row) => row.versionIndex === 2,
    )!
    await harness.db.delete(skillVersions).where(eq(skillVersions.id, second.id))
    const missing = `skill-apply-version-row-missing:${skillId}:2`
    expect(await recoverWith({ versionRecovery: failing })).toEqual(failed(missing))
    expect(await write()).toMatchObject({
      state: 'committed',
      locked: true,
      error: expect.stringContaining(missing),
    })
    expect(plans).toHaveLength(1)
    await harness.db.insert(skillVersions).values(second)

    expect(existsSync(left.artifact.stagingRef)).toBe(true)
    expect(await recoverWith({ versionRecovery: files().versionRecovery })).toEqual({
      failed: 0,
      rolledForward: 1,
    })
    expect(await write()).toMatchObject({ state: 'committed', locked: false, error: null })
    expect(existsSync(left.artifact.stagingRef)).toBe(false)
    expect(live()).toContain('second')
  })
})
