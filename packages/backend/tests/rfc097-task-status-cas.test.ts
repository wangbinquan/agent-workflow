// RFC-097 — tasks.status 的写点合同（CAS 三件套的任务侧，node_runs 侧的镜像是 lifecycle-cas-race.test.ts）。
//
// 被测的是生产写点 `TaskRuntimeLifecyclePersistence.trySet`（RFC-733：此前这里断言的是
// `infrastructure/taskLifecycle.ts` 里那份生产已不再调用的旧写点，已删除）：
//   - CAS 赢 → true，行翻转，extra 伴随列原子落库；
//   - 输 → false，赢家的写不被覆盖：来源不在 allowedFrom、来源是终态（即使列在 allowedFrom 里）、
//     任务不存在、以及真并发（在写点的 SELECT 与 UPDATE 之间插入竞争写者）；
//   - allowTerminal=true 只放行「终态改写成终态」（修复路径）；终态 → 活动态一律不写，带它也不写（RFC-734）；
//   - extra 显式 null 写入生效（T3 清 finishedAt、修复清错误四元组）；
//   - 其他错误原样重抛，不折成 false；
//   - 转移矩阵表驱动：design §1 矩阵按各调用方的 allowedFrom 形态抽样合法 / 非法组合。
//
// RFC-359 AC-6（2026-09-15）：两个引擎各跑一遍。CAS 竞态怎么造：写点在「读状态、过两道闸」之后、开写事务之前
// **await** 会话的终态回收策略（只在写 `done` / `canceled` 时问），所以竞争写者从这个注入的策略里落库——
// 两个引擎上都是「SELECT 与 UPDATE 之间」这个确定位置，不依赖驱动的同步性，也不需要生产侧的测试注入口。

import {
  type TaskFixtureSpec,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { inheritDatabaseHandle } from '@/platform/persistence/sessionTables'
import {
  isTerminalTaskStatus,
  TERMINAL_TASK_STATUSES,
  type TaskStatus,
} from '@agent-workflow/shared'
import { beforeEach, describe, expect, test } from 'bun:test'
import { monotonicFactory } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { taskStatusWriter, type TaskStatusWrite } from './helpers/taskStatusWriter'
import { prunePolicyOf } from './helpers/terminalWorkspacePrune'

const ulid = monotonicFactory()

interface Harness {
  db: PersistenceDb
  seedTask: (status: TaskStatus, extra?: Partial<TaskFixtureSpec>) => Promise<string>
}

async function buildHarness(db: PersistenceDb): Promise<Harness> {
  const workflowId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
  })
  return {
    db,
    seedTask: async (status, extra = {}) => {
      const taskId = ulid()
      await taskFixture(db, {
        id: taskId,
        name: 'rfc097-cas',
        workflowId,
        workflowSnapshot: '{}',
        repoPath: '/nonexistent/rfc097/repo',
        worktreePath: '/nonexistent/rfc097/worktree',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status,
        inputs: '{}',
        startedAt: Date.now(),
        ...extra,
      })
      return taskId
    },
  }
}

async function statusOf(db: PersistenceDb, taskId: string): Promise<string> {
  return (await readTaskFixtures(db, { id: taskId }))[0]!.status
}

const NOW = 1_000

/** One write through the production writer; `true` when it won. */
function write(db: PersistenceDb, input: Omit<TaskStatusWrite, 'now'>): Promise<boolean> {
  return taskStatusWriter(db).trySet({ ...input, now: NOW })
}

/** The same write, with a competing writer that commits between this writer's read and its CAS. */
function writeAgainst(
  db: PersistenceDb,
  input: Omit<TaskStatusWrite, 'now' | 'to'> & { readonly to: 'done' | 'canceled' },
  compete: () => Promise<void>,
): Promise<boolean> {
  const terminalWorkspacePrune = prunePolicyOf(async () => {
    await compete()
    return { prune: false }
  })
  return taskStatusWriter(db, { terminalWorkspacePrune }).trySet({ ...input, now: NOW })
}

describeEachProvider('RFC-097 tasks.status CAS（双引擎）', (harness) => {
  let h: Harness
  beforeEach(async () => {
    h = await buildHarness(harness.db)
  })

  describe('RFC-097 terminal-status helpers', () => {
    test('TERMINAL_TASK_STATUSES / isTerminalTaskStatus split the 8-value universe correctly', () => {
      expect([...TERMINAL_TASK_STATUSES].sort()).toEqual([
        'canceled',
        'done',
        'failed',
        'interrupted',
      ])
      for (const s of TERMINAL_TASK_STATUSES) expect(isTerminalTaskStatus(s)).toBe(true)
      for (const s of ['pending', 'running', 'awaiting_review', 'awaiting_human'] as const) {
        expect(isTerminalTaskStatus(s)).toBe(false)
      }
    })
  })

  describe('RFC-097 production writer', () => {
    test('CAS win: pending → running returns true and flips the row', async () => {
      const taskId = await h.seedTask('pending')
      expect(
        await write(h.db, { taskId, to: 'running', allowedFrom: ['pending'], reason: 'unit-win' }),
      ).toBe(true)
      expect(await statusOf(h.db, taskId)).toBe('running')
    })

    test('extra companion columns land atomically with the status flip', async () => {
      const taskId = await h.seedTask('running')
      await write(h.db, {
        taskId,
        to: 'failed',
        allowedFrom: ['pending', 'running'],
        extra: {
          finishedAt: 777,
          errorSummary: 'boom',
          errorMessage: 'node exploded',
          failedNodeId: 'n1',
        },
        reason: 'unit-extra',
      })
      const row = (await readTaskFixtures(h.db, { id: taskId }))[0]!
      expect(row.status).toBe('failed')
      expect(row.finishedAt).toBe(777)
      expect(row.errorSummary).toBe('boom')
      expect(row.errorMessage).toBe('node exploded')
      expect(row.failedNodeId).toBe('n1')
    })

    test('extra explicit null is written through (clears the error quadruple + finishedAt)', async () => {
      const taskId = await h.seedTask('failed', {
        finishedAt: 123,
        errorSummary: 's',
        errorMessage: 'm',
        failedNodeId: 'n1',
      })
      await write(h.db, {
        taskId,
        to: 'interrupted',
        allowedFrom: ['failed'],
        allowTerminal: true,
        extra: { finishedAt: null, errorSummary: null, errorMessage: null, failedNodeId: null },
        reason: 'unit-explicit-null',
      })
      const row = (await readTaskFixtures(h.db, { id: taskId }))[0]!
      expect(row.status).toBe('interrupted')
      expect(row.finishedAt).toBeNull()
      expect(row.errorSummary).toBeNull()
      expect(row.errorMessage).toBeNull()
      expect(row.failedNodeId).toBeNull()
    })

    test('repair T3 shape: done → interrupted with allowTerminal clears finishedAt to null', async () => {
      const taskId = await h.seedTask('done', { finishedAt: 456 })
      await write(h.db, {
        taskId,
        to: 'interrupted',
        allowedFrom: ['done'],
        allowTerminal: true,
        extra: { finishedAt: null },
        reason: 'unit-T3-demote',
      })
      const row = (await readTaskFixtures(h.db, { id: taskId }))[0]!
      expect(row.status).toBe('interrupted')
      expect(row.finishedAt).toBeNull()
    })

    test('allowedFrom miss → false, row untouched', async () => {
      const taskId = await h.seedTask('running')
      const before = await readTaskFixtures(h.db, { id: taskId })
      expect(
        await write(h.db, {
          taskId,
          to: 'awaiting_review',
          allowedFrom: ['pending'],
          reason: 'unit-stale-gate',
        }),
      ).toBe(false)
      expect(await readTaskFixtures(h.db, { id: taskId })).toEqual(before)
    })

    test('terminal from is refused by default EVEN IF listed in allowedFrom', async () => {
      const taskId = await h.seedTask('done', { finishedAt: 1 })
      expect(
        await write(h.db, {
          taskId,
          to: 'failed', // 终态之间的改写；改成活动态带不带 allowTerminal 都不写，见下一条
          allowedFrom: ['done'], // 列了也没用：终态闸先于 allowedFrom 检查
          reason: 'unit-terminal-gate',
        }),
      ).toBe(false)
      expect(await statusOf(h.db, taskId)).toBe('done')
    })

    // 把终态任务带回来的是续跑、仓库准备的重试和工作组房间，都自己写状态；这个写点原来也能写，生产里没有人那样用它。
    // 续跑那条路上的门在 rfc359-w10-resume-admission-parity 与 rfc370-terminal-revival-presence。
    for (const from of TERMINAL_TASK_STATUSES) {
      test(`a terminal '${from}' task never goes live through this writer, allowTerminal or not`, async () => {
        const taskId = await h.seedTask(from, { finishedAt: 1, errorSummary: 'kept' })
        const before = await readTaskFixtures(h.db, { id: taskId })
        for (const to of ['pending', 'running', 'awaiting_review', 'awaiting_human'] as const)
          for (const allowTerminal of [true, false])
            expect(
              await write(h.db, {
                taskId,
                to,
                allowedFrom: [from],
                allowTerminal,
                extra: { finishedAt: null, errorSummary: null },
                reason: 'unit-no-revival',
              }),
            ).toBe(false)
        expect(await readTaskFixtures(h.db, { id: taskId })).toEqual(before)
      })
    }

    test('missing task → false ("respect the winner" also covers a deleted row)', async () => {
      expect(
        await write(h.db, {
          taskId: '01NOPE00000000000000000000',
          to: 'running',
          allowedFrom: ['pending'],
          reason: 'unit-missing',
        }),
      ).toBe(false)
    })

    // 竞争写者在 CAS UPDATE 之前把任务挪走：cancelTask 兜底赢得 done-vs-cancel 窗口的实战形态，以及失败写赢的那一格。
    for (const winner of ['canceled', 'failed'] as const) {
      test(`CAS loss: a competing '${winner}' between SELECT and UPDATE → false, winner kept`, async () => {
        const taskId = await h.seedTask('running')
        expect(
          await writeAgainst(
            h.db,
            { taskId, to: 'done', allowedFrom: ['running'], reason: 'unit-cas-loss' },
            async () => {
              await patchTaskFixture(
                h.db,
                { id: taskId },
                { status: winner, errorSummary: `won-by-${winner}` },
              )
            },
          ),
        ).toBe(false)
        const row = (await readTaskFixtures(h.db, { id: taskId }))[0]!
        expect({ status: row.status, errorSummary: row.errorSummary }).toEqual({
          status: winner,
          errorSummary: `won-by-${winner}`,
        })
      })
    }

    test('non-domain errors are rethrown, not swallowed', async () => {
      const exploding = {
        select() {
          throw new Error('db exploded')
        },
      } as unknown as PersistenceDb
      inheritDatabaseHandle(exploding, h.db)
      await expect(
        write(exploding, {
          taskId: 'whatever',
          to: 'running',
          allowedFrom: ['pending'],
          reason: 'unit-rethrow',
        }),
      ).rejects.toThrow('db exploded')
    })
  })

  // ---------------------------------------------------------------------------
  // 转移矩阵表驱动（design §1）：按各调用方真实传入的 allowedFrom 形态抽样。
  // legal 行断言翻转成功 + 落库；illegal 行断言写不进去 + 行不动。
  // ---------------------------------------------------------------------------

  interface MatrixCase {
    name: string
    from: TaskStatus
    to: TaskStatus
    allowedFrom: readonly TaskStatus[]
    allowTerminal?: boolean
    expectOk: boolean
  }

  const RESUME_FROM = ['failed', 'interrupted', 'awaiting_review', 'awaiting_human'] as const

  const MATRIX: MatrixCase[] = [
    // —— 合法转移 ——
    {
      name: 'runTask claims pending',
      from: 'pending',
      to: 'running',
      allowedFrom: ['pending'],
      expectOk: true,
    },
    {
      name: 'scheduler finishes running → done',
      from: 'running',
      to: 'done',
      allowedFrom: ['running'],
      expectOk: true,
    },
    {
      name: 'scheduler parks running → awaiting_review',
      from: 'running',
      to: 'awaiting_review',
      allowedFrom: ['running'],
      expectOk: true,
    },
    {
      name: 'scheduler parks running → awaiting_human',
      from: 'running',
      to: 'awaiting_human',
      allowedFrom: ['running'],
      expectOk: true,
    },
    {
      name: 'failTask early (snapshot-invalid) pending → failed',
      from: 'pending',
      to: 'failed',
      allowedFrom: ['pending', 'running'],
      expectOk: true,
    },
    {
      name: 'failTask mid-run running → failed',
      from: 'running',
      to: 'failed',
      allowedFrom: ['pending', 'running'],
      expectOk: true,
    },
    {
      name: 'cancelTaskRow running → canceled',
      from: 'running',
      to: 'canceled',
      allowedFrom: ['running'],
      expectOk: true,
    },
    {
      name: 'cancelTask fallback pending → canceled',
      from: 'pending',
      to: 'canceled',
      allowedFrom: ['pending', 'running'],
      expectOk: true,
    },
    {
      name: 'orphan/shutdown reaper running → interrupted',
      from: 'running',
      to: 'interrupted',
      allowedFrom: ['running'],
      expectOk: true,
    },
    {
      name: 'boot reaper (crash-window) pending → interrupted',
      from: 'pending',
      to: 'interrupted',
      allowedFrom: ['pending'],
      expectOk: true,
    },
    {
      name: 'resume awaiting_human → pending',
      from: 'awaiting_human',
      to: 'pending',
      allowedFrom: RESUME_FROM,
      allowTerminal: true,
      expectOk: true,
    },
    {
      name: 'repair CR-1 failed → interrupted (allowTerminal)',
      from: 'failed',
      to: 'interrupted',
      allowedFrom: ['failed'],
      allowTerminal: true,
      expectOk: true,
    },
    {
      name: 'repair T3 done → failed (allowTerminal)',
      from: 'done',
      to: 'failed',
      allowedFrom: ['done'],
      allowTerminal: true,
      expectOk: true,
    },
    // —— 非法转移 ——
    {
      name: 'resume must NOT go through this writer: failed → pending',
      from: 'failed',
      to: 'pending',
      allowedFrom: RESUME_FROM,
      allowTerminal: true,
      expectOk: false,
    },
    {
      name: 'runTask must NOT revive canceled (terminal gate)',
      from: 'canceled',
      to: 'running',
      allowedFrom: ['pending'],
      expectOk: false,
    },
    {
      name: 'runTask must NOT re-enter done (terminal gate)',
      from: 'done',
      to: 'running',
      allowedFrom: ['pending'],
      expectOk: false,
    },
    {
      name: 'cancelTaskRow must NOT flip a done task',
      from: 'done',
      to: 'canceled',
      allowedFrom: ['running'],
      expectOk: false,
    },
    {
      name: 'scheduler done-write must NOT hit awaiting_review (allowedFrom miss)',
      from: 'awaiting_review',
      to: 'done',
      allowedFrom: ['running'],
      expectOk: false,
    },
    {
      name: 'running-only reaper must NOT touch pending (allowedFrom miss)',
      from: 'pending',
      to: 'interrupted',
      allowedFrom: ['running'],
      expectOk: false,
    },
    {
      name: 'stale resume must NOT flip a running task back to pending',
      from: 'running',
      to: 'pending',
      allowedFrom: RESUME_FROM,
      allowTerminal: true,
      expectOk: false,
    },
  ]

  describe('RFC-097 transition matrix (design §1, caller-shaped allowedFrom samples)', () => {
    for (const c of MATRIX) {
      test(`${c.expectOk ? 'legal' : 'illegal'}: ${c.name} (${c.from} → ${c.to})`, async () => {
        const taskId = await h.seedTask(c.from)
        expect(
          await write(h.db, {
            taskId,
            to: c.to,
            allowedFrom: c.allowedFrom,
            allowTerminal: c.allowTerminal,
            reason: `matrix:${c.name}`,
          }),
        ).toBe(c.expectOk)
        expect(await statusOf(h.db, taskId)).toBe(c.expectOk ? c.to : c.from)
      })
    }
  })
})
