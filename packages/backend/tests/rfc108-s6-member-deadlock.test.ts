import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-108 T14 (AR-06) — S6 member-deadlock detection (detect-only, decision D4).
//
// 为什么这条测试存在：一个 awaiting_* 任务若所有成员（属主+协作者）都非活跃，就没人能
// 应答 review/clarify——死锁。本测试锁定 runStuckTaskDetector 的 S6 判定：① 属主被停用
// → S6 告警；② 属主活跃 → 无 S6；③ system-owned（无人类成员边界）→ 无 S6；④ 属主停用
// 但有活跃协作者 → 无 S6（仍有人能应答）。

import { taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { expect, test } from 'bun:test'
import { ulid } from 'ulid'

import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { runStuckTaskDetector } from '../src/modules/task-execution/application/lifecycleAlerts/stuckTaskDetector'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

async function seedUser(
  db: PersistenceDb,
  status: 'active' | 'disabled' | 'invited',
): Promise<string> {
  const id = ulid()
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: `u_${id}`,
    displayName: 'U',
    status,
    role: 'user',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return id
}

async function seedAwaitingTask(db: PersistenceDb, ownerUserId: string | null): Promise<string> {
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
    status: 'awaiting_human',
    ownerUserId,
    inputs: '{}',
    startedAt: Date.now() - 60_000,
  })
  return taskId
}

const s6 = (r: { openAlerts: Array<{ taskId: string; rule: string }> }, taskId: string): boolean =>
  r.openAlerts.some((a) => a.taskId === taskId && a.rule === 'S6')

describeEachProvider('RFC-108 T14 — S6 member-deadlock', (harness) => {
  test('awaiting task whose owner is disabled → S6 alert', async () => {
    const db = harness.db
    const owner = await seedUser(db, 'disabled')
    const taskId = await seedAwaitingTask(db, owner)
    const r = await runStuckTaskDetector({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      now: () => Date.now(),
    })
    expect(s6(r, taskId)).toBe(true)
  })

  test('awaiting task with an ACTIVE owner → no S6', async () => {
    const db = harness.db
    const owner = await seedUser(db, 'active')
    const taskId = await seedAwaitingTask(db, owner)
    const r = await runStuckTaskDetector({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      now: () => Date.now(),
    })
    expect(s6(r, taskId)).toBe(false)
  })

  test('system-owned / no human members → no S6 (no membership boundary)', async () => {
    const db = harness.db
    const taskId = await seedAwaitingTask(db, '__system__')
    const r = await runStuckTaskDetector({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      now: () => Date.now(),
    })
    expect(s6(r, taskId)).toBe(false)
  })

  test('disabled owner but an ACTIVE collaborator → no S6 (someone can still answer)', async () => {
    const db = harness.db
    const owner = await seedUser(db, 'disabled')
    const collab = await seedUser(db, 'active')
    const taskId = await seedAwaitingTask(db, owner)
    const { taskCollaborators } = tablesOf(db)
    await insertOne(db, taskCollaborators, {
      taskId,
      userId: collab,
      role: 'collaborator',
      addedBy: owner,
      addedAt: Date.now(),
    })
    const r = await runStuckTaskDetector({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      now: () => Date.now(),
    })
    expect(s6(r, taskId)).toBe(false)
  })
})
