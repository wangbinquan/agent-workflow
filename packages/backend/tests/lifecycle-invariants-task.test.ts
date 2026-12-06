import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-053 PR-D — task-level invariants T1/T2/T3/U1.
//
//   T1  task.status='awaiting_review' ⟹ ∃ node_run.status='awaiting_review'
//   T2  task.status='awaiting_human'  ⟹ ∃ node_run.status='awaiting_human'
//   T3  task.status='done'            ⟹ every output node has done node_run
//   U1  per (task, nodeId, reviewIter, clarifyIter, shardKey) ≤ 1 row in
//       {awaiting_review, awaiting_human}

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'

import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

import { runLifecycleInvariants } from '../src/modules/task-execution/application/lifecycleAlerts/lifecycleInvariants'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

type TaskStatus =
  | 'pending'
  | 'running'
  | 'awaiting_review'
  | 'awaiting_human'
  | 'done'
  | 'failed'
  | 'canceled'
  | 'interrupted'

interface Harness {
  db: PersistenceDb
  taskId: string
  cleanup: () => void
}

async function buildHarness(
  db: PersistenceDb,
  taskStatus: TaskStatus,
  nodes: WorkflowNode[],
): Promise<Harness> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc053-prd-task-'))
  mkdirSync(tmp, { recursive: true })

  const def: WorkflowDefinition = { $schema_version: 2, inputs: [], nodes, edges: [] }
  const workflowId = ulid()
  await workflowFixture(db, { id: workflowId, name: 'w', definition: JSON.stringify(def) })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: tmp,
    worktreePath: tmp,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: taskStatus,
    inputs: '{}',
    startedAt: Date.now(),
  })
  return { db, taskId, cleanup: () => rmSync(tmp, { recursive: true, force: true }) }
}

async function insertRun(
  db: PersistenceDb,
  taskId: string,
  opts: {
    nodeId: string
    status: TaskStatus | 'skipped' | 'exhausted'
    reviewIteration?: number
    clarifyIteration?: number
    shardKey?: string | null
    finishedAt?: number | null
  },
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId: opts.nodeId,
    iteration: 0,
    retryIndex: 0,
    reviewIteration: opts.reviewIteration ?? 0,
    shardKey: opts.shardKey ?? null,
    status: opts.status,
    startedAt: Date.now() - 100,
    finishedAt: opts.finishedAt ?? null,
  })
  return id
}

describeEachProvider(
  'RFC-053 PR-D — T1 (task awaiting_review ⟹ ∃ awaiting_review run)',
  (harness) => {
    let h: Harness
    afterEach(() => h?.cleanup())

    test('satisfied: task awaiting_review + one awaiting_review run → no T1 alert', async () => {
      h = await buildHarness(harness.db, 'awaiting_review', [
        { id: 'rev_1', kind: 'review' } as WorkflowNode,
      ])
      await insertRun(h.db, h.taskId, { nodeId: 'rev_1', status: 'awaiting_review' })
      const result = await runLifecycleInvariants({
        operations: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }).recoveryAdministration,
        scope: { taskId: h.taskId },
      })
      expect(result.openAlerts.filter((a) => a.rule === 'T1')).toHaveLength(0)
    })

    test('violated: task awaiting_review + no awaiting_review run → T1 alert', async () => {
      h = await buildHarness(harness.db, 'awaiting_review', [
        { id: 'rev_1', kind: 'review' } as WorkflowNode,
      ])
      await insertRun(h.db, h.taskId, { nodeId: 'rev_1', status: 'done', finishedAt: Date.now() })
      const result = await runLifecycleInvariants({
        operations: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }).recoveryAdministration,
        scope: { taskId: h.taskId },
      })
      const t1 = result.openAlerts.filter((a) => a.rule === 'T1')
      expect(t1).toHaveLength(1)
      expect(t1[0]!.detail).toMatchObject({ rule: 'T1', taskId: h.taskId })
    })
  },
)

describeEachProvider(
  'RFC-053 PR-D — T2 (task awaiting_human ⟹ ∃ awaiting_human run)',
  (harness) => {
    let h: Harness
    afterEach(() => h?.cleanup())

    test('satisfied: task awaiting_human + clarify run awaiting_human → no T2 alert', async () => {
      h = await buildHarness(harness.db, 'awaiting_human', [
        { id: 'clr', kind: 'clarify' } as WorkflowNode,
      ])
      await insertRun(h.db, h.taskId, { nodeId: 'clr', status: 'awaiting_human' })
      const result = await runLifecycleInvariants({
        operations: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }).recoveryAdministration,
        scope: { taskId: h.taskId },
      })
      expect(result.openAlerts.filter((a) => a.rule === 'T2')).toHaveLength(0)
    })

    test('violated: task awaiting_human + no awaiting_human run → T2 alert', async () => {
      h = await buildHarness(harness.db, 'awaiting_human', [
        { id: 'clr', kind: 'clarify' } as WorkflowNode,
      ])
      await insertRun(h.db, h.taskId, { nodeId: 'clr', status: 'running' })
      const result = await runLifecycleInvariants({
        operations: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }).recoveryAdministration,
        scope: { taskId: h.taskId },
      })
      expect(result.openAlerts.filter((a) => a.rule === 'T2')).toHaveLength(1)
    })
  },
)

describeEachProvider(
  'RFC-053 PR-D — T3 (task done ⟹ every output node has done run)',
  (harness) => {
    let h: Harness
    afterEach(() => h?.cleanup())

    test('satisfied: task done + all output runs done → no T3 alert', async () => {
      h = await buildHarness(harness.db, 'done', [
        { id: 'out_a', kind: 'output' } as WorkflowNode,
        { id: 'out_b', kind: 'output' } as WorkflowNode,
      ])
      await insertRun(h.db, h.taskId, { nodeId: 'out_a', status: 'done', finishedAt: Date.now() })
      await insertRun(h.db, h.taskId, { nodeId: 'out_b', status: 'done', finishedAt: Date.now() })
      const result = await runLifecycleInvariants({
        operations: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }).recoveryAdministration,
        scope: { taskId: h.taskId },
      })
      expect(result.openAlerts.filter((a) => a.rule === 'T3')).toHaveLength(0)
    })

    test('violated: task done but one output run still pending → T3 alert', async () => {
      h = await buildHarness(harness.db, 'done', [
        { id: 'out_a', kind: 'output' } as WorkflowNode,
        { id: 'out_b', kind: 'output' } as WorkflowNode,
      ])
      await insertRun(h.db, h.taskId, { nodeId: 'out_a', status: 'done', finishedAt: Date.now() })
      await insertRun(h.db, h.taskId, { nodeId: 'out_b', status: 'pending' })
      const result = await runLifecycleInvariants({
        operations: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }).recoveryAdministration,
        scope: { taskId: h.taskId },
      })
      const t3 = result.openAlerts.filter((a) => a.rule === 'T3')
      expect(t3).toHaveLength(1)
      expect((t3[0]!.detail as { missingOutputNodeIds: string[] }).missingOutputNodeIds).toEqual([
        'out_b',
      ])
    })

    test('vacuous: task done + no output nodes in workflow → no T3 alert', async () => {
      h = await buildHarness(harness.db, 'done', [
        { id: 'a', kind: 'agent-single', agentName: 'a', promptTemplate: '' } as WorkflowNode,
      ])
      await insertRun(h.db, h.taskId, { nodeId: 'a', status: 'done', finishedAt: Date.now() })
      const result = await runLifecycleInvariants({
        operations: createTaskExecutionPersistence(h.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }).recoveryAdministration,
        scope: { taskId: h.taskId },
      })
      expect(result.openAlerts.filter((a) => a.rule === 'T3')).toHaveLength(0)
    })
  },
)

describeEachProvider('RFC-053 PR-D — U1 (≤ 1 active run per (task,node,iter,shard))', (harness) => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('satisfied: one awaiting_review run on a node → no U1 alert', async () => {
    h = await buildHarness(harness.db, 'running', [{ id: 'rev_1', kind: 'review' } as WorkflowNode])
    await insertRun(h.db, h.taskId, { nodeId: 'rev_1', status: 'awaiting_review' })
    const result = await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(h.db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId: h.taskId },
    })
    expect(result.openAlerts.filter((a) => a.rule === 'U1')).toHaveLength(0)
  })

  test('violated: two awaiting_review runs same (node,iter) → U1 alert', async () => {
    h = await buildHarness(harness.db, 'awaiting_review', [
      { id: 'rev_1', kind: 'review' } as WorkflowNode,
    ])
    const a = await insertRun(h.db, h.taskId, { nodeId: 'rev_1', status: 'awaiting_review' })
    const b = await insertRun(h.db, h.taskId, { nodeId: 'rev_1', status: 'awaiting_review' })
    const result = await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(h.db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId: h.taskId },
    })
    const u1 = result.openAlerts.filter((a) => a.rule === 'U1')
    expect(u1).toHaveLength(1)
    const ids = (u1[0]!.detail as { nodeRunIds: string[] }).nodeRunIds.sort()
    expect(ids).toEqual([a, b].sort())
  })

  test('iteration disambiguates: two runs different reviewIteration → no U1 alert', async () => {
    h = await buildHarness(harness.db, 'awaiting_review', [
      { id: 'rev_1', kind: 'review' } as WorkflowNode,
    ])
    await insertRun(h.db, h.taskId, {
      nodeId: 'rev_1',
      status: 'awaiting_review',
      reviewIteration: 0,
    })
    await insertRun(h.db, h.taskId, {
      nodeId: 'rev_1',
      status: 'awaiting_review',
      reviewIteration: 1,
    })
    const result = await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(h.db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId: h.taskId },
    })
    expect(result.openAlerts.filter((a) => a.rule === 'U1')).toHaveLength(0)
  })

  test('shardKey disambiguates: two runs different shardKey → no U1 alert', async () => {
    h = await buildHarness(harness.db, 'awaiting_review', [
      { id: 'rev_1', kind: 'review' } as WorkflowNode,
    ])
    await insertRun(h.db, h.taskId, {
      nodeId: 'rev_1',
      status: 'awaiting_review',
      shardKey: 'a.md',
    })
    await insertRun(h.db, h.taskId, {
      nodeId: 'rev_1',
      status: 'awaiting_review',
      shardKey: 'b.md',
    })
    const result = await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(h.db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId: h.taskId },
    })
    expect(result.openAlerts.filter((a) => a.rule === 'U1')).toHaveLength(0)
  })
})

describeEachProvider('RFC-053 PR-D — scope selectors', (harness) => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('{ taskId } scopes to a single task', async () => {
    h = await buildHarness(harness.db, 'awaiting_review', [
      { id: 'rev_1', kind: 'review' } as WorkflowNode,
    ])
    await insertRun(h.db, h.taskId, { nodeId: 'rev_1', status: 'done', finishedAt: Date.now() })
    const result = await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(h.db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId: h.taskId },
    })
    expect(result.scanned).toBe(1)
  })

  test('{ taskId } unknown id → scanned=0, no alerts', async () => {
    h = await buildHarness(harness.db, 'running', [])
    const result = await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(h.db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId: 'nonexistent' },
    })
    expect(result.scanned).toBe(0)
    expect(result.openAlerts).toEqual([])
  })

  test('{ all: true } scans every non-deleted task', async () => {
    h = await buildHarness(harness.db, 'running', [])
    const result = await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(h.db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).recoveryAdministration,
      scope: { all: true },
    })
    expect(result.scanned).toBe(1)
  })
})
