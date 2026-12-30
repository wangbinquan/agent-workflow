import { noTaskFails } from './helpers/jobOutcomes'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-108 T17 (AR-10) — periodic post-boot orphan reconciler.
//
// 为什么这条测试存在：boot reaper 只跑一次且乐观翻所有 running；周期 reconciler 在活
// daemon 里只能翻「活性证据链确已断裂」的 run，且要躲过刚 spawn 的竞态。本测试用注入
// 探针锁定编排逻辑：① 进程消失 + 过 grace → 翻 run + 翻 task + 记 periodic-reap；
// ② grace 内的新 run 不碰；③ 进程仍在不翻；④ 任务还有别的活 run 时不翻 task。
//
// RFC-230：注入点从「isGone(run)」收缩为「probeProcessAlive(pid, binary)」——旧签名让
// 判活口径（pid===null ⇒ 已消失）永远走不到真实代码，正是那次 wrapper 误收事故的测试
// 盲区。判活语义本身由 rfc230-run-liveness.test.ts 直测真函数。

import {
  nodeRunFixture,
  patchNodeRunFixture,
  readNodeRunFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { reconcileDeadRunningRuns } from '../src/modules/task-execution/infrastructure/local/deadRunReconcile'
import { listRecoveryEventsForTask } from '../src/modules/task-execution/application/recovery/recoveryEvents'
import { __resetRecoveryCountersForTest } from '../src/platform/health/recoveryCounters'
import {
  claimNewRuntimeSession,
  markRuntimeSessionResetPending,
} from '../src/modules/task-execution/application/runtimeSessionLease'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { createRuntimeSessionLeaseOperations } from '../src/modules/task-execution/infrastructure/runtimeSessionLeaseOperations'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

const NOW = 1_000_000

afterEach(() => __resetRecoveryCountersForTest())

async function seedRunningTask(db: PersistenceDb): Promise<string> {
  const wfId = ulid()
  const taskId = ulid()
  const def = { $schema_version: 1, inputs: [], nodes: [], edges: [] }
  await workflowFixture(db, { id: wfId, name: 'w', definition: JSON.stringify(def) })
  await taskFixture(db, {
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    id: taskId,
    name: 't',
    workflowId: wfId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp',
    worktreePath: '/tmp',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: NOW - 100_000,
  })
  return taskId
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  status: string,
  startedAt: number | null,
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId: 'n1',
    status: status as 'running',
    pid: 999,
    startedAt,
  })
  return id
}

describeEachProvider('RFC-108 T17 — reconcileDeadRunningRuns', (harness) => {
  test('gone run past grace → reaps run + task + records periodic-reap', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    const runId = await seedRun(db, taskId, 'running', NOW - 50_000) // older than grace
    const res = await reconcileDeadRunningRuns({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      taskFailed: noTaskFails,
      graceMs: 1000,
      now: NOW,
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
    })
    expect(res.reapedRuns).toEqual([runId])
    expect(res.reapedTasks).toEqual([taskId])
    const t = await readTaskFixtures(db, { id: taskId })
    expect(t[0]!.status).toBe('interrupted')
    expect(
      (
        await listRecoveryEventsForTask(
          createTaskExecutionPersistence(db, {
            terminalWorkspacePrune: neverPruneTerminalWorkspaces,
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
            collaborationReads: o2Ports(db).collaborationReads,
            activeUsers: o2Ports(db).memberAdmission.activeUsers,
            recoveryEvents: o2Ports(db).recoveryEvents,
          }).recoveryAdministration,
          taskId,
        )
      ).some((e) => e.kind === 'periodic-reap'),
    ).toBe(true)
  })

  test('periodic reap deletes a reset-pending native lease instead of leaking it', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    const runId = await seedRun(db, taskId, 'running', NOW - 50_000)
    const leaseOperations = createRuntimeSessionLeaseOperations(db)
    const lease = await claimNewRuntimeSession(leaseOperations, {
      protocol: 'claude-code',
      sessionId: 'periodic-reset-old',
      taskId,
      nodeId: 'n1',
      currentNodeRunId: runId,
      leaseNonceDigest: 'periodic-reset-nonce',
      leasedAt: NOW - 40_000,
    })
    expect(await markRuntimeSessionResetPending(leaseOperations, lease)).toBe(true)

    const res = await reconcileDeadRunningRuns({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      taskFailed: noTaskFails,
      graceMs: 1000,
      now: NOW,
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
      reapHeldNativeSessionProcess: async () => 'not-alive',
    })

    expect(res.reapedRuns).toEqual([runId])
    const { runtimeSessionLeases } = tablesOf(db)
    expect(
      await first(
        db
          .select()
          .from(runtimeSessionLeases)
          .where(eq(runtimeSessionLeases.sessionId, 'periodic-reset-old')),
      ),
    ).toBeUndefined()
  })

  test('periodic reap keeps a held native lease when a missing PID leaves child reap unproven', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    const runId = await seedRun(db, taskId, 'running', NOW - 50_000)
    const { runtimeSessionLeases } = tablesOf(db)
    await patchNodeRunFixture(db, { id: runId }, { pid: null })
    await claimNewRuntimeSession(createRuntimeSessionLeaseOperations(db), {
      protocol: 'claude-code',
      sessionId: 'periodic-unproven-native',
      taskId,
      nodeId: 'n1',
      currentNodeRunId: runId,
      leaseNonceDigest: 'periodic-unproven-nonce',
    })

    const failed: string[] = []
    const res = await reconcileDeadRunningRuns({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      taskFailed: (id, error) => void failed.push(`${id}: ${(error as Error).message}`),
      graceMs: 1000,
      now: NOW,
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
      reapHeldNativeSessionProcess: async () => 'no-pid',
    })

    expect(res.reapedRuns).toEqual([])
    expect(res.reapedTasks).toEqual([])
    // RFC-747: the task goes on showing as running although nothing drives it, so somebody has to hear of it.
    expect(failed).toEqual([
      `${taskId}: the program of node run ${runId} is not proven gone (no-pid)`,
    ])
    expect(
      (
        await readNodeRunFixtures(db, { id: runId }).then((rows) =>
          rows.map((row) => ({ status: row.status })),
        )
      )[0],
    ).toEqual({ status: 'running' })
    expect(
      (
        await readTaskFixtures(db, { id: taskId }).then((rows) =>
          rows.map((row) => ({ status: row.status })),
        )
      )[0],
    ).toEqual({ status: 'running' })
    expect(
      await first(
        db
          .select({ holder: runtimeSessionLeases.leaseNodeRunId })
          .from(runtimeSessionLeases)
          .where(eq(runtimeSessionLeases.sessionId, 'periodic-unproven-native')),
      ),
    ).toEqual({ holder: runId })
  })

  test('periodic reap keeps a held native lease when a live PID has a command mismatch', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    const runId = await seedRun(db, taskId, 'running', NOW - 50_000)
    await claimNewRuntimeSession(createRuntimeSessionLeaseOperations(db), {
      protocol: 'claude-code',
      sessionId: 'periodic-command-mismatch-native',
      taskId,
      nodeId: 'n1',
      currentNodeRunId: runId,
      leaseNonceDigest: 'periodic-command-mismatch-nonce',
    })

    const failed: string[] = []
    const res = await reconcileDeadRunningRuns({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      taskFailed: (id, error) => void failed.push(`${id}: ${(error as Error).message}`),
      graceMs: 1000,
      now: NOW,
      // The coarse probe cannot tell a dead process from a recycled/live PID
      // whose command no longer matches the recorded binary.
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
      reapHeldNativeSessionProcess: async () => 'command-mismatch',
    })

    expect(res.reapedRuns).toEqual([])
    expect(res.reapedTasks).toEqual([])
    // RFC-747: the task goes on showing as running although nothing drives it, so somebody has to hear of it.
    expect(failed).toEqual([
      `${taskId}: the program of node run ${runId} is not proven gone (command-mismatch)`,
    ])
    const { runtimeSessionLeases } = tablesOf(db)
    expect(
      (
        await readNodeRunFixtures(db, { id: runId }).then((rows) =>
          rows.map((row) => ({ status: row.status })),
        )
      )[0],
    ).toEqual({ status: 'running' })
    expect(
      (
        await readTaskFixtures(db, { id: taskId }).then((rows) =>
          rows.map((row) => ({ status: row.status })),
        )
      )[0],
    ).toEqual({ status: 'running' })
    expect(
      await first(
        db
          .select({ holder: runtimeSessionLeases.leaseNodeRunId })
          .from(runtimeSessionLeases)
          .where(eq(runtimeSessionLeases.sessionId, 'periodic-command-mismatch-native')),
      ),
    ).toEqual({ holder: runId })
  })

  test('run within grace is not even a candidate', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    await seedRun(db, taskId, 'running', NOW - 100) // newer than grace 1000
    const res = await reconcileDeadRunningRuns({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      taskFailed: noTaskFails,
      graceMs: 1000,
      now: NOW,
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
    })
    expect(res.reapedRuns).toHaveLength(0)
  })

  test('alive run (probe says alive) is left running', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    await seedRun(db, taskId, 'running', NOW - 50_000)
    const res = await reconcileDeadRunningRuns({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      taskFailed: noTaskFails,
      graceMs: 1000,
      now: NOW,
      probeProcessAlive: () => true,
      taskHasDriver: () => false,
    })
    expect(res.reapedRuns).toHaveLength(0)
    expect(res.reapedTasks).toHaveLength(0)
  })

  test('task with another active run is not flipped', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    const goneId = await seedRun(db, taskId, 'running', NOW - 50_000)
    await seedRun(db, taskId, 'pending', NOW - 50_000) // still active
    const res = await reconcileDeadRunningRuns({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      taskFailed: noTaskFails,
      graceMs: 1000,
      now: NOW,
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
    })
    expect(res.reapedRuns).toEqual([goneId])
    expect(res.reapedTasks).toHaveLength(0) // task kept running (pending run remains)
    const t = await readTaskFixtures(db, { id: taskId })
    expect(t[0]!.status).toBe('running')
  })

  test('RFC-747: a task that cannot be looked at is named, and the ones after it are dealt with', async () => {
    const db = harness.db
    const runs = new Map<string, string>()
    for (let task = 0; task < 2; task += 1) {
      const taskId = await seedRunningTask(db)
      runs.set(taskId, await seedRun(db, taskId, 'running', NOW - 50_000))
    }
    const { recoveryAdministration: operations } = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    })
    const asked: string[] = []
    const failed: string[] = []
    const res = await reconcileDeadRunningRuns({
      operations: {
        ...operations,
        async loadPeriodicReconcileSnapshot(taskId) {
          asked.push(taskId)
          if (asked.length === 1) throw new Error('the task cannot be read')
          return await operations.loadPeriodicReconcileSnapshot(taskId)
        },
      },
      taskFailed: (taskId) => void failed.push(taskId),
      graceMs: 1000,
      now: NOW,
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
    })
    const [stuck, other] = asked
    expect(new Set(asked)).toEqual(new Set(runs.keys()))
    expect(failed).toEqual([stuck!])
    expect(res.reapedRuns).toEqual([runs.get(other!)!])
    expect(res.reapedTasks).toEqual([other!])
    expect((await readTaskFixtures(db, { id: stuck! }))[0]!.status).toBe('running')
  })
})
