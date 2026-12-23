import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { createEpoch2PostgresqlMetadata } from './helpers/epoch2PostgresqlMetadata'
import { o2Ports } from './helpers/o2Closure'
// RFC-349 T5/C2 — the task-execution provider adapters share one Promise
// ownership contract.  This oracle locks the SQLite behavior and proves the
// PostgreSQL implementation fences the same exact owner tuple and lease epoch.

import { taskFixture, taskRepoFixture } from './helpers/model'
import { withNativeTransactions } from './helpers/nativeTransactions'
import { describe, expect, test } from 'bun:test'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import {
  createOwnershipToken,
  createWorkerIdentity,
} from '@/modules/task-execution/domain/ownership'
import { DrizzleTaskOwnershipPersistence } from '@/modules/task-execution/infrastructure/taskOwnershipPersistence'
import { withSerializableTaskExecution } from '@/modules/task-execution/infrastructure/taskLifecycleTransaction'
// RFC-359：owner CAS 围栏只有中立模块这一份定义（PG 那份是逐字重复，已删）。
import { assertTaskOwnerTx } from '@/modules/task-execution/infrastructure/ownedTaskExecution'
import { canonicalJson } from '@/modules/task-execution/domain/executionIntent'
import { createTaskExecutionContext } from '@/modules/task-execution/application/taskExecutionContext'
import { DrizzleTaskEngineApplicationPersistence } from '@/modules/task-execution/infrastructure/taskEngineApplicationPersistence'
import { createTaskExecutionResourceBinding } from '@/modules/task-execution/infrastructure/taskExecutionResourceSnapshots'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import type { Actor } from './helpers/auth/actor'
import type {
  ResourceRequestContext,
  TaskExecutionResourceSnapshotInTx,
} from '@/modules/resource-catalog/public/participants'
import type {
  FrozenTaskExecutionResourceSnapshot,
  TaskExecutionResourceRequest,
} from '@/modules/resource-catalog/public/types'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import type {
  PostgresqlDatabaseRuntime,
  PostgresqlPool,
  PostgresqlReservedConnection,
  SqlRows,
} from '@/platform/persistence/postgresqlRuntime'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'

interface Response {
  readonly objects?: readonly Record<string, unknown>[]
  readonly values?: readonly (readonly unknown[])[]
  readonly count?: number
}

function rows(response: Response): SqlRows {
  const objects = [...(response.objects ?? [])] as Array<Record<string, unknown>> & {
    count?: number
  }
  objects.count = response.count ?? objects.length
  return Object.assign(Promise.resolve(objects), {
    async values() {
      return response.values ?? []
    },
  })
}

function postgresqlFixture(responses: Response[]) {
  const executions: Array<{ readonly sql: string; readonly parameters?: readonly unknown[] }> = []
  const epoch2Metadata = createEpoch2PostgresqlMetadata()
  const run = (query: string, parameters?: readonly unknown[]) => {
    executions.push({ sql: query, parameters })
    const metadata = epoch2Metadata(query)
    if (metadata) return metadata
    // RFC-349: the one-shot live-write marker and the per-transaction
    // generation fence are infrastructure, not part of the adapter contract
    // each case queues responses for. Answer them without consuming the queue.
    if (query.includes('generations'))
      return rows({ objects: [{ generation_id: 'dbg_task_execution_pg' }] })
    return rows(responses.shift() ?? {})
  }
  const connection: PostgresqlReservedConnection = withNativeTransactions({
    unsafe: run,
    release() {},
  })
  const pool: PostgresqlPool = {
    async reserve() {
      return connection
    },
    unsafe: run,
    async close() {},
  }
  const runtime: PostgresqlDatabaseRuntime = {
    provider: 'postgresql',
    generationId: 'dbg_task_execution_pg',
    async health() {
      throw new Error('not used')
    },
    async readiness() {
      throw new Error('not used')
    },
    async acquireMigrationAdvisoryLock() {
      throw new Error('not used')
    },
    providerPool: () => pool,
    async close() {},
  }
  return {
    db: createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
    executions,
  }
}

describe('RFC-349 task-execution provider adapters', () => {
  test('SQLite aggregate admits, claims, and heartbeats through Promise ports', async () => {
    const db = createInMemoryDb()
    // RFC-395 II-a: the aggregate must observe committed fixture writes.
    await taskFixture(db, {
      id: 'task-1',
      name: 'task-1',
      workflowId: 'workflow-1',
      workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
      workflowVersion: 1,
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      baseBranch: 'main',
      branch: 'agent-workflow/task-1',
      status: 'pending',
      inputs: '{}',
      startedAt: 1,
      executionLineageId: 'task-1',
      lineageSlotPathJson: canonicalJson([
        {
          stableNodeKey: 'task-root',
          frozenOccurrenceKey: 'task-1',
          workflowRevision: 1,
        },
      ]),
    })
    await taskRepoFixture(db, {
      taskId: 'task-1',
      repoIndex: 0,
      repoPath: '/tmp/repo',
      baseBranch: 'main',
      branch: 'agent-workflow/task-1',
      worktreePath: '/tmp/worktree',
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
    await expect(persistence.drive.load('task-1')).resolves.toMatchObject({
      task: { id: 'task-1', status: 'pending' },
      // RFC-395 II-a: reads expose ordinal; the workspace-profile command retains repoIndex.
      repositories: [{ ordinal: 0, workspaceProfileVersion: null }],
    })
    await expect(
      persistence.drive.updateWorkspaceProfile({
        taskId: 'task-1',
        repoIndex: 0,
        version: 1,
        digest: 'profile-v1',
        now: 9,
      }),
    ).resolves.toBe(true)
    const submitted = await persistence.intents.submitContinuation({
      taskId: 'task-1',
      intentId: 'intent-1',
      kind: 'launch',
      source: 'rest',
      actorUserId: 'user-1',
      payload: { v: 1 },
      now: 10,
      advanceOperationGeneration: false,
    })
    expect(submitted).toMatchObject({ intentId: 'intent-1', state: 'pending' })

    const { token } = await persistence.ownership.claimPendingIntent({
      intentId: submitted.intentId,
      identity: createWorkerIdentity({ ownerId: 'worker-1', daemonGeneration: 'daemon-1' }),
      now: 11,
      leaseMs: 100,
    })
    const heartbeat = await persistence.ownership.heartbeat({ token, now: 12, leaseMs: 100 })
    expect(heartbeat).toMatchObject({
      taskId: 'task-1',
      ownerId: 'worker-1',
      daemonGeneration: 'daemon-1',
      epoch: 1,
      leaseUntil: 112,
      ownerRevision: 2,
    })
    await expect(persistence.ownership.read('task-1')).resolves.toMatchObject({
      state: 'claimed',
      revision: 2,
    })
  })

  test('PostgreSQL heartbeat fences the exact owner tuple and returns the renewed lease', async () => {
    const identity = createWorkerIdentity({ ownerId: 'worker-1', daemonGeneration: 'daemon-1' })
    const token = createOwnershipToken({
      taskId: 'task-1',
      identity,
      epoch: 7,
      leaseUntil: 100,
      ownerRevision: 3,
    })
    const fake = postgresqlFixture([{}, { values: [[4, 250]] }, {}])
    const persistence = new DrizzleTaskOwnershipPersistence(fake.db)

    await expect(persistence.heartbeat({ token, now: 150, leaseMs: 100 })).resolves.toMatchObject({
      taskId: 'task-1',
      ownerId: 'worker-1',
      daemonGeneration: 'daemon-1',
      epoch: 7,
      leaseUntil: 250,
      ownerRevision: 4,
    })

    const update = fake.executions.find((execution) =>
      execution.sql.toLowerCase().includes('update "agent_workflow"."task_execution_owners"'),
    )
    expect(update?.sql).toContain('"task_id"')
    expect(update?.sql).toContain('"owner_id"')
    expect(update?.sql).toContain('"daemon_generation"')
    expect(update?.sql).toContain('"epoch"')
    expect(update?.sql).toContain('"state"')
    expect(update?.sql.toLowerCase()).toContain('returning')
  })

  test('PostgreSQL stale heartbeat fails with the provider-neutral fence code', async () => {
    const identity = createWorkerIdentity({ ownerId: 'worker-1', daemonGeneration: 'daemon-1' })
    const token = createOwnershipToken({
      taskId: 'task-1',
      identity,
      epoch: 7,
      leaseUntil: 100,
      ownerRevision: 3,
    })
    const fake = postgresqlFixture([{}, { values: [] }, {}])

    await expect(
      new DrizzleTaskOwnershipPersistence(fake.db).heartbeat({
        token,
        now: 150,
        leaseMs: 100,
      }),
    ).rejects.toMatchObject({ code: 'task-execution-stale-owner' })
  })

  test('PostgreSQL owned mutation advances revision without fencing a live heartbeat snapshot', async () => {
    const identity = createWorkerIdentity({ ownerId: 'worker-1', daemonGeneration: 'daemon-1' })
    const token = createOwnershipToken({
      taskId: 'task-1',
      identity,
      epoch: 7,
      leaseUntil: 100,
      ownerRevision: 3,
    })
    const fake = postgresqlFixture([{}, {}, { values: [[9]] }, {}])

    await expect(
      withSerializableTaskExecution(fake.db, async (tx) => {
        await assertTaskOwnerTx(tx, token, 200)
      }),
    ).resolves.toBeUndefined()

    const update = fake.executions.find((execution) =>
      execution.sql.toLowerCase().includes('update "agent_workflow"."task_execution_owners"'),
    )
    expect(update?.sql).toContain('"revision" + 1')
    expect(update?.sql).toContain('"owner_id"')
    expect(update?.sql).toContain('"daemon_generation"')
    expect(update?.sql).toContain('"epoch"')
    expect(update?.sql).not.toContain('"lease_until" =')
  })

  test('PostgreSQL workspace profile write shares the exact owner fence transaction', async () => {
    const token = createOwnershipToken({
      taskId: 'task-1',
      identity: createWorkerIdentity({ ownerId: 'worker-1', daemonGeneration: 'daemon-1' }),
      epoch: 7,
      leaseUntil: 100,
      ownerRevision: 3,
    })
    // RFC-359 W4-B1 批 2d：统一写事务在 PG 上是 READ COMMITTED（不再有 SET TRANSACTION 一句），
    // 语句序列为 BEGIN → owner 围栏 UPDATE → task 聚合根锁 → task_repository_mounts UPDATE → COMMIT；上下文必须由
    // createTaskExecutionContext 铸造（SQLite 正身的 assertTaskExecutionContext 现在两侧同一规则）。
    const fake = postgresqlFixture([
      {},
      { values: [[9]] },
      { values: [['task-1']] },
      { values: [[0]] },
      {},
    ])
    const db = createInMemoryDb()
    const executionContext = createTaskExecutionContext({
      intentId: 'intent-1',
      token,
      persistence: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }),
    })

    const outcome = await new DrizzleTaskEngineApplicationPersistence(fake.db, {
      // RFC-654: this case updates a workspace profile; the drive snapshot (and its members) is never loaded.
      taskMembers: () => Promise.reject(new Error('the drive snapshot is not loaded in this case')),
    })
      .updateWorkspaceProfile({
        taskId: 'task-1',
        repoIndex: 0,
        version: 1,
        digest: 'profile-v1',
        executionContext,
        now: 200,
      })
      .catch((error: unknown) => error)
    expect(outcome).toBe(true)

    const statements = fake.executions.map((execution) => execution.sql.toLowerCase())
    expect(statements.findIndex((sql) => sql.includes('task_execution_owners'))).toBeLessThan(
      statements.findIndex((sql) =>
        sql.includes('update "agent_workflow"."task_repository_mounts"'),
      ),
    )
  })

  // RFC-359 W4-D27：绑定只剩一份（`createTaskExecutionResourceBinding`），所以这条从「两份实现
  // 冻出同一个闭包」变成「同一份实现在两个引擎上冻出同一个闭包」，并继续锁 PG 那笔仍是
  // REPEATABLE READ READ ONLY（SQLite 侧仍是 BEGIN IMMEDIATE，与合一前 `dbTxSync` 同一条边界）。
  test('一份绑定在两个引擎上冻出同一个调用闭包，PG 仍走只读可重复读快照', async () => {
    const emptyDefinition = {
      $schema_version: 4,
      inputs: [],
      nodes: [],
      edges: [],
    } as WorkflowDefinition
    const rootDefinition = {
      ...emptyDefinition,
      nodes: [{ id: 'call-child', kind: 'call-workflow', workflowName: 'child' } as WorkflowNode],
    } as WorkflowDefinition
    const pair = {
      authority: {} as ResourceRequestContext,
      actor: {} as Actor,
    }
    const load = (
      _authority: ResourceRequestContext,
      requests: readonly TaskExecutionResourceRequest[],
    ): readonly FrozenTaskExecutionResourceSnapshot[] =>
      requests.map((request) => {
        if (request.kind !== 'call-workflow') {
          throw new Error(`unexpected resource request '${request.kind}'`)
        }
        return {
          kind: 'call-workflow' as const,
          sourceWorkflowId: request.sourceWorkflowId,
          nodeId: request.nodeId,
          workflow: {
            id: 'workflow-child',
            name: 'child',
            version: 3,
            definition: emptyDefinition,
          },
        }
      })

    const sqlite = createInMemoryDb()
    const participant = {
      async loadAuthorized(
        authority: ResourceRequestContext,
        requests: readonly TaskExecutionResourceRequest[],
      ) {
        return load(authority, requests)
      },
    } as unknown as TaskExecutionResourceSnapshotInTx
    const sqliteBinding = createTaskExecutionResourceBinding(sqlite, {
      inTransaction() {
        return participant
      },
    })
    const sqliteClosure = await sqliteBinding.freezeCallClosure(pair, {
      id: 'workflow-root',
      definition: rootDefinition,
    })

    const fake = postgresqlFixture([])
    const postgresqlBinding = createTaskExecutionResourceBinding(fake.db, {
      inTransaction() {
        return participant
      },
    })
    const postgresqlClosure = await postgresqlBinding.freezeCallClosure(pair, {
      id: 'workflow-root',
      definition: rootDefinition,
    })

    expect(postgresqlClosure).toBe(sqliteClosure)
    expect(JSON.parse(postgresqlClosure ?? '{}')).toMatchObject({
      closureVersion: 2,
      workflows: {
        'workflow-root#call-child': { id: 'workflow-child', version: 3 },
      },
      workgroups: {},
    })
    expect(
      fake.executions.filter((execution) =>
        /SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY/i.test(execution.sql),
      ),
    ).toHaveLength(1)
  })
})
