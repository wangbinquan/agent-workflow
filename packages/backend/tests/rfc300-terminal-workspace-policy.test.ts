// RFC-300 — locks the exact direct-Webhook terminal workspace admission rule
// and the lifecycle atomicity seam: terminal status + prune claim are one CAS,
// while a losing CAS leaves no orphaned claim. RFC-733: the writes go through the
// production writer (`TaskRuntimeLifecyclePersistence.trySet`), not a second copy.

import {
  type TaskFixtureSpec,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import type { SpaceKind, TaskStatus } from '@agent-workflow/shared'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { monotonicFactory } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  neverPruneTerminalWorkspaces,
  type TerminalWorkspacePrunePolicy,
} from '@/modules/task-execution/infrastructure/terminalWorkspacePrune'
import { installTaskLifecycleAfterCommitTestPump } from './helpers/taskLifecycleCommittedEvents'
import { shouldRequestWebhookWorkspacePrune } from '../src/modules/integration/application/terminalWorkspaceCleanup'
import { composeWebhookTerminalWorkspacePrunePolicy } from '../src/modules/integration/composition/terminalWorkspaceCleanup'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'
import { taskStatusWriter, type TaskStatusWrite } from './helpers/taskStatusWriter'
import { prunePolicyOf } from './helpers/terminalWorkspacePrune'

const ulid = monotonicFactory()

let db: PersistenceDb
let workflowId: string
let uninstallAfterCommitPump: (() => void) | null = null
// RFC-534: the prune policy is the caller's (the session's), handed to every lifecycle write; a case sets the one its
// writes use where it used to register a process-level policy.
let prune: TerminalWorkspacePrunePolicy = neverPruneTerminalWorkspaces
function usePrunePolicy(policy: TerminalWorkspacePrunePolicy): void {
  prune = policy
}
/** One write through the production writer, with the policy the case set; `true` when it won. */
function write(input: TaskStatusWrite): Promise<boolean> {
  return taskStatusWriter(db, { terminalWorkspacePrune: prune }).trySet(input)
}

describeEachProvider('rfc300-terminal-workspace-policy', (harness) => {
  beforeEach(async () => {
    db = harness.db
    uninstallAfterCommitPump = null
    workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'rfc300-policy',
      definition: '{}',
    })
  })

  afterEach(() => {
    usePrunePolicy(neverPruneTerminalWorkspaces)
    uninstallAfterCommitPump?.()
  })

  async function seedTask(
    status: TaskStatus = 'running',
    overrides: Partial<TaskFixtureSpec> = {},
  ): Promise<string> {
    const id = ulid()
    await taskFixture(db, {
      id,
      name: 'rfc300-policy',
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/managed/source.git',
      worktreePath: '/managed/worktree',
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status,
      inputs: '{}',
      startedAt: 1,
      webhookTriggerId: 'webhook-trigger-fixture',
      spaceKind: 'remote',
      ...overrides,
    })
    return id
  }

  async function rowOf(id: string) {
    return (await readTaskFixtures(db, { id }))[0]!
  }

  /**
   * 真并发模拟：返回一个 db 代理，在 helper **正要进入那笔原子事务**的瞬间（SELECT + 双闸校验
   * 已完成）先同步执行竞争写者，再放行事务——其 `WHERE status = from` 谓词必然 miss。
   * bun:sqlite 全同步（.run() 立即落库），时序 100% 确定。
   *
   * RFC-359：拦截点要认两种事务形态。旧的 `dbTxSync` 走 drizzle 的 `db.transaction(...)`；
   * 统一原语 `databaseSessionFor(db).transaction(...)` 不走它，而是自己发
   * `db.run(sql.raw('BEGIN IMMEDIATE'))`（`platform/persistence/databaseTransaction.ts`）。
   * 只拦 `transaction` 的旧写法在新原语下**一次都不会触发**，竞争写者不发生、CAS 照常成功，
   * 判据于是静默变成「没有并发」——所以这里两种都拦，谁先来算谁。
   */
  describe('RFC-300 exact cleanup candidate predicate', () => {
    const base = {
      webhookTriggerId: 'trigger-1',
      spaceKind: 'remote' as SpaceKind,
      workspacePruningAt: null,
      workspacePruneCause: null,
      workspacePrunedAt: null,
    }

    for (const to of ['done', 'canceled'] as const) {
      for (const spaceKind of ['remote', 'scratch'] as const) {
        test(`accepts direct Webhook ${spaceKind} ${to}`, () => {
          expect(shouldRequestWebhookWorkspacePrune(true, { ...base, to, spaceKind })).toBe(true)
        })
      }
    }

    test('accepts generic Event Center attribution without legacy Webhook ids', () => {
      expect(
        shouldRequestWebhookWorkspacePrune(true, {
          ...base,
          to: 'done',
          webhookTriggerId: null,
          eventSubscriptionId: 'event-subscription-1',
        }),
      ).toBe(true)
    })

    test('rejects failed/interrupted and every active status', () => {
      for (const to of [
        'failed',
        'interrupted',
        'pending',
        'running',
        'awaiting_review',
        'awaiting_human',
      ] as const) {
        expect(shouldRequestWebhookWorkspacePrune(true, { ...base, to })).toBe(false)
      }
    })

    test('rejects disabled, non-direct attribution, non-owning spaces, and tombstones', () => {
      expect(shouldRequestWebhookWorkspacePrune(false, { ...base, to: 'done' })).toBe(false)
      expect(
        shouldRequestWebhookWorkspacePrune(true, {
          ...base,
          to: 'done',
          webhookTriggerId: null,
        }),
      ).toBe(false)
      for (const spaceKind of ['local', 'internal', 'inherited'] as const) {
        expect(shouldRequestWebhookWorkspacePrune(true, { ...base, to: 'done', spaceKind })).toBe(
          false,
        )
      }
      expect(
        shouldRequestWebhookWorkspacePrune(true, {
          ...base,
          to: 'done',
          workspacePruningAt: 1,
        }),
      ).toBe(false)
      expect(
        shouldRequestWebhookWorkspacePrune(true, {
          ...base,
          to: 'done',
          workspacePruneCause: 'webhook-terminal',
        }),
      ).toBe(false)
      expect(
        shouldRequestWebhookWorkspacePrune(true, {
          ...base,
          to: 'done',
          workspacePrunedAt: 1,
        }),
      ).toBe(false)
    })
  })

  describe('RFC-300 lifecycle terminal status + workspace claim CAS', () => {
    test('winning done CAS writes the claim with the same clock and wakes the effect', async () => {
      const taskId = await seedTask()
      const effects: Array<{ taskId: string; to: string }> = []
      usePrunePolicy(
        composeWebhookTerminalWorkspacePrunePolicy({
          taskTriggers: createTaskTriggerQueries(db),
          enabled: () => true,
        }),
      )
      uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(db, {
        onWorkspacePrune(_db, id, to) {
          effects.push({ taskId: id, to })
        },
      })

      expect(
        await write({
          taskId,
          to: 'done',
          allowedFrom: ['running'],
          now: 300,
          reason: 'rfc300-atomic-win',
        }),
      ).toBe(true)

      const row = await rowOf(taskId)
      expect(row.status).toBe('done')
      expect(row.workspacePruningAt).toBe(300)
      expect(row.workspacePruneCause).toBe('webhook-terminal')
      expect(row.workspacePrunedAt).toBeNull()
      expect(effects).toEqual([{ taskId, to: 'done' }])
    })

    test('the setting is sampled at terminal transition, not when the task started', async () => {
      let enabled = false
      usePrunePolicy(
        composeWebhookTerminalWorkspacePrunePolicy({
          taskTriggers: createTaskTriggerQueries(db),
          enabled: () => enabled,
        }),
      )

      const startedWhileOff = await seedTask()
      enabled = true
      expect(
        await write({
          taskId: startedWhileOff,
          to: 'done',
          allowedFrom: ['running'],
          now: 305,
          reason: 'rfc300-enabled-before-terminal',
        }),
      ).toBe(true)
      expect(await rowOf(startedWhileOff)).toMatchObject({
        workspacePruningAt: 305,
        workspacePruneCause: 'webhook-terminal',
      })

      const finishingAfterDisable = await seedTask()
      enabled = false
      expect(
        await write({
          taskId: finishingAfterDisable,
          to: 'canceled',
          allowedFrom: ['running'],
          now: 306,
          reason: 'rfc300-disabled-before-terminal',
        }),
      ).toBe(true)
      expect(await rowOf(finishingAfterDisable)).toMatchObject({
        workspacePruningAt: null,
        workspacePruneCause: null,
      })
    })

    test('losing terminal CAS writes neither claim nor effect', async () => {
      const taskId = await seedTask()
      let effectCount = 0
      usePrunePolicy(
        composeWebhookTerminalWorkspacePrunePolicy({
          taskTriggers: createTaskTriggerQueries(db),
          enabled: () => true,
        }),
      )
      uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(db, {
        onWorkspacePrune() {
          effectCount += 1
        },
      })
      // 插队点：写点在「读状态」与「CAS」之间 await 回收策略，竞争写者就从策略里落库，然后策略照常判「要回收」——
      // 所以这里锁的是「判了要回收、CAS 却输了」时既不留认领也不发效果。不能从外面包 db 代理：SQLite 上事务句柄就是
      // db 对象本身，代理写法**一次都不触发**（`docs/dev-gotchas.md` 有复盘）。
      const decided = prune
      usePrunePolicy(
        prunePolicyOf(async (row, to) => {
          await patchTaskFixture(db, { id: taskId }, { status: 'canceled' })
          return decided.decide(row, to)
        }),
      )
      expect(
        await write({
          taskId,
          to: 'done',
          allowedFrom: ['running'],
          now: 301,
          reason: 'rfc300-atomic-loss',
        }),
      ).toBe(false)

      const row = await rowOf(taskId)
      expect(row.status).toBe('canceled')
      expect(row.workspacePruningAt).toBeNull()
      expect(row.workspacePruneCause).toBeNull()
      expect(effectCount).toBe(0)
    })

    test('racing done/canceled transitions leave exactly one terminal winner with its claim', async () => {
      const taskId = await seedTask()
      const effects: Array<{ taskId: string; to: string }> = []
      usePrunePolicy(
        composeWebhookTerminalWorkspacePrunePolicy({
          taskTriggers: createTaskTriggerQueries(db),
          enabled: () => true,
        }),
      )
      uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(db, {
        onWorkspacePrune(_db, id, to) {
          effects.push({ taskId: id, to })
        },
      })

      const outcomes = await Promise.all([
        write({
          taskId,
          to: 'done',
          allowedFrom: ['running'],
          now: 310,
          reason: 'rfc300-done-racer',
        }),
        write({
          taskId,
          to: 'canceled',
          allowedFrom: ['running'],
          now: 311,
          reason: 'rfc300-cancel-racer',
        }),
      ])

      expect(outcomes.filter((won) => won)).toHaveLength(1)
      const row = await rowOf(taskId)
      expect(row.workspacePruningAt).toBe(row.status === 'done' ? 310 : 311)
      expect(row.workspacePruneCause).toBe('webhook-terminal')
      expect(effects).toEqual([{ taskId, to: row.status }])
    })

    test('failed/interrupted and a context-only inherited child never gain a claim', async () => {
      usePrunePolicy(
        composeWebhookTerminalWorkspacePrunePolicy({
          taskTriggers: createTaskTriggerQueries(db),
          enabled: () => true,
        }),
      )
      let effectCount = 0
      uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(db, {
        onWorkspacePrune() {
          effectCount += 1
        },
      })

      for (const to of ['failed', 'interrupted'] as const) {
        const taskId = await seedTask()
        expect(
          await write({
            taskId,
            to,
            allowedFrom: ['running'],
            reason: `rfc300-retained-${to}`,
            now: 320,
          }),
        ).toBe(true)
        expect(await rowOf(taskId)).toMatchObject({
          workspacePruningAt: null,
          workspacePruneCause: null,
        })
      }

      const inheritedId = await seedTask('running', {
        webhookTriggerId: null,
        spaceKind: 'inherited',
        triggerContextJson: JSON.stringify({ webhook: { event_type: 'push' } }),
      })
      expect(
        await write({
          taskId: inheritedId,
          to: 'done',
          allowedFrom: ['running'],
          reason: 'rfc300-context-only-inherited-child',
          now: 320,
        }),
      ).toBe(true)
      expect(await rowOf(inheritedId)).toMatchObject({
        workspacePruningAt: null,
        workspacePruneCause: null,
      })
      expect(effectCount).toBe(0)
    })

    test('disabled or throwing provider never blocks the terminal transition', async () => {
      const disabledId = await seedTask()
      usePrunePolicy(
        composeWebhookTerminalWorkspacePrunePolicy({
          taskTriggers: createTaskTriggerQueries(db),
          enabled: () => false,
        }),
      )
      expect(
        await write({
          taskId: disabledId,
          to: 'done',
          allowedFrom: ['running'],
          reason: 'rfc300-disabled',
          now: 320,
        }),
      ).toBe(true)
      expect(await rowOf(disabledId)).toMatchObject({
        workspacePruningAt: null,
        workspacePruneCause: null,
      })

      const throwingId = await seedTask()
      usePrunePolicy(
        prunePolicyOf(() => {
          throw new Error('corrupt config fixture')
        }),
      )
      expect(
        await write({
          taskId: throwingId,
          to: 'canceled',
          allowedFrom: ['running'],
          reason: 'rfc300-provider-error',
          now: 320,
        }),
      ).toBe(true)
      const throwing = await rowOf(throwingId)
      expect(throwing.status).toBe('canceled')
      expect(throwing.workspacePruningAt).toBeNull()
      expect(throwing.workspacePruneCause).toBeNull()
    })
  })
})
