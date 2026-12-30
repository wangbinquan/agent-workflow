// RFC-370 H6: selected delete/reserve storage must finish before the durable
// write can advance or release its lock, including restart recovery.
//
// RFC-401 T5：删除经 skill 写入场景——「阶段」读 journal 状态与 claim 尾部，提交后的清理失败由 AtomicApply 恢复前滚。
// RFC-749：旧发布留下的 delete / reserve 操作不再有人处理；「重启后回滚」与「新建中断」两条改用今天的写入摆出来。
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildActor } from './helpers/auth/actor'
import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import type {
  SkillDeletionContentPlan,
  SkillDeletionContentStore,
} from '@/modules/resource-catalog/application/skills/deletionContentStore'
import { composeSkillCatalogBoot } from '@/modules/resource-catalog/composition/skillCatalogBoot'
import { createFileSkillDeletionContentStore } from '@/modules/resource-catalog/infrastructure/local/fileSkillDeletionContentStore'
import {
  beforeStep,
  createManagedSkill,
  deleteSkill,
  skillContentOf,
} from './helpers/skillUseCases'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { skillContentOfKind } from '@/modules/resource-catalog/infrastructure/skills/skillContentOfKind'
import { createSkillApplyRecoveryScene } from '@/modules/resource-catalog/infrastructure/skills/skillApplyRecovery'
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
      throw new Error('operation completed before storage step')
    }),
  ])
}
function storage(): SkillDeletionContentStore {
  return {
    plan(input) {
      return {
        ...input,
        rootRef: `content:${input.skillId}`,
        backupRef: `backup:${input.operationId}`,
        backupJournalRef: `backup:${input.operationId}`,
      }
    },
    stage() {},
    rollback() {},
    discard() {},
  }
}
const actor = buildActor({
  user: {
    id: 'delete-adapter-admin',
    username: 'delete-adapter-admin',
    displayName: 'Delete adapter admin',
    role: 'admin',
    status: 'active',
  },
  source: 'session',
})

describeEachProvider('RFC-370 skill deletion content', (harness) => {
  let directory: string, appHome: string, skillId: string
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'aw-skill-deletion-'))
    appHome = join(directory, 'absent-home')
    const skill = await createManagedSkill(
      harness.db,
      { appHome: directory },
      {
        name: 'delete-adapter',
        description: '',
        bodyMd: 'body',
        frontmatterExtra: {},
      },
    )
    skillId = skill.id
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))
  async function row() {
    const { skills } = tablesOf(harness.db)
    return (await harness.db.select().from(skills).where(eq(skills.id, skillId)))[0]
  }
  async function journal() {
    const { skillApplyJournal, atomicApplyClaims, skillOperationLocks } = tablesOf(harness.db)
    const entry = (
      await harness.db
        .select()
        .from(skillApplyJournal)
        .where(eq(skillApplyJournal.skillId, skillId))
    ).find((candidate) => candidate.operation === 'delete')
    if (entry === undefined) return undefined
    const claim = (
      await harness.db
        .select()
        .from(atomicApplyClaims)
        .where(eq(atomicApplyClaims.journalId, entry.id))
    )[0]
    const locks = await harness.db.select().from(skillOperationLocks)
    return {
      id: entry.id,
      state: entry.state,
      tail: claim?.tailState,
      locked: locks.some((lock) => lock.opId === entry.id),
      artifacts: entry.preparedArtifactsJson,
      error: entry.error,
    }
  }
  const recoverWith = (selected: Partial<SkillContentBinding>) =>
    createAtomicApplyRecovery([
      createSkillApplyRecoveryScene({
        db: harness.db,
        content: (kind) => ({
          ...skillContentOfKind(harness.db, appHome)(kind),
          ...selected,
        }),
      }),
    ]).converge({ skill: [] })

  test('service delete awaits reversible staging and cleanup with the original durable phases', async () => {
    const staged = barrier(),
      stageReady = barrier(),
      clearing = barrier(),
      clearReady = barrier()
    const plans: SkillDeletionContentPlan[] = []
    const content: SkillDeletionContentStore = {
      ...storage(),
      async stage(plan) {
        plans.push(plan)
        staged.release()
        await stageReady.pending
      },
      async discard(plan) {
        expect(plans).toHaveLength(1)
        expect(plan).toBe(plans[0]!)
        clearing.release()
        await clearReady.pending
      },
    }
    const pending = deleteSkill(harness.db, { appHome, deletionContent: content }, skillId, actor)
    try {
      await reached(staged, pending)
      expect(await row()).toBeDefined()
      expect(await journal()).toMatchObject({ state: 'prepared', locked: true })
      stageReady.release()
      await reached(clearing, pending)
      expect(await row()).toBeUndefined()
      const committed = await journal()
      expect(committed).toMatchObject({ state: 'committed', tail: 'pending', locked: true })
      expect(committed?.artifacts).toContain(plans[0]!.backupJournalRef)
    } finally {
      stageReady.release()
      clearReady.release()
    }
    await pending
    expect(await journal()).toMatchObject({ state: 'committed', tail: 'complete', locked: false })
    expect(existsSync(appHome)).toBe(false)
  })

  test('pre-commit failure waits for selected rollback before releasing its durable lock', async () => {
    const entered = barrier(),
      ready = barrier(),
      failure = new Error('delete stopped before commit')
    const content: SkillDeletionContentStore = {
      ...storage(),
      async stage() {
        throw failure
      },
      async rollback(plan, recovery) {
        expect(plan.skillId).toBe(skillId)
        expect(recovery).toBe(false)
        entered.release()
        await ready.pending
      },
    }
    const pending = deleteSkill(harness.db, { appHome, deletionContent: content }, skillId, actor)
    const outcome = pending.then(
      () => null,
      (error: unknown) => error,
    )
    try {
      await reached(entered, outcome)
      expect(await row()).toBeDefined()
      expect(await journal()).toMatchObject({ state: 'prepared', locked: true })
    } finally {
      ready.release()
    }
    expect(await outcome).toBe(failure)
    expect(await journal()).toMatchObject({ state: 'failed', locked: false })
  })

  test('failed post-commit cleanup is recovered with the same persisted storage reference', async () => {
    const failure = new Error('cleanup temporarily unavailable')
    let stored!: SkillDeletionContentPlan
    const content: SkillDeletionContentStore = {
      ...storage(),
      async discard(plan) {
        stored = plan
        throw failure
      },
    }
    await expect(
      deleteSkill(harness.db, { appHome, deletionContent: content }, skillId, actor),
    ).rejects.toBe(failure)
    expect(await row()).toBeUndefined()
    expect(await journal()).toMatchObject({ state: 'committed', tail: 'pending', locked: true })
    const entered = barrier(),
      ready = barrier()
    const recovering: SkillDeletionContentStore = {
      ...storage(),
      plan(input) {
        expect(input.recordedBackupRef).toBe(stored.backupJournalRef)
        return storage().plan(input)
      },
      async discard(plan) {
        expect(plan.backupRef).toBe(stored.backupRef)
        entered.release()
        await ready.pending
      },
    }
    const pending = recoverWith({ deletionContent: recovering })
    try {
      await reached(entered, pending)
      expect(await journal()).toMatchObject({ state: 'committed', tail: 'pending', locked: true })
    } finally {
      ready.release()
    }
    expect(await pending).toEqual({ rolledForward: 1, failed: 0 })
    expect(await journal()).toMatchObject({ tail: 'complete', locked: false })
    expect(await recoverWith({ deletionContent: recovering })).toEqual({
      rolledForward: 0,
      failed: 0,
    })
  })

  test('restart rollback restores selected content and keeps the record and the lock when storage fails', async () => {
    const crash = new Error('the process died')
    const failure = new Error('restore unavailable')
    const left = deleteSkill(
      harness.db,
      {
        appHome,
        deletionContent: {
          ...storage(),
          stage() {
            throw crash
          },
          rollback() {
            throw crash
          },
        },
      },
      skillId,
      actor,
    )
    await expect(left).rejects.toBe(crash)
    const open = await journal()
    expect(open).toMatchObject({ state: 'prepared', locked: true })

    const plans: SkillDeletionContentPlan[] = []
    expect(
      await recoverWith({
        deletionContent: {
          ...storage(),
          rollback(plan, recovery) {
            plans.push(plan)
            expect(recovery).toBe(true)
            throw failure
          },
        },
      }),
    ).toEqual({
      failed: 0,
      rolledForward: 0,
      failure: { piece: `skill ${open!.id}`, code: 'job-failed', message: 'restore unavailable' },
    })
    expect(open?.artifacts).toContain(plans[0]!.backupJournalRef)
    expect(await row()).toBeDefined()
    expect(await journal()).toMatchObject({
      state: 'prepared',
      locked: true,
      error: expect.stringContaining('restore unavailable'),
    })

    const ready = barrier(),
      entered = barrier()
    const pending = recoverWith({
      deletionContent: {
        ...storage(),
        async rollback(plan) {
          expect(plan).toEqual(plans[0]!)
          entered.release()
          await ready.pending
        },
      },
    })
    try {
      await reached(entered, pending)
      expect(await journal()).toMatchObject({ state: 'prepared', locked: true })
    } finally {
      ready.release()
    }
    expect(await pending).toEqual({ failed: 1, rolledForward: 0 })
    expect(await row()).toBeDefined()
    expect(await journal()).toMatchObject({ state: 'failed', locked: false })
  })

  test('production boot barrier forwards the selected recovery store and awaits real residue cleanup', async () => {
    const local = createFileSkillDeletionContentStore(directory, harness.db)
    const failure = new Error('interrupted cleanup')
    let staged!: SkillDeletionContentPlan
    await expect(
      deleteSkill(
        harness.db,
        {
          appHome: directory,
          deletionContent: {
            ...local,
            discard(plan) {
              staged = plan
              throw failure
            },
          },
        },
        skillId,
        actor,
      ),
    ).rejects.toBe(failure)
    expect(existsSync(staged.backupRef)).toBe(true)
    const entered = barrier(),
      ready = barrier()
    const boot = composeSkillCatalogBoot({
      db: harness.db,
      appHome: directory,
      content: skillContentOf(harness.db, {
        appHome: directory,
        deletionContent: {
          ...local,
          async discard(plan) {
            expect(plan.backupRef).toBe(staged.backupRef)
            entered.release()
            await ready.pending
            await local.discard(plan)
          },
        },
      }),
    })
    const pending = boot.recoverOperations()
    try {
      await reached(entered, pending)
      expect(await journal()).toMatchObject({ state: 'committed', tail: 'pending', locked: true })
      expect(existsSync(staged.backupRef)).toBe(true)
    } finally {
      ready.release()
    }
    expect(await pending).toEqual({ failed: 0, rolledForward: 1 })
    expect(await journal()).toMatchObject({ tail: 'complete', locked: false })
    expect(existsSync(staged.backupRef)).toBe(false)
  })

  test('a creation that a crash cut off: recovery waits for the selected root discard before it lets the lock go', async () => {
    const crash = () => {
      throw new Error('the process died')
    }
    const files = skillContentOf(harness.db, { appHome: directory })
    await expect(
      createManagedSkill(
        harness.db,
        beforeStep(
          beforeStep(files, 'versionContent', 'captureVersion', crash),
          'versionContent',
          'abort',
          crash,
        ),
        { name: 'half-made', description: '', bodyMd: 'body', frontmatterExtra: {} },
      ),
    ).rejects.toThrow('the process died')
    const { skillApplyJournal, skillOperationLocks } = tablesOf(harness.db)
    const creation = async () =>
      (await harness.db.select().from(skillApplyJournal)).find(
        (entry) => entry.operation === 'create' && entry.state !== 'committed',
      )
    const left = (await creation())!
    const root = join(directory, 'skills', left.skillId)
    expect(existsSync(root)).toBe(true)

    const entered = barrier(),
      ready = barrier()
    const pending = recoverWith({
      versionContent: files.versionContent,
      creationContent: {
        ...files.creationContent,
        async discard(plan) {
          expect(plan.skillId).toBe(left.skillId)
          entered.release()
          await ready.pending
          await files.creationContent.discard(plan)
        },
      },
    })
    try {
      await reached(entered, pending)
      expect((await creation())?.state).toBe('prepared')
      expect(
        (await harness.db.select().from(skillOperationLocks)).map((lock) => lock.opId),
      ).toEqual([left.id])
    } finally {
      ready.release()
    }
    expect(await pending).toEqual({ failed: 1, rolledForward: 0 })
    expect((await creation())?.state).toBe('failed')
    expect(await harness.db.select().from(skillOperationLocks)).toEqual([])
    expect(existsSync(root)).toBe(false)
  })
})
