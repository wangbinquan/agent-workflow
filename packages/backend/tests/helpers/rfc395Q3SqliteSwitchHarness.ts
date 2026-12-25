// RFC-705 T2a: Pure-SQLite Q-3 switch harness (zero PostgreSQL transitive imports so the 3
// SQLite Q-3 phase suites run outside `--pg-workers` slots while executing the exact same
// durable phase boundary assertions as the PostgreSQL Q-3 suites).
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { composeBootUpgradeEnvironment, composeConversionInput } from '@/bootstrap/conversionRules'
import { createEpochSwitchApplication } from '@/modules/system-operations/application/epochSwitch/application'
import { epochConversionInput } from '@/modules/system-operations/infrastructure/epochSwitch/conversionSteps'
import { createDryRunSink } from '@/modules/system-operations/infrastructure/epochSwitch/dryRunSink'
import { createMigrationMetaStore } from '@/modules/system-operations/infrastructure/epochSwitch/metaStore'
import { readEpochTargetEvidence } from '@/modules/system-operations/infrastructure/epochSwitch/installationProbe'
import { createTargetGenerationHandle } from '@/modules/system-operations/infrastructure/epochSwitch/targetGeneration'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import { runConversion } from '@/platform/persistence/migration/conversion/engine'
import { valueDigest } from '@/platform/persistence/migration/conversion/digest'
import { planConversion } from '@/platform/persistence/migration/conversion/plan'
import { createSourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { openFrozenSource } from '@/platform/persistence/migration/freeze/sourceAccess'
import { loadSqliteSourceManifestWithOptionalTestCache } from '@/platform/persistence/migration/freeze/sqliteSourceManifest'
import type { SupportedSourceManifest } from '@/platform/persistence/migration/supportedSources'
import type { ConversionTargetConnection } from '@/platform/persistence/migration/run/types'
import { installConversionTarget } from '@/platform/persistence/migration/target/install'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import { HistoryCatalogCache } from '@/platform/persistence/schema/history/catalog'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { sqliteHistoryConnection } from '@/platform/persistence/schema/history/connection'
import {
  metaTableName,
  type MetaTableDeclaration,
} from '@/platform/persistence/schema/history/meta'
import type { HistoryStatement, HistoryVersion } from '@/platform/persistence/schema/history/types'
import { materializeFrozenEpoch1Sqlite, openFrozenTestSqlite } from './rfc398FrozenSqliteFixture'
import { writeV2SourceRows } from './rfc395V2SourceRows'
import { seedRequiredRows, seedSimpleTask } from './rfc395V2/integrationFixtures'
import { FakeContentInventory, frozenValues } from './rfc395V2/contentFixtures'
import { makeSwitchFixture, fixtureDigest } from './rfc395V3SwitchFixture'

const Q3_RETAINED_CONFIGURATIONS = [
  { table: 'digital_employees', draft: ' { "legacy-development": true }\r\n' },
  { table: 'employee_definitions', draft: ' { "employee-os": true }\n' },
] as const

/** The conversion rules of this release, which a run converts with. */
const rules = { conversionInput: composeConversionInput }

const Q3_SQLITE_TEMPLATE_GENERATION_ID = 'dbg_q3_sqlite_template_v1'

interface SqliteTargetTemplate {
  readonly path: string
  readonly deferred: readonly HistoryStatement[]
}

const sqliteManifestCache = new Map<string, Promise<SupportedSourceManifest>>()
const sqliteTargetTemplateCache = new Map<string, Promise<SqliteTargetTemplate>>()
let sqliteTargetTemplateRoot: string | undefined

function ensureSqliteTargetTemplateRoot(): string {
  if (!sqliteTargetTemplateRoot) {
    sqliteTargetTemplateRoot = mkdtempSync(join(tmpdir(), 'aw-q3-sqlite-target-tpl-'))
    process.once('exit', () => {
      if (sqliteTargetTemplateRoot) {
        rmSync(sqliteTargetTemplateRoot, { recursive: true, force: true })
        sqliteTargetTemplateRoot = undefined
      }
    })
  }
  return sqliteTargetTemplateRoot
}

function wrapSqliteTarget(sqlitePath: string): {
  readonly target: ConversionTargetConnection
  readonly checkpoint: () => void
} {
  const database = openFrozenTestSqlite(sqlitePath)
  database.exec('PRAGMA foreign_keys = ON')
  const native = sqliteHistoryConnection(database)
  let closed = false
  return {
    checkpoint: () => {
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    },
    target: {
      ...native,
      async transaction(work) {
        database.exec('BEGIN IMMEDIATE')
        try {
          const result = await work(native)
          database.exec('COMMIT')
          return result
        } catch (error) {
          database.exec('ROLLBACK')
          throw error
        }
      },
      async close() {
        if (closed) return
        closed = true
        database.close()
      },
    },
  }
}

function getOrBuildSqliteTargetTemplate(
  head: HistoryVersion,
  metaTables: readonly MetaTableDeclaration[],
): Promise<SqliteTargetTemplate> {
  const key = `${head.sqlite.digest}:${digestSchemaContract(metaTables)}`
  let pending = sqliteTargetTemplateCache.get(key)
  if (!pending) {
    pending = (async () => {
      const root = ensureSqliteTargetTemplateRoot()
      const templatePath = join(
        root,
        `${createHash('sha256').update(key).digest('hex').slice(0, 16)}.sqlite`,
      )
      const wrapped = wrapSqliteTarget(templatePath)
      try {
        const { deferred } = await installConversionTarget(wrapped.target, {
          head,
          metaTables,
          generationId: Q3_SQLITE_TEMPLATE_GENERATION_ID,
          now: 1,
        })
        wrapped.checkpoint()
        return { path: templatePath, deferred }
      } finally {
        await wrapped.target.close()
        rmSync(`${templatePath}-wal`, { force: true })
        rmSync(`${templatePath}-shm`, { force: true })
      }
    })().catch((error) => {
      sqliteTargetTemplateCache.delete(key)
      throw error
    })
    sqliteTargetTemplateCache.set(key, pending)
  }
  return pending
}

async function installQ3SqliteTarget(request: {
  readonly sqlitePath: string
  readonly head: HistoryVersion
  readonly metaTables: readonly MetaTableDeclaration[]
  readonly generationId: string
  readonly now: number
}): Promise<{ readonly target: ConversionTargetConnection; close(): Promise<void> }> {
  mkdirSync(dirname(request.sqlitePath), { recursive: true })
  const template = await getOrBuildSqliteTargetTemplate(request.head, request.metaTables)
  copyFileSync(template.path, request.sqlitePath)
  const { target } = wrapSqliteTarget(request.sqlitePath)
  try {
    await target.transaction(async (tx) => {
      await tx.execute(
        'UPDATE "aw_meta_first_write" SET generation_id = ? WHERE generation_id = ?',
        [request.generationId, Q3_SQLITE_TEMPLATE_GENERATION_ID],
      )
      await tx.execute('UPDATE "aw_meta_schema_history" SET applied_at = ?', [request.now])
    })
    return { target, close: () => target.close() }
  } catch (error) {
    await target.close().catch(() => {})
    throw error
  }
}

export interface Q3SqliteSharedSource {
  readonly head: HistoryVersion
  readonly metaTables: readonly MetaTableDeclaration[]
  readonly manifest: SupportedSourceManifest
  readonly sqlitePath: string
  readonly catalogCache: HistoryCatalogCache
  close(): Promise<void>
}

export async function createQ3SqliteSharedSource(): Promise<Q3SqliteSharedSource> {
  const head = createHistoryVersion({ registry: persistenceSchema, slug: 'baseline' })
  const sourceRoot = mkdtempSync(join(tmpdir(), 'aw-q3-sqlite-shared-source-'))
  try {
    const sqlitePath = join(sourceRoot, 'source.sqlite')
    await materializeFrozenEpoch1Sqlite(sqlitePath)
    const db = openFrozenTestSqlite(sqlitePath)
    try {
      const native = sqliteHistoryConnection(db)
      const v1Stub = {
        provider: 'sqlite' as const,
        native,
        table: (name: string) => `"${name}"`,
      } as Parameters<typeof writeV2SourceRows>[0]
      const v2Stub = {
        sourceHarness: v1Stub,
        write: (table: string, rows: Parameters<typeof writeV2SourceRows>[2]) =>
          writeV2SourceRows(v1Stub, table, rows),
      } as Parameters<typeof seedRequiredRows>[0]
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
    const cacheKey = process.env.AW_TEST_FIXTURE_CACHE_DIR ?? ''
    let pendingManifest = sqliteManifestCache.get(cacheKey)
    if (!pendingManifest) {
      pendingManifest = loadSqliteSourceManifestWithOptionalTestCache(process.env).catch((err) => {
        sqliteManifestCache.delete(cacheKey)
        throw err
      })
      sqliteManifestCache.set(cacheKey, pendingManifest)
    }
    const manifest = await pendingManifest
    return {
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
  } catch (error) {
    rmSync(sourceRoot, { recursive: true, force: true })
    throw error
  }
}

export async function q3SqliteSwitchFixtureFromSharedSource(
  shared: Q3SqliteSharedSource,
  restore = false,
) {
  const caseHome = mkdtempSync(join(tmpdir(), 'aw-q3-sqlite-case-'))
  const operationRoot = join(caseHome, 'op')
  mkdirSync(operationRoot, { recursive: true })
  const sourceWatch = createSourceWatch()
  const sourceHandle = await openFrozenSource({
    location: {
      kind: 'sqlite-file',
      path: shared.sqlitePath,
      pointerPath: join(dirname(shared.sqlitePath), 'database-generation.json'),
    },
    manifest: shared.manifest,
    operationRoot,
    emptyTables: [],
    watch: sourceWatch,
  })
  const reader = sourceHandle.reader

  let targetHandle:
    | { readonly target: ConversionTargetConnection; close(): Promise<void> }
    | undefined
  const f = makeSwitchFixture()

  try {
    const preflight = sourceHandle.preflight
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
        return 'sqlite' as const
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
        facts: { ...result.facts, provider: 'sqlite' as const },
      }
    }
    f.deps.targetContractDigest = shared.head.contract.contract.digest
    f.deps.targetPlanDigest = (p) => shared.head[p].digest
    f.deps.targetEvidence = async (id) =>
      targetHandle ? readEpochTargetEvidence(connection, id) : null
    const backup = f.deps.backup.create
    f.deps.backup.create = async (request) => ({
      ...(await backup(request)),
      kind: restore ? 'immutable-backup-source' : 'sqlite-vacuum',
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
          provider: 'sqlite',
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
          await prev.close()
        }
        targetHandle = await installQ3SqliteTarget({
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
        sourceKind: 'sqlite-backup',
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
              target: { provider: 'sqlite' },
            })
          : createEpochSwitchApplication(f.deps).plan({
              target: { provider: 'sqlite' },
            }),
      async rows(table: string) {
        return connection.execute(`SELECT * FROM ${table}`)
      },
      async generations() {
        return connection.execute(`SELECT * FROM ${metaTableName('sqlite', 'generations')}`)
      },
      assertSourceUnchanged: () => input.source.assertUnchanged(input.preflight),
      async close() {
        const currentTarget = targetHandle
        targetHandle = undefined
        const results = await Promise.allSettled([
          sourceHandle.close(),
          currentTarget ? currentTarget.close() : Promise.resolve(),
        ])
        sourceWatch.close()
        f.close()
        rmSync(caseHome, { recursive: true, force: true })
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason as unknown] : [],
        )
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) throw new AggregateError(errors, 'Q3 SQLite case fixture cleanup')
      },
    }
  } catch (error) {
    const currentTarget = targetHandle
    targetHandle = undefined
    await Promise.allSettled([
      sourceHandle.close(),
      currentTarget ? currentTarget.close() : Promise.resolve(),
    ])
    sourceWatch.close()
    f.close()
    rmSync(caseHome, { recursive: true, force: true })
    throw error
  }
}
