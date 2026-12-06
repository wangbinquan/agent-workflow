import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-108 T3 (AR-11) — recovery_events audit + counters.
//
// 为什么这条测试存在：恢复动作此前全是 log.warn——daemon 每次重启静默回收 50 个孤儿
// 看起来和健康的一模一样。本测试锁定：① recordRecoveryEvent 落持久行 + bump 计数器 +
// 按 task 倒序可查；② 真实 actor（boot-reap）会记录事件（防接线漂移）。

import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { ulid } from 'ulid'

import { reapOrphanRuns } from '../src/modules/task-execution/infrastructure/local/orphanRunReap'
import {
  listRecoveryEventsForTask,
  recordRecoveryEvent,
} from '../src/modules/task-execution/application/recovery/recoveryEvents'
import {
  __resetRecoveryCountersForTest,
  recoveryCountersSnapshot,
} from '../src/platform/health/recoveryCounters'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

async function seedRunningTask(db: PersistenceDb): Promise<string> {
  const wfId = ulid()
  const taskId = ulid()
  const def = { $schema_version: 1, inputs: [], nodes: [], edges: [] }
  await workflowFixture(db, { id: wfId, name: 'w', definition: JSON.stringify(def) })
  await taskFixture(db, {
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

describeEachProvider('RFC-108 T3 — recordRecoveryEvent + counters', (harness) => {
  // RFC-187: reset BEFORE as well as after. `recoveryCountersSnapshot()` is a
  // process-global, and several suites drive real recovery actions (autoResume /
  // dw-e2e / workgroup-e2e) without resetting — so an afterEach alone made the
  // exact-count assertions below depend on TEST FILE ORDER, and they went red on
  // ubuntu CI the moment new test files shifted that order. Resetting first makes
  // the counts mean "what THIS test did", independent of whatever ran before.
  beforeEach(() => __resetRecoveryCountersForTest())
  afterEach(() => __resetRecoveryCountersForTest())

  test('records a durable row, bumps the counter, lists newest-first', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    const operations = createTaskExecutionPersistence(db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    await recordRecoveryEvent(operations, {
      taskId,
      kind: 'auto-resume',
      reason: 'x',
      before: { status: 'interrupted' },
      after: { status: 'pending' },
    })
    const rows = await listRecoveryEventsForTask(operations, taskId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('auto-resume')
    expect(rows[0]!.actor).toBe('system')
    expect(JSON.parse(rows[0]!.afterJson!)).toEqual({ status: 'pending' })
    expect(recoveryCountersSnapshot()['auto-resume']).toBe(1)
  })
})

describeEachProvider('RFC-108 T3 — actors record recovery_events', (harness) => {
  beforeEach(() => __resetRecoveryCountersForTest())
  afterEach(() => __resetRecoveryCountersForTest())

  test('reapOrphanRuns records a boot-reap event for each flipped task', async () => {
    const db = harness.db
    const taskId = await seedRunningTask(db)
    const operations = createTaskExecutionPersistence(db, {
      workspacePresence: createFileWorkspacePresenceQueries(),
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    await reapOrphanRuns(operations)
    const rows = await listRecoveryEventsForTask(operations, taskId)
    expect(rows.some((r) => r.kind === 'boot-reap')).toBe(true)
    expect(recoveryCountersSnapshot()['boot-reap']).toBeGreaterThanOrEqual(1)
    const t = await readTaskFixtures(db, { id: taskId })
    expect(t[0]!.status).toBe('interrupted')
  })
})
