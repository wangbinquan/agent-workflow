// RFC-585: the seeded handle is a literal (no Source Control scope); the helper binds the native discard on top of
// Task Execution's cleanup binding, whose receipt selection this test is about.
import { nativeIsolationCleanup } from './helpers/nativeIsolationCleanup'
import { engineIsoHandle, wsRef } from './helpers/workspaceRefs'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-370 hosted acceptance (2026-10-18) — the isolation cleanup receipt stays
// with the SQLite daemon's contexts.
//
// WHY THIS FILE EXISTS (regression intent): making the public ambient lookup
// provider-neutral (bb48c1f8b) also handed `discardNodeIso` the PostgreSQL
// daemon's contexts. Its cleanup receipt then took the canonical `workspace:`
// fence before the hosted discard waited for the task's write window — the
// reverse order of every merge-back — and the CrewStation M2 control run
// deadlocked: a merge-back held the window waiting for the fence while the
// discard held the fence waiting for the window. Until the discard owns its
// write window the receipt is recorded for SQLite daemon contexts only.
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createProviderTaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { createTaskExecutionContext as createSqliteDaemonContext } from '@/modules/task-execution/composition/sqliteTaskExecutionContext'
import {
  createTaskExecutionContext as createProviderContext,
  runWithTaskExecutionContext,
} from '@/modules/task-execution/application/taskExecutionContext'
import {
  canonicalJson,
  type CanonicalContinuationRequest,
  type LineageSlot,
} from '@/modules/task-execution/domain/executionIntent'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import type { IsoHandle } from '@/modules/task-execution/application/ports/isolationHandle'
import { describeEachProvider } from './helpers/eachProvider'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'

const ROOT = mkdtempSync(join(tmpdir(), 'aw-rfc370-iso-cleanup-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

const rootPath = (taskId: string): readonly LineageSlot[] => [
  { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 },
]

function launch(taskId: string): CanonicalContinuationRequest {
  return {
    taskId,
    kind: 'launch',
    source: 'rest',
    actorUserId: 'actor-1',
    expectedTaskRevision: 1,
    scope: {
      executionLineageId: taskId,
      continuationSlotKey: `${taskId}:root`,
      slotPath: rootPath(taskId),
      operationGeneration: 0,
    },
    payload: { v: 1 },
  }
}

async function seedClaimedTask(db: PersistenceDb) {
  const taskId = `t370iso_${ulid()}`
  const snapshot = '{"$schema_version":6,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc370-iso-cleanup',
    description: '',
    definition: snapshot,
    version: 1,
    schemaVersion: 6,
  })
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: `wf_${taskId}`,
    workflowSnapshot: snapshot,
    workflowVersion: 1,
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now() - 1_000,
    executionLineageId: taskId,
    lineageSlotPathJson: canonicalJson(rootPath(taskId)),
  })
  const runId = ulid()
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId: 'writer',
    status: 'failed',
    retryIndex: 0,
    iteration: 0,
  })
  const persistence = createTaskExecutionPersistence(db, {
    workspacePresence: createFileWorkspacePresenceQueries(),
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const module = createProviderTaskExecutionModule({
    daemonGeneration: `gen-${ulid()}`,
    persistence,
  })
  const intentId = `intent_${ulid()}`
  await persistence.intents.submit({ request: launch(taskId), intentId })
  const claimed = await module.claimPersisted({ intentId })
  module.claimGate.leave(claimed.permit)
  const containerPath = join(ROOT, taskId, runId)
  mkdirSync(containerPath, { recursive: true })
  return {
    taskId,
    intentId,
    token: claimed.token,
    persistence,
    handle: {
      taskId,
      nodeRunId: runId,
      dbNodeRunId: runId,
      containerPath: wsRef(containerPath),
      repos: [],
      passthrough: false,
    } satisfies IsoHandle,
  }
}

async function cleanupEffects(db: PersistenceDb, taskId: string) {
  const { taskExecutionEffects } = tablesOf(db)
  return await db
    .select({ state: taskExecutionEffects.state })
    .from(taskExecutionEffects)
    .where(
      and(
        eq(taskExecutionEffects.taskId, taskId),
        eq(taskExecutionEffects.kind, 'workspace-cleanup'),
      ),
    )
}

describeEachProvider(
  'RFC-370 the isolation cleanup receipt follows the daemon context',
  (harness) => {
    test('a PostgreSQL daemon context discards without taking the cleanup fence', async () => {
      const seeded = await seedClaimedTask(harness.db)
      const context = createProviderContext({
        intentId: seeded.intentId,
        token: seeded.token,
        persistence: seeded.persistence,
      })
      await runWithTaskExecutionContext(context, () =>
        discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(seeded.handle)),
      )
      expect(await cleanupEffects(harness.db, seeded.taskId)).toEqual([])
    })

    test('the SQLite daemon context still records the cleanup receipt', async () => {
      const seeded = await seedClaimedTask(harness.db)
      const context = createSqliteDaemonContext({
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
        collaborationReads: o2Ports(harness.db).collaborationReads,
        activeUsers: o2Ports(harness.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(harness.db).recoveryEvents,
        intentId: seeded.intentId,
        token: seeded.token,
        db: harness.db,
      })
      await runWithTaskExecutionContext(context, () =>
        discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(seeded.handle)),
      )
      expect(await cleanupEffects(harness.db, seeded.taskId)).toEqual([{ state: 'succeeded' }])
    })
  },
)

// RFC-402 keeps the no-context path lazy: even request construction was conditional before extraction.
test('cleanup selects participation before evaluating the effect request', async () => {
  const order: string[] = []
  const handle: IsoHandle = {
    taskId: 'no-context',
    nodeRunId: 'physical-key',
    dbNodeRunId: 'run',
    containerPath: wsRef('unused'),
    passthrough: false,
    repos: [],
  }
  Object.defineProperty(handle, 'dbNodeRunId', {
    get() {
      throw new Error('a cleanup without a context must not build an effect request')
    },
  })
  await discardNodeIso(
    {
      cleanupEffectFactory(taskId) {
        expect(taskId).toBe(handle.taskId)
        order.push('select')
        return undefined
      },
      async discardIsolatedWorkspace(actual) {
        expect(actual).toBe(handle)
        order.push('discard')
      },
    },
    handle,
  )
  expect(order).toEqual(['select', 'discard'])
})
