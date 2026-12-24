// RFC-656 (RFC-294 S17 batch 3) — locks the four table-owner corrections.
//
// `resource_grants` moved from identity-access to resource-catalog, `user_repository_transport_credentials` from
// identity-access to source-control, `lifecycle_alerts` and `lifecycle_repair_audit` from system-operations to
// task-execution. The definitions moved to the new owners' contributions; epoch-2 history 0021–0024 records one
// owner-metadata edge each (no statement, same physical schema); 21 module-ledger entries closed. The old owners'
// remaining reads moved with the tables: run observation's alerts (bootstrap joins task execution's alerts with system
// operations' recovery events) and Doctor's open-alert count (task execution's lifecycle counts). This guard:
//   · registration: owners, definition files, composition exits, the target roster; the frozen epoch-1 owners stay;
//   · the gate: the 21 keys are neither live crossings nor ledger entries, the old owners read none of the tables, and
//     the scan still sees a re-added read (negative controls) and the old owners' keys (owner reverted);
//   · history: the four edges, empty statements, the same head and catalogs as 0020, the seeds; the compiler accepts
//     only the moved table's statements changing place; on SQLite an older binary admits an upgraded database (and
//     refuses a fresh one, as for every expand-only successor; on PostgreSQL an older binary refuses both for want of
//     the new catalog, as after every earlier version); an older backup still restores across the four edges;
//   · the moved reads: wiring locks, and both providers return what the removed statements returned (inlined below).
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { asc, count, desc, inArray, isNull } from 'drizzle-orm'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import frozenOwners from './fixtures/rfc395-owner-map.json'
import roster from '@/bootstrap/targetSchemaRoster.json'
import { packageSrcUnits, sourceUnit, tableOwnershipCrossings } from './architecture/census'
import { referencedPersistenceTables } from './architecture/tableOwnership'
import {
  getLogicalSchemaContract,
  persistenceSchema,
  persistenceSchemaBinding,
} from '@/bootstrap/persistenceSchema'
import { persistenceHistory } from '@/bootstrap/persistenceHead'
import { composeProcessAlertFacts } from '@/bootstrap/processAlertFacts'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { composeSystemOperationsTaskPorts } from '@/modules/task-execution/composition'
import { checkPostgresqlLifecycleHealth } from '@/modules/system-operations/infrastructure/local/doctorDiagnostics'
import { frozenEpoch1Registry } from '@/platform/persistence/migration/epoch1/definitions'
import { resolveLogicalDatabaseRestoreSourceContract } from '@/platform/persistence/logicalDatabaseRestore'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { column, defineContribution, index, retention } from '@/platform/persistence/schema/dsl'
import { createSchemaRegistry } from '@/platform/persistence/schema/registry'
import type { SchemaIndex, TableDefinition } from '@/platform/persistence/schema/contribution'
import { compileContract } from '@/platform/persistence/schema/contract'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { deriveSchemaEdge } from '@/platform/persistence/schema/history/edgeDiff'
import {
  admitSqliteHistorySync,
  expandOnlySuccessorOf,
} from '@/platform/persistence/schema/history/admission'
import { loadPostgresqlMigrationHistory } from '@/platform/persistence/schema/history/logicalHistory'
import { compileMetaTables } from '@/platform/persistence/schema/history/meta'
import { targetSentinelStatements } from '@/platform/persistence/schema/history/markers'
import type {
  HistoryStatement,
  HistoryVersion,
  SchemaHistoryRow,
} from '@/platform/persistence/schema/history/types'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { readSeed, SEEDS } from '../../../scripts/release-upgrade/lib/seed-ledger'
import { describeEachProvider } from './helpers/eachProvider'
import { taskChildrenFixture } from './helpers/model/taskChildren'

/** RFC-683: typed — the cleared module ledger's empty JSON array would infer `never[]`. */
const MODULE_DEBT: readonly Readonly<{
  table: string
  owner: string
  module: string
  file: string
  removeWhen: string
}>[] = moduleDebt.entries

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const MODULES = `${SRC}modules/`
const HISTORY_DIR = resolve(import.meta.dir, '..', 'db', 'schema-history', 'epoch2')

const CORRECTIONS = [
  ['resourceGrants', 'resource_grants', 'identity-access', 'resource-catalog'],
  [
    'userRepositoryTransportCredentials',
    'user_repository_transport_credentials',
    'identity-access',
    'source-control',
  ],
  ['lifecycleAlerts', 'lifecycle_alerts', 'system-operations', 'task-execution'],
  ['lifecycleRepairAudit', 'lifecycle_repair_audit', 'system-operations', 'task-execution'],
] as const
const MOVED = new Set<string>(CORRECTIONS.map(([symbol]) => symbol))

/** The module-ledger keys RFC-656 closed: each table read by its corrected owner. */
const CLOSED = [
  ['lifecycleAlerts', 'task-execution/infrastructure/taskArchiveContentCoordinator.ts'],
  ['lifecycleAlerts', 'task-execution/infrastructure/taskListPage/query.ts'],
  ['lifecycleAlerts', 'task-execution/infrastructure/taskRecoveryOperations.ts'],
  // RFC-682: the task list's alert counts moved verbatim to the task route read adapter, key and all.
  ['lifecycleAlerts', 'task-execution/infrastructure/taskRouteReads.ts'],
  // RFC-675: the repair statements moved from `taskRouteRepairOperations.ts` to the repair store, keys and all.
  ['lifecycleAlerts', 'task-execution/infrastructure/taskRepairStore.ts'],
  ['lifecycleRepairAudit', 'task-execution/infrastructure/taskRepairStore.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/aclReadRepository.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/agentImportQueries.ts'],
  [
    'resourceGrants',
    'resource-catalog/infrastructure/aggregateAdapters/integrationTriggerResourceSnapshots.ts',
  ],
  [
    'resourceGrants',
    'resource-catalog/infrastructure/aggregateAdapters/resourcePackageMutationParticipants.ts',
  ],
  [
    'resourceGrants',
    'resource-catalog/infrastructure/aggregateAdapters/resourceScopeAuthorization.ts',
  ],
  ['resourceGrants', 'resource-catalog/infrastructure/intentContextResourceAuthorization.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/referenceUsability.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/resourceAclRepository.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/resourceAclTransaction.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/resourceVisibility.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/writableGrantReads.ts'],
  // RFC-678: the room's agent visibility check (the grant read) stayed in resource-catalog, in its own file, when the room
  // moved to task-execution.
  ['resourceGrants', 'resource-catalog/infrastructure/workgroupRoomAgentVisibility.ts'],
  ['resourceGrants', 'resource-catalog/infrastructure/workflowRepository.ts'],
  [
    'userRepositoryTransportCredentials',
    'source-control/infrastructure/repositoryTransportCredentialRepository.ts',
  ],
] as const
const key = (entry: { readonly table: string; readonly file: string }) =>
  `${entry.table}|${entry.file}`
const CLOSED_KEYS = CLOSED.map(([table, file]) => key({ table, file }))

const TABLES = persistenceSchema.tables.map((table) => table.schemaSymbol)
const OWNERS: Readonly<Record<string, string>> = Object.fromEntries(
  persistenceSchema.tables.map((table) => [table.schemaSymbol, table.owner]),
)
const TABLE_IDS = Object.fromEntries(
  persistenceSchema.tables.map((table) => [table.schemaSymbol, table.id]),
)
const units = packageSrcUnits(REPO_ROOT, 'backend')
const crossings = (corpus: typeof units, owners: Readonly<Record<string, string>> = OWNERS) =>
  tableOwnershipCrossings({ units: corpus, tables: TABLES, owners, tableIds: TABLE_IDS }).map(key)
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8')
const unitAt = (path: string) => {
  const unit = units.find((candidate) => candidate.path === path)
  expect([path, unit === undefined]).toEqual([path, false])
  return unit!
}
const moduleOf = (owner: string) => `${MODULES}${owner}/`

describe('RFC-656 — the four owners are registered where the data lives', () => {
  // RFC-735: the composition exits hand on their context's contribution only, no table object any more (rfc376's "every
  // table exporter" lists the two files that still do), so the contribution is what names the owner there.
  test('the live registry and the definition files name the new owners', () => {
    for (const [symbol, id, from, to] of CORRECTIONS) {
      const table = persistenceSchema.tables.find((candidate) => candidate.id === id)!
      expect([id, table.owner, table.schemaSymbol]).toEqual([id, to, symbol])
      const owned = persistenceSchema.contributions.find((entry) => entry.owner === to)!
      expect([id, owned.tables.some((candidate) => candidate.id === id)]).toEqual([id, true])
      const declaration = `  id: '${id}',\n`
      expect([
        id,
        read(`${moduleOf(to)}infrastructure/persistence/schema.ts`).includes(declaration),
      ]).toEqual([id, true])
      expect([
        id,
        read(`${moduleOf(from)}infrastructure/persistence/schema.ts`).includes(declaration),
      ]).toEqual([id, false])
      const previous = persistenceSchema.contributions.find((entry) => entry.owner === from)!
      expect([id, previous.tables.some((candidate) => candidate.id === id)]).toEqual([id, false])
    }
  })

  test('the target roster follows; the frozen epoch-1 declarations and owner map keep the released owners', () => {
    for (const [, id, from, to] of CORRECTIONS) {
      expect(roster.find((row) => row.table === id)).toEqual({
        table: id,
        owner: to,
        sources: [id],
        definition: 'reused',
      })
      expect([id, frozenEpoch1Registry.tables.find((table) => table.id === id)?.owner]).toEqual([
        id,
        from,
      ])
      expect([id, (frozenOwners as Record<string, string[]>)[from]?.includes(id)]).toEqual([
        id,
        true,
      ])
    }
  })
})

describe('RFC-656 — the table-ownership gate', () => {
  test('corpus floor: the scan really reads the backend sources', () => {
    expect(units.length).toBeGreaterThanOrEqual(701)
  })

  // RFC-735: 20 keys — `legacy/resourceRefs.ts` lost its own grant read with the functions nobody called.
  test('the 20 keys are neither live crossings nor ledger entries; the other resource_grants readers name the new owner', () => {
    const live = new Set(crossings(units))
    expect(CLOSED_KEYS.filter((pair) => live.has(pair))).toEqual([])
    const ledger = new Set(MODULE_DEBT.map(key))
    expect(CLOSED_KEYS.filter((pair) => ledger.has(pair))).toEqual([])
    // RFC-657: later S17 batches keep shrinking the ledger; exact equality with the live crossings is rfc317's job.
    expect(MODULE_DEBT.length).toBeLessThanOrEqual(87)
    expect(
      MODULE_DEBT.filter((entry) => MOVED.has(entry.table)).map((entry) => [
        entry.table,
        entry.owner,
        entry.module,
      ]),
    ).toEqual([
      // RFC-660 closed the two integration readers (scheduled tasks, development tool connections); RFC-666 the last one
      // (knowledge-evolution's fusion persistence reads the grant through Resource Catalog's fusion skill rows).
    ])
  })

  test('identity-access and system-operations read none of the four tables; the new owners do, uncounted', () => {
    const old = units.filter(
      (unit) =>
        unit.path.startsWith(moduleOf('identity-access')) ||
        unit.path.startsWith(moduleOf('system-operations')),
    )
    expect(old.length).toBeGreaterThanOrEqual(100)
    expect(
      old.flatMap((unit) =>
        referencedPersistenceTables(unit, persistenceSchema.tables)
          .filter((table) => MOVED.has(table))
          .map((table) => `${table}|${unit.path}`),
      ),
    ).toEqual([])
    const owners = [
      unitAt(`${MODULES}task-execution/infrastructure/processAlertFacts.ts`),
      unitAt(`${MODULES}task-execution/infrastructure/taskStatusCounts.ts`),
      unitAt(`${MODULES}resource-catalog/infrastructure/resourceVisibility.ts`),
      unitAt(`${MODULES}source-control/infrastructure/repositoryTransportCredentialRepository.ts`),
    ]
    expect(
      owners.map((unit) =>
        referencedPersistenceTables(unit, persistenceSchema.tables).filter((table) =>
          MOVED.has(table),
        ),
      ),
    ).toEqual([
      ['lifecycleAlerts'],
      ['lifecycleAlerts'],
      ['resourceGrants'],
      ['userRepositoryTransportCredentials'],
    ])
    expect(crossings(owners).filter((pair) => MOVED.has(pair.split('|')[0]!))).toEqual([])
  })

  test('negative control: a read re-added to an old owner is reported, and the old owners would reopen the 20 keys', () => {
    const probes = [
      [
        `${MODULES}system-operations/infrastructure/processRecoveryEventFacts.ts`,
        `\nexport const rfc656Probe = (db: never) => tablesOf(db).lifecycleAlerts\n`,
        'lifecycleAlerts|system-operations/infrastructure/processRecoveryEventFacts.ts',
      ],
      [
        `${MODULES}system-operations/infrastructure/local/doctorDiagnostics.ts`,
        `\nexport const RFC656_PROBE = 'SELECT count(*) FROM lifecycle_alerts WHERE resolved_at IS NULL'\n`,
        'lifecycleAlerts|system-operations/infrastructure/local/doctorDiagnostics.ts',
      ],
      [
        `${MODULES}identity-access/infrastructure/persistence/schema.ts`,
        `\nexport const RFC656_PROBE = 'DELETE FROM resource_grants WHERE user_id = ?'\n`,
        'resourceGrants|identity-access/infrastructure/persistence/schema.ts',
      ],
    ] as const
    // One scan for the three probes (each scan reads the whole corpus).
    const mutated = probes.map(([path, appended]) => sourceUnit(path, unitAt(path).text + appended))
    const replaced = new Set<string>(probes.map(([path]) => path))
    const live = new Set(
      crossings([...units.filter((unit) => !replaced.has(unit.path)), ...mutated]),
    )
    for (const [, , expected] of probes) {
      expect(live.has(expected), expected).toBe(true)
      expect(MODULE_DEBT.map(key)).not.toContain(expected)
    }
    const released = { ...OWNERS }
    for (const [symbol, , from] of CORRECTIONS) released[symbol] = from
    const reopened = new Set(crossings(units, released))
    expect(CLOSED_KEYS.filter((pair) => !reopened.has(pair))).toEqual([])
  })
})

const HISTORY_EDGES = CORRECTIONS.map(([, id]) => ({
  kind: 'owner-metadata' as const,
  tableId: id,
}))
const belongs = (statement: HistoryStatement, tableId: string) =>
  statement.logicalId === tableId || statement.logicalId.startsWith(`${tableId}:`)
const sorted = (head: readonly HistoryStatement[]) => head.map((s) => canonicalSchemaJson(s)).sort()

describe('RFC-656 — epoch-2 history 0021–0024', () => {
  const history = persistenceHistory().slice(0, 25) // The four owner changes end at 0024.
  const base = history[20]!

  test('four owner-metadata versions follow 0020, run no statement and keep the physical head', () => {
    expect(history).toHaveLength(25)
    expect(base.contract.slug).toBe('rfc633_observation_projection_state')
    expect(history.slice(21).map((version) => version.contract.edge)).toEqual(HISTORY_EDGES)
    for (const [offset, version] of history.slice(21).entries()) {
      const previous = history[20 + offset]!
      const moved = CORRECTIONS[offset]![1]
      for (const provider of ['sqlite', 'postgresql'] as const) {
        expect([version.contract.version, provider, version[provider].statements]).toEqual([
          version.contract.version,
          provider,
          [],
        ])
        expect(sorted(version[provider].head)).toEqual(sorted(base[provider].head))
        // Only the moved table's statements change place.
        const others = (head: readonly HistoryStatement[]) => head.filter((s) => !belongs(s, moved))
        expect(others(version[provider].head)).toEqual(others(previous[provider].head))
      }
      expect(version.contract.contract.tables.find((table) => table.id === moved)?.owner).toBe(
        CORRECTIONS[offset]![3],
      )
    }
  })

  test('each version carries the 0020 catalog for every PostgreSQL major, and a curated seed with no rows', () => {
    const majors = [15, 16, 17, 18]
    for (const major of majors) {
      const catalogOf = (version: HistoryVersion) =>
        JSON.parse(
          readFileSync(
            resolve(
              HISTORY_DIR,
              `${String(version.contract.version).padStart(4, '0')}_${version.contract.slug}.postgresql-${major}-catalog.json`,
            ),
            'utf8',
          ),
        ) as { catalog: unknown; planDigest: string }
      for (const version of history.slice(21)) {
        const catalog = catalogOf(version)
        expect(catalog.planDigest).toBe(version.postgresql.digest)
        expect(catalog.catalog).toEqual(catalogOf(base).catalog)
      }
    }
    // A native upgrade through each edge must find the table's native rows unchanged (RFC-398 E2).
    const native = readSeed(
      resolve(SEEDS, 'epoch2', '0000.json'),
      2,
      `0000_${history[0]!.contract.slug}`,
    )
    for (const [offset, version] of history.slice(21).entries()) {
      const stem = `${String(version.contract.version).padStart(4, '0')}_${version.contract.slug}`
      const seed = readSeed(resolve(SEEDS, 'epoch2', `${stem.slice(0, 4)}.json`), 2, stem)
      const table = CORRECTIONS[offset]![1]
      expect([stem, seed.rows]).toEqual([stem, []])
      expect([stem, seed.historyExpectations]).toEqual([
        stem,
        [
          {
            table,
            rows: native.rows.filter((row) => row.table === table).map((row) => row.values),
          },
        ],
      ])
      expect(native.rows.filter((row) => row.table === table).length).toBeGreaterThan(0)
    }
  })

  test('the compiler lets an owner-metadata edge move only its own table’s statements', () => {
    const alpha = defineContribution('identity-access')
    const beta = defineContribution('resource-catalog')
    const definition = (
      owner: typeof alpha | typeof beta,
      id: string,
      symbol: string,
      indexes: readonly SchemaIndex[] = [],
    ): TableDefinition =>
      owner.table({
        id,
        schemaSymbol: symbol,
        retention: retention.business,
        columns: { id: column.id('id', { primary: true }), name: column.text('name') },
        indexes,
      })
    const registry = (contributions: readonly (readonly [string, readonly TableDefinition[]])[]) =>
      createSchemaRegistry(
        contributions.map(([owner, tables]) => ({ owner, version: 1, tables })),
        { schemaEpoch: 2 },
      )
    const first = definition(alpha, 'rfc656_first', 'rfc656First')
    const second = definition(alpha, 'rfc656_second', 'rfc656Second')
    const third = definition(beta, 'rfc656_third', 'rfc656Third')
    const moved = definition(beta, 'rfc656_first', 'rfc656First')
    const before = createHistoryVersion({
      registry: registry([
        ['identity-access', [first, second]],
        ['resource-catalog', [third]],
      ]),
      slug: 'baseline',
    })
    const append = (next: ReturnType<typeof registry>) =>
      createHistoryVersion({
        registry: next,
        slug: 'owner',
        previous: before,
        edge: deriveSchemaEdge('owner-metadata', before.contract.contract, compileContract(next)),
      })
    // The first table moves behind the third with its owner: accepted, no statement.
    const accepted = append(
      registry([
        ['identity-access', [second]],
        ['resource-catalog', [third, moved]],
      ]),
    )
    expect([accepted.sqlite.statements, accepted.postgresql.statements]).toEqual([[], []])
    // Two other tables swap places as well: refused.
    expect(() =>
      append(
        registry([
          ['resource-catalog', [third, moved]],
          ['identity-access', [second]],
        ]),
      ),
    ).toThrow('owner-ddl')
    // A physical change under the owner label: refused.
    expect(() =>
      append(
        registry([
          ['identity-access', [second]],
          [
            'resource-catalog',
            [
              third,
              definition(beta, 'rfc656_first', 'rfc656First', [
                index('idx_rfc656_first_name', ['name']),
              ]),
            ],
          ],
        ]),
      ),
    ).toThrow('ambiguous-diff')
  })

  test('on SQLite an older binary admits a database upgraded through 0024, and refuses one installed at 0024', () => {
    const rowOf = (version: HistoryVersion): SchemaHistoryRow => ({
      version: version.contract.version,
      contractDigest: version.contract.contract.digest,
      sqlitePlanDigest: version.sqlite.digest,
      postgresqlPlanDigest: version.postgresql.digest,
      appliedAt: 1,
      artifact: version,
    })
    const upgraded = history.slice(20).map(rowOf)
    expect(expandOnlySuccessorOf(base, upgraded)?.contract.version).toBe(24)
    expect(expandOnlySuccessorOf(base, upgraded.slice(-1))).toBeNull()
    // A gap in the chain (0022 missing) is not a successor either.
    expect(
      expandOnlySuccessorOf(
        base,
        upgraded.filter((row) => row.version !== 22),
      ),
    ).toBeNull()

    // The database an upgrade leaves: 0020's head order, then four statement-less versions.
    const database = (rows: readonly SchemaHistoryRow[]) => {
      const db = new Database(':memory:')
      for (const sql of [
        ...base.sqlite.head.map((statement) => statement.sql),
        ...compileMetaTables('sqlite', EPOCH2_META_TABLES),
        ...targetSentinelStatements('sqlite'),
      ])
        db.exec(sql)
      for (const row of rows)
        db.query(
          'INSERT INTO aw_meta_schema_history (version, contract_digest, sqlite_plan_digest, postgresql_plan_digest, applied_at, artifact_json) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          row.version,
          row.contractDigest,
          row.sqlitePlanDigest,
          row.postgresqlPlanDigest,
          row.appliedAt,
          canonicalSchemaJson(row.artifact),
        )
      return db
    }
    const upgradedDb = database(upgraded)
    const freshDb = database(upgraded.slice(-1))
    try {
      expect(
        admitSqliteHistorySync(upgradedDb, { binary: base, metaTables: EPOCH2_META_TABLES })
          .contract.version,
      ).toBe(24)
      expect(() =>
        admitSqliteHistorySync(freshDb, { binary: base, metaTables: EPOCH2_META_TABLES }),
      ).toThrow('binary-contract-mismatch')
      // The new binary admits the upgraded database: the physical catalog equals 0024's head.
      expect(
        admitSqliteHistorySync(upgradedDb, {
          binary: history[24]!,
          metaTables: EPOCH2_META_TABLES,
        }).contract.version,
      ).toBe(24)
    } finally {
      upgradedDb.close()
      freshDb.close()
    }
  })

  let published: ReturnType<typeof loadPostgresqlMigrationHistory> | undefined
  const publishedHistory = () =>
    (published ??= loadPostgresqlMigrationHistory({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
    }))
  // One case per version: each looks through the whole published history, which grows with every schema step. Together they
  // reached the limit of a single case on the macOS runners (2026-12-24, 15.9 s).
  test.each([20, 21, 22, 23])(
    'a logical backup taken at 00%i still restores into the head across the owner edges',
    async (index) => {
      const { contract } = (await publishedHistory()).versions[index]!
      const head = getLogicalSchemaContract()
      expect(
        await resolveLogicalDatabaseRestoreSourceContract({
          schemaHistory: persistenceSchemaBinding.history,
          sourceSchemaDigest: contract.digest,
          headContract: head,
          targetContract: head,
        }),
      ).toEqual(contract)
    },
  )
})

describe('RFC-656 — the old owners’ reads moved with the tables', () => {
  test('the daemon takes the joined alert facts; bootstrap binds each half to its owner', () => {
    expect(read(`${SRC}bootstrap/daemonHttpComposition.ts`)).toMatch(
      /\n {4}events: integrationModules\.processSubjectEvents,\n {4}alerts: composeProcessAlertFacts\(input\.db\),\n {4}identities: \{/,
    )
    const binding = read(`${SRC}bootstrap/processAlertFacts.ts`)
    for (const line of [
      "import { createProcessRecoveryEventFacts } from '@/modules/system-operations/composition/processRecoveryEventFacts'",
      "import { createProcessLifecycleAlertFacts } from '@/modules/task-execution/composition/processFacts'",
      '  const alerts = createProcessLifecycleAlertFacts(db)',
      '  const recovery = createProcessRecoveryEventFacts(db)',
      '    alerts: alerts.alerts,',
      '    openAlerts: alerts.openAlerts,',
      '    recoveryEvents: recovery.recoveryEvents,',
    ])
      expect([line, binding.includes(line)]).toEqual([line, true])
  })

  test('Doctor takes the open-alert count from task execution and reads no alert table itself', () => {
    const doctor = read(`${MODULES}system-operations/infrastructure/local/doctorDiagnostics.ts`)
    expect(doctor).not.toContain('lifecycle_alerts')
    expect(doctor).toMatch(
      /return evaluateLifecycleHealth\(\s*await tasks\.countLifecycleStates\(\{\s*provider: 'postgresql',/,
    )
    expect(doctor).toMatch(
      /const counts: LifecycleHealthCounts = await tasks\.countLifecycleStates\(\{\s*provider: 'sqlite',\s*db: dbh,\s*\}\)\s*return evaluateLifecycleHealth\(counts\)/,
    )
  })
})

const MINUTE = 60_000
const T0 = Date.UTC(2026, 11, 1)

async function seedAlert(
  db: PersistenceDb,
  id: string,
  taskId: string,
  detectedAt: number,
  resolvedAt: number | null,
) {
  const { lifecycleAlerts } = tablesOf(db)
  await insertOne(db, lifecycleAlerts, {
    id,
    taskId,
    rule: `rule-${id}`,
    severity: 'warn',
    detail: `detail of ${id}`,
    detectedAt,
    resolvedAt,
  })
}

describeEachProvider(
  'RFC-656 — the moved reads return what the removed statements returned',
  (harness) => {
    test('alerts and open alerts through bootstrap equal the removed system-operations SQL', async () => {
      const db = harness.db
      await taskChildrenFixture(
        db,
        ['t-a', 't-b', 't-c'].map((id) => ({
          id,
          status: 'running' as const,
          startedAt: T0,
          subjectKind: 'workflow' as const,
        })),
      )
      await seedAlert(db, 'a-late', 't-a', T0 + 3 * MINUTE, null)
      await seedAlert(db, 'a-early', 't-a', T0 + MINUTE, T0 + 2 * MINUTE)
      await seedAlert(db, 'b-same-1', 't-b', T0 + 4 * MINUTE, null)
      await seedAlert(db, 'b-same-2', 't-b', T0 + 4 * MINUTE, null)
      await seedAlert(db, 'c-resolved', 't-c', T0 + 9 * MINUTE, T0 + 10 * MINUTE)

      // The removed statements (system-operations/infrastructure/processAlertFacts.ts at HEAD 0050d8bf0), inlined.
      const { lifecycleAlerts } = tablesOf(db)
      const fields = {
        id: lifecycleAlerts.id,
        taskId: lifecycleAlerts.taskId,
        rule: lifecycleAlerts.rule,
        severity: lifecycleAlerts.severity,
        detectedAt: lifecycleAlerts.detectedAt,
        resolvedAt: lifecycleAlerts.resolvedAt,
      }
      const normalize = (
        rows: readonly {
          id: string
          taskId: string
          rule: string
          severity: string
          detectedAt: number
          resolvedAt: number | null
        }[],
      ) =>
        rows.map((row) => ({
          ...row,
          detectedAt: Number(row.detectedAt),
          resolvedAt: row.resolvedAt === null ? null : Number(row.resolvedAt),
        }))
      const alertOracle = normalize(
        await db
          .select(fields)
          .from(lifecycleAlerts)
          .where(inArray(lifecycleAlerts.taskId, ['t-a', 't-b']))
          .orderBy(
            asc(lifecycleAlerts.taskId),
            asc(lifecycleAlerts.detectedAt),
            asc(lifecycleAlerts.id),
          ),
      )
      const totalOracle = Number(
        (
          await db
            .select({ total: count() })
            .from(lifecycleAlerts)
            .where(isNull(lifecycleAlerts.resolvedAt))
        )[0]?.total ?? 0,
      )
      const openOracle = normalize(
        await db
          .select(fields)
          .from(lifecycleAlerts)
          .where(isNull(lifecycleAlerts.resolvedAt))
          .orderBy(desc(lifecycleAlerts.detectedAt), desc(lifecycleAlerts.id))
          .limit(2),
      )

      const facts = composeProcessAlertFacts(db)
      const alerts = await facts.alerts(['t-a', 't-b'])
      expect(alerts).toEqual(alertOracle)
      expect(alerts.map((row) => row.id)).toEqual(['a-early', 'a-late', 'b-same-1', 'b-same-2'])
      const open = await facts.openAlerts(2)
      expect(open).toEqual({ rows: openOracle, total: totalOracle })
      expect([open.total, open.rows.map((row) => row.id)]).toEqual([3, ['b-same-2', 'b-same-1']])
    })

    test('Doctor’s lifecycle counts include the unresolved alerts, as its removed statement counted them', async () => {
      const db = harness.db
      await taskChildrenFixture(db, [
        { id: 't-d', status: 'running' as const, startedAt: T0, subjectKind: 'workflow' as const },
      ])
      await seedAlert(db, 'd-open-1', 't-d', T0, null)
      await seedAlert(db, 'd-open-2', 't-d', T0 + MINUTE, null)
      await seedAlert(db, 'd-resolved', 't-d', T0 + 2 * MINUTE, T0 + 3 * MINUTE)
      const binding = harness.applicationBinding
      const source =
        binding.provider === 'sqlite'
          ? { provider: 'sqlite' as const, db: binding.db.$client }
          : { provider: 'postgresql' as const, pool: binding.runtime.providerPool() }
      const oracle =
        source.provider === 'sqlite'
          ? (
              source.db
                .query('SELECT count(*) AS n FROM lifecycle_alerts WHERE resolved_at IS NULL')
                .get() as { n: number }
            ).n
          : Number(
              (
                await source.pool.unsafe(
                  'SELECT count(*) AS open_alerts FROM agent_workflow.lifecycle_alerts WHERE resolved_at IS NULL',
                )
              )[0]?.open_alerts,
            )
      const counts = await composeSystemOperationsTaskPorts().countLifecycleStates(source)
      expect([counts.openAlerts, oracle]).toEqual([2, 2])
    })

    // Implementation gate (RFC-656 §10): the alert count now runs in another module; an error there must still reach
    // Doctor's "(unavailable: …)" fallback instead of turning into a count of 0.
    test('a failing open-alert count is not swallowed: it reaches Doctor’s unavailable fallback', async () => {
      const binding = harness.applicationBinding
      const ports = composeSystemOperationsTaskPorts()
      if (binding.provider === 'sqlite') {
        const db = binding.db.$client
        db.run('ALTER TABLE lifecycle_alerts RENAME TO lifecycle_alerts_rfc656_hidden')
        try {
          await expect(ports.countLifecycleStates({ provider: 'sqlite', db })).rejects.toThrow(
            'lifecycle_alerts',
          )
        } finally {
          db.run('ALTER TABLE lifecycle_alerts_rfc656_hidden RENAME TO lifecycle_alerts')
        }
        return
      }
      const pool = binding.runtime.providerPool()
      await pool.unsafe(
        'ALTER TABLE agent_workflow.lifecycle_alerts RENAME TO lifecycle_alerts_rfc656_hidden',
      )
      try {
        await expect(ports.countLifecycleStates({ provider: 'postgresql', pool })).rejects.toThrow(
          'lifecycle_alerts',
        )
        const check = await checkPostgresqlLifecycleHealth(binding.runtime, ports)
        expect(check.ok).toBe(true)
        expect(check.message).toStartWith('(unavailable: ')
        expect(check.message).toContain('lifecycle_alerts')
      } finally {
        await pool.unsafe(
          'ALTER TABLE agent_workflow.lifecycle_alerts_rfc656_hidden RENAME TO lifecycle_alerts',
        )
      }
    })
  },
)
