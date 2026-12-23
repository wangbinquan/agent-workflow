// RFC-660 (RFC-294 S17 batch 7) — schedules, group memories, grants and code-host connections are read and written by their owners.
//
// Behaviour on both providers: the owners do what the removed statements did (inlined below as the oracle) — same rows, same SQL
// and values, filtered rows still filtered, writes rolled back with the caller's transaction; and the two declared differences
// (the overview count's grant subquery is its own statement; the group list's memory count no longer filters scope ids by
// `repo_groups`). Source: every new dependency is required, and each consumer binds the handle it held (the catalog / store /
// ACL / repository transactions for the in-transaction statements — `WIRING`, with a control).
// That no other module references the four tables is rfc317-table-ownership's rule.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, count, eq, inArray, or, sql } from 'drizzle-orm'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { createScheduledTaskReferenceFacts } from '@/modules/integration/infrastructure/scheduledTaskReferenceFacts'
import { createConfiguredCodeHostConnectionRows } from '@/modules/integration/infrastructure/configuredCodeHostConnectionRows'
import { createRepositoryGroupMemoryFacts } from '@/modules/memory/infrastructure/repositoryGroupMemoryFacts'
import { createForeignResourceGrantRows } from '@/modules/resource-catalog/infrastructure/foreignResourceGrantRows'
import { createScheduledTaskPersistence } from '@/modules/integration/infrastructure/scheduledTaskPersistence'
import { createDevelopmentToolConnectionStore } from '@/modules/integration/infrastructure/developmentToolConnectionStore'
import { createDevelopmentAdapterDefinitionRows } from '@/modules/development-automation/infrastructure/developmentAdapterDefinitionRows'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { createWorkflowPersistenceSemantics } from '@/modules/resource-catalog/infrastructure/workflowPersistenceSemantics'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import { composeSubjectTaskReferencePort } from '@/modules/task-execution/composition'
import {
  composeRepositoryWorkspaceStore,
  DrizzleRepositoryTransportCredentialRepository,
} from '@/modules/source-control/composition'
import {
  deleteRepoGroup,
  listRepoGroups,
} from '@/modules/source-control/application/repositoryGroups'
import type { RepositoryWorkspaceTaskPorts } from '@/modules/source-control/composition/required-ports'
import type { ClassicCatalogCompositionDependencies } from '@/modules/resource-catalog/composition/classicCatalogs'
import type { WorkgroupCatalogCompositionDependencies } from '@/modules/resource-catalog/composition/workgroupOperations'
import type { WorkgroupRepositoryDependencies } from '@/modules/resource-catalog/infrastructure/workgroupRepository'
import type { createAgentPersistenceSemantics } from '@/modules/resource-catalog/infrastructure/agentPersistenceSemantics'
import type { ScheduledTaskRuntimeInput } from '@/modules/integration/composition/scheduledTasks'
import type { composeDevelopmentToolConnectionCatalog } from '@/modules/integration/composition/digitalEmployeeToolConnections'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { buildActor } from './helpers/auth/actor'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const NOW = 1_700_000_000_000
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')

// Compile-time: every new dependency is required (an optional one would compile at a construction site that forgot it
// and fail only when a delete, a sealing or an ACL write first reaches for it). Effective under `bun run typecheck`.
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
const REQUIRED: readonly 'required'[] = [
  'required' satisfies RequiredKey<ClassicCatalogCompositionDependencies, 'scheduleReferences'>,
  'required' satisfies RequiredKey<WorkgroupCatalogCompositionDependencies, 'scheduleReferences'>,
  'required' satisfies RequiredKey<WorkgroupRepositoryDependencies, 'scheduleReferences'>,
  'required' satisfies RequiredKey<
    Parameters<typeof createAgentPersistenceSemantics>[0],
    'scheduleReferences'
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof createWorkflowPersistenceSemantics>[0],
    'scheduleReferences'
  >,
  'required' satisfies RequiredKey<ScheduledTaskRuntimeInput, 'grantRows'>,
  'required' satisfies RequiredKey<RepositoryWorkspaceTaskPorts, 'schedules'>,
  'required' satisfies RequiredKey<RepositoryWorkspaceTaskPorts, 'groupMemories'>,
  'required' satisfies RequiredArgument<
    Parameters<typeof createScheduledTaskPersistence>,
    [PersistenceDb, never, never]
  >,
  'required' satisfies RequiredArgument<
    ConstructorParameters<typeof DrizzleRepositoryTransportCredentialRepository>,
    [PersistenceDb]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof composeDevelopmentToolConnectionCatalog>,
    [PersistenceDb]
  >,
]

const WIRING = {
  // bootstrap hands each owner factory to its consumer
  resourceCatalog: {
    at: 'bootstrap/daemonModules/resourceCatalog.ts',
    times: {
      'scheduleReferences: createScheduledTaskReferenceFacts,': 2,
    },
  },
  scheduledTasks: {
    at: 'bootstrap/daemonModules/scheduledTasks.ts',
    says: [/grantRows: createForeignResourceGrantRows,/],
  },
  integration: {
    at: 'bootstrap/daemonModules/integration.ts',
    says: [
      /composeDevelopmentToolConnectionCatalog\(\s*input\.db,\s*createForeignResourceGrantRows\(input\.db\),\s*createDevelopmentAdapterDefinitionRows,\s*\)/,
    ],
  },
  providerCore: {
    at: 'bootstrap/daemonModules/providerCore.ts',
    says: [
      /composeRepositoryWorkspaceStore\(\s*input\.db,\s*composeRepositoryWorkspacePorts\(input\.db\),\s*\)/,
      /new DrizzleRepositoryTransportCredentialRepository\(\s*input\.db,\s*createConfiguredCodeHostConnectionRows,\s*\)/,
    ],
  },
  repositoryWorkspacePorts: {
    at: 'bootstrap/repositoryWorkspacePorts.ts',
    says: [
      /\.\.\.composeSourceControlTaskPorts\(db\),/,
      /schedules: createScheduledTaskReferenceFacts,/,
      /groupMemories: createRepositoryGroupMemoryFacts,/,
    ],
  },
  // each consumer binds the handle it held: the transactions for the in-transaction statements
  agentPersistenceSemantics: {
    at: 'modules/resource-catalog/infrastructure/agentPersistenceSemantics.ts',
    says: ['await scheduleReferences(transaction).launchTargets()'],
  },
  workflowPersistenceSemantics: {
    at: 'modules/resource-catalog/infrastructure/workflowPersistenceSemantics.ts',
    says: ['await scheduleReferences(transaction).launchTargets()'],
  },
  workgroupRepository: {
    at: 'modules/resource-catalog/infrastructure/workgroupRepository.ts',
    says: ['await deps.scheduleReferences(transaction).launchTargets()'],
  },
  repositoryWorkspaceStore: {
    at: 'modules/source-control/infrastructure/repositoryWorkspaceStore.ts',
    says: [
      'this.taskPorts.schedules(tx),',
      'this.taskPorts.groupMemories(tx).archiveGroupScope(input.id)',
      /this\.taskPorts\s*\.schedules\(tx\)\s*\.disable\(/,
    ],
  },
  repositoryWorkspaceSqlStore: {
    at: 'modules/source-control/infrastructure/repositoryWorkspaceSqlStore.ts',
    says: [
      'this.taskPorts.schedules(this.database).launchPayloads()',
      'this.taskPorts.schedules(persistenceDb).schedules()',
      'this.taskPorts.schedules(this.database).enabledSchedulesContaining(',
      'this.taskPorts.groupMemories(this.database).scopeCounts(groupIds)',
    ],
  },
  repositoryTransportCredentialRepository: {
    at: 'modules/source-control/infrastructure/repositoryTransportCredentialRepository.ts',
    says: [
      'await this.configured(tx).upsert(connection)',
      'const removed = await this.configured(tx).remove(provider)',
    ],
  },
  // The ACL write passes its transaction through a helper (a factory called in the callback itself would make the
  // persistence an RFC-653 forwarder and its bootstrap argument an unresolved callback).
  scheduledTaskPersistence: {
    at: 'modules/integration/infrastructure/scheduledTaskPersistence.ts',
    says: [
      'await replaceScheduleGrants(tx, grantRows, {',
      /async function replaceScheduleGrants\([^)]*\)[^{]*\{\s*await grantRows\(tx\)\.replace\(/,
    ],
    times: {
      'grantRows(tx)': 1,
    },
  },
  // Every root that builds the repository workspace store passes the full record (none the task ports alone).
  ...Object.fromEntries(
    [
      'bootstrap/daemonModules/taskExecution.ts',
      'bootstrap/maintenanceWorkerGraph.ts',
      'bootstrap/standaloneMaintenanceWorker.ts',
      'bootstrap/crewstation.ts',
      'bootstrap/crewstationMaintenance.ts',
      'bootstrap/repositoryBackupPreparation.ts',
    ].map((at) => [
      at,
      {
        at,
        says: [/composeRepositoryWorkspacePorts\((db|client)\)/],
        never: ['taskPorts: composeSourceControlTaskPorts('],
      },
    ]),
  ),
} satisfies Record<string, PlacedLock>

describe('RFC-660 — wiring', () => {
  test('every new dependency is required', () => {
    expect(REQUIRED).toHaveLength(11)
  })

  test('each consumer binds the handle it held: the transactions for the in-transaction statements', () => {
    expect(brokenPlaces(read, WIRING)).toEqual([])
  })

  test('negative control: every clause of the table reports a text that breaks it', () => {
    expect(blindClauses(WIRING)).toEqual([])
  })
})

async function seedUser(db: PersistenceDb, id: string): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: `name-${id}`,
    displayName: `Name of ${id}`,
    role: 'user',
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function seedSchedule(
  db: PersistenceDb,
  id: string,
  input: {
    readonly ownerUserId: string
    readonly launchKind: 'agent' | 'workflow' | 'workgroup'
    readonly launchPayload: string
    readonly enabled: boolean
  },
): Promise<void> {
  const { scheduledTasks } = tablesOf(db)
  await insertOne(db, scheduledTasks, {
    id,
    name: `name ${id}`,
    ...input,
    scheduleSpec: '{"kind":"interval","everyMs":60000}',
    nextRunAt: input.enabled ? NOW + 60_000 : null,
    consecutiveFailures: 0,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function seedMemory(
  db: PersistenceDb,
  id: string,
  scope: { readonly type: 'repo_group' | 'global'; readonly id: string | null },
  status: 'approved' | 'candidate' | 'superseded' | 'rejected' | 'archived',
): Promise<void> {
  const { memories } = tablesOf(db)
  await insertOne(db, memories, {
    id,
    scopeType: scope.type,
    scopeId: scope.id,
    title: id,
    bodyMd: 'body',
    tags: '[]',
    status,
    sourceKind: 'manual',
    createdAt: NOW,
  })
}

async function recorded<T>(harness: ProviderHarness, run: () => Promise<T>) {
  const recording = harness.recordStatements()
  try {
    const value = await run()
    return {
      value,
      // The PostgreSQL generation's first-write stamp (once per database, before its first write) is not the statement's.
      statements: recording.statements
        .filter(({ sql: text }) => !text.includes('agent_workflow_meta'))
        .map(({ sql: text, values }) => ({ sql: text, values })),
    }
  } finally {
    recording.stop()
  }
}

/** Runs `body` in a transaction that is rolled back afterwards. */
async function rolledBack(db: PersistenceDb, body: (tx: PersistenceDb) => Promise<void>) {
  await expect(
    databaseSessionFor(db).transaction(async (tx) => {
      await body(tx)
      throw new Error('rfc660-rollback')
    }),
  ).rejects.toThrow('rfc660-rollback')
}

describeEachProvider('RFC-660 — the owners do what the removed statements did', (harness) => {
  async function seedSchedules(db: PersistenceDb) {
    for (const id of ['u-660-a', 'u-660-b', 'u-660-c']) await seedUser(db, id)
    await seedSchedule(db, 's-agent', {
      ownerUserId: 'u-660-a',
      launchKind: 'agent',
      launchPayload: '{"agentId":"A1"}',
      enabled: true,
    })
    await seedSchedule(db, 's-group', {
      ownerUserId: 'u-660-b',
      launchKind: 'workflow',
      launchPayload: '{"workflowId":"W1","repoGroupId":"G_1","repos":[{"cachedRepoId":"R1"}]}',
      enabled: true,
    })
    // Upper-case needle (the LIKE is case-insensitive), a `_` the escape must keep literal, a disabled one, a broken one.
    await seedSchedule(db, 's-upper', {
      ownerUserId: 'u-660-a',
      launchKind: 'workflow',
      launchPayload: '{"REPOGROUPID":"g_1"}',
      enabled: true,
    })
    await seedSchedule(db, 's-wildcard', {
      ownerUserId: 'u-660-a',
      launchKind: 'workflow',
      launchPayload: '{"repoGroupId":"GX1"}',
      enabled: true,
    })
    await seedSchedule(db, 's-disabled', {
      ownerUserId: 'u-660-c',
      launchKind: 'workflow',
      launchPayload: '{"repoGroupId":"G_1"}',
      enabled: false,
    })
    await seedSchedule(db, 's-broken', {
      ownerUserId: 'u-660-c',
      launchKind: 'workgroup',
      launchPayload: '{broken',
      enabled: true,
    })
  }

  test('scheduled tasks: the five reads and two writes match the removed statements', async () => {
    const db = harness.db
    await seedSchedules(db)
    const facts = createScheduledTaskReferenceFacts(db)
    const { scheduledTasks } = tablesOf(db)
    const targets = await recorded(harness, () => facts.launchTargets())
    const removedTargets = await recorded(harness, () =>
      db
        .select({
          id: scheduledTasks.id,
          name: scheduledTasks.name,
          launchKind: scheduledTasks.launchKind,
          launchPayload: scheduledTasks.launchPayload,
          ownerUserId: scheduledTasks.ownerUserId,
        })
        .from(scheduledTasks),
    )
    expect(targets).toEqual(removedTargets)
    expect(targets.value).toHaveLength(6)
    const payloads = await recorded(harness, () => facts.launchPayloads())
    const removedPayloads = await recorded(
      harness,
      async () =>
        await rawRows<{ launch_payload: string }>(
          db,
          sql`
      SELECT ${scheduledTasks.launchPayload} AS launch_payload FROM ${scheduledTasks}
    `,
        ),
    )
    expect(payloads.statements).toEqual(removedPayloads.statements)
    expect(payloads.value).toEqual(removedPayloads.value.map((row) => row.launch_payload))
    const all = await recorded(harness, () => facts.schedules())
    const removedAll = await recorded(
      harness,
      async () =>
        await rawRows<{ id: string; name: string; launch_payload: string; enabled: boolean }>(
          db,
          sql`
        SELECT ${scheduledTasks.id} AS id, ${scheduledTasks.name} AS name,
          ${scheduledTasks.launchPayload} AS launch_payload,
          ${scheduledTasks.enabled} AS enabled
        FROM ${scheduledTasks}
      `,
          { enabled: 'bool' },
        ),
    )
    expect(all.statements).toEqual(removedAll.statements)
    expect(all.value.map((row) => [row.id, row.launchPayload, row.enabled])).toEqual(
      removedAll.value.map((row) => [row.id, row.launch_payload, row.enabled]),
    )
    const needle = '"repoGroupId":"G_1"'
    const candidates = await recorded(harness, () => facts.enabledSchedulesContaining(needle))
    const engine = engineOf(db)
    const { pattern, escape } = engine.likeEscape(needle)
    const removedCandidates = await recorded(
      harness,
      async () =>
        await rawRows<{ id: string; name: string; launch_payload: string; enabled: boolean }>(
          db,
          sql`
        SELECT ${scheduledTasks.id} AS id, ${scheduledTasks.name} AS name,
          ${scheduledTasks.launchPayload} AS launch_payload,
          ${scheduledTasks.enabled} AS enabled
        FROM ${scheduledTasks}
        WHERE ${scheduledTasks.enabled} = ${true}
          AND ${engine.likeCaseInsensitive(scheduledTasks.launchPayload, pattern, escape)}
      `,
          { enabled: 'bool' },
        ),
    )
    expect(candidates.statements).toEqual(removedCandidates.statements)
    expect(candidates.value.map((row) => row.id).sort()).toEqual(['s-group', 's-upper'])
    expect(removedCandidates.value.map((row) => row.id).sort()).toEqual(['s-group', 's-upper'])
    // The writes: same statement text and values as the removed ones; nothing for an empty list; rolled back with the
    // caller's transaction.
    const rewrite = await recorded(harness, () =>
      rolledBack(db, (tx) =>
        createScheduledTaskReferenceFacts(tx).rewriteLaunchPayload('s-agent', '{"agentId":"A2"}'),
      ),
    )
    const removedRewrite = await recorded(harness, () =>
      rolledBack(db, async (tx) => {
        const { scheduledTasks: table } = tablesOf(tx)
        await tx
          .update(table)
          .set({ launchPayload: '{"agentId":"A2"}' })
          .where(eq(table.id, 's-agent'))
      }),
    )
    expect(rewrite.statements).toEqual(removedRewrite.statements)
    const message = 'repo group G_1 was deleted; re-point this schedule before re-enabling'
    const disable = await recorded(harness, () =>
      rolledBack(db, (tx) =>
        createScheduledTaskReferenceFacts(tx).disable(['s-group', 's-upper'], message),
      ),
    )
    const removedDisable = await recorded(harness, () =>
      rolledBack(db, async (tx) => {
        const { scheduledTasks: table } = tablesOf(tx)
        await tx
          .update(table)
          .set({ enabled: false, nextRunAt: null, lastError: message })
          .where(inArray(table.id, ['s-group', 's-upper']))
      }),
    )
    expect(disable.statements).toEqual(removedDisable.statements)
    expect((await recorded(harness, () => facts.disable([], message))).statements).toEqual([])
    const after = await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, 's-group'))
    expect([after[0]!.enabled, after[0]!.lastError]).toEqual([true, null])
    await createScheduledTaskReferenceFacts(db).disable(['s-group'], message)
    const disabled = await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, 's-group'))
    expect([disabled[0]!.enabled, disabled[0]!.nextRunAt, disabled[0]!.lastError]).toEqual([
      false,
      null,
      message,
    ])
  })

  test('the workflow delete check reads the schedules through the port, on its transaction, and keeps its refusal', async () => {
    const db = harness.db
    await seedSchedules(db)
    await seedSchedule(db, 's-wf-1', {
      ownerUserId: 'u-660-a',
      launchKind: 'workflow',
      launchPayload: '{"workflowId":"WF-660"}',
      enabled: false,
    })
    await seedSchedule(db, 's-wf-2', {
      ownerUserId: 'u-660-b',
      launchKind: 'workflow',
      launchPayload: '{"workflowId":"WF-660"}',
      enabled: true,
    })
    // Same id under another kind does not reference the workflow.
    await seedSchedule(db, 's-agent-wf', {
      ownerUserId: 'u-660-a',
      launchKind: 'agent',
      launchPayload: '{"workflowId":"WF-660"}',
      enabled: true,
    })
    const authorization = composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db,
    }).authorization
    const actor = buildActor({
      user: { id: 'u-660-a', username: 'a', displayName: 'A', role: 'user', status: 'active' },
      source: 'session',
    })
    const handles: { readonly handle: PersistenceDb; readonly tx: PersistenceDb }[] = []
    const check = (
      scheduleReferences: Parameters<
        typeof createWorkflowPersistenceSemantics
      >[0]['scheduleReferences'],
    ) =>
      databaseSessionFor(db).transaction(async (tx) => {
        const semantics = createWorkflowPersistenceSemantics({
          authorization,
          taskReferences: composeSubjectTaskReferencePort,
          scheduleReferences: (handle) => {
            handles.push({ handle, tx })
            return scheduleReferences(handle)
          },
        })
        await semantics.assertDeleteInTransaction(
          tx,
          actor as never,
          {
            id: 'WF-660',
            name: 'wf',
          } as never,
        )
      })
    await expect(check(createScheduledTaskReferenceFacts)).rejects.toMatchObject({
      code: 'workflow-scheduled-referenced',
      details: {
        scheduledCount: 2,
        visibleScheduled: [{ id: 's-wf-1', name: 'name s-wf-1' }],
        hiddenCount: 1,
      },
    })
    expect(handles).toHaveLength(1)
    expect(handles[0]!.handle).toBe(handles[0]!.tx)
    // A port that sees no schedules lets the check through: the port is the only source of the refusal.
    await check(() => ({ launchTargets: async () => [] }))
  })

  test('memories: the counts and the archive match the removed statements; the "all" count is the declared difference', async () => {
    const db = harness.db
    const { memories, repoGroups } = tablesOf(db)
    for (const id of ['G1', 'G2', 'G3'])
      await db.insert(repoGroups).values({
        id,
        name: `group ${id}`,
        version: 1,
        createdAt: NOW,
        updatedAt: NOW,
        schemaVersion: 2,
      })
    await seedMemory(db, 'm-1', { type: 'repo_group', id: 'G1' }, 'approved')
    await seedMemory(db, 'm-2', { type: 'repo_group', id: 'G1' }, 'candidate')
    await seedMemory(db, 'm-3', { type: 'repo_group', id: 'G1' }, 'archived')
    await seedMemory(db, 'm-4', { type: 'repo_group', id: 'G2' }, 'superseded')
    await seedMemory(db, 'm-5', { type: 'repo_group', id: 'G2' }, 'rejected')
    await seedMemory(db, 'm-6', { type: 'global', id: null }, 'approved')
    await seedMemory(db, 'm-orphan', { type: 'repo_group', id: 'G-gone' }, 'approved')
    const facts = createRepositoryGroupMemoryFacts(db)
    const removedCounts = async (selected: ReturnType<typeof sql>) =>
      await rawRows<{ scope_id: string; count: number }>(
        db,
        sql`
        SELECT ${memories.scopeId} AS scope_id, count(*) AS count
        FROM ${memories}
        WHERE ${memories.scopeType} = 'repo_group'
          AND ${memories.status} IN ('candidate', 'approved', 'superseded', 'rejected')
          AND ${memories.scopeId} IS NOT NULL
          AND ${selected}
        GROUP BY ${memories.scopeId}
      `,
        { count: 'int' },
      )
    const asMap = (rows: readonly { scope_id: string; count: number }[]) =>
      new Map(rows.map((row) => [row.scope_id, Number(row.count)]))
    const some = await recorded(harness, () => facts.scopeCounts(['G1', 'G3', 'G-gone']))
    const removedSome = await recorded(harness, () =>
      removedCounts(inArray(memories.scopeId, ['G1', 'G3', 'G-gone'])),
    )
    expect(some.statements).toEqual(removedSome.statements)
    expect([...some.value].sort()).toEqual([...asMap(removedSome.value)].sort())
    expect((await recorded(harness, () => facts.scopeCounts([]))).statements).toEqual([])
    // Declared difference: "all" counts every repo-group scope; the removed statement left out scopes without a group.
    const allCounts = await facts.scopeCounts('all')
    const removedAll = asMap(
      await removedCounts(sql`${memories.scopeId} IN (SELECT ${repoGroups.id} FROM ${repoGroups})`),
    )
    expect([...allCounts].filter(([id]) => id !== 'G-gone').sort()).toEqual([...removedAll].sort())
    expect(allCounts.get('G-gone')).toBe(1)
    expect([...removedAll].sort()).toEqual([
      ['G1', 2],
      ['G2', 2],
    ])
    // The group list shows exactly the counts it showed (it looks counts up by the groups it lists).
    const store = composeRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db))
    expect((await listRepoGroups(store)).map((group) => [group.id, group.boundMemories])).toEqual([
      ['G1', 2],
      ['G2', 2],
      ['G3', 0],
    ])
    // The archive: the removed select-then-update, on the caller's transaction (rolled back with it).
    const archive = await recorded(harness, () =>
      rolledBack(db, async (tx) => {
        expect(await createRepositoryGroupMemoryFacts(tx).archiveGroupScope('G1')).toBe(2)
      }),
    )
    const removedArchive = await recorded(harness, () =>
      rolledBack(db, async (tx) => {
        const { memories: table } = tablesOf(tx)
        const rows = await tx
          .select({ id: table.id })
          .from(table)
          .where(
            and(
              eq(table.scopeType, 'repo_group'),
              eq(table.scopeId, 'G1'),
              inArray(table.status, ['candidate', 'approved', 'superseded', 'rejected']),
            ),
          )
        await tx
          .update(table)
          .set({ status: 'archived' })
          .where(
            inArray(
              table.id,
              rows.map((row) => row.id),
            ),
          )
      }),
    )
    expect(archive.statements).toEqual(removedArchive.statements)
    expect((await facts.scopeCounts(['G1'])).get('G1')).toBe(2)
    expect(
      (await recorded(harness, () => facts.archiveGroupScope('G3'))).statements.filter(
        ({ sql: text }) => /^\s*update/i.test(text),
      ),
    ).toEqual([])
    // Through the store: a group delete archives the group's live memories and disables the referencing schedules.
    await seedUser(db, 'u-660-a')
    await seedSchedule(db, 's-g2', {
      ownerUserId: 'u-660-a',
      launchKind: 'workflow',
      launchPayload: '{"repoGroupId":"G2"}',
      enabled: true,
    })
    const result = await deleteRepoGroup(store, 'G2', { force: true })
    expect(result).toEqual({ archivedMemories: 2, detachedReferences: 0, disabledSchedules: 1 })
    const { scheduledTasks } = tablesOf(db)
    const schedule = (
      await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, 's-g2'))
    )[0]!
    expect([schedule.enabled, schedule.lastError]).toEqual([
      false,
      'repo group G2 was deleted; re-point this schedule before re-enabling',
    ])
  })

  test('grants: the reads, the split overview count and the ACL replacement match the removed statements', async () => {
    const db = harness.db
    await seedSchedules(db)
    const { resourceGrants, scheduledTasks } = tablesOf(db)
    const grant = (
      resourceType: 'scheduled_task' | 'workflow' | 'development_adapter',
      resourceId: string,
      userId: string,
      level: 'read' | 'write' = 'read',
    ) =>
      insertOne(db, resourceGrants, {
        resourceType,
        resourceId,
        userId,
        level,
        addedBy: 'u-660-a',
        addedAt: NOW,
      })
    await grant('scheduled_task', 's-group', 'u-660-a', 'write')
    await grant('scheduled_task', 's-disabled', 'u-660-a')
    await grant('scheduled_task', 's-gone', 'u-660-a') // a grant whose schedule no longer exists
    await grant('scheduled_task', 's-group', 'u-660-c')
    await grant('workflow', 's-broken', 'u-660-a') // same id, other type
    await grant('development_adapter', 'adapter-1', 'u-660-b')
    await grant('development_adapter', 'adapter-1', 'u-660-c')
    const rows = createForeignResourceGrantRows(db)
    const level = await recorded(harness, () =>
      rows.grantLevel('scheduled_task', 's-group', 'u-660-a'),
    )
    const removedLevel = await recorded(
      harness,
      async () =>
        (
          await db
            .select({ level: resourceGrants.level })
            .from(resourceGrants)
            .where(
              and(
                eq(resourceGrants.resourceType, 'scheduled_task'),
                eq(resourceGrants.resourceId, 's-group'),
                eq(resourceGrants.userId, 'u-660-a'),
              ),
            )
            .limit(1)
        )[0]?.level ?? null,
    )
    expect(level).toEqual(removedLevel)
    expect(level.value).toBe('write')
    expect(await rows.grantLevel('scheduled_task', 's-broken', 'u-660-a')).toBeNull()
    const granted = await recorded(harness, () =>
      rows.grantedResourceIds('scheduled_task', 'u-660-a'),
    )
    const removedGranted = await recorded(harness, async () =>
      (
        await db
          .select({ resourceId: resourceGrants.resourceId })
          .from(resourceGrants)
          .where(
            and(
              eq(resourceGrants.resourceType, 'scheduled_task'),
              eq(resourceGrants.userId, 'u-660-a'),
            ),
          )
      ).map((row) => row.resourceId),
    )
    expect(granted).toEqual(removedGranted)
    expect([...granted.value].sort()).toEqual(['s-disabled', 's-gone', 's-group'])
    const grantees = await recorded(harness, () =>
      rows.granteeUserIds('development_adapter', 'adapter-1'),
    )
    const removedGrantees = await recorded(harness, async () =>
      (
        await db
          .select({ userId: resourceGrants.userId })
          .from(resourceGrants)
          .where(
            and(
              eq(resourceGrants.resourceType, 'development_adapter'),
              eq(resourceGrants.resourceId, 'adapter-1'),
            ),
          )
      ).map((row) => row.userId),
    )
    expect(grantees).toEqual(removedGrantees)
    expect([...grantees.value].sort()).toEqual(['u-660-b', 'u-660-c'])
    // Through the tool connection store: the adapter's grantees only (not another type's grant on the same id).
    await grant('workflow', 'adapter-1', 'u-660-a')
    const store = createDevelopmentToolConnectionStore(
      createDevelopmentAdapterDefinitionRows(db),
      createForeignResourceGrantRows(db),
    )
    expect([...(await store.grantedUserIds('adapter-1'))].sort()).toEqual(['u-660-b', 'u-660-c'])
    expect([...(await store.grantedUserIds('adapter-2'))]).toEqual([])
    // The overview count: the removed subquery statement is the oracle for every actor; the declared difference is the
    // statement count (grant ids first) for actors that do not see all schedules.
    const persistence = createScheduledTaskPersistence(
      db,
      { loadAuthorized: async () => [] },
      createAccountDirectoryReads,
      createForeignResourceGrantRows,
    )
    const removedCount = async (actor: ReturnType<typeof buildActor>) =>
      (
        await db
          .select({ value: count() })
          .from(scheduledTasks)
          .where(
            actor.permissions.has('tasks:read:all') || actor.permissions.has('resource-acl:bypass')
              ? undefined
              : or(
                  eq(scheduledTasks.ownerUserId, actor.user.id),
                  inArray(
                    scheduledTasks.id,
                    db
                      .select({ resourceId: resourceGrants.resourceId })
                      .from(resourceGrants)
                      .where(
                        and(
                          eq(resourceGrants.resourceType, 'scheduled_task'),
                          eq(resourceGrants.userId, actor.user.id),
                        ),
                      ),
                  ),
                ),
          )
      )[0]?.value ?? 0
    const actorOf = (id: string, role: 'user' | 'admin' = 'user') =>
      buildActor({
        user: { id, username: id, displayName: id, role, status: 'active' },
        source: 'session',
      })
    for (const [actor, expected, statements] of [
      [actorOf('u-660-a'), 5, 2], // owns three, granted two more that exist (the stale grant counts nothing)
      [actorOf('u-660-b'), 1, 2], // owns one, its adapter grant is another type
      [actorOf('u-660-none'), 0, 2], // no schedules, no grants: `owner = … OR false`
      [actorOf('u-660-admin', 'admin'), 6, 1], // sees all: no grant read, as before
    ] as const) {
      const counted = await recorded(harness, () => persistence.countVisible(actor))
      expect([actor.user.id, counted.value]).toEqual([actor.user.id, await removedCount(actor)])
      expect([actor.user.id, counted.value, counted.statements.length]).toEqual([
        actor.user.id,
        expected,
        statements,
      ])
    }
    // The ACL write replaces the grants inside its transaction: the owner is dropped from the grants, the same delete and
    // insert run, and a refused write (an unknown grantee) leaves the grants untouched.
    const write = await recorded(harness, () =>
      persistence.replaceAclAtomically({
        resourceId: 's-group',
        expectedResourceId: 's-group',
        expectedAclRevision: 0,
        actorUserId: 'u-660-b',
        bypassOwner: false,
        grants: [
          { userId: 'u-660-b', level: 'write' },
          { userId: 'u-660-c', level: 'write' },
        ],
        systemUserId: '__system__',
        updatedAt: NOW + 1,
      }),
    )
    const writes = write.statements.filter(({ sql: text }) => /^\s*(delete|insert)/i.test(text))
    expect(writes.map(({ sql: text }) => text.trim().split(/\s+/)[0]!.toLowerCase())).toEqual([
      'delete',
      'insert',
    ])
    expect(await persistence.loadAcl('s-group')).toMatchObject({
      aclRevision: 1,
      grants: [{ userId: 'u-660-c', level: 'write' }],
    })
    await expect(
      persistence.replaceAclAtomically({
        resourceId: 's-group',
        expectedResourceId: 's-group',
        expectedAclRevision: 1,
        actorUserId: 'u-660-b',
        bypassOwner: false,
        grants: [{ userId: 'u-660-missing', level: 'read' }],
        systemUserId: '__system__',
        updatedAt: NOW + 2,
      }),
    ).rejects.toMatchObject({ code: 'acl-user-invalid' })
    expect((await persistence.loadAcl('s-group'))?.grants).toEqual([
      { userId: 'u-660-c', level: 'write' },
    ])
    // The replacement rolls back with the caller's transaction.
    await rolledBack(db, (tx) =>
      createForeignResourceGrantRows(tx).replace({
        type: 'scheduled_task',
        resourceId: 's-group',
        grants: new Map(),
        addedBy: 'u-660-b',
        addedAt: NOW + 3,
      }),
    )
    expect((await persistence.loadAcl('s-group'))?.grants).toEqual([
      { userId: 'u-660-c', level: 'write' },
    ])
  })

  test('code-host connections: the rows, and the repository keeps its transaction around them', async () => {
    const db = harness.db
    const { codeHostConnections } = tablesOf(db)
    const connection = {
      provider: 'gitlab' as const,
      connectionGeneration: 'gen-1',
      baseUrl: 'https://gitlab.example.test',
      rejectUnauthorized: true,
      repositoryUrlPrefixesJson: '[]',
      transportMappingsJson: '[]',
      tokenEnc: 'enc',
      tokenHint: '1234',
      lastTestJson: null,
      updatedAt: NOW,
      updatedBy: null,
    }
    const rows = createConfiguredCodeHostConnectionRows(db)
    const upsert = await recorded(harness, () => rows.upsert(connection))
    const removedUpsert = await recorded(harness, () =>
      db
        .insert(codeHostConnections)
        .values(connection)
        .onConflictDoUpdate({ target: codeHostConnections.provider, set: connection }),
    )
    expect(upsert.statements).toEqual(removedUpsert.statements)
    expect(await rows.list()).toEqual(await db.select().from(codeHostConnections))
    expect(await rows.find('gitlab')).toEqual(
      (
        await db
          .select()
          .from(codeHostConnections)
          .where(eq(codeHostConnections.provider, 'gitlab'))
          .limit(1)
      )[0] ?? null,
    )
    expect(await rows.find('github')).toBeNull()
    await rows.recordTest('gitlab', '{"ok":true}')
    expect((await rows.find('gitlab'))?.lastTestJson).toBe('{"ok":true}')
    const repository = new DrizzleRepositoryTransportCredentialRepository(
      db,
      createConfiguredCodeHostConnectionRows,
    )
    const fence = {
      personalCredentialCount: 0,
      currentConnectionGeneration: null,
      currentEndpointBindingDigest: null,
    }
    // A stale fence writes nothing (the fence is checked before the row).
    expect(
      await repository.removeConfiguredConnection('gitlab', {
        ...fence,
        personalCredentialCount: 9,
      }),
    ).toBe('stale')
    expect(await rows.find('gitlab')).not.toBeNull()
    expect(await repository.removeConfiguredConnection('gitlab', fence)).toBe('removed')
    expect(await repository.removeConfiguredConnection('gitlab', fence)).toBe('missing')
    expect(await repository.listConfiguredConnections()).toEqual([])
    await rolledBack(db, (tx) => createConfiguredCodeHostConnectionRows(tx).upsert(connection))
    expect(await rows.list()).toEqual([])
  })
})
