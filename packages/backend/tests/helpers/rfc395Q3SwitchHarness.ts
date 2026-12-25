// Q-3: real frozen rows and native target; filesystem journal/pointer use the V3 fixture.
// Process stop and engine backup remain ports; T19 supplies the real deployment boundary.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { composeBootUpgradeEnvironment, composeConversionInput } from '@/bootstrap/conversionRules'
import { createEpochSwitchApplication } from '@/modules/system-operations/application/epochSwitch/application'
import { epochConversionInput } from '@/modules/system-operations/infrastructure/epochSwitch/conversionSteps'
import { createDryRunSink } from '@/modules/system-operations/infrastructure/epochSwitch/dryRunSink'
import { createMigrationMetaStore } from '@/modules/system-operations/infrastructure/epochSwitch/metaStore'
import { readEpochTargetEvidence } from '@/modules/system-operations/infrastructure/epochSwitch/installationProbe'
import { createTargetGenerationHandle } from '@/modules/system-operations/infrastructure/epochSwitch/targetGeneration'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { runConversion } from '@/platform/persistence/migration/conversion/engine'
import { valueDigest } from '@/platform/persistence/migration/conversion/digest'
import { planConversion } from '@/platform/persistence/migration/conversion/plan'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { frozenEpoch1Contract } from '@/platform/persistence/migration/epoch1/contract'
import { createSourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { migrationPostgresqlRuntime } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { migratePostgresqlSchema } from '@/platform/persistence/migration/legacy/postgresqlMigrator'
import type { SupportedSourceManifest } from '@/platform/persistence/migration/supportedSources'
import type { ConversionTargetConnection } from '@/platform/persistence/migration/run/types'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { HistoryCatalogCache } from '@/platform/persistence/schema/history/catalog'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import {
  postgresqlHistoryConnection,
  sqliteHistoryConnection,
} from '@/platform/persistence/schema/history/connection'
import { metaTableName } from '@/platform/persistence/schema/history/meta'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'
import { closePostgresqlFixtureDatabases, resolvePostgresqlTestUrlEnv } from './eachProvider'
import { cloneOrBuildEpoch1ClusterTemplateDatabase } from './rfc395FixtureGeneration'
import {
  createRfc395FixtureDatabase,
  createRfc395FixtureRuntime,
  type FixtureDatabase,
} from './rfc395FixturePostgresql'
import { prepareRfc395SourceManifest } from './rfc395SourceManifestFixture'
import { installFrozenSqlite, openV1Epoch1SourceReader, type V1Harness } from './rfc395V1Harness'
import type { V2Harness } from './rfc395V2Harness'
import { writeV2SourceRows } from './rfc395V2SourceRows'
import { seedRequiredRows, seedSimpleTask } from './rfc395V2/integrationFixtures'
import { FakeContentInventory, frozenValues } from './rfc395V2/contentFixtures'
import { seedFrozenPostgresqlSource } from './rfc395V3/sourceSeeds'
import {
  installStandaloneV3ConversionTarget,
  loadV3HistoryCatalog,
  openV3SqliteDatabase,
  type StandaloneV3ConversionTarget,
  type V3Harness,
} from './rfc395V3Harness'
import { makeSwitchFixture, fixtureDigest } from './rfc395V3SwitchFixture'

const Q3_RETAINED_CONFIGURATIONS = [
  { table: 'digital_employees', draft: ' { "legacy-development": true }\r\n' },
  { table: 'employee_definitions', draft: ' { "employee-os": true }\n' },
] as const

/** The conversion rules of this release, which a run converts with. */
const rules = { conversionInput: composeConversionInput }

const q3SourceManifestCache = new Map<string, Promise<SupportedSourceManifest>>()

export async function q3SwitchFixture(h: V3Harness, restore = false) {
  await h.source.install()
  await seedRequiredRows(h.source)
  await seedSimpleTask(h.source, 'q3-retained-task', 'done')
  await h.source.write('maintenance_state', [
    { key: 'q3-byte-proof', value: ' { "原文": "retained" }\r\n', updated_at: 123 },
  ])
  // Identical public identities belong to different retained configuration owners.
  const retainedConfigurations = [
    { table: 'digital_employees', draft: ' { "legacy-development": true }\r\n' },
    { table: 'employee_definitions', draft: ' { "employee-os": true }\n' },
  ]
  for (const entry of retainedConfigurations)
    await h.source.write(entry.table, [
      frozenValues(entry.table, {
        id: 'q3-shared-employee-id',
        name: 'same retained name',
        draft_json: entry.draft,
        created_at: 23,
        updated_at: 29,
      }),
    ])
  const input = await h.input()
  const f = makeSwitchFixture()
  const connection: ConversionTargetConnection = {
    get provider() {
      return h.target.provider
    },
    execute: (...args) => h.target.execute(...args),
    transaction: (...args) => h.target.transaction(...args),
    async close() {},
  }
  const frozen = {
    reader: input.source,
    preflight: input.preflight,
    preUpgrade: null,
    watermark: input.preflight.watermark,
    evidenceRoot: null,
    async close() {},
  }
  f.deps.source = {
    async discover() {
      return frozen
    },
    async freeze() {
      await input.source.assertUnchanged(input.preflight)
      return frozen
    },
  }
  const installation = f.deps.installation
  f.deps.installation = async () => {
    const result = await installation()
    return {
      ...result,
      facts: { ...result.facts, provider: h.sourceProvider },
      source:
        h.sourceProvider === 'sqlite'
          ? result.source
          : { kind: 'postgresql-database' as const, profileRef: 'env:SOURCE_URL' },
    }
  }
  f.deps.targetContractDigest = h.head.contract.contract.digest
  f.deps.targetPlanDigest = (provider) => h.head[provider].digest
  f.deps.targetEvidence = (id) => readEpochTargetEvidence(connection, id)
  const backup = f.deps.backup.create
  f.deps.backup.create = async (request) => ({
    ...(await backup(request)),
    kind: restore
      ? 'immutable-backup-source'
      : h.sourceProvider === 'sqlite'
        ? 'sqlite-vacuum'
        : 'postgresql-logical',
  })
  f.deps.conversionPlan = (request) => planConversion(epochConversionInput(rules, request))
  f.deps.conversion = {
    bootUpgradeEnvironment: composeBootUpgradeEnvironment({
      async open() {
        return null
      },
    }),
    async dryRun(request) {
      const sink = createDryRunSink()
      await runConversion(epochConversionInput(rules, request), sink)
      return sink.result
    },
    run: (request, sink) => runConversion(epochConversionInput(rules, request), sink),
  }
  const open = (generationId: string) =>
    createTargetGenerationHandle({
      target: connection,
      generationId,
      registry: persistenceSchema,
      head: h.head,
      catalogCache: h.catalogCache,
      now: () => f.control.clock,
      receiptStorage: 'artifact-port',
      faults: f.deps.faults,
    })
  f.deps.target = {
    async preflight({ location }) {
      return {
        provider: h.targetProvider,
        location,
        fingerprint: 'q3-independent-native-target',
        empty: true,
        postgresqlMajor: null,
        encoding: 'UTF8',
        collation: 'C',
        canCreate: true,
        availableBytes: null,
        blocks: [],
      }
    },
    async create(request) {
      await h.installTargetFromTemplate({
        head: h.head,
        metaTables: h.metaTables,
        generationId: request.generationId,
        now: request.now,
      })
      await createMigrationMetaStore({ target: connection, registry: persistenceSchema }).insert(
        'generations',
        {
          generationId: request.generationId,
          schemaEpoch: 2,
          role: request.role,
          state: 'prepared',
          provider: request.provider,
          operationId: request.operationId,
          runId: request.runId,
          sourceGenerationId: request.sourceGenerationId,
          contractDigest: h.head.contract.contract.digest,
          planDigest: h.head[request.provider].digest,
          activationReceiptDigest: null,
          createdAt: request.now,
          activatedAt: null,
          retiredAt: null,
        },
      )
      return open(request.generationId)
    },
    async open({ generationId }) {
      if (!(await readEpochTargetEvidence(connection, generationId)))
        throw new Error('v3-target-generation-missing')
      return open(generationId)
    },
    async discard() {
      throw new Error('Q3 phase suite never discards its native target')
    },
    async retire() {
      throw new Error('Q3 phase suite never retires its native target')
    },
  }
  if (restore) {
    const root = join(f.root, 'backup')
    mkdirSync(join(root, 'skills'), { recursive: true })
    writeFileSync(join(root, 'skills/proof'), Buffer.from([0xef, 0xbb, 0xbf, 0, 255]))
    writeFileSync(join(root, 'config.json'), '{"restored":true}\n')
    mkdirSync(join(f.root, 'skills'), { recursive: true })
    writeFileSync(join(f.root, 'skills/original'), 'retained original')
    writeFileSync(join(f.root, 'config.json'), '{"installed":true}\n')
    f.deps.unpackBackup = async () => ({
      sourceKind: h.sourceProvider === 'sqlite' ? 'sqlite-backup' : 'logical-backup',
      root,
      digest: fixtureDigest,
    })
  }
  return {
    ...f,
    retainedConfigurations,
    reopen: () => createEpochSwitchApplication(f.deps),
    initialPlan: () =>
      restore
        ? createEpochSwitchApplication(f.deps).restoreBackup({
            artifact: 'q3-backup',
            restoreConfig: true,
            target: {
              provider: h.targetProvider,
              ...(h.targetProvider === 'postgresql' ? { urlEnv: 'TARGET_URL' } : {}),
            },
          })
        : createEpochSwitchApplication(f.deps).plan({
            target: {
              provider: h.targetProvider,
              ...(h.targetProvider === 'postgresql' ? { urlEnv: 'TARGET_URL' } : {}),
            },
          }),
    async rows(table: string) {
      return connection.execute(
        `SELECT * FROM ${h.targetProvider === 'postgresql' ? 'agent_workflow.' : ''}${table}`,
      )
    },
    async generations() {
      return connection.execute(`SELECT * FROM ${metaTableName(h.targetProvider, 'generations')}`)
    },
    assertSourceUnchanged: () => input.source.assertUnchanged(input.preflight),
  }
}

export interface Q3SharedSource {
  readonly provider: DatabaseProvider
  readonly head: HistoryVersion
  readonly metaTables: typeof EPOCH2_META_TABLES
  readonly manifest: SupportedSourceManifest
  readonly sqlitePath?: string
  readonly pgSourceUrl?: string
  readonly pgSourceRuntime?: PostgresqlDatabaseRuntime
  readonly catalogCache: HistoryCatalogCache
  acquirePgTarget?(request: {
    readonly generationId: string
    readonly now: number
  }): Promise<StandaloneV3ConversionTarget>
  releasePgTarget?(handle: StandaloneV3ConversionTarget): Promise<void>
  close(): Promise<void>
}

function quotePgIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

/**
 * RFC-704 T3a: Reset a pooled PostgreSQL Q3 conversion target database back to exact clean
 * post-`installConversionHistoryHead` state (drop any attached deferred FK constraints in
 * `agent_workflow`, truncate dirty `agent_workflow` tables/sequences and mutable
 * `agent_workflow_meta` tables while preserving `schema_history` and `schema_migrations`, then
 * re-seed `first_write` and `schema_history.applied_at` for the new generation).
 */
async function resetPooledQ3PgTarget(
  handle: StandaloneV3ConversionTarget,
  generationId: string,
  now: number,
): Promise<void> {
  await handle.target.execute(
    `DO $$
     DECLARE r RECORD;
     BEGIN
       FOR r IN
         SELECT c.relname, con.conname
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'agent_workflow' AND con.contype = 'f'
       LOOP
         EXECUTE format('ALTER TABLE agent_workflow.%I DROP CONSTRAINT IF EXISTS %I', r.relname, r.conname);
       END LOOP;
     END $$`,
  )
  const [dirtyBusinessRows, mutableMetaRows, allSeqRows] = await Promise.all([
    handle.target.execute(
      `SELECT c.relname
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'agent_workflow'
         AND c.relkind IN ('r', 'p')
         AND (c.relkind = 'p' OR pg_catalog.pg_relation_size(c.oid) > 0)`,
    ),
    handle.target.execute(
      `SELECT c.relname
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'agent_workflow_meta'
         AND c.relkind IN ('r', 'p')
         AND c.relname NOT IN ('schema_history', 'schema_migrations')`,
    ),
    handle.target.execute(
      `SELECT s.schemaname, s.sequencename, s.start_value::text AS start_value,
              tn.nspname AS owner_schema, tc.relname AS owner_table
       FROM pg_catalog.pg_sequences s
       JOIN pg_catalog.pg_namespace sn ON sn.nspname = s.schemaname
       JOIN pg_catalog.pg_class sc ON sc.relnamespace = sn.oid AND sc.relname = s.sequencename AND sc.relkind = 'S'
       LEFT JOIN pg_catalog.pg_depend d ON d.objid = sc.oid AND d.deptype IN ('a', 'i')
       LEFT JOIN pg_catalog.pg_class tc ON tc.oid = d.refobjid
       LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
       WHERE s.schemaname IN ('agent_workflow', 'agent_workflow_meta')`,
    ),
  ])
  const tablesToTruncate = new Set<string>()
  for (const row of dirtyBusinessRows) {
    tablesToTruncate.add(`"agent_workflow".${quotePgIdent(String(row['relname']))}`)
  }
  for (const row of mutableMetaRows) {
    tablesToTruncate.add(`"agent_workflow_meta".${quotePgIdent(String(row['relname']))}`)
  }
  const unownedSequences: string[] = []
  if (allSeqRows.length > 0) {
    const seqSql = allSeqRows
      .map((row, idx) => {
        const schema = String(row['schemaname'])
        const name = String(row['sequencename'])
        return `SELECT ${idx} AS idx, last_value::text AS last_value, is_called FROM ${quotePgIdent(schema)}.${quotePgIdent(name)}`
      })
      .join(' UNION ALL ')
    const seqStates = await handle.target.execute(seqSql)
    const stateByIdx = new Map<number, { lastValue: string; isCalled: boolean }>()
    for (const row of seqStates) {
      stateByIdx.set(Number(row['idx']), {
        lastValue: String(row['last_value']),
        isCalled: Boolean(row['is_called']),
      })
    }
    for (let idx = 0; idx < allSeqRows.length; idx += 1) {
      const row = allSeqRows[idx]!
      const schema = String(row['schemaname'])
      const name = String(row['sequencename'])
      const startValue = String(row['start_value'])
      const state = stateByIdx.get(idx)
      if (state && state.lastValue === startValue && !state.isCalled) continue
      const ownerSchema = row['owner_schema'] ? String(row['owner_schema']) : null
      const ownerTable = row['owner_table'] ? String(row['owner_table']) : null
      if (
        (ownerSchema === 'agent_workflow' || ownerSchema === 'agent_workflow_meta') &&
        ownerTable &&
        !(
          ownerSchema === 'agent_workflow_meta' &&
          (ownerTable === 'schema_history' || ownerTable === 'schema_migrations')
        )
      ) {
        tablesToTruncate.add(`${quotePgIdent(ownerSchema)}.${quotePgIdent(ownerTable)}`)
      } else {
        unownedSequences.push(`${quotePgIdent(schema)}.${quotePgIdent(name)}`)
      }
    }
  }
  if (tablesToTruncate.size > 0) {
    await handle.target.execute(
      `TRUNCATE TABLE ${[...tablesToTruncate].join(', ')} RESTART IDENTITY CASCADE`,
    )
  }
  for (const seq of unownedSequences) {
    await handle.target.execute(`ALTER SEQUENCE ${seq} RESTART`)
  }
  await handle.target.transaction(async (tx) => {
    await tx.execute(
      'INSERT INTO "agent_workflow_meta"."first_write" (generation_id, first_live_write_at) VALUES ($1, NULL)',
      [generationId],
    )
    await tx.execute('UPDATE "agent_workflow_meta"."schema_history" SET applied_at = $1', [now])
  })
}

/**
 * RFC-690 P1-10: Build one read-only epoch-1 `'head'` source database + manifest per provider
 * in `beforeAll`, configured with `poolMax >= 4` on PostgreSQL so concurrent Q3 boundary cases
 * can each reserve an independent `VersionedSourceReader` connection with zero contention.
 */
export async function createQ3SharedSource(provider: DatabaseProvider): Promise<Q3SharedSource> {
  const history = await loadFrozenEpoch1History()
  const headVersion = history.postgresql.head
  const head = createHistoryVersion({ registry: persistenceSchema, slug: 'baseline' })
  const sourceRoot = mkdtempSync(join(tmpdir(), 'aw-q3-shared-source-'))

  if (provider === 'sqlite') {
    const sqlitePath = join(sourceRoot, 'source.sqlite')
    const db = openV3SqliteDatabase(sqlitePath)
    try {
      await installFrozenSqlite(db, headVersion.sqliteMigrations.length)
      const native = sqliteHistoryConnection(db)
      const v1Stub = {
        provider: 'sqlite' as const,
        native,
        table: (name: string) => `"${name}"`,
      } as unknown as V1Harness
      const v2Stub = {
        sourceHarness: v1Stub,
        write: (table: string, rows: Parameters<typeof writeV2SourceRows>[2]) =>
          writeV2SourceRows(v1Stub, table, rows),
      } as unknown as V2Harness
      await seedRequiredRows(v2Stub)
      await seedSimpleTask(v2Stub, 'q3-retained-task', 'done')
      await v2Stub.write('maintenance_state', [
        { key: 'q3-byte-proof', value: ' { "原文": "retained" }\r\n', updated_at: 123 },
      ])
      for (const entry of Q3_RETAINED_CONFIGURATIONS) {
        await v2Stub.write(entry.table, [
          frozenValues(entry.table, {
            id: 'q3-shared-employee-id',
            name: 'same retained name',
            draft_json: entry.draft,
            created_at: 23,
            updated_at: 29,
          }),
        ])
      }
    } finally {
      db.close()
    }
    const manifest = await prepareRfc395SourceManifest({
      provider: 'sqlite',
      build(original, { history: h, postgresqlMajor, cacheKey }) {
        const key = cacheKey ?? `sqlite:${h.chainDigest}:${postgresqlMajor}`
        let pending = q3SourceManifestCache.get(key)
        if (!pending) {
          pending = original().catch((error: unknown) => {
            q3SourceManifestCache.delete(key)
            throw error
          })
          q3SourceManifestCache.set(key, pending)
        }
        return pending
      },
    })
    return {
      provider: 'sqlite',
      head,
      metaTables: EPOCH2_META_TABLES,
      manifest,
      sqlitePath,
      catalogCache: new HistoryCatalogCache(async () => {
        throw new Error('SQLite Q3 fixture does not load PostgreSQL history catalogs')
      }),
      async close() {
        rmSync(sourceRoot, { recursive: true, force: true })
      },
    }
  }

  const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
  const baseUrl = urlEnv ? process.env[urlEnv] : undefined
  if (!baseUrl) {
    rmSync(sourceRoot, { recursive: true, force: true })
    throw new Error('Q3 PostgreSQL tests require AW_TEST_POSTGRESQL_URL or RFC357_DATABASE_URL')
  }

  let sourceDb: FixtureDatabase | undefined
  let sourceRuntime: PostgresqlDatabaseRuntime | undefined
  let refDb: FixtureDatabase | undefined
  let refRuntime: PostgresqlDatabaseRuntime | undefined

  try {
    const ensureReferencePool = async () => {
      if (!refRuntime) {
        refDb = await createRfc395FixtureDatabase(baseUrl)
        refRuntime = migrationPostgresqlRuntime(
          createRfc395FixtureRuntime({
            generationId: 'dbg_q3_shared_ref',
            config: {
              provider: 'postgresql',
              urlEnv: 'Q3_SHARED_REF_URL',
              poolMax: 2,
              connectTimeoutMs: 10_000,
              statementTimeoutMs: 30_000,
              idleTimeoutMs: 30_000,
            },
            env: { Q3_SHARED_REF_URL: refDb.url },
          }),
        )
      }
      return refRuntime.providerPool('migration')
    }

    const templateKey = `${history.chainDigest}:${headVersion.plan.digest}:${headVersion.sqliteMigrations.length}`
    const [manifest, clonedSourceDb] = await Promise.all([
      prepareRfc395SourceManifest({
        provider: 'postgresql',
        ensureReferencePool,
        identityUrl: baseUrl,
        build(original, { history: h, postgresqlMajor, cacheKey }) {
          const key = cacheKey ?? `postgresql:${h.chainDigest}:${postgresqlMajor}`
          let pending = q3SourceManifestCache.get(key)
          if (!pending) {
            pending = original().catch((error: unknown) => {
              q3SourceManifestCache.delete(key)
              throw error
            })
            q3SourceManifestCache.set(key, pending)
          }
          return pending
        },
      }),
      cloneOrBuildEpoch1ClusterTemplateDatabase(baseUrl, templateKey, async (freshDb) => {
        const buildRuntime = migrationPostgresqlRuntime(
          createRfc395FixtureRuntime({
            generationId: 'dbg_q3_shared_source_tpl',
            config: {
              provider: 'postgresql',
              urlEnv: 'Q3_SHARED_SOURCE_TPL_URL',
              poolMax: 2,
              connectTimeoutMs: 10_000,
              statementTimeoutMs: 60_000,
              idleTimeoutMs: 30_000,
            },
            env: { Q3_SHARED_SOURCE_TPL_URL: freshDb.url },
          }),
        )
        try {
          await migratePostgresqlSchema({
            runtime: buildRuntime,
            headContract: frozenEpoch1Contract,
            plan: headVersion.plan,
          })
        } finally {
          await buildRuntime.close()
        }
      }),
    ])
    sourceDb = clonedSourceDb
    sourceRuntime = migrationPostgresqlRuntime(
      createRfc395FixtureRuntime({
        generationId: 'dbg_q3_shared_source',
        config: {
          provider: 'postgresql',
          urlEnv: 'Q3_SHARED_SOURCE_URL',
          // >= 12 connections so 4 concurrent VersionedSourceReaders each hold an independent
          // reserved connection without ROLLBACK/BEGIN contention.
          poolMax: 12,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 60_000,
          idleTimeoutMs: 30_000,
        },
        env: { Q3_SHARED_SOURCE_URL: sourceDb.url },
      }),
    )

    const native = postgresqlHistoryConnection(sourceRuntime.providerPool())
    const v1Stub = {
      provider: 'postgresql' as const,
      native,
      table: (name: string) => `"agent_workflow"."${name}"`,
    } as unknown as V1Harness
    const v2Stub = {
      sourceHarness: v1Stub,
      write: (table: string, rows: Parameters<typeof writeV2SourceRows>[2]) =>
        writeV2SourceRows(v1Stub, table, rows),
    } as unknown as V2Harness
    await seedFrozenPostgresqlSource(v2Stub, headVersion)
    await seedRequiredRows(v2Stub)
    await seedSimpleTask(v2Stub, 'q3-retained-task', 'done')
    await v2Stub.write('maintenance_state', [
      { key: 'q3-byte-proof', value: ' { "原文": "retained" }\r\n', updated_at: 123 },
    ])
    for (const entry of Q3_RETAINED_CONFIGURATIONS) {
      await v2Stub.write(entry.table, [
        frozenValues(entry.table, {
          id: 'q3-shared-employee-id',
          name: 'same retained name',
          draft_json: entry.draft,
          created_at: 23,
          updated_at: 29,
        }),
      ])
    }

    const activeSourceRuntime = sourceRuntime
    const catalogCache = new HistoryCatalogCache(() =>
      loadV3HistoryCatalog({
        sourceUrl: baseUrl,
        head,
        pool: activeSourceRuntime.providerPool(),
      }),
    )

    const allPgTargets = new Set<StandaloneV3ConversionTarget>()
    const idlePgTargets: StandaloneV3ConversionTarget[] = []
    let closingTargets = false

    const acquirePgTarget = async (request: {
      readonly generationId: string
      readonly now: number
    }): Promise<StandaloneV3ConversionTarget> => {
      while (idlePgTargets.length > 0) {
        const candidate = idlePgTargets.pop()!
        try {
          await resetPooledQ3PgTarget(candidate, request.generationId, request.now)
          return candidate
        } catch {
          allPgTargets.delete(candidate)
          await candidate.close().catch(() => {})
        }
      }
      const created = await installStandaloneV3ConversionTarget({
        provider: 'postgresql',
        sourceUrl: baseUrl,
        head,
        metaTables: EPOCH2_META_TABLES,
        generationId: request.generationId,
        now: request.now,
      })
      allPgTargets.add(created)
      return created
    }

    const releasePgTarget = async (handle: StandaloneV3ConversionTarget): Promise<void> => {
      if (closingTargets || !allPgTargets.has(handle)) {
        allPgTargets.delete(handle)
        await handle.close()
        return
      }
      idlePgTargets.push(handle)
    }

    return {
      provider: 'postgresql',
      head,
      metaTables: EPOCH2_META_TABLES,
      manifest,
      pgSourceUrl: baseUrl,
      pgSourceRuntime: activeSourceRuntime,
      catalogCache,
      acquirePgTarget,
      releasePgTarget,
      async close() {
        closingTargets = true
        const targets = [...allPgTargets]
        allPgTargets.clear()
        idlePgTargets.length = 0
        try {
          await Promise.allSettled(targets.map((target) => target.close()))
          await closePostgresqlFixtureDatabases(
            [sourceRuntime, refRuntime].filter((r) => r !== undefined),
            [sourceDb, refDb].filter((d) => d !== undefined),
          )
        } finally {
          rmSync(sourceRoot, { recursive: true, force: true })
        }
      },
    }
  } catch (error) {
    await closePostgresqlFixtureDatabases(
      [sourceRuntime, refRuntime].filter((r) => r !== undefined),
      [sourceDb, refDb].filter((d) => d !== undefined),
    ).catch(() => {})
    rmSync(sourceRoot, { recursive: true, force: true })
    throw error
  }
}

/**
 * RFC-690 P1-10: Build a fully isolated per-case Q3 switch fixture backed by the shared read-only
 * source DB, with its own independent `VersionedSourceReader`, independent cloned target DB, and
 * independent switch journal/pointer directory.
 */
export async function q3SwitchFixtureFromSharedSource(shared: Q3SharedSource, restore = false) {
  const provider = shared.provider
  const caseHome = mkdtempSync(join(tmpdir(), 'aw-q3-case-'))
  const operationRoot = join(caseHome, 'op')
  mkdirSync(operationRoot, { recursive: true })
  const sourceWatch = createSourceWatch()
  const reader =
    provider === 'sqlite'
      ? await openV1Epoch1SourceReader({
          provider: 'sqlite',
          path: shared.sqlitePath!,
          manifest: shared.manifest,
          operationRoot,
          watch: sourceWatch,
        })
      : await openV1Epoch1SourceReader({
          provider: 'postgresql',
          runtime: shared.pgSourceRuntime!,
          manifest: shared.manifest,
          contentRoot: operationRoot,
          watch: sourceWatch,
        })

  let targetHandle: StandaloneV3ConversionTarget | undefined
  const f = makeSwitchFixture()

  try {
    const preflight = await reader.preflight()
    const content = new FakeContentInventory()
    const artifacts = new Map<string, Uint8Array>()
    const bootUpgradeFacts = await composeBootUpgradeEnvironment({
      async open() {
        return null
      },
    }).capture({
      stage: 'plan',
      source: {
        reader,
        preflight,
        preUpgrade: null,
        watermark: preflight.watermark,
        evidenceRoot: null,
        async close() {},
      },
      content,
      root: {
        kind: 'app-home',
        root: operationRoot,
        runsSupplied: false,
        objects: 'none',
      },
      manifest: {
        version: 1,
        roots: [],
        files: [],
        objects: [],
        databaseTrees: [],
        digest: valueDigest([]),
      },
      async readArtifact(name) {
        return artifacts.get(name) ?? null
      },
      async writeArtifact(name, bytes) {
        artifacts.set(name, bytes)
      },
    })
    const input = composeConversionInput({
      source: reader,
      preflight,
      content,
      scratchRoot: join(caseHome, 'scratch'),
      planTime: 123,
      chunkLimit: 17,
      targetGeneration: 'dbg_v3_target_fixture',
      candidateBuild: 'rfc395-v2-core-c',
      sourceBackupId: null,
      contentManifestDigest: 'fixture:no-content',
      bootUpgradeFacts,
    })

    const requireTarget = (): ConversionTargetConnection => {
      if (!targetHandle) throw new Error('Q3 standalone target database was not created yet')
      return targetHandle.target
    }

    const connection: ConversionTargetConnection = {
      get provider() {
        return provider
      },
      execute: (...args) => requireTarget().execute(...args),
      transaction: (...args) => requireTarget().transaction(...args),
      async close() {},
    }
    const frozen = {
      reader: input.source,
      preflight: input.preflight,
      preUpgrade: null,
      watermark: input.preflight.watermark,
      evidenceRoot: null,
      async close() {},
    }
    f.deps.source = {
      async discover() {
        return frozen
      },
      async freeze() {
        await input.source.assertUnchanged(input.preflight)
        return frozen
      },
    }
    const installation = f.deps.installation
    f.deps.installation = async () => {
      const result = await installation()
      return {
        ...result,
        facts: { ...result.facts, provider },
        source:
          provider === 'sqlite'
            ? result.source
            : { kind: 'postgresql-database' as const, profileRef: 'env:SOURCE_URL' },
      }
    }
    f.deps.targetContractDigest = shared.head.contract.contract.digest
    f.deps.targetPlanDigest = (p) => shared.head[p].digest
    f.deps.targetEvidence = async (id) =>
      targetHandle ? readEpochTargetEvidence(connection, id) : null
    const backup = f.deps.backup.create
    f.deps.backup.create = async (request) => ({
      ...(await backup(request)),
      kind: restore
        ? 'immutable-backup-source'
        : provider === 'sqlite'
          ? 'sqlite-vacuum'
          : 'postgresql-logical',
    })
    f.deps.conversionPlan = (request) => planConversion(epochConversionInput(rules, request))
    f.deps.conversion = {
      bootUpgradeEnvironment: composeBootUpgradeEnvironment({
        async open() {
          return null
        },
      }),
      async dryRun(request) {
        const sink = createDryRunSink()
        await runConversion(epochConversionInput(rules, request), sink)
        return sink.result
      },
      run: (request, sink) => runConversion(epochConversionInput(rules, request), sink),
    }
    const open = (generationId: string) =>
      createTargetGenerationHandle({
        target: connection,
        generationId,
        registry: persistenceSchema,
        head: shared.head,
        catalogCache: shared.catalogCache,
        now: () => f.control.clock,
        receiptStorage: 'artifact-port',
        faults: f.deps.faults,
      })
    f.deps.target = {
      async preflight({ location }) {
        return {
          provider,
          location,
          fingerprint: 'q3-independent-native-target',
          empty: true,
          postgresqlMajor: null,
          encoding: 'UTF8',
          collation: 'C',
          canCreate: true,
          availableBytes: null,
          blocks: [],
        }
      },
      async create(request) {
        if (targetHandle) {
          const prev = targetHandle
          targetHandle = undefined
          if (provider === 'postgresql' && shared.releasePgTarget) {
            await shared.releasePgTarget(prev)
          } else {
            await prev.close()
          }
        }
        targetHandle =
          provider === 'postgresql' && shared.acquirePgTarget
            ? await shared.acquirePgTarget({
                generationId: request.generationId,
                now: request.now,
              })
            : await installStandaloneV3ConversionTarget({
                provider,
                sourceUrl: shared.pgSourceUrl,
                sqlitePath: join(caseHome, 'databases', request.generationId, 'db.sqlite'),
                head: shared.head,
                metaTables: shared.metaTables,
                generationId: request.generationId,
                now: request.now,
              })
        await createMigrationMetaStore({ target: connection, registry: persistenceSchema }).insert(
          'generations',
          {
            generationId: request.generationId,
            schemaEpoch: 2,
            role: request.role,
            state: 'prepared',
            provider: request.provider,
            operationId: request.operationId,
            runId: request.runId,
            sourceGenerationId: request.sourceGenerationId,
            contractDigest: shared.head.contract.contract.digest,
            planDigest: shared.head[request.provider].digest,
            activationReceiptDigest: null,
            createdAt: request.now,
            activatedAt: null,
            retiredAt: null,
          },
        )
        return open(request.generationId)
      },
      async open({ generationId }) {
        if (!targetHandle || !(await readEpochTargetEvidence(connection, generationId)))
          throw new Error('v3-target-generation-missing')
        return open(generationId)
      },
      async discard() {
        throw new Error('Q3 phase suite never discards its native target')
      },
      async retire() {
        throw new Error('Q3 phase suite never retires its native target')
      },
    }
    if (restore) {
      const root = join(f.root, 'backup')
      mkdirSync(join(root, 'skills'), { recursive: true })
      writeFileSync(join(root, 'skills/proof'), Buffer.from([0xef, 0xbb, 0xbf, 0, 255]))
      writeFileSync(join(root, 'config.json'), '{"restored":true}\n')
      mkdirSync(join(f.root, 'skills'), { recursive: true })
      writeFileSync(join(f.root, 'skills/original'), 'retained original')
      writeFileSync(join(f.root, 'config.json'), '{"installed":true}\n')
      f.deps.unpackBackup = async () => ({
        sourceKind: provider === 'sqlite' ? 'sqlite-backup' : 'logical-backup',
        root,
        digest: fixtureDigest,
      })
    }

    return {
      ...f,
      retainedConfigurations: [...Q3_RETAINED_CONFIGURATIONS],
      reopen: () => createEpochSwitchApplication(f.deps),
      initialPlan: () =>
        restore
          ? createEpochSwitchApplication(f.deps).restoreBackup({
              artifact: 'q3-backup',
              restoreConfig: true,
              target: {
                provider,
                ...(provider === 'postgresql' ? { urlEnv: 'TARGET_URL' } : {}),
              },
            })
          : createEpochSwitchApplication(f.deps).plan({
              target: {
                provider,
                ...(provider === 'postgresql' ? { urlEnv: 'TARGET_URL' } : {}),
              },
            }),
      async rows(table: string) {
        return connection.execute(
          `SELECT * FROM ${provider === 'postgresql' ? 'agent_workflow.' : ''}${table}`,
        )
      },
      async generations() {
        return connection.execute(`SELECT * FROM ${metaTableName(provider, 'generations')}`)
      },
      assertSourceUnchanged: () => input.source.assertUnchanged(input.preflight),
      async close() {
        const currentTarget = targetHandle
        targetHandle = undefined
        const results = await Promise.allSettled([
          reader.close(),
          currentTarget
            ? provider === 'postgresql' && shared.releasePgTarget
              ? shared.releasePgTarget(currentTarget)
              : currentTarget.close()
            : Promise.resolve(),
        ])
        sourceWatch.close()
        f.close()
        rmSync(caseHome, { recursive: true, force: true })
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason as unknown] : [],
        )
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) throw new AggregateError(errors, 'Q3 case fixture cleanup')
      },
    }
  } catch (error) {
    const currentTarget = targetHandle
    targetHandle = undefined
    await Promise.allSettled([
      reader.close(),
      currentTarget
        ? provider === 'postgresql' && shared.releasePgTarget
          ? shared.releasePgTarget(currentTarget)
          : currentTarget.close()
        : Promise.resolve(),
    ])
    sourceWatch.close()
    f.close()
    rmSync(caseHome, { recursive: true, force: true })
    throw error
  }
}
