// RFC-359 W12: run these user-visible atom predicates against both existing
// participants before extracting their duplicated per-target implementation.
import {
  type TaskFixtureSpec,
  nodeRunFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition'
import { afterEach, expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { TERMINAL_TASK_STATUSES } from '@agent-workflow/shared'
import { and, eq } from 'drizzle-orm'
import { PgSelectBase } from 'drizzle-orm/pg-core'
import { SQLiteSelectBase } from 'drizzle-orm/sqlite-core'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskSourceTerminationEffectInput } from '@/modules/task-execution/application/applySourceTerminationEffect'
import { mintSourceTerminationEffectCapability } from '@/modules/task-execution/application/sourceTerminationCapability'
import {
  createOwnershipToken,
  createWorkerIdentity,
} from '@/modules/task-execution/domain/ownership'
import { createTaskSourceTerminationParticipant } from '@/modules/task-execution/infrastructure/sourceTerminationParticipant'
import { applySourceTerminationTarget } from '@/modules/task-execution/infrastructure/sourceTerminationTarget'
import {
  DrizzleTaskRuntimeLifecyclePersistence,
  writeTaskRuntimeLifecycleInTx,
} from '@/modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence'
import { attachAfterCommitEventPump } from '@/platform/events/committed/runtime'
import {
  neverPruneTerminalWorkspaces,
  type TerminalWorkspacePrunePolicy,
} from '@/modules/task-execution/infrastructure/terminalWorkspacePrune'
import { __hasTaskReviewMutationQueueForTesting } from '@/modules/task-execution/infrastructure/reviewMutationQueue'
import { ConflictError } from '@/platform/errors/domainErrors'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { testTaskExecutionModule as taskExecutionModule } from './helpers/taskExecutionModule'
import { prunePolicyOf } from './helpers/terminalWorkspacePrune'

const scopedSpies = useScopedSpy()

// RFC-537: a test's pump rides on the database it publishes on; every attached pump is released after the test.
const pumpReleases: Array<() => void> = []
function attachTestPump(db: object, pump: Parameters<typeof attachAfterCommitEventPump>[1]): void {
  pumpReleases.push(attachAfterCommitEventPump(db, pump))
}
function releaseTestPumps(): void {
  for (const release of pumpReleases.splice(0)) release()
}

const BINDING = 'gitlab:rfc359/atom!7'
const SNAPSHOT = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
const restores: Array<() => void> = []
// pg-core's internal prepare step, hooked by the fence-only CAS conflict case below.
interface PgSelectQuery {
  toSQL(): { sql: string; params: unknown[] }
}
interface PgPreparedSelect {
  execute(...args: unknown[]): Promise<unknown>
}
interface PgSelectPrototype {
  _prepare(this: PgSelectQuery, name?: string): PgPreparedSelect
}

function isSourceTerminationSnapshot(statement: string): boolean {
  // The launch revision is a companion-table subquery. Match the outer tasks
  // source after it, retaining both table and projected-column checks.
  const outer = /\bfrom\s+(?:"([^"]+)"\s*\.\s*)?"tasks"\s+where/i.exec(statement)
  return (
    /^\s*select\b/i.test(statement) &&
    outer !== null &&
    (outer[1] === undefined || outer[1] === 'agent_workflow') &&
    /\(select\s+(?:"task_launch_contexts"\.)?"source_termination_launch_rev"\s+from\s+(?:"agent_workflow"\.)?"task_launch_contexts"/i.test(
      statement.slice(0, outer.index),
    )
  )
}

function expectSourceTerminationStatementOrder(statements: readonly { readonly sql: string }[]) {
  const firstUpdatedColumn = (sql: string) => {
    const match = /^\s*update\s+(?:"([^"]+)"\s*\.\s*)?"([^"]+)"\s+set\s+"([^"]+)"\s*=/i.exec(sql)
    return match !== null &&
      (match[1] === undefined || match[1] === 'agent_workflow') &&
      match[2] === 'tasks'
      ? match[3]
      : undefined
  }
  const snapshotIndex = statements.findIndex((statement) =>
    isSourceTerminationSnapshot(statement.sql),
  )
  const winnerIndex = statements.findIndex(
    (statement) => firstUpdatedColumn(statement.sql) === 'status',
  )
  const fenceIndex = statements.findIndex(
    (statement) => firstUpdatedColumn(statement.sql) === 'source_termination_fence',
  )
  expect(snapshotIndex).toBeGreaterThanOrEqual(0)
  expect(winnerIndex).toBeGreaterThan(snapshotIndex)
  expect(fenceIndex).toBeGreaterThan(winnerIndex)
}

// These prefixes come from the real schema projection and SQL dialect:
// SQLite emits "tasks"; PostgreSQL emits "agent_workflow"."tasks" and $N binds.
for (const { provider, table, bind } of [
  { provider: 'sqlite', table: '"tasks"', bind: '?' },
  { provider: 'postgresql', table: '"agent_workflow"."tasks"', bind: '$1' },
]) {
  const snapshot = {
    sql: `select "status", (select "task_launch_contexts"."source_termination_launch_rev" from ${provider === 'postgresql' ? '"agent_workflow".' : ''}"task_launch_contexts" where "task_launch_contexts"."task_id" = ${table}."id") from ${table} where ${table}."id" = ${bind}`,
  }
  const winner = {
    sql: `update ${table} set "status" = ${bind}, "lifecycle_event_revision" = 2 returning "lifecycle_event_revision"`,
  }
  const fence = {
    sql: `update ${table} set "source_termination_fence" = ${bind}, "source_termination_effect_rev" = 5 returning "id"`,
  }
  test(`SQL order scanner accepts the ${provider} snapshot, winner and fence sequence`, () => {
    expectSourceTerminationStatementOrder([snapshot, winner, fence])
  })
  for (const [name, statements] of [
    [
      'snapshot table',
      [
        { sql: snapshot.sql.replace(`from ${table} where`, 'from "node_runs" where') },
        winner,
        fence,
      ],
    ],
    ['winner table', [snapshot, { sql: winner.sql.replace(table, '"node_runs"') }, fence]],
    ['fence table', [snapshot, winner, { sql: fence.sql.replace(table, '"node_runs"') }]],
    [
      'snapshot column',
      [
        {
          sql: snapshot.sql.replace(
            '"source_termination_launch_rev"',
            '"other_source_termination_launch_rev"',
          ),
        },
        winner,
        fence,
      ],
    ],
    ['winner column', [snapshot, { sql: winner.sql.replace('"status"', '"other_status"') }, fence]],
    [
      'fence column',
      [
        snapshot,
        winner,
        {
          sql: fence.sql.replace('"source_termination_fence"', '"source_termination_effect_rev"'),
        },
      ],
    ],
    ['schema', [snapshot, { sql: winner.sql.replace(table, '"other_schema"."tasks"') }, fence]],
    ['winner before snapshot', [winner, snapshot, fence]],
    ['fence before winner', [snapshot, fence, winner]],
  ] as const) {
    test(`SQL order scanner rejects ${provider} ${name} mismatch`, () => {
      expect(() => expectSourceTerminationStatementOrder(statements)).toThrow()
    })
  }
}

// RFC-534: the source termination target takes the session's prune policy; the live wrapper reads the one a case set
// (where it used to register a process-level policy).
let prune: TerminalWorkspacePrunePolicy = neverPruneTerminalWorkspaces
const livePrune: TerminalWorkspacePrunePolicy = prunePolicyOf((row, to) => prune.decide(row, to))
function usePrunePolicy(policy: TerminalWorkspacePrunePolicy): void {
  prune = policy
}

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
  releaseTestPumps()
  usePrunePolicy(neverPruneTerminalWorkspaces)
  taskExecutionModule.resetForTesting()
})

function effect(kind: TaskSourceTerminationEffectInput['kind'] = 'fence-closed') {
  return {
    effectId: 'effect-atom',
    deliveryId: 'delivery-atom',
    binding: BINDING,
    streamRevision: 5,
    kind,
  }
}

async function apply(harness: ProviderHarness, input = effect()) {
  // RFC-359 AC-1（第 14 刀）：两条泳道同一个工厂。
  const participant = createTaskSourceTerminationParticipant({
    db: harness.db,
    runtimeRegistry: taskExecutionModule.runtimeRegistry,
    terminalWorkspacePrune: livePrune,
  })
  return await participant.apply(mintSourceTerminationEffectCapability(input), input)
}

async function seed(db: PersistenceDb, overrides: Partial<TaskFixtureSpec> = {}) {
  const taskId = `atom-${ulid()}`
  const nodeRunId = `run-${taskId}`
  const intentId = `intent-${taskId}`
  const slotPath = JSON.stringify([
    { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 },
  ])
  const { taskExecutionIntents, taskExecutionOwners } = tablesOf(db)
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: 'workflow-atom',
    workflowSnapshot: SNAPSHOT,
    workflowVersion: 1,
    repoPath: '/tmp/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: 50,
    runningSince: 100,
    runningMs: 23,
    spaceKind: 'local',
    sourceTerminationBinding: BINDING,
    sourceTerminationLaunchRev: 1,
    executionLineageId: taskId,
    lineageSlotPathJson: slotPath,
    ...overrides,
  })
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId: 'node-open',
    status: 'running',
    retryIndex: 0,
    iteration: 0,
    startedAt: 100,
    continuationSlotKey: `${taskId}:node-open`,
    operationGeneration: 0,
  })
  await insertOne(db, taskExecutionIntents, {
    id: intentId,
    taskId,
    kind: 'launch',
    state: 'pending',
    source: 'rest',
    requestHash: intentId,
    payloadJson: '{}',
    executionLineageId: taskId,
    continuationSlotKey: `${taskId}:root`,
    slotPathJson: slotPath,
    operationGeneration: 0,
    expectedTaskRevision: 1,
    createdAt: 50,
    updatedAt: 50,
  })
  const identity = createWorkerIdentity({
    ownerId: `owner-${taskId}`,
    daemonGeneration: taskExecutionModule.daemonGeneration,
  })
  const token = createOwnershipToken({
    taskId,
    identity,
    epoch: 1,
    leaseUntil: Date.now() + 60_000,
    ownerRevision: 1,
  })
  await insertOne(db, taskExecutionOwners, {
    taskId,
    ownerId: identity.ownerId,
    daemonGeneration: identity.daemonGeneration,
    epoch: 1,
    state: 'claimed',
    leaseUntil: token.leaseUntil,
    revision: 1,
    lastHeartbeatAt: 50,
    updatedAt: 50,
  })
  return { taskId, nodeRunId, intentId, token }
}

async function rows(db: PersistenceDb, taskId: string) {
  const { taskExecutionIntents, taskExecutionOwners, committedEvents } = tablesOf(db)
  return {
    task: (await readTaskFixtures(db, { id: taskId }))[0]!,
    runs: await readNodeRunFixtures(db, { taskId }),
    intents: await db
      .select()
      .from(taskExecutionIntents)
      .where(eq(taskExecutionIntents.taskId, taskId)),
    owner: (
      await db.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
    )[0]!,
    events: await db.select().from(committedEvents).where(eq(committedEvents.aggregateId, taskId)),
  }
}

describeEachProvider('RFC-359 W12 source termination atom', (harness) => {
  test('existing lifecycle guard still runs before the CAS and keeps default event metadata', async () => {
    const { taskId } = await seed(harness.db, { errorSummary: 'previous summary' })
    const { taskExecutionOwners } = tablesOf(harness.db)
    await harness.db.delete(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
    const lifecycle = new DrizzleTaskRuntimeLifecyclePersistence(
      harness.db,
      createFileWorkspacePresenceQueries(),
      livePrune,
    )
    let observedStatus: string | undefined
    expect(
      await lifecycle.trySetWithGuard(
        {
          taskId,
          to: 'failed',
          allowedFrom: ['running'],
          extra: { finishedAt: 1_000 },
          now: 1_000,
          reason: 'atom-baseline',
        },
        async (tx) => {
          observedStatus = (
            await readTaskFixtures(tx, { id: taskId }).then((rows) =>
              rows.map((row) => ({ status: row.status })),
            )
          )[0]?.status
          await patchNodeRunFixture(tx, { taskId }, { errorMessage: 'guard-companion' })
        },
      ),
    ).toBe(true)
    const actual = await rows(harness.db, taskId)
    expect(observedStatus).toBe('running')
    expect(actual.task).toMatchObject({
      status: 'failed',
      runningMs: 923,
      runningSince: null,
      errorSummary: 'previous summary',
      finishedAt: 1_000,
      lifecycleEventRevision: 2,
    })
    expect(actual.runs[0]?.errorMessage).toBe('guard-companion')
    expect(actual.events).toHaveLength(1)
    expect(actual.events[0]?.operationRef).toBe(`task-lifecycle:${taskId}:2`)
    expect(JSON.parse(actual.events[0]!.payloadJson).payload).toEqual({
      taskId,
      lifecycleRevision: 2,
      previousStatus: 'running',
      status: 'failed',
      updatedAt: new Date(1_000).toISOString(),
      errorSummary: 'previous summary',
      nodeChanges: [],
      workspacePruneClaim: null,
      sourceTerminationEffectRef: null,
      continuationHandoff: false,
    })
  })

  test('existing lifecycle CAS conflict rolls back its already-awaited guard writes', async () => {
    const { taskId } = await seed(harness.db)
    const { taskExecutionOwners } = tablesOf(harness.db)
    await harness.db.delete(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
    const before = await rows(harness.db, taskId)
    const lifecycle = new DrizzleTaskRuntimeLifecyclePersistence(
      harness.db,
      createFileWorkspacePresenceQueries(),
      livePrune,
    )
    expect(
      await lifecycle.trySetWithGuard(
        { taskId, to: 'failed', allowedFrom: ['running'], now: 1_000, reason: 'atom-baseline' },
        async (tx) => {
          await patchTaskFixture(tx, { id: taskId }, { status: 'done' })
          await patchNodeRunFixture(tx, { taskId }, { errorMessage: 'must-rollback' })
        },
      ),
    ).toBe(false)
    expect(await rows(harness.db, taskId)).toEqual(before)
  })

  test('terminal CAS carries node changes, source identity, running time and exact owner release together', async () => {
    const seeded = await seed(harness.db)
    const clock = scopedSpies.spy(Date, 'now').mockReturnValue(Date.now())
    restores.push(() => clock.mockRestore())
    const receipts = await apply(harness)
    const actual = await rows(harness.db, seeded.taskId)
    expect(receipts[0]).toMatchObject({
      priorStatus: 'running',
      cancelOutcome: 'canceled',
      releaseOutcome: 'unreaped',
      errorCode: 'task-execution-recovery-required',
    })
    expect(actual.task).toMatchObject({
      status: 'canceled',
      runningSince: null,
      sourceTerminationFence: 'closed',
      sourceTerminationEffectRev: 5,
      lifecycleEventRevision: 2,
    })
    expect(actual.task.runningMs).toBe(23 + actual.task.finishedAt! - 100)
    expect(actual.runs[0]).toMatchObject({
      status: 'canceled',
      finishedAt: actual.task.finishedAt,
      errorMessage: 'webhook-mr-closed',
    })
    expect(actual.intents[0]).toMatchObject({
      state: 'canceled',
      completedAt: actual.task.finishedAt,
      failureCode: 'webhook-mr-closed',
    })
    expect(actual.owner).toMatchObject({
      state: 'revoked',
      revision: 2,
      recoveryCode: 'terminal-control-source',
      updatedAt: actual.task.finishedAt,
    })
    expect(actual.events).toHaveLength(1)
    expect(actual.events[0]).toMatchObject({
      id: `task-lifecycle:${seeded.taskId}:2`,
      operationRef: `source-termination:delivery-atom:5:${seeded.taskId}`,
    })
    expect(JSON.parse(actual.events[0]!.payloadJson).payload).toEqual({
      taskId: seeded.taskId,
      lifecycleRevision: 2,
      previousStatus: 'running',
      status: 'canceled',
      updatedAt: new Date(actual.task.finishedAt!).toISOString(),
      errorSummary: actual.task.errorSummary,
      nodeChanges: [
        {
          nodeRunId: seeded.nodeRunId,
          nodeId: 'node-open',
          status: 'canceled',
          cause: 'webhook-mr-closed',
        },
      ],
      workspacePruneClaim: null,
      sourceTerminationEffectRef: 'source-termination:delivery-atom:5',
      continuationHandoff: false,
    })
  })

  for (const status of TERMINAL_TASK_STATUSES) {
    test(`existing ${status} outcome is retained while remaining nodes, intents and owner are stopped`, async () => {
      const { taskId } = await seed(harness.db, {
        status,
        finishedAt: 777,
        runningSince: null,
        errorSummary: 'original summary',
        errorMessage: 'original detail',
      })
      const before = await rows(harness.db, taskId)
      let pruneCalls = 0
      usePrunePolicy(
        prunePolicyOf(async () => {
          pruneCalls += 1
          return { prune: false }
        }),
      )
      const receipts = await apply(harness)
      const actual = await rows(harness.db, taskId)
      expect(receipts[0]).toMatchObject({
        priorStatus: status,
        cancelOutcome: 'already-terminal',
        releaseOutcome: 'unreaped',
      })
      expect(actual.task).toEqual({
        ...before.task,
        sourceTerminationFence: 'closed',
        sourceTerminationEffectRev: 5,
      })
      expect(actual.runs[0]).toMatchObject({
        status: 'canceled',
        errorMessage: 'webhook-mr-closed',
      })
      expect(actual.intents[0]).toMatchObject({
        state: 'canceled',
        failureCode: 'webhook-mr-closed',
      })
      expect(actual.owner).toMatchObject({
        state: 'revoked',
        revision: 2,
        recoveryCode: 'terminal-control-source-terminal',
      })
      expect(actual.events).toHaveLength(1)
      expect(actual.events[0]?.eventType).toBe('task.node-statuses-transitioned.v1')
      expect(pruneCalls).toBe(0)
    })
  }

  test('an in-transaction terminal winner makes the source CAS miss without inventing a canceled lifecycle event', async () => {
    const { taskId, nodeRunId } = await seed(harness.db)
    let winner: Awaited<ReturnType<typeof writeTaskRuntimeLifecycleInTx>> | undefined
    usePrunePolicy(
      prunePolicyOf(async () => {
        // The named writer commits the winner into the same actual transaction.
        // This targets the CAS-miss branch on both engines; external PostgreSQL
        // serialization/retry remains the separate W8 concurrency predicate.
        winner = await harness.session.transaction(
          async (tx) =>
            await writeTaskRuntimeLifecycleInTx(tx, {
              taskId,
              from: 'running',
              to: 'done',
              now: 777,
              expectedLifecycleRevision: 1,
              workspacePruneDecision: { prune: false },
              previousErrorSummary: null,
              extra: {
                finishedAt: 777,
                errorSummary: 'winner summary',
                errorMessage: 'winner detail',
              },
            }),
        )
        return { prune: false }
      }),
    )
    const receipts = await apply(harness)
    const actual = await rows(harness.db, taskId)
    expect(winner?.lifecycleEventRevision).toBe(2)
    expect(receipts).toEqual([
      {
        taskId,
        priorStatus: 'done',
        fenceOutcome: 'fenced-closed',
        cancelOutcome: 'already-terminal',
        releaseOutcome: 'unreaped',
        errorCode: 'task-execution-recovery-required',
      },
    ])
    expect(actual.task).toMatchObject({
      status: 'done',
      lifecycleEventRevision: 2,
      finishedAt: 777,
      errorSummary: 'winner summary',
      errorMessage: 'winner detail',
      runningSince: null,
      runningMs: 700,
      sourceTerminationFence: 'closed',
      sourceTerminationEffectRev: 5,
    })
    expect(actual.runs[0]).toMatchObject({ status: 'canceled', errorMessage: 'webhook-mr-closed' })
    expect(actual.intents[0]).toMatchObject({ state: 'canceled', failureCode: 'webhook-mr-closed' })
    expect(actual.owner).toMatchObject({
      state: 'revoked',
      revision: 2,
      recoveryCode: 'terminal-control-source-race-winner',
    })
    const lifecycleEvents = actual.events.filter(
      (event) => event.eventType === 'task.lifecycle-transitioned.v1',
    )
    expect(lifecycleEvents).toHaveLength(1)
    expect(lifecycleEvents[0]?.operationRef).toBe(`task-lifecycle:${taskId}:2`)
    expect(JSON.parse(lifecycleEvents[0]!.payloadJson).payload).toMatchObject({
      previousStatus: 'running',
      status: 'done',
      errorSummary: 'winner summary',
      sourceTerminationEffectRef: null,
      nodeChanges: [],
    })
    const nodeEvents = actual.events.filter(
      (event) => event.eventType === 'task.node-statuses-transitioned.v1',
    )
    expect(actual.events).toHaveLength(2)
    expect(nodeEvents).toHaveLength(1)
    expect(nodeEvents[0]?.operationRef).toBe(`source-termination:delivery-atom:5:${taskId}`)
    expect(JSON.parse(nodeEvents[0]!.payloadJson).payload).toMatchObject({
      taskId,
      reason: 'source-termination',
      nodeChanges: [
        { nodeRunId, nodeId: 'node-open', status: 'canceled', cause: 'webhook-mr-closed' },
      ],
    })
  })

  test('an in-transaction fence-only CAS conflict rolls back the competing lifecycle write and its event', async () => {
    const { taskId } = await seed(harness.db, {
      sourceTerminationFence: 'closed',
      sourceTerminationEffectRev: 3,
    })
    const before = await rows(harness.db, taskId)
    const recording = harness.recordStatements()
    restores.push(() => recording.stop())
    let winner: Awaited<ReturnType<typeof writeTaskRuntimeLifecycleInTx>> | undefined
    let capturedSnapshots = 0
    const operation = harness.session.transaction(async (tx) => {
      // Each provider runs its own native Drizzle SELECT builder (RFC-395 I-b), so both
      // prototypes are wrapped; only the active provider's one fires. Hold only this
      // task's completed source snapshot while the named writer and its event
      // run on the same transaction; return the captured rows unchanged.
      // Calling two async functions in order does not order their SQL: SQLite
      // .all() executes eagerly, whereas awaiting a builder starts it later.
      // This is an intra-transaction CAS predicate, not inter-connection
      // PostgreSQL serialization or a replacement for either database write.
      const afterSnapshot = async (query: { sql: string; params: unknown[] }) => {
        if (query.params[0] === taskId && isSourceTerminationSnapshot(query.sql)) {
          capturedSnapshots += 1
          winner = await writeTaskRuntimeLifecycleInTx(tx, {
            taskId,
            from: 'running',
            to: 'done',
            now: 777,
            expectedLifecycleRevision: 1,
            workspacePruneDecision: { prune: false },
            previousErrorSummary: null,
            extra: { finishedAt: 777, errorSummary: 'must roll back' },
          })
        }
      }
      const sqliteExecute = SQLiteSelectBase.prototype.execute
      const sqliteSnapshot = scopedSpies
        .spy(SQLiteSelectBase.prototype, 'execute')
        .mockImplementation(async function (this: typeof SQLiteSelectBase.prototype) {
          const query = this.toSQL()
          const result = await sqliteExecute.call(this)
          await afterSnapshot(query)
          return result
        })
      // pg-core declares `execute` as an instance field, so the hook sits on the prototype's
      // internal `_prepare` (stripped from drizzle's typings) and wraps the prepared query that
      // `execute` runs.
      const postgresqlPrototype = PgSelectBase.prototype as unknown as PgSelectPrototype
      const postgresqlPrepare = postgresqlPrototype._prepare
      const postgresqlSnapshot = scopedSpies
        .spy(postgresqlPrototype, '_prepare')
        .mockImplementation(function (this: PgSelectQuery, name?: string) {
          const query = this.toSQL()
          const prepared = postgresqlPrepare.call(this, name)
          const execute = prepared.execute.bind(prepared)
          prepared.execute = async (...args: unknown[]) => {
            const result = await execute(...args)
            await afterSnapshot(query)
            return result
          }
          return prepared
        })
      try {
        return await applySourceTerminationTarget(
          harness.db,
          taskExecutionModule.runtimeRegistry,
          taskId,
          effect('clear-closed'),
          livePrune,
        )
      } finally {
        sqliteSnapshot.mockRestore()
        postgresqlSnapshot.mockRestore()
      }
    })
    await expect(operation).rejects.toMatchObject({ code: 'concurrent-task-transition' })
    expect(capturedSnapshots).toBe(1)
    expect(winner?.lifecycleEventRevision).toBe(2)
    expect(winner?.eventRef?.eventId).toBe(`task-lifecycle:${taskId}:2`)
    expectSourceTerminationStatementOrder(recording.statements)
    expect(await rows(harness.db, taskId)).toEqual(before)
  })

  test('clear-closed first application and replay have no stop obligation or companion writes', async () => {
    // RFC-303 design §7.3: reopen changes only the closed fence, not task,
    // node, workspace or runtime state. A remote owner need not be stopped.
    const { taskId } = await seed(harness.db, {
      sourceTerminationFence: 'closed',
      sourceTerminationEffectRev: 3,
    })
    const before = await rows(harness.db, taskId)
    const first = await apply(harness, effect('clear-closed'))
    const replay = await apply(harness, effect('clear-closed'))
    expect(first[0]).toEqual({
      taskId,
      priorStatus: 'running',
      fenceOutcome: 'cleared-closed',
      cancelOutcome: 'not-applicable',
      releaseOutcome: 'not-required',
      errorCode: null,
    })
    expect(replay[0]).toEqual({ ...first[0]!, fenceOutcome: 'unchanged' })
    expect(await rows(harness.db, taskId)).toEqual({
      ...before,
      task: { ...before.task, sourceTerminationFence: null, sourceTerminationEffectRev: 5 },
    })
  })

  test('replay cancels newly discovered open nodes without repeating task, owner or intent transitions', async () => {
    const { taskId } = await seed(harness.db)
    await apply(harness)
    const first = await rows(harness.db, taskId)
    const lateRunId = `late-${taskId}`
    await nodeRunFixture(harness.db, {
      id: lateRunId,
      taskId,
      nodeId: 'late',
      status: 'pending',
      retryIndex: 0,
      iteration: 0,
      continuationSlotKey: `${taskId}:late`,
      operationGeneration: 0,
    })
    const receipts = await apply(harness)
    const replay = await rows(harness.db, taskId)
    expect(receipts[0]).toMatchObject({
      priorStatus: 'canceled',
      fenceOutcome: 'unchanged',
      cancelOutcome: 'already-terminal',
      releaseOutcome: 'no-active-owner',
    })
    expect(replay.task).toEqual(first.task)
    expect(replay.owner).toEqual(first.owner)
    expect(replay.intents).toEqual(first.intents)
    expect(replay.runs.find((run) => run.id === lateRunId)).toMatchObject({
      status: 'canceled',
      errorMessage: 'webhook-mr-closed',
    })
    expect(replay.events).toHaveLength(2)
    const nodeEvent = replay.events.find(
      (event) => event.eventType === 'task.node-statuses-transitioned.v1',
    )!
    expect(nodeEvent.operationRef).toBe(
      `source-termination-reconcile:delivery-atom:5:${taskId}:${lateRunId}`,
    )
    expect(JSON.parse(nodeEvent.payloadJson).payload).toMatchObject({
      taskId,
      reason: 'source-termination',
      nodeChanges: [
        { nodeRunId: lateRunId, nodeId: 'late', status: 'canceled', cause: 'webhook-mr-closed' },
      ],
    })
    await apply(harness)
    expect((await rows(harness.db, taskId)).events).toHaveLength(2)
  })

  for (const conflict of [false, true]) {
    test(`companion ${conflict ? 'conflict' : 'error'} rolls back task, nodes, owner, intents and event before publication`, async () => {
      const { taskId } = await seed(harness.db)
      const before = await rows(harness.db, taskId)
      const failure = conflict
        ? new ConflictError('atom-test-conflict', 'owner lookup failed')
        : new Error('owner lookup failed')
      const lookup = scopedSpies
        .spy(taskExecutionModule.runtimeRegistry, 'tokenForOwner')
        .mockImplementation(() => {
          throw failure
        })
      restores.push(() => lookup.mockRestore())
      const published: string[] = []
      attachTestPump(harness.db, {
        publishNow: async (refs) => {
          published.push(...refs.map((ref) => ref.eventId))
        },
        nudge: () => {},
      })
      await expect(apply(harness)).rejects.toBe(failure)
      expect(await rows(harness.db, taskId)).toEqual(before)
      expect(published).toEqual([])
    })
  }

  test('commit precedes projection and driver stop; settlement waits outside the review lock', async () => {
    const seeded = await seed(harness.db)
    const registry = taskExecutionModule.runtimeRegistry
    const gate = taskExecutionModule.claimGate
    const permit = gate.enter()
    gate.bind(permit, seeded.token)
    const controller = new AbortController()
    expect(
      registry.tryAttach({ token: seeded.token, intentId: seeded.intentId, permit, controller }),
    ).toBe('attached')
    gate.leave(permit)
    const recorder = harness.recordStatements()
    restores.push(() => recorder.stop())
    const order: string[] = []
    const heldAt: boolean[] = []
    let publishedRows: Awaited<ReturnType<typeof rows>> | undefined
    let committedAtPublish = false
    attachTestPump(harness.db, {
      async publishNow() {
        order.push('publish')
        heldAt.push(__hasTaskReviewMutationQueueForTesting(seeded.taskId))
        committedAtPublish = recorder.statements.some((statement) =>
          /^COMMIT\b/i.test(statement.sql),
        )
        publishedRows = await rows(harness.db, seeded.taskId)
      },
      nudge: () => {},
    })
    controller.signal.addEventListener('abort', () => {
      order.push('stop')
      heldAt.push(__hasTaskReviewMutationQueueForTesting(seeded.taskId))
    })
    let waiting = () => {}
    const waited = new Promise<void>((resolve) => {
      waiting = resolve
    })
    const originalAwait = registry.awaitStopped.bind(registry)
    const stopWait = scopedSpies
      .spy(registry, 'awaitStopped')
      .mockImplementation(async (ticket) => {
        order.push('wait')
        heldAt.push(__hasTaskReviewMutationQueueForTesting(seeded.taskId))
        waiting()
        return await originalAwait(ticket)
      })
    restores.push(() => stopWait.mockRestore())
    let returned = false
    const pending = apply(harness).then((receipts) => {
      returned = true
      return receipts
    })
    await waited
    expect(returned).toBe(false)
    expect(committedAtPublish).toBe(true)
    expect(publishedRows?.task.status).toBe('canceled')
    expect(publishedRows?.owner.state).toBe('revoked')
    expect(publishedRows?.intents[0]?.state).toBe('canceled')
    expect(publishedRows?.events).toHaveLength(1)
    expect(order).toEqual(['publish', 'stop', 'wait'])
    // RFC-359 AC-1（第 14 刀）：**两侧同一档**。合并之前这里写的是
    // `const publishInsideLock = harness.capabilities.isolation === 'exclusive'`
    // ——SQLite 在评审锁内发布 + 取停机票据，PostgreSQL 三样全在锁外。合并取强的那一半：
    // `requestStop` 只是取一张票据（非阻塞），放在锁内让「状态写入」与「停机请求」相对任务
    // 评审 FIFO 是原子的；真正会久等的 `awaitStopped` 两侧本来就在锁外。
    expect(heldAt).toEqual([true, true, false])
    registry.release({ token: seeded.token, controller })
    registry.settle(seeded.token)
    expect((await pending)[0]).toMatchObject({ releaseOutcome: 'released', errorCode: null })
  })

  test('post-commit stop rejection propagates while durable cancellation remains committed', async () => {
    const seeded = await seed(harness.db)
    const registry = taskExecutionModule.runtimeRegistry
    const lookup = scopedSpies.spy(registry, 'tokenForOwner').mockReturnValue(seeded.token)
    const failure = new Error('driver stop failed')
    const stopping = scopedSpies.spy(registry, 'requestStop').mockImplementation(() => {
      throw failure
    })
    restores.push(
      () => lookup.mockRestore(),
      () => stopping.mockRestore(),
    )
    await expect(apply(harness)).rejects.toBe(failure)
    const actual = await rows(harness.db, seeded.taskId)
    expect(actual.task.status).toBe('canceled')
    expect(actual.owner.state).toBe('revoked')
    expect(actual.intents[0]?.state).toBe('canceled')
    const { committedEvents } = tablesOf(harness.db)
    const events = await harness.db
      .select()
      .from(committedEvents)
      .where(
        and(
          eq(committedEvents.aggregateId, seeded.taskId),
          eq(committedEvents.eventType, 'task.lifecycle-transitioned.v1'),
        ),
      )
    expect(events).toHaveLength(1)
  })
})
