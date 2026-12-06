// RFC-665 (RFC-294 S17 batch 9) — locks seven table crossings closed.
//
// System operations owns `recovery_events`, `maintenance_state` and `maintenance_runs`. Task execution appended and read
// recovery events in three files (the recovery audit and its history, the idle-timeout reap audit, the task archive's
// section), development automation kept its cutover phase and migration report in the maintenance state, and two platform
// stores (`platform/persistence/maintenanceState.ts`, `platform/persistence/maintenanceRunStore.ts`) ran the maintenance
// state and run statements outside any module. RFC-665 moves every statement to the owner — system operations'
// `recoveryEventRows.ts`, `maintenanceState.ts` and `maintenanceRunStore.ts` (the two platform files moved verbatim) —
// and each consumer takes a port bootstrap binds: task execution's `TaskRecoveryEventRowsFactory` (bound to the handle it
// holds), development automation's `DevelopmentMaintenanceState`, the platform's own `EventsArchiveStore` (joined in
// `bootstrap/eventsArchiveStore.ts`) and `MaintenanceRunStoreFactory` (the SQLite admission connection). This guard:
//   · keeps the five module keys out of the module ledger and the two horizontal keys out of the horizontal ledger (the
//     rfc317 gate equates both with the live references and their snapshots, RFC-661), checks the changed files one by one
//     and runs the negative control on them alone (references put back, an owner file copied into a consumer, the stores
//     put back into the platform, a platform → module import);
//   · locks the wiring: every new dependency is required, bootstrap hands the owner on each production root;
//   · proves on both providers that the owners run the removed statements (inlined below as the oracle): same SQL and
//     values, same rows and order, the archive's read on its snapshot transaction, writes on the handle they are given
//     (visible inside an enclosing transaction, gone with its rollback), and the best-effort audit still swallowing errors.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { desc, eq, inArray } from 'drizzle-orm'
import { sourceUnit } from './architecture/census'
import { horizontalTableReferences } from './architecture/tableOwnership'
import horizontalDebt from './fixtures/rfc395-horizontal-table-ownership-debt.json'
import {
  crossingKey as key,
  crossingsIn as crossings,
  moduleUnit,
  MODULE_LEDGER_KEYS as ledgerKeys,
  referencedTables,
} from './helpers/closedTableCrossings'
import { composeEventsArchiveStore } from '@/bootstrap/eventsArchiveStore'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { createMaintenanceStateStore } from '@/modules/system-operations/composition/maintenanceState'
import { createRecoveryEventRows } from '@/modules/system-operations/composition/recoveryEventRows'
import type { DevelopmentMissionOperationCompositionOptions } from '@/modules/development-automation/composition/missionOperations'
import type { DevelopmentMaintenanceState } from '@/modules/development-automation/application/ports/maintenanceState'
import { createCutoverStore } from '@/modules/development-automation/infrastructure/cutoverStore'
import {
  materializeMigrationCandidates,
  readPersistedMigrationRun,
} from '@/modules/development-automation/infrastructure/migrationAssets'
import type { createDevelopmentMigrationPersistence } from '@/modules/development-automation/infrastructure/migrationAssets'
import { parseCutoverState } from '@/modules/development-automation/domain/cutover'
import { attachTaskFactChanges } from '@/modules/task-execution/composition/processFacts'
import type { createTaskArchiveMaintenanceCommand } from '@/modules/task-execution/composition/providerRuntime'
import type { TaskExecutionProviderRuntimeDependencies } from '@/modules/task-execution/composition/providerRuntime'
import type { createTaskExecutionContext } from '@/modules/task-execution/composition/sqliteTaskExecutionContext'
import type { createDrizzleTaskArchiveMaintenanceCommand } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import type { TaskExecutionPersistenceDependencies } from '@/modules/task-execution/composition/taskExecutionPersistence'
import {
  createTaskArchiveTaskSectionReader,
  type createTaskArchiveContentCoordinator,
} from '@/modules/task-execution/infrastructure/taskArchiveContentCoordinator'
import { createTaskIdleTimeoutPersistence } from '@/modules/task-execution/infrastructure/taskIdleTimeoutPersistence'
import type { createTaskRecoveryAdministration } from '@/modules/task-execution/infrastructure/taskRecoveryAdministration'
import { createTaskRecoveryOperations } from '@/modules/task-execution/infrastructure/taskRecoveryOperations'
import type { RecordTaskRecoveryEventInput } from '@/modules/task-execution/application/ports/taskRecoveryOperations'
import type { TaskRecoveryEventRowsFactory } from '@/modules/task-execution/application/ports/taskRecoveryEvents'
import type { ProcessFactChange } from '@/platform/contracts/processFactChanges'
import type { openSqliteMaintenanceAdmissionStore } from '@/platform/persistence/sqlite/maintenanceAdmissionStore'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { queryRows } from '@/platform/persistence/queryHelpers'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const MODULES = `${SRC}modules/`
const T0 = 1_788_000_000_000

const BATCH = [
  ['maintenanceState', 'development-automation/infrastructure/cutoverStore.ts'],
  ['maintenanceState', 'development-automation/infrastructure/migrationAssets.ts'],
  ['recoveryEvents', 'task-execution/infrastructure/taskArchiveContentCoordinator.ts'],
  ['recoveryEvents', 'task-execution/infrastructure/taskIdleTimeoutPersistence.ts'],
  ['recoveryEvents', 'task-execution/infrastructure/taskRecoveryOperations.ts'],
] as const
const HORIZONTAL = [
  ['maintenanceRuns', 'platform/persistence/maintenanceRunStore.ts'],
  ['maintenanceState', 'platform/persistence/maintenanceState.ts'],
] as const
const OWNER_FILES = [
  ['system-operations/infrastructure/maintenanceRunStore.ts', ['maintenanceRuns']],
  ['system-operations/infrastructure/maintenanceState.ts', ['maintenanceState']],
  ['system-operations/infrastructure/recoveryEventRows.ts', ['recoveryEvents']],
] as const
/** Consumers that now reference no table at all. */
const TABLELESS = ['development-automation/infrastructure/cutoverStore.ts'] as const
/** The platform files that take the moved stores through platform ports: no table, no module. */
const PLATFORM_PORTS = [
  'platform/persistence/sqlite/maintenanceAdmissionStore.ts',
  'platform/background/maintenanceRunStorePort.ts',
  'platform/background/eventsArchiveStorePort.ts',
] as const
const BATCH_KEYS = BATCH.map(([table, file]) => key({ table, file }))
const HORIZONTAL_KEYS = HORIZONTAL.map(([table, file]) => key({ table, file }))
const HORIZONTAL_LEDGER: readonly { readonly table: string; readonly file: string }[] =
  horizontalDebt.entries
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')
const compact = (text: string) => text.replace(/\s+/g, '')
const srcUnit = (rel: string, text = read(rel)) => sourceUnit(SRC + rel, text)
const horizontalKeys = (units: Parameters<typeof horizontalTableReferences>[0]) =>
  horizontalTableReferences(units, persistenceSchema.tables).map(key)
const moduleImports = (text: string) => text.match(/from ['"]@\/modules\/[^'"]+['"]/g) ?? []
/** The compacted text of the first call starting with `opening`, up to its closing `})` line. */
function callBody(rel: string, opening: string): string {
  const text = read(rel)
  const at = text.indexOf(opening)
  expect([rel, opening, at >= 0]).toEqual([rel, opening, true])
  return compact(text.slice(at, text.indexOf('\n  })', at)))
}

// Compile-time: every new dependency is required (an optional one would compile at a construction site that forgot it
// and fail only when a recovery audit, a history read, an archive, a reap, a cutover or an admission first needs it).
// Effective under `bun run typecheck`.
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
const REQUIRED: readonly 'required'[] = [
  'required' satisfies RequiredKey<TaskExecutionPersistenceDependencies, 'recoveryEvents'>,
  'required' satisfies RequiredKey<
    TaskExecutionProviderRuntimeDependencies,
    'archiveRecoveryEvents'
  >,
  'required' satisfies RequiredKey<
    Parameters<typeof createTaskExecutionContext>[0],
    'recoveryEvents'
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createTaskRecoveryOperations>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createTaskRecoveryAdministration>,
    [never, never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createTaskIdleTimeoutPersistence>,
    [never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createDrizzleTaskArchiveMaintenanceCommand>,
    [never, never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createTaskArchiveMaintenanceCommand>,
    [never, never, never]
  >,
  'required' satisfies RequiredArgument<
    Parameters<typeof createTaskArchiveContentCoordinator>,
    [never, never, never]
  >,
  'required' satisfies RequiredArgument<Parameters<typeof createTaskArchiveTaskSectionReader>, []>,
  'required' satisfies RequiredKey<
    DevelopmentMissionOperationCompositionOptions,
    'maintenanceState'
  >,
  'required' satisfies RequiredArgument<Parameters<typeof createCutoverStore>, []>,
  'required' satisfies RequiredArgument<
    Parameters<typeof createDevelopmentMigrationPersistence>,
    [never]
  >,
  // `materializeMigrationCandidates(db, state, report, opts?)`: the report after it is required too, so the port's
  // position is asserted by type (below), not by arity.
  'required' satisfies RequiredArgument<Parameters<typeof readPersistedMigrationRun>, []>,
  'required' satisfies RequiredArgument<
    Parameters<typeof openSqliteMaintenanceAdmissionStore>,
    [never]
  >,
]

type IsMaintenanceState<T> = [T] extends [DevelopmentMaintenanceState]
  ? [DevelopmentMaintenanceState] extends [T]
    ? 'port'
    : 'narrower'
  : 'other'
const PORT_POSITIONS: readonly 'port'[] = [
  'port' satisfies IsMaintenanceState<Parameters<typeof materializeMigrationCandidates>[1]>,
  'port' satisfies IsMaintenanceState<Parameters<typeof readPersistedMigrationRun>[0]>,
  'port' satisfies IsMaintenanceState<Parameters<typeof createCutoverStore>[0]>,
]

describe('RFC-665 — the seven crossings stay closed', () => {
  // RFC-661: not a live crossing anywhere follows from the rfc317 gate (live references = ledgers = snapshots).
  test('no batch key is in either ledger; the consumers reference none of the three tables', () => {
    expect(BATCH_KEYS.filter((pair) => ledgerKeys.has(pair))).toEqual([])
    expect(HORIZONTAL_LEDGER.map(key).filter((pair) => HORIZONTAL_KEYS.includes(pair))).toEqual([])
    expect(HORIZONTAL_LEDGER).toEqual([])
    for (const [table, file] of BATCH)
      expect([file, referencedTables(moduleUnit(file)).includes(table)]).toEqual([file, false])
    for (const file of TABLELESS)
      expect([file, referencedTables(moduleUnit(file))]).toEqual([file, []])
    // The archive's watermarks left task execution's half of the events archive store too.
    expect(
      referencedTables(
        moduleUnit('task-execution/infrastructure/taskNodeEventArchiveStore.ts'),
      ).includes('maintenanceState'),
    ).toBe(false)
    // The two platform stores are gone; the platform files that take them reference no table and import no module.
    for (const [, file] of HORIZONTAL)
      expect([file, existsSync(resolve(REPO_ROOT, SRC, file))]).toEqual([file, false])
    for (const file of PLATFORM_PORTS) {
      expect([file, horizontalKeys([srcUnit(file)])]).toEqual([file, []])
      expect([file, moduleImports(read(file))]).toEqual([file, []])
    }
    // Positive control: each owner file references exactly its own table and crosses nothing.
    for (const [file, tables] of OWNER_FILES) {
      const unit = moduleUnit(file)
      expect([file, [...referencedTables(unit)].sort()]).toEqual([file, [...tables]])
      expect([file, crossings([unit])]).toEqual([file, []])
    }
  })

  test('negative control on the changed files: references put back, owners copied, stores back in the platform', () => {
    const probes = new Map<string, string>()
    for (const [table, file] of BATCH)
      probes.set(
        file,
        `${probes.get(file) ?? ''}\nimport { ${table} as rfc665${table} } from '@/db/schema'\nexport const rfc665Probe${table} = rfc665${table}`,
      )
    const corpus = [...probes].map(([file, probe]) => {
      const unit = moduleUnit(file)
      return sourceUnit(unit.path, unit.text + probe)
    })
    corpus.push(
      sourceUnit(
        `${MODULES}task-execution/infrastructure/rfc665Copy.ts`,
        moduleUnit('system-operations/infrastructure/recoveryEventRows.ts').text,
      ),
      sourceUnit(
        `${MODULES}development-automation/infrastructure/rfc665Copy.ts`,
        moduleUnit('system-operations/infrastructure/maintenanceState.ts').text,
      ),
      // The watermark statements put back into task execution's half of the archive store.
      sourceUnit(
        `${MODULES}task-execution/infrastructure/taskNodeEventArchiveStore.ts`,
        `${moduleUnit('task-execution/infrastructure/taskNodeEventArchiveStore.ts').text}
         export const rfc665State = (db: object) => tablesOf(db).maintenanceState`,
      ),
    )
    const reported = new Set(crossings(corpus))
    const expected = [
      ...BATCH_KEYS,
      'recoveryEvents|task-execution/infrastructure/rfc665Copy.ts',
      'maintenanceState|development-automation/infrastructure/rfc665Copy.ts',
      'maintenanceState|task-execution/infrastructure/taskNodeEventArchiveStore.ts',
    ]
    expect(expected.filter((pair) => !reported.has(pair))).toEqual([])
    expect(expected.filter((pair) => ledgerKeys.has(pair))).toEqual([])
    // The stores moved back into the platform are horizontal references again (nothing in the ledger lets them in).
    const back = horizontalKeys([
      srcUnit(
        'platform/persistence/maintenanceRunStore.ts',
        moduleUnit('system-operations/infrastructure/maintenanceRunStore.ts').text,
      ),
      srcUnit(
        'platform/persistence/maintenanceState.ts',
        moduleUnit('system-operations/infrastructure/maintenanceState.ts').text,
      ),
    ])
    expect(back.sort()).toEqual([...HORIZONTAL_KEYS].sort())
    // A platform port that reached into the owner instead of taking the factory.
    expect(
      moduleImports(
        `${read('platform/persistence/sqlite/maintenanceAdmissionStore.ts')}
         import { createMaintenanceRunStore } from '@/modules/system-operations/composition/maintenanceRunStore'`,
      ),
    ).toHaveLength(1)
  })
})

describe('RFC-665 — wiring', () => {
  test('every new dependency is required', () => {
    expect(REQUIRED).toHaveLength(15)
    expect(PORT_POSITIONS).toHaveLength(3)
  })

  test('bootstrap hands the owners to every production root', () => {
    expect(compact(read('bootstrap/crossContextClosure.ts'))).toContain(
      'recoveryEvents:createRecoveryEventRows,',
    )
    // The daemon's task-execution bundle: its persistence and its archive.
    expect(
      callBody('bootstrap/daemonModules/taskExecution.ts', 'createTaskExecutionPersistence(db, {'),
    ).toContain('recoveryEvents:closure.recoveryEvents,')
    const daemon = compact(read('bootstrap/daemonModules/taskExecution.ts'))
    expect(daemon).toContain(
      'archiveCollaboration:closure.collaborationReads.archive,archiveRecoveryEvents:closure.recoveryEvents,',
    )
    // The maintenance Worker (standalone and CrewStation share this graph): persistence, archive, events archive, run store.
    expect(
      callBody('bootstrap/maintenanceWorkerGraph.ts', 'createTaskExecutionPersistence(client, {'),
    ).toContain('recoveryEvents:closure.recoveryEvents,')
    const worker = compact(read('bootstrap/maintenanceWorkerGraph.ts'))
    expect(worker).toContain(
      'createDrizzleTaskArchiveMaintenanceCommand(client,closure.collaborationReads.archive,closure.recoveryEvents,effects.taskArchive,',
    )
    expect(worker.match(/eventsArchiveStore:composeEventsArchiveStore\(db\),/g)).toHaveLength(2)
    expect(worker).toContain('conststore=createMaintenanceRunStore(client)')
    expect(worker).toContain(
      "import{createMaintenanceRunStore}from'@/modules/system-operations/composition/maintenanceRunStore'",
    )
    // The daemon's admission store on both providers.
    const adapters = compact(read('bootstrap/daemonSessionAdapters.ts'))
    expect(adapters).toContain(
      "import{createMaintenanceRunStore}from'@/modules/system-operations/composition/maintenanceRunStore'",
    )
    expect(adapters).toContain('mmapMib:current.sqliteMmapMib,},createMaintenanceRunStore,)')
    expect(adapters).toContain('openAdmissionStore:()=>({store:createMaintenanceRunStore(db)}),')
    // The daemon root's idle-timeout reaper.
    expect(compact(read('bootstrap/daemonApplication.ts'))).toContain(
      'createTaskIdleTimeoutPersistence(input.db,composeTaskRecoveryHumanGateFacts(input.db),createRecoveryEventRows,)',
    )
    // Development automation's mission operations.
    expect(
      callBody(
        'bootstrap/daemonModules/developmentAutomation.ts',
        'composeDevelopmentMissionOperations({',
      ),
    ).toContain('maintenanceState:createMaintenanceStateStore(db),')
    // The events archive store is the join of the two owners' halves on one handle.
    expect(compact(read('bootstrap/eventsArchiveStore.ts'))).toContain(
      '...createTaskNodeEventArchiveStore(db),...createMaintenanceStateStore(db),',
    )
  })

  test('the consumers bind the port to the handle they hold', () => {
    // The owner's append is the fenced single-row insert, as the removed statements were.
    expect(
      compact(read('modules/system-operations/infrastructure/recoveryEventRows.ts')),
    ).toContain('awaitinsertOne(db,recoveryEvents,row)')
    const recovery = compact(
      read('modules/task-execution/infrastructure/taskRecoveryOperations.ts'),
    )
    expect(recovery).toContain('awaitrecoveryEvents(db).append(input)')
    expect(recovery).toContain('returnawaitrecoveryEvents(db).listForTask(taskId,limit)')
    expect(
      compact(read('modules/task-execution/infrastructure/taskRecoveryAdministration.ts')),
    ).toContain('},recoveryEvents,reads,)')
    expect(
      compact(read('modules/task-execution/composition/taskExecutionPersistence.ts')),
    ).toContain('dependencies.recoveryEvents,)')
    expect(
      compact(read('modules/task-execution/infrastructure/taskIdleTimeoutPersistence.ts')),
    ).toContain('awaitrecoveryEvents(db).append({')
    const archive = compact(
      read('modules/task-execution/infrastructure/taskArchiveContentCoordinator.ts'),
    )
    // The archive's read runs on the handle `load` is given — the snapshot transaction.
    expect(archive).toContain('...(awaitrecoveryEvents(db).listForTasks(ids)),')
    expect(archive).toContain('task:createTaskArchiveTaskSectionReader(recoveryEvents),')
    expect(archive).toContain('constrows=awaitloadArchiveRows(tx,readers,taskIds)')
    const missions = compact(
      read('modules/development-automation/composition/missionOperations.ts'),
    )
    expect(missions).toContain('cutover:createCutoverStore(deps.maintenanceState),')
    expect(missions).toContain(
      'migration:createDevelopmentMigrationPersistence(deps.db,deps.maintenanceState),',
    )
  })
})

/** The removed statements, verbatim from HEAD `1dcb32b3` (the oracle). */
const removed = {
  async recordEvent(db: PersistenceDb, input: RecordTaskRecoveryEventInput) {
    const { recoveryEvents } = tablesOf(db)
    await insertOne(db, recoveryEvents, input)
  },
  async listEventsForTask(db: PersistenceDb, taskId: string, limit: number) {
    const { recoveryEvents } = tablesOf(db)
    return queryRows(
      db
        .select()
        .from(recoveryEvents)
        .where(eq(recoveryEvents.taskId, taskId))
        .orderBy(desc(recoveryEvents.createdAt))
        .limit(limit),
    )
  },
  async archivedRows(db: PersistenceDb, ids: string[]) {
    const { recoveryEvents } = tablesOf(db)
    return await db.select().from(recoveryEvents).where(inArray(recoveryEvents.taskId, ids))
  },
  async readMaintenanceValue(db: PersistenceDb, key: string) {
    const { maintenanceState } = tablesOf(db)
    const rows = await db
      .select({ value: maintenanceState.value })
      .from(maintenanceState)
      .where(eq(maintenanceState.key, key))
      .limit(1)
    return rows[0]?.value ?? null
  },
  async writeMaintenanceValue(db: PersistenceDb, key: string, value: string, now: number) {
    const { maintenanceState } = tablesOf(db)
    await db
      .insert(maintenanceState)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({ target: maintenanceState.key, set: { value, updatedAt: now } })
  },
}

/** Runs `body`, returning its value with the statements it executed (text and bound values). */
async function recorded<T>(harness: ProviderDatabaseHarness, body: () => Promise<T>) {
  const recording = harness.recordStatements()
  try {
    const value = await body()
    return {
      value,
      statements: recording.statements.map((statement) => ({
        sql: statement.sql,
        values: statement.values,
      })),
    }
  } finally {
    recording.stop()
  }
}

const touching = (statements: readonly { readonly sql: string }[], table: string) =>
  statements.filter((statement) => statement.sql.includes(table))

function event(id: string, taskId: string | null, createdAt: number): RecordTaskRecoveryEventInput {
  return {
    id,
    taskId,
    nodeRunId: taskId === null ? null : `run-${id}`,
    actor: 'system',
    kind: 'auto-resume',
    reason: `reason ${id}`,
    beforeJson: '{"status":"interrupted"}',
    afterJson: null,
    createdAt,
  }
}

/** Created out of order: the history's newest-first order is the statement's, not the insertion's. */
const SEEDED = [
  event('rfc665-e1', 'task-a', T0 + 1),
  event('rfc665-e3', 'task-a', T0 + 3),
  event('rfc665-e2', 'task-a', T0 + 2),
  event('rfc665-e4', 'task-b', T0 + 4),
  event('rfc665-e5', null, T0 + 5),
]
async function seed(db: PersistenceDb) {
  for (const row of SEEDED) await removed.recordEvent(db, row)
}

/** The task-execution side exactly as the roots build it: the owner's factory. */
const operationsOn = (db: PersistenceDb) =>
  createTaskRecoveryOperations(db, {} as never, createRecoveryEventRows)

const detaches: Array<() => void> = []
afterEach(() => {
  for (const detach of detaches.splice(0)) detach()
})

describeEachProvider(
  'RFC-665 — the owners run the removed statements',
  (harness) => {
    test('recovery history and archived rows: same SQL, values, rows and order', async () => {
      const db = harness.db
      await seed(db)
      const operations = operationsOn(db)
      for (const [taskId, limit] of [
        ['task-a', 2],
        ['task-a', 50],
        ['task-b', 50],
        ['task-missing', 50],
      ] as const) {
        const actual = await recorded(harness, () => operations.listEventsForTask(taskId, limit))
        const expected = await recorded(harness, () => removed.listEventsForTask(db, taskId, limit))
        expect([taskId, limit, actual]).toEqual([taskId, limit, expected])
      }
      expect((await operations.listEventsForTask('task-a', 50)).map((row) => row.id)).toEqual([
        'rfc665-e3',
        'rfc665-e2',
        'rfc665-e1',
      ])
      // The archive's task section reads on the snapshot transaction it is given: the same statement, the same rows.
      const ids = ['task-a', 'task-b', 'task-missing']
      await databaseSessionFor(db).snapshotRead(async (tx) => {
        const actual = await recorded(harness, () =>
          createTaskArchiveTaskSectionReader(createRecoveryEventRows).load(tx, ids),
        )
        const expected = await recorded(harness, () => removed.archivedRows(tx, [...ids]))
        expect(touching(actual.statements, 'recovery_events')).toEqual(expected.statements)
        expect(actual.value.rows.recovery_events).toEqual(expected.value)
      })
      const archived = await createRecoveryEventRows(db).listForTasks(ids)
      expect(archived.map((row) => row.id).sort()).toEqual([
        'rfc665-e1',
        'rfc665-e2',
        'rfc665-e3',
        'rfc665-e4',
      ])
    })

    test('appends: the recovery audit and the reap audit write the removed rows; the facts-changed sink still follows', async () => {
      const db = harness.db
      const oracle = harness.database(1)
      const told: ProcessFactChange[] = []
      detaches.push(attachTaskFactChanges(db, { changed: (change) => void told.push(change) }))
      const input = event('rfc665-append', 'task-a', T0 + 9)
      // The PostgreSQL harness stamps the first write of each database once; warm both, then compare every statement —
      // the single-row insert's own framing included (`insertOne` rides the root handle's fenced insert, RFC-542).
      await removed.recordEvent(db, event('rfc665-warm', null, T0))
      await removed.recordEvent(oracle.db, event('rfc665-warm', null, T0))
      const actual = await recorded(harness, () => operationsOn(db).recordEvent(input))
      const expected = await recorded(oracle, () => removed.recordEvent(oracle.db, input))
      expect(actual.statements).toEqual(expected.statements)
      expect(touching(actual.statements, 'recovery_events')).toHaveLength(1)
      await operationsOn(db).recordEvent(event('rfc665-null-task', null, T0 + 10))
      expect(told.map((change) => change.taskIds)).toEqual([['task-a']])
      // The idle-timeout reaper's audit row (its id is minted inside; everything else is the removed literal).
      const idle = createTaskIdleTimeoutPersistence(
        db,
        { committedDecisionTimes: async () => [] },
        createRecoveryEventRows,
      )
      await idle.recordReapAudit({
        taskId: 'task-reaped',
        reason: 'no activity for 108000000ms',
        silentMs: 108_000_000,
        thresholdMs: 86_400_000,
        killOutcomes: { killed: 1 },
        now: T0 + 11,
      })
      const [reaped] = await removed.listEventsForTask(db, 'task-reaped', 10)
      expect(reaped).toMatchObject({
        taskId: 'task-reaped',
        nodeRunId: null,
        actor: 'system',
        kind: 'idle-timeout-reap',
        reason: 'no activity for 108000000ms',
        beforeJson: JSON.stringify({ silentMs: 108_000_000, thresholdMs: 86_400_000 }),
        afterJson: JSON.stringify({ status: 'canceled', killOutcomes: { killed: 1 } }),
        createdAt: T0 + 11,
      })
      expect(told.map((change) => change.taskIds)).toEqual([['task-a'], ['task-reaped']])
      // Best effort as before: a failing append is swallowed by the reap audit (and by `recordRecoveryEvent`'s caller).
      const failing: TaskRecoveryEventRowsFactory = () => ({
        append: async () => {
          throw new Error('rfc665-append-failed')
        },
        listForTask: async () => [],
        listForTasks: async () => [],
      })
      await createTaskIdleTimeoutPersistence(
        db,
        { committedDecisionTimes: async () => [] },
        failing,
      ).recordReapAudit({
        taskId: 'task-failed',
        reason: 'x',
        silentMs: 1,
        thresholdMs: 1,
        killOutcomes: {},
        now: T0,
      })
      await expect(
        createTaskRecoveryOperations(db, {} as never, failing).recordEvent(input),
      ).rejects.toThrow('rfc665-append-failed')
      // The notification follows the append: a failed append tells nobody.
      expect(told.map((change) => change.taskIds)).toEqual([['task-a'], ['task-reaped']])
    })

    test('writes run on the handle they are given: visible inside an enclosing transaction, gone with its rollback', async () => {
      const db = harness.db
      await expect(
        databaseSessionFor(db).transaction(async (tx) => {
          await createRecoveryEventRows(tx).append(event('rfc665-tx', 'task-tx', T0 + 20))
          expect(
            (await createRecoveryEventRows(tx).listForTasks(['task-tx'])).map((row) => row.id),
          ).toEqual(['rfc665-tx'])
          expect(
            (await createRecoveryEventRows(tx).listForTask('task-tx', 5)).map((row) => row.id),
          ).toEqual(['rfc665-tx'])
          await createMaintenanceStateStore(tx).writeState('rfc665-tx-key', 'v', T0)
          expect(await createMaintenanceStateStore(tx).readState('rfc665-tx-key')).toBe('v')
          throw new Error('rfc665-rollback')
        }),
      ).rejects.toThrow('rfc665-rollback')
      expect(await removed.archivedRows(db, ['task-tx'])).toEqual([])
      expect(await removed.readMaintenanceValue(db, 'rfc665-tx-key')).toBeNull()
    })

    test('maintenance state: the events archive watermarks, the cutover phase and the migration report', async () => {
      const db = harness.db
      const oracle = harness.database(1)
      // The archive's watermarks through bootstrap's join (`now` omitted: the wall clock, as before).
      const archive = composeEventsArchiveStore(db)
      expect(await archive.readState('events_archive_high_water')).toBeNull()
      const writes = await recorded(harness, async () => {
        await archive.writeState('events_archive_high_water', '7', T0)
        await archive.writeState('events_archive_high_water', '9', T0 + 1)
      })
      const oracleWrites = await recorded(oracle, async () => {
        await removed.writeMaintenanceValue(oracle.db, 'events_archive_high_water', '7', T0)
        await removed.writeMaintenanceValue(oracle.db, 'events_archive_high_water', '9', T0 + 1)
      })
      expect(touching(writes.statements, 'maintenance_state')).toEqual(
        touching(oracleWrites.statements, 'maintenance_state'),
      )
      expect(touching(writes.statements, 'maintenance_state')).toHaveLength(2)
      const reads = await recorded(harness, () => archive.readState('events_archive_high_water'))
      expect(reads).toEqual(
        await recorded(harness, () =>
          removed.readMaintenanceValue(db, 'events_archive_high_water'),
        ),
      )
      expect(reads.value).toBe('9')
      const before = Date.now()
      await archive.writeState('events_archive_pending', '')
      const { maintenanceState } = tablesOf(db)
      const [pending] = await db
        .select()
        .from(maintenanceState)
        .where(eq(maintenanceState.key, 'events_archive_pending'))
      expect(pending!.value).toBe('')
      expect(Number(pending!.updatedAt)).toBeGreaterThanOrEqual(before)

      // Development automation's cutover phase: missing and broken rows read as the initial state.
      const state = createMaintenanceStateStore(db)
      const cutover = createCutoverStore(state)
      expect(await cutover.readState()).toEqual(parseCutoverState(null))
      await removed.writeMaintenanceValue(db, 'rfc310-cutover-state', '{broken', T0)
      expect(await cutover.readState()).toEqual(parseCutoverState(null))
      const next = { phase: 'frozen' as const, frozenAt: T0, flippedAt: null, generation: null }
      const cutoverWrite = await recorded(harness, () => cutover.writeState(next, T0 + 2))
      const oracleCutover = await recorded(oracle, () =>
        removed.writeMaintenanceValue(
          oracle.db,
          'rfc310-cutover-state',
          JSON.stringify(next),
          T0 + 2,
        ),
      )
      expect(touching(cutoverWrite.statements, 'maintenance_state')).toEqual(
        touching(oracleCutover.statements, 'maintenance_state'),
      )
      expect(touching(cutoverWrite.statements, 'maintenance_state')).toHaveLength(1)
      const cutoverRead = await recorded(harness, () => cutover.readState())
      expect(cutoverRead.statements).toEqual(
        (await recorded(harness, () => removed.readMaintenanceValue(db, 'rfc310-cutover-state')))
          .statements,
      )
      expect(cutoverRead.value).toEqual(next)

      // The migration report: none, broken, then what an (empty) materialization persisted.
      expect(await readPersistedMigrationRun(state)).toBeNull()
      await removed.writeMaintenanceValue(db, 'rfc310-migration-report', 'not json', T0)
      expect(await readPersistedMigrationRun(state)).toBeNull()
      const report = {
        generatedAt: T0,
        items: [],
        summary: { total: 0, mappable: 0, partial: 0, blocked: 0 },
      }
      const materialized = await recorded(harness, () =>
        materializeMigrationCandidates(db, state, report, { now: () => T0 + 3 }),
      )
      expect(materialized.value).toEqual({ created: [], skipped: [] })
      const value = JSON.stringify({ report, materializedAt: T0 + 3, created: [], skipped: [] })
      const oracleReport = await recorded(oracle, () =>
        removed.writeMaintenanceValue(oracle.db, 'rfc310-migration-report', value, T0 + 3),
      )
      expect(touching(materialized.statements, 'maintenance_state')).toEqual(
        touching(oracleReport.statements, 'maintenance_state'),
      )
      expect(touching(materialized.statements, 'maintenance_state')).toHaveLength(1)
      expect(await readPersistedMigrationRun(state)).toEqual(JSON.parse(value))
    })
  },
  { databaseCount: 2 },
)
