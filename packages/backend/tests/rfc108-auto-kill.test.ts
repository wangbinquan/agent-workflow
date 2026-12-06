import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-108 T20 (AR-05a) — heartbeat stalled-child auto-kill (default OFF).
//
// 为什么这条测试存在：heartbeat-kill 一旦开启，只能杀「事件静默超阈值」的活子进程、且穿
// 全部护栏，绝不碰其它任务/已隔离任务。本测试：① 注入 find/kill 锁定 loop（enabled+killed
// → 记 heartbeat-kill 事件；disabled → no-op；隔离 → 跳；kill 非 'killed' → 跳）；
// ② findStalledRunningChildren 真查询（running+pid+静默 → 命中；近期/非 running/无 pid → 排除）。

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { bindDescribeEachProviderLifecycle } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, expect, test } from 'bun:test'
import { ulid } from 'ulid'

import {
  findStalledRunningChildren,
  runHeartbeatKillOnce,
  type StalledRun,
} from '../src/modules/task-execution/application/recovery/heartbeatKill'
import { __clearDriverLeasesForTest } from './helpers/driverLease'
import { listRecoveryEventsForTask } from '../src/modules/task-execution/application/recovery/recoveryEvents'
import { __resetRecoveryCountersForTest } from '../src/platform/health/recoveryCounters'
import { recordAutoRecoveryAttempt } from '../src/modules/task-execution/application/recovery/autoRecoveryBreaker'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

const describeEachProvider = bindDescribeEachProviderLifecycle({ sourceFile: import.meta.url })

const BREAKER = { maxPerWindow: 3, windowMs: 60 * 60 * 1000 }

afterEach(() => {
  __clearDriverLeasesForTest()
  __resetRecoveryCountersForTest()
})

async function seedTask(db: PersistenceDb): Promise<string> {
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
    startedAt: Date.now(),
  })
  return taskId
}

function stalled(taskId: string, id = ulid()): StalledRun {
  return { id, taskId, pid: 4242, startedAt: 1000, spawnBinaryPath: '/x/opencode', lastTs: 1000 }
}

describeEachProvider('RFC-108 T20 — heartbeat-kill loop', (harness) => {
  test('enabled + stalled + killed → killed list + records heartbeat-kill event', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    const run = stalled(taskId)
    const operations = createTaskExecutionPersistence(db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    const res = await runHeartbeatKillOnce({
      operations,
      enabled: true,
      breaker: BREAKER,
      findStalledRuns: async () => [run],
      killChild: async () => 'killed',
    })
    expect(res.killed).toEqual([{ taskId, nodeRunId: run.id }])
    expect(
      (await listRecoveryEventsForTask(operations, taskId)).some(
        (e) => e.kind === 'heartbeat-kill',
      ),
    ).toBe(true)
  })

  test('disabled → no-op (never queries or kills)', async () => {
    const db = harness.db
    const operations = createTaskExecutionPersistence(db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    let queried = false
    const res = await runHeartbeatKillOnce({
      operations,
      enabled: false,
      breaker: BREAKER,
      findStalledRuns: async () => {
        queried = true
        return []
      },
      killChild: async () => 'killed',
    })
    expect(res.killed).toHaveLength(0)
    expect(queried).toBe(false)
  })

  test('quarantined task → skipped', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    const operations = createTaskExecutionPersistence(db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    for (let i = 0; i < 4; i++) {
      await recordAutoRecoveryAttempt(operations, taskId, BREAKER, 1000)
    }
    const res = await runHeartbeatKillOnce({
      operations,
      enabled: true,
      breaker: BREAKER,
      findStalledRuns: async () => [stalled(taskId)],
      killChild: async () => 'killed',
    })
    expect(res.killed).toHaveLength(0)
    expect(res.skipped[0]!.reason).toBe('quarantined')
  })

  test('kill outcome other than killed → skipped (window-expired / command-mismatch)', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    const operations = createTaskExecutionPersistence(db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    const res = await runHeartbeatKillOnce({
      operations,
      enabled: true,
      breaker: BREAKER,
      findStalledRuns: async () => [stalled(taskId)],
      killChild: async () => 'window-expired',
    })
    expect(res.killed).toHaveLength(0)
    expect(res.skipped[0]!.reason).toContain('not-killed')
  })
})

describeEachProvider('RFC-108 T20 — findStalledRunningChildren query', (harness) => {
  async function seedRun(
    db: PersistenceDb,
    taskId: string,
    opts: { status: string; pid: number | null; startedAt: number | null },
  ): Promise<string> {
    const id = ulid()
    await nodeRunFixture(db, {
      id,
      taskId,
      nodeId: 'n1',
      status: opts.status as 'running',
      pid: opts.pid,
      startedAt: opts.startedAt,
    })
    return id
  }

  test('returns running+pid+silent runs; excludes recent / non-running / no-pid', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    const now = 1_000_000
    const stallMs = 1000
    const silent = await seedRun(db, taskId, { status: 'running', pid: 111, startedAt: now - 5000 }) // 5000>1000 → stale
    await seedRun(db, taskId, { status: 'running', pid: 222, startedAt: now - 100 }) // recent → excluded
    await seedRun(db, taskId, { status: 'done', pid: 333, startedAt: now - 5000 }) // not running → excluded
    await seedRun(db, taskId, { status: 'running', pid: null, startedAt: now - 5000 }) // no pid → excluded

    const found = await findStalledRunningChildren(
      createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      stallMs,
      now,
    )
    expect(found.map((r) => r.id)).toEqual([silent])
  })
})
