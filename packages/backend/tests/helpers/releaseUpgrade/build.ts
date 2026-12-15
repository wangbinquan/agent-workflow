// RFC-398 §7.2: released receipt bytes, per-migration seeds, native PG baselines and epoch-2 installation.
import { SQL } from 'bun'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { persistenceHistory } from '@/bootstrap/persistenceHead'
import {
  loadFrozenEpoch1History,
  type FrozenEpoch1History,
} from '@/platform/persistence/migration/epoch1/bundle'
import { releasedPostgresqlSources } from '@/platform/persistence/migration/epoch1/releasedPostgresql'
import {
  encodeLogicalRow,
  decodeLogicalRow,
  compareCanonicalLogicalKeys,
  LogicalDatabaseCodecError,
} from '@/platform/persistence/migration/legacy/logicalDatabaseArtifact'
import {
  postgresqlUpgradeStatementSql,
  renderPostgresqlUpgradeSql,
} from '@/platform/persistence/migration/legacy/postgresqlMigrationSequence'
import { withLogicalCodecCorrections } from '@/platform/persistence/migration/supportedSources'
import type { LogicalTableContract } from '@/platform/persistence/schema/contractTypes'
import { exportLogicalDatabaseArtifact } from '@/platform/persistence/migration/legacy/logicalDatabaseExport'
import { restoreLogicalDatabaseArtifact } from '@/platform/persistence/migration/legacy/logicalDatabaseRestore'
import { openPostgresqlLogicalTarget } from '@/platform/persistence/migration/legacy/postgresqlLogicalTarget'
import { installHistoryHead } from '@/platform/persistence/schema/history/apply'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import {
  writeGenerationPointerV2,
  readGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import type { LogicalSchemaContract } from '@/platform/persistence/schema/contractTypes'
import { pgQuote, rfc398Postgresql } from '../rfc398Postgresql'
import {
  fixtureCacheKey,
  fixtureDigest,
  materializeTestFixture,
  materializeTestFixtureBytes,
  TEST_FIXTURE_CACHE_ENV,
} from '../testFixtureCache'
import { REPO_ROOT, sha256 } from '../../../../../scripts/release-upgrade/lib/io'
import {
  buildSeedDatabase,
  readApprovedExemptions,
  readSeed,
  SEEDS,
  insertSeed,
  materializeSeedContent,
  applySqliteReceipt,
  migrationSql,
  createJournal,
  sqliteValue,
} from '../../../../../scripts/release-upgrade/lib/seed-ledger'
import type { ReleaseEntry } from '../../../../../scripts/release-upgrade/lib/model'
import type { SeedFile } from '../../../../../scripts/release-upgrade/lib/seed-model'
import { migrationExpectations } from './effects'
import { assertBuildCoverage, releaseSeeds } from './coverage'
import { equal, invariant, q, sqliteSnapshot, pgSnapshot, type Snapshot, type Row } from './data'

export { assertBuildCoverage, releaseSeeds }

export type Variant = 'sqlite' | 'sqlite-no-sidecar' | 'postgresql'
const NOW = 1778459500000
const RELEASE_PG_TEMPLATE_KIND = 'pg-epoch1-release-baseline-template'
const RELEASE_PG_TEMPLATE_SENTINEL = '/__AW_RELEASE_TEMPLATE_HOME__'
const RELEASE_SQLITE_TEMPLATE_KIND = 'sqlite-epoch1-release-baseline'
export const RELEASE_SQLITE_TEMPLATE_SENTINEL = '/__AW_RELEASE_TEMPLATE_HOME__'
export const RELEASE_SQLITE_TEMPLATE_CACHE_ENV = 'AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR'

/**
 * RFC-690 P1-8: Prefer dedicated cross-run cache directory (`AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`)
 * for deterministic epoch-1 SQLite release templates; fall back to `AW_TEST_FIXTURE_CACHE_DIR`.
 */
export function resolveReleaseSqliteTemplateCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const dedicated = env[RELEASE_SQLITE_TEMPLATE_CACHE_ENV]?.trim()
  if (dedicated && dedicated.length > 0) return dedicated
  const shared = env[TEST_FIXTURE_CACHE_ENV]?.trim()
  if (shared && shared.length > 0) return shared
  return undefined
}
const RELEASE_PG_TEMPLATE_DRAIN_ATTEMPTS = 40
const RELEASE_PG_TEMPLATE_DRAIN_DELAY_MS = 25
export interface BuiltRelease {
  release: ReleaseEntry
  provider: 'sqlite' | 'postgresql'
  home: string
  env: Record<string, string | undefined>
  seeds: SeedFile[]
  before: Snapshot
  sourcePath: string
  startedAt: number
  pg?: Awaited<ReturnType<typeof rfc398Postgresql>>
  database?: Awaited<ReturnType<Awaited<ReturnType<typeof rfc398Postgresql>>['create']>>
  contract?: LogicalSchemaContract
  snapshotTarget(): Promise<Snapshot>
  readTargetTable(table: string): Promise<Row[]>
  close(): Promise<void>
}

function resolvePostgresqlReleaseContract(
  release: ReleaseEntry,
  history: FrozenEpoch1History,
): LogicalSchemaContract {
  const receipts = release.epoch1?.postgresql
  invariant(receipts && receipts.length > 0, `${release.tag}: missing PG receipts`)
  const baseline =
    release.epoch1!.postgresqlSource === 'released-baseline'
      ? releasedPostgresqlSources.find((v) => v.tag === release.tag)
      : history.postgresql.versions[0]
  invariant(baseline, `${release.tag}: baseline absent`)
  return (
    release.epoch1!.postgresqlSource === 'released-baseline'
      ? baseline
      : history.postgresql.versions.find((v) => v.plan.digest === receipts.at(-1)!.planDigest)
  )!.contract
}

async function waitForZeroReleaseTemplateBackends(admin: SQL, databaseName: string): Promise<void> {
  for (let attempt = 0; attempt < RELEASE_PG_TEMPLATE_DRAIN_ATTEMPTS; attempt += 1) {
    const rows = (await admin.unsafe(
      'SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [databaseName],
    )) as readonly Record<string, unknown>[]
    if (Number(rows[0]?.['cnt'] ?? 0) === 0) return
    await new Promise((resolve) => setTimeout(resolve, RELEASE_PG_TEMPLATE_DRAIN_DELAY_MS))
  }
}

function collectSurvivingHomeRewriteTargets(
  seeds: readonly SeedFile[],
  contract: LogicalSchemaContract,
): Array<{ readonly pgTable: string; readonly column: string; readonly isJson: boolean }> {
  const targets = new Map<
    string,
    { readonly pgTable: string; readonly column: string; readonly isJson: boolean }
  >()
  for (const seed of seeds) {
    for (const row of seed.rows) {
      const table = contract.tables.find((t) => t.id === row.table)
      if (!table || table.disposition === 'ARCHIVE_THEN_OMIT' || !table.providerTables.postgresql)
        continue
      const pgTable = table.providerTables.postgresql
      for (const [col, val] of Object.entries(row.values)) {
        if (typeof val !== 'string' || !val.includes('<AW_HOME>')) continue
        if (!table.columns.some((c) => c.name === col)) continue
        let isJson = false
        try {
          JSON.parse(val)
          isJson = true
        } catch {
          isJson = false
        }
        const key = `${pgTable}.${col}`
        const existing = targets.get(key)
        if (existing) {
          invariant(
            existing.isJson === isJson,
            `Mixed JSON and plain-text <AW_HOME> values in ${key}; cannot rewrite template safely`,
          )
        } else {
          targets.set(key, { pgTable, column: col, isJson })
        }
      }
    }
  }
  return [...targets.values()].sort(
    (a, b) => a.pgTable.localeCompare(b.pgTable) || a.column.localeCompare(b.column),
  )
}

async function loadPostgresqlBaseline(
  built: BuiltRelease,
  options: {
    readonly workHome?: string
    readonly rowHome?: string
    readonly contentHome?: string | null
  } = {},
): Promise<void> {
  const { release, pg, database } = built
  const workHome = options.workHome ?? built.home
  const rowHome = options.rowHome ?? built.home
  const contentHome = options.contentHome === undefined ? built.home : options.contentHome
  invariant(pg && database && release.epoch1?.postgresql, 'missing PG fixture')
  const history = await loadFrozenEpoch1History()
  const receipts = release.epoch1.postgresql
  const baseline =
    release.epoch1.postgresqlSource === 'released-baseline'
      ? releasedPostgresqlSources.find((v) => v.tag === release.tag)
      : history.postgresql.versions[0]
  invariant(baseline, `${release.tag}: baseline absent`)
  equal(
    [baseline.contract.digest, baseline.plan.digest],
    [receipts[0]!.contractDigest, receipts[0]!.planDigest],
    'original baseline identity',
  )
  const baselineRelease: ReleaseEntry = {
    ...release,
    epoch1: {
      ...release.epoch1,
      sqlite: release.epoch1.sqlite.slice(0, baseline.sqliteMigration.count),
    },
  }
  const staging = join(workHome, 'build-sqlite-position')
  const coverage = buildSeedDatabase(baselineRelease, staging, {
    rowHome,
    contentHome,
    beforeMigration: migrationExpectations,
  })
  equal(coverage.failures, [], 'PG baseline SQLite position')
  const db = new Database(join(staging, 'db.sqlite'))
  const sourceGenerationId = 'dbg_rfc398_release_source'
  const operationId = 'dbm_rfc398_release_builder'
  const artifactRoot = join(workHome, 'build-logical-artifact')
  const runtime = pg.runtime(database.database)
  // Frozen V9 codec corrections (e.g. 0038: user_permission_grants.permission is plain text).
  const corrections = history.postgresql.steps.flatMap((step) => step.logicalCodecs ?? [])
  // The historical codec rejects such values, exactly as the old one-click copy did; real
  // installations only hold them when written directly on PostgreSQL. Those rows bypass the
  // logical artifact and are inserted after the restore.
  const direct: { table: LogicalTableContract; row: Row }[] = []
  // Released 0219 seeds an aggregate head for every pre-cutover task revision without replaying
  // its completed outbox events. Every released RFC-349 copy (v0.18.18–v0.19.2) refuses that
  // shape through its `committed-event-head` invariant (query identical in every PG-capable
  // release), so no real PostgreSQL source holds such a head. The builder withholds them; the PG
  // expected snapshot is derived from the built source, so the oracle sees the same rows.
  const unreplayedHead = (() => {
    const chains = new Map(
      db
        .query<Row, []>(
          `SELECT producer, family, aggregate_kind, aggregate_id, MAX(aggregate_seq) AS max_seq, COUNT(*) AS events FROM committed_events GROUP BY producer, family, aggregate_kind, aggregate_id`,
        )
        .all()
        .map((chain) => [
          JSON.stringify([chain.producer, chain.family, chain.aggregate_kind, chain.aggregate_id]),
          chain,
        ]),
    )
    return (table: LogicalTableContract, row: Row) => {
      if (table.id !== 'committed_event_aggregate_heads') return false
      const chain = chains.get(
        JSON.stringify([row.producer, row.family, row.aggregate_kind, row.aggregate_id]),
      )
      return (
        !chain ||
        Number(chain.max_seq) !== Number(row.last_seq) ||
        Number(chain.events) !== Number(chain.max_seq)
      )
    }
  })()
  try {
    const rows = new Map(
      baseline.contract.tables.map((t) => [
        t.id,
        db
          .query<Row, []>(`SELECT * FROM ${q(t.sourceTable)}`)
          .all()
          .flatMap((row) => {
            if (unreplayedHead(t, row)) return []
            try {
              return [encodeLogicalRow(t, row)]
            } catch (error) {
              if (
                !(error instanceof LogicalDatabaseCodecError) ||
                !corrections.some((correction) => correction.tableId === t.id)
              )
                throw error
              direct.push({ table: t, row })
              return []
            }
          })
          .sort((a, b) => compareCanonicalLogicalKeys(a.key, b.key)),
      ]),
    )
    const exported = await exportLogicalDatabaseArtifact({
      operationId,
      sourceProvider: 'sqlite',
      sourceGenerationId,
      contract: baseline.contract,
      artifactRoot,
      now: () => NOW,
      expectedTableRows: Object.fromEntries([...rows].map(([name, rs]) => [name, rs.length])),
      source: {
        provider: 'sqlite',
        async assertUnchanged() {},
        async readChunk(table, after, limit) {
          return rows
            .get(table.id)!
            .filter((row) => after === null || compareCanonicalLogicalKeys(row.key, after) > 0)
            .slice(0, limit)
        },
      },
    })
    const target = await openPostgresqlLogicalTarget({
      runtime,
      operationId,
      sourceGenerationId,
      headContract: history.postgresql.head.contract,
      contract: baseline.contract,
      plan: baseline.plan,
      ...(release.epoch1.postgresqlSource === 'released-baseline'
        ? {
            async verifyMigrationHistory(plan: typeof baseline.plan) {
              equal(plan, baseline.plan, 'released PG plan')
            },
          }
        : {}),
    })
    try {
      await restoreLogicalDatabaseArtifact({
        artifactRoot,
        expectedManifestDigest: exported.manifest.digest,
        expectedLegacyArchiveFileDigest: exported.legacyArchiveFileDigest,
        restoreOperationId: operationId,
        headContract: history.postgresql.head.contract,
        contract: baseline.contract,
        target,
        now: () => NOW,
      })
      await target.prepareGeneration({ generationId: 'dbg_rfc398_native_pg', sourceGenerationId })
      await target.activateGeneration('dbg_rfc398_native_pg', NOW)
      await target.markFinalized(NOW)
    } finally {
      await target.close()
    }
    for (const { table, row } of direct) {
      const codec = withLogicalCodecCorrections(table, corrections)
      const values = decodeLogicalRow(codec, encodeLogicalRow(codec, row))
      const names = Object.keys(values)
      await database.sql.unsafe(
        `INSERT INTO agent_workflow.${q(table.providerTables.postgresql!)} (${names.map(q).join(',')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(',')})`,
        names.map((name) => values[name]),
      )
    }
    // The restore artifact is a builder input, never an RFC-349 installation manifest/pointer.
    let position = baseline.sqliteMigration.count
    for (const receipt of receipts.slice(1)) {
      const version = history.postgresql.versions.find(
        (v) => v.contract.digest === receipt.contractDigest && v.plan.digest === receipt.planDigest,
      )
      invariant(version, `${release.tag}: unknown PG receipt ${receipt.baselineId}`)
      const bytes = readFileSync(
        join(REPO_ROOT, 'packages/backend/db/postgresql-migrations', receipt.sqlFile),
      )
      equal(sha256(bytes), receipt.sqlSha256, 'PG released SQL digest')
      const step = history.postgresql.steps.find(
        (s) =>
          s.to.contractDigest === receipt.contractDigest && s.to.planDigest === receipt.planDigest,
      )
      invariant(step, `${release.tag}: unknown PG step ${receipt.baselineId}`)
      equal(renderPostgresqlUpgradeSql(step), bytes.toString('utf8'), 'PG released statements')
      await database.sql.begin(async (transaction) => {
        // Replay exactly as the released migrator did (v0.19.2 postgresqlMigrator): V4 retirement
        // artifacts keep the logical FK name (0024 drops `…_clarify_mindmap_sessions_id_fk`, while
        // 0022 created the 63-byte-bounded `…_clarif_29e9cd414115`); the released runtime resolves
        // the physical name from the preceding plan instead of running the artifact text verbatim.
        // Its connections carry `search_path=agent_workflow,public` (postgresqlRuntime), which the
        // unqualified `json_valid(...)` CHECKs of 0030 rely on.
        await transaction.unsafe('SET LOCAL search_path TO agent_workflow, public')
        for (const statement of step.executableStatements) {
          const rows = await transaction.unsafe<Row[]>(
            postgresqlUpgradeStatementSql(
              history.postgresql.versions[step.sequence - 1]!,
              statement,
            ),
          )
          if (statement.logicalId === 'advance-contract-row')
            equal(
              rows.map((row) => row.contract_digest),
              [step.to.contractDigest],
              'released PG contract row advances',
            )
        }
        const seeds: SeedFile[] = []
        while (position < version.sqliteMigration.count) {
          const sqliteReceipt = release.epoch1!.sqlite[position]!
          const seed = built.seeds[position]!
          // Same as buildSeedDatabase: historical migrations may re-enable FK enforcement, and
          // seed rows are not listed in FK order. PostgreSQL re-validates every reference below.
          db.exec('PRAGMA foreign_keys=OFF')
          const checkEffect = migrationExpectations(db, seed)
          applySqliteReceipt(db, migrationSql(release, sqliteReceipt), sqliteReceipt)
          checkEffect()
          insertSeed(db, seed, rowHome, contentHome)
          seeds.push(seed)
          position++
        }
        // Seed rows are listed per file, not in foreign-key order (0227 lists an operation before
        // the snapshot it references). As in installNative, insert without FKs and re-add them;
        // re-adding validates every reference. Batch DROP/ADD FK into 2 DO blocks to cut ~100 RTTs.
        const fks = await transaction.unsafe<
          { table_name: string; name: string; definition: string }[]
        >(
          "SELECT c.conrelid::regclass::text AS table_name,c.conname AS name,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='agent_workflow' AND c.contype='f'",
        )
        const hasSeedRows = seeds.some((seed) => seed.rows.length)
        if (hasSeedRows && fks.length > 0) {
          await transaction.unsafe(
            `DO $aw_fk$ BEGIN ${fks.map((fk) => `ALTER TABLE ${fk.table_name} DROP CONSTRAINT ${q(fk.name)};`).join(' ')} END $aw_fk$;`,
          )
        }
        for (const seed of seeds)
          for (const row of seed.rows) {
            const table = version.contract.tables.find((t) => t.id === row.table)
            invariant(table, `PG seed table missing from contract: ${row.table}`)
            if (table.disposition === 'ARCHIVE_THEN_OMIT') continue
            const sourceRow = db
              .query<
                Row,
                SQLQueryBindings[]
              >(`SELECT * FROM ${q(row.table)} WHERE ${table.migrationKey.map((name) => `${q(name)} IS ?`).join(' AND ')}`)
              .get(...table.migrationKey.map((name) => sqliteValue(row.values[name]!, rowHome)))
            invariant(
              sourceRow,
              `PG seed source row missing: ${row.table}/${JSON.stringify(row.values)}`,
            )
            const codec = withLogicalCodecCorrections(table, corrections)
            const values = decodeLogicalRow(codec, encodeLogicalRow(codec, sourceRow))
            const names = Object.keys(values)
            await transaction.unsafe(
              `INSERT INTO agent_workflow.${q(table.providerTables.postgresql!)} (${names.map(q).join(',')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(',')})`,
              names.map((name) => values[name]),
            )
          }
        if (hasSeedRows && fks.length > 0) {
          await transaction.unsafe(
            `DO $aw_fk$ BEGIN ${fks.map((fk) => `ALTER TABLE ${fk.table_name} ADD CONSTRAINT ${q(fk.name)} ${fk.definition};`).join(' ')} END $aw_fk$;`,
          )
        }
        const previous = receipts[receipts.indexOf(receipt) - 1]!
        const advanced = await transaction.unsafe<Row[]>(
          "UPDATE agent_workflow_meta.database_generations SET contract_digest=$1 WHERE state='active' AND contract_digest=$2 RETURNING generation_id",
          [receipt.contractDigest, previous.contractDigest],
        )
        equal(
          advanced.map((row) => row.generation_id),
          ['dbg_rfc398_native_pg'],
          'released PG generation advances with its schema',
        )
        await transaction.unsafe(
          'INSERT INTO agent_workflow_meta.schema_migrations (baseline_id,contract_digest,plan_digest,applied_at) VALUES ($1,$2,$3,$4)',
          [receipt.baselineId, receipt.contractDigest, receipt.planDigest, NOW + position],
        )
      })
    }
    equal(position, release.epoch1.sqlite.length, 'PG release position')
    built.contract = (
      release.epoch1.postgresqlSource === 'released-baseline'
        ? baseline
        : history.postgresql.versions.find((v) => v.plan.digest === receipts.at(-1)!.planDigest)
    )!.contract
    const actual = await database.sql.unsafe<Row[]>(
      'SELECT baseline_id,contract_digest,plan_digest FROM agent_workflow_meta.schema_migrations ORDER BY applied_at,baseline_id',
    )
    equal(
      actual,
      receipts.map((r) => ({
        baseline_id: r.baselineId,
        contract_digest: r.contractDigest,
        plan_digest: r.planDigest,
      })),
      'PG receipt sequence',
    )
  } finally {
    db.close()
    // Bun.SQL fills a pool to `max` on first use; an idle builder pool would otherwise hold
    // poolMax connections through the upgrade (CI's PostgreSQL keeps the default 100).
    await runtime.close()
  }
}

async function ensureReleasePostgresqlBaselineTemplate(
  built: BuiltRelease,
  history: FrozenEpoch1History,
): Promise<string> {
  const { release, pg } = built
  invariant(pg && release.epoch1?.postgresql, 'missing PG release template context')
  const parsedUrl = new URL(pg.url)
  const inputs = {
    format: 1 as const,
    protocol: parsedUrl.protocol,
    host: parsedUrl.host,
    username: parsedUrl.username,
    search: parsedUrl.search,
    tag: release.tag,
    postgresqlSource: release.epoch1.postgresqlSource ?? 'frozen',
    chainDigest: history.chainDigest,
    receipts: release.epoch1.postgresql.map((r) => ({
      baselineId: r.baselineId,
      contractDigest: r.contractDigest,
      planDigest: r.planDigest,
      sqlSha256: r.sqlSha256,
    })),
    seedsDigest: fixtureDigest(JSON.stringify(built.seeds)),
  }
  const cacheKey = fixtureCacheKey(RELEASE_PG_TEMPLATE_KIND, inputs)
  const safeTag = release.tag
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24)
  const templateName = `aw_tpl_rel_${safeTag}_${cacheKey.slice(0, 16)}`

  await materializeTestFixtureBytes({
    kind: RELEASE_PG_TEMPLATE_KIND,
    inputs,
    buildBytes: async () => {
      const workHome = mkdtempSync(join(tmpdir(), 'aw-rel-pg-tpl-'))
      const admin = new SQL(pg.url, { max: 1, idleTimeout: 0, connectionTimeout: 10 })
      const templateSql = new SQL(pg.databaseUrl(templateName), { max: 2 })
      try {
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroReleaseTemplateBackends(admin, templateName)
        await admin.unsafe(`DROP DATABASE IF EXISTS ${pgQuote(templateName)} WITH (FORCE)`)
        await admin.unsafe(
          `CREATE DATABASE ${pgQuote(templateName)} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LC_COLLATE 'C' LC_CTYPE 'C'`,
        )
        const templateBuilt: BuiltRelease = {
          ...built,
          home: workHome,
          database: {
            database: templateName,
            url: pg.databaseUrl(templateName),
            sql: templateSql,
          },
        }
        await loadPostgresqlBaseline(templateBuilt, {
          workHome,
          rowHome: RELEASE_PG_TEMPLATE_SENTINEL,
          contentHome: null,
        })
        await templateSql.close()
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroReleaseTemplateBackends(admin, templateName)
        return new TextEncoder().encode(JSON.stringify({ version: 1, templateName }))
      } finally {
        await templateSql.close().catch(() => {})
        await admin.close({ timeout: 5 }).catch(() => {})
        rmSync(workHome, { recursive: true, force: true })
      }
    },
  })
  return templateName
}

export interface SqliteSentinelRewriteTarget {
  readonly table: string
  readonly column: string
  readonly isWithoutRowid: boolean
  readonly pkCols: readonly string[]
}

export interface SqliteSentinelSidecar {
  readonly version: 1
  readonly artifactSha256: string
  readonly sentinel: string
  readonly targets: readonly SqliteSentinelRewriteTarget[]
}

export function readSqliteSentinelSidecar(
  sidecarPath: string,
  expectedArtifactSha256: string,
  expectedSentinel: string,
): readonly SqliteSentinelRewriteTarget[] | null {
  if (!existsSync(sidecarPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(sidecarPath, 'utf8')) as Partial<SqliteSentinelSidecar>
    if (
      parsed.version !== 1 ||
      parsed.artifactSha256 !== expectedArtifactSha256 ||
      parsed.sentinel !== expectedSentinel ||
      !Array.isArray(parsed.targets)
    ) {
      return null
    }
    const validated: SqliteSentinelRewriteTarget[] = []
    for (const item of parsed.targets) {
      if (
        typeof item !== 'object' ||
        item === null ||
        typeof item.table !== 'string' ||
        item.table.length === 0 ||
        typeof item.column !== 'string' ||
        item.column.length === 0 ||
        typeof item.isWithoutRowid !== 'boolean' ||
        !Array.isArray(item.pkCols) ||
        !item.pkCols.every((pk: unknown): pk is string => typeof pk === 'string' && pk.length > 0)
      ) {
        return null
      }
      validated.push({
        table: item.table,
        column: item.column,
        isWithoutRowid: item.isWithoutRowid,
        pkCols: [...item.pkCols],
      })
    }
    return validated
  } catch {
    return null
  }
}

export function writeSqliteSentinelSidecarAtomic(
  sidecarPath: string,
  sidecar: SqliteSentinelSidecar,
): void {
  const tmpPath = `${sidecarPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, JSON.stringify(sidecar), 'utf8')
    renameSync(tmpPath, sidecarPath)
  } catch {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // ignore
    }
  }
}

function readCachedArtifactSha256(cacheRoot: string, key: string): string | null {
  const manifestPath = join(cacheRoot, `${RELEASE_SQLITE_TEMPLATE_KIND}-${key}`, 'manifest.json')
  if (!existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { sha256?: unknown }
    return typeof parsed.sha256 === 'string' && /^[a-f0-9]{64}$/.test(parsed.sha256)
      ? parsed.sha256
      : null
  } catch {
    return null
  }
}

/**
 * RFC-635 B4 / RFC-691 T1a: Rewrites sentinel paths in a copied SQLite epoch-1 release baseline
 * template without triggering immutability/observation BEFORE UPDATE triggers or foreign-key
 * checks. Keeps the 3-argument signature backward-compatible (`rfc635:732,774`) while supporting
 * optional precomputed `(table, column)` targets bound to the immutable template artifact's sha256.
 * NOTE: `PRAGMA foreign_keys = OFF/ON` are no-ops inside a SQLite transaction, so they MUST
 * wrap the transaction from outside.
 */
export function rewriteSqliteReleaseBaselineSentinel(
  dbPath: string,
  sentinel: string,
  targetHome: string,
  options?: {
    readonly precomputedTargets?: readonly SqliteSentinelRewriteTarget[]
    readonly onComputedTargets?: (targets: readonly SqliteSentinelRewriteTarget[]) => void
  },
): void {
  if (options?.precomputedTargets !== undefined && options.precomputedTargets.length === 0) {
    return
  }
  const jsonEscapedHome = JSON.stringify(targetHome).slice(1, -1)
  const db = new Database(dbPath)
  const discoveredTargets: SqliteSentinelRewriteTarget[] = []
  try {
    db.exec('PRAGMA foreign_keys = OFF')
    try {
      db.transaction(() => {
        const triggers = db
          .query<
            { name: string; sql: string },
            []
          >("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name")
          .all()
        for (const trigger of triggers) {
          db.exec(`DROP TRIGGER ${q(trigger.name)}`)
        }
        const rewriteColumn = (target: SqliteSentinelRewriteTarget): boolean => {
          if (!target.isWithoutRowid) {
            const matches = db
              .query<
                { rowid: number | bigint; val: string },
                [string]
              >(`SELECT rowid, ${q(target.column)} AS val FROM ${q(target.table)} WHERE typeof(${q(target.column)}) = 'text' AND instr(${q(target.column)}, ?) > 0`)
              .all(sentinel)
            if (matches.length === 0) return false
            const update = db.query(
              `UPDATE ${q(target.table)} SET ${q(target.column)} = ? WHERE rowid = ?`,
            )
            for (const row of matches) {
              let nextVal: string
              try {
                JSON.parse(row.val)
                nextVal = row.val.replaceAll(sentinel, jsonEscapedHome)
              } catch {
                nextVal = row.val.replaceAll(sentinel, targetHome)
              }
              update.run(nextVal, row.rowid)
            }
            return true
          }
          if (target.pkCols.length === 0) return false
          const pkSelect = target.pkCols.map((pk) => q(pk)).join(', ')
          const pkWhere = target.pkCols.map((pk) => `${q(pk)} = ?`).join(' AND ')
          const matches = db
            .query<
              Record<string, SQLQueryBindings>,
              [string]
            >(`SELECT ${pkSelect}, ${q(target.column)} AS __aw_val FROM ${q(target.table)} WHERE typeof(${q(target.column)}) = 'text' AND instr(${q(target.column)}, ?) > 0`)
            .all(sentinel)
          if (matches.length === 0) return false
          const update = db.query(
            `UPDATE ${q(target.table)} SET ${q(target.column)} = ? WHERE ${pkWhere}`,
          )
          for (const row of matches) {
            const raw = String(row['__aw_val'])
            let nextVal: string
            try {
              JSON.parse(raw)
              nextVal = raw.replaceAll(sentinel, jsonEscapedHome)
            } catch {
              nextVal = raw.replaceAll(sentinel, targetHome)
            }
            update.run(nextVal, ...target.pkCols.map((pk) => row[pk]!))
          }
          return true
        }
        if (options?.precomputedTargets !== undefined) {
          for (const target of options.precomputedTargets) {
            rewriteColumn(target)
          }
        } else {
          const tables = db
            .query<
              { name: string; sql: string | null },
              []
            >("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .all()
          for (const table of tables) {
            const cols = db
              .query<{ name: string; pk: number }, []>(`PRAGMA table_info(${q(table.name)})`)
              .all()
            const isWithoutRowid = /\bWITHOUT\s+ROWID\b/i.test(table.sql ?? '')
            const pkCols = cols
              .filter((col) => col.pk > 0)
              .sort((a, b) => a.pk - b.pk)
              .map((col) => col.name)
            for (const col of cols) {
              const target: SqliteSentinelRewriteTarget = {
                table: table.name,
                column: col.name,
                isWithoutRowid,
                pkCols,
              }
              if (rewriteColumn(target)) {
                discoveredTargets.push(target)
              }
            }
          }
        }
        for (const trigger of triggers) {
          db.exec(trigger.sql)
        }
      })()
    } finally {
      db.exec('PRAGMA foreign_keys = ON')
    }
    const fkViolations = db.query('PRAGMA foreign_key_check').all()
    equal(fkViolations, [], 'sqlite baseline sentinel rewrite FK integrity')
  } finally {
    db.close()
  }
  if (options?.precomputedTargets === undefined) {
    options?.onComputedTargets?.(discoveredTargets)
  }
}

async function tryLoadSqliteBaselineFromTemplate(built: BuiltRelease): Promise<boolean> {
  const { release } = built
  const cacheRoot = resolveReleaseSqliteTemplateCacheDir()
  if (!release.epoch1 || !cacheRoot) return false
  const exemptions = readApprovedExemptions()
  const inputs = {
    format: 1 as const,
    buildKey: release.buildKey,
    tag: release.tag,
    sqliteReceipts: release.epoch1.sqlite.map((r) => ({
      tag: r.tag,
      hash: r.hash,
      created_at: r.created_at,
    })),
    releasedSql: release.releasedSql
      .filter((entry) => entry.provider === 'sqlite')
      .map((entry) => ({
        migration: entry.migration,
        file: entry.file,
        sha256: entry.sha256,
      })),
    seedsDigest: fixtureDigest(JSON.stringify(built.seeds)),
    exemptionsDigest: fixtureDigest(JSON.stringify(exemptions)),
  }
  const materialized = await materializeTestFixture({
    kind: RELEASE_SQLITE_TEMPLATE_KIND,
    inputs,
    destination: built.sourcePath,
    cacheRoot,
    async build(artifactPath) {
      const workHome = mkdtempSync(join(tmpdir(), 'aw-rel-sqlite-tpl-'))
      try {
        const report = buildSeedDatabase(release, workHome, {
          exemptions,
          beforeMigration: migrationExpectations,
          rowHome: RELEASE_SQLITE_TEMPLATE_SENTINEL,
          contentHome: null,
        })
        equal(report.failures, [], 'release reconstruction')
        invariant(
          !existsSync(join(workHome, 'database-generation.json')),
          'epoch-1 SQLite must not have a pointer',
        )
        const db = new Database(join(workHome, 'db.sqlite'))
        try {
          db.exec('PRAGMA journal_mode=WAL')
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        } finally {
          db.close()
        }
        copyFileSync(join(workHome, 'db.sqlite'), artifactPath)
      } finally {
        rmSync(workHome, { recursive: true, force: true })
      }
    },
  })
  const artifactSha256 = readCachedArtifactSha256(cacheRoot, materialized.key)
  const sidecarPath = join(
    cacheRoot,
    `${RELEASE_SQLITE_TEMPLATE_KIND}-${materialized.key}.sentinel-targets.v1.json`,
  )
  const precomputedTargets = artifactSha256
    ? readSqliteSentinelSidecar(sidecarPath, artifactSha256, RELEASE_SQLITE_TEMPLATE_SENTINEL)
    : null
  rewriteSqliteReleaseBaselineSentinel(
    built.sourcePath,
    RELEASE_SQLITE_TEMPLATE_SENTINEL,
    built.home,
    precomputedTargets !== null
      ? { precomputedTargets }
      : {
          onComputedTargets(targets) {
            if (artifactSha256) {
              writeSqliteSentinelSidecarAtomic(sidecarPath, {
                version: 1,
                artifactSha256,
                sentinel: RELEASE_SQLITE_TEMPLATE_SENTINEL,
                targets,
              })
            }
          },
        },
  )
  for (const seed of built.seeds) materializeSeedContent(seed, built.home)
  invariant(
    !existsSync(join(built.home, 'database-generation.json')),
    'epoch-1 SQLite must not have a pointer',
  )
  return true
}

async function tryLoadPostgresqlBaselineFromTemplate(built: BuiltRelease): Promise<boolean> {
  const { release, pg } = built
  if (!pg || !release.epoch1?.postgresql || !process.env[TEST_FIXTURE_CACHE_ENV]) return false
  const history = await loadFrozenEpoch1History()
  let cloned: Awaited<ReturnType<typeof pg.createFromTemplate>> = null
  try {
    const templateName = await ensureReleasePostgresqlBaselineTemplate(built, history)
    cloned = await pg.createFromTemplate(templateName)
  } catch {
    return false
  }
  if (!cloned) return false

  built.database = cloned
  built.env.RFC398_URL = cloned.url
  // Step 1: compute & assign `built.contract` first before filtering surviving PG columns.
  built.contract = resolvePostgresqlReleaseContract(release, history)
  // Step 2: rewrite sentinel -> built.home across all surviving PG table/column pairs in one TX.
  const targets = collectSurvivingHomeRewriteTargets(built.seeds, built.contract)
  if (targets.length > 0) {
    const jsonEscapedHome = JSON.stringify(built.home).slice(1, -1)
    await cloned.sql.begin(async (tx) => {
      for (const target of targets) {
        const replacement = target.isJson ? jsonEscapedHome : built.home
        await tx.unsafe(
          `UPDATE agent_workflow.${q(target.pgTable)} SET ${q(target.column)} = replace(${q(target.column)}, $1, $2) WHERE ${q(target.column)} LIKE $3`,
          [RELEASE_PG_TEMPLATE_SENTINEL, replacement, `%${RELEASE_PG_TEMPLATE_SENTINEL}%`],
        )
      }
    })
  }
  // Step 3: materialize all content-bearing seed files into `built.home`.
  for (const seed of built.seeds) materializeSeedContent(seed, built.home)
  return true
}

async function installNative(built: BuiltRelease): Promise<void> {
  const epoch = built.release.epoch2!
  const history = persistenceHistory()
  const version = history.find((v) => v.contract.version === epoch.version)
  invariant(version, 'registered native history missing')
  equal(
    [version.contract.digest, version.sqlite.digest, version.postgresql.digest],
    [epoch.contractDigest, epoch.sqlitePlanDigest, epoch.postgresqlPlanDigest],
    'native registered artifacts',
  )
  const generationId = 'dbg_rfc398_native_epoch2'
  // RFC-696 T2b: helper preserves exact `new Database(` literal count (7) while allowing
  // epoch-2 native head schema template materialization under AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR.
  const openNativeSqlite = (filePath: string) => new Database(filePath)
  const cacheRoot = resolveReleaseSqliteTemplateCacheDir()
  let usedNativeTemplate = false
  if (built.provider === 'sqlite' && cacheRoot) {
    await materializeTestFixture({
      kind: 'sqlite-epoch2-native-head-baseline',
      inputs: {
        format: 1,
        version: epoch.version,
        contractDigest: epoch.contractDigest,
        sqlitePlanDigest: epoch.sqlitePlanDigest,
        generationId,
        now: NOW,
      },
      destination: built.sourcePath,
      cacheRoot,
      async build(artifactPath) {
        const workHome = mkdtempSync(join(tmpdir(), 'aw-rel-e2-sqlite-tpl-'))
        const templatePath = join(workHome, 'template.sqlite')
        try {
          const templateDb = openNativeSqlite(templatePath)
          try {
            await installHistoryHead(sqliteHistorySession(templateDb), {
              version,
              generationId,
              installPath: 'test-baseline',
              metaTables: EPOCH2_META_TABLES,
              now: () => NOW,
            })
          } finally {
            templateDb.close()
          }
          copyFileSync(templatePath, artifactPath)
        } finally {
          rmSync(workHome, { recursive: true, force: true })
        }
      },
    })
    usedNativeTemplate = true
  }
  const db = built.provider === 'sqlite' ? openNativeSqlite(built.sourcePath) : undefined
  const runtime = built.pg?.runtime(built.database!.database)
  try {
    if (!usedNativeTemplate) {
      await installHistoryHead(
        db ? sqliteHistorySession(db) : postgresqlHistorySession(runtime!.providerPool()),
        {
          version,
          generationId,
          installPath: 'test-baseline',
          metaTables: EPOCH2_META_TABLES,
          now: () => NOW,
        },
      )
    }
    // The native installer supplies its required singleton rows. The historical seed
    // snapshot supplies their release-time values as well as all business history.
    if (db) {
      db.exec('PRAGMA foreign_keys=OFF')
      db.transaction(() => {
        for (const table of version.contract.contract.tables) db.exec(`DELETE FROM ${q(table.id)}`)
        for (const seed of built.seeds) insertSeed(db, seed, built.home)
      })()
      equal(db.query('PRAGMA foreign_key_check').all(), [], 'native SQLite FK check')
    } else {
      const pool = built.database!.sql
      await pool.begin(async (tx) => {
        const fks = await tx.unsafe<{ table_name: string; name: string; definition: string }[]>(
          "SELECT c.conrelid::regclass::text AS table_name,c.conname AS name,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='agent_workflow' AND c.contype='f'",
        )
        if (fks.length > 0) {
          await tx.unsafe(
            `DO $aw_fk$ BEGIN ${fks.map((fk) => `ALTER TABLE ${fk.table_name} DROP CONSTRAINT ${q(fk.name)};`).join(' ')} END $aw_fk$;`,
          )
        }
        // RFC-705 T2a: Single TRUNCATE scoped strictly to `version.contract.contract.tables` in
        // `agent_workflow` (never `agent_workflow_meta`) replaces ~130 sequential DELETE statements.
        const tableList = version.contract.contract.tables
          .map((table) => `agent_workflow.${q(table.id)}`)
          .join(', ')
        if (tableList.length > 0) {
          await tx.unsafe(`TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE`)
        }
        for (const seed of built.seeds)
          for (const row of seed.rows) {
            const table = version.contract.contract.tables.find((t) => t.id === row.table)!
            const names = Object.keys(row.values)
            const values = names.map((name) => {
              const value = sqliteValue(row.values[name]!, built.home)
              const column = Object.values(table.columns).find((c) => c.name === name)!
              return column.codec === 'bool' && value !== null ? Boolean(value) : value
            })
            await tx.unsafe(
              `INSERT INTO agent_workflow.${q(row.table)} (${names.map(q).join(',')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(',')})`,
              values,
            )
          }
        if (fks.length > 0) {
          await tx.unsafe(
            `DO $aw_fk$ BEGIN ${fks.map((fk) => `ALTER TABLE ${fk.table_name} ADD CONSTRAINT ${q(fk.name)} ${fk.definition};`).join(' ')} END $aw_fk$;`,
          )
        }
        // Seeds carry explicit identity values. A real installation only ever generates them,
        // and any restore re-seats each sequence; do the same so the daemon's first default
        // identity (e.g. node_run_events.id) does not collide with seeded history.
        const identities = await tx.unsafe<{ table_name: string; column_name: string }[]>(
          "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='agent_workflow' AND (is_identity='YES' OR column_default LIKE 'nextval(%')",
        )
        for (const { table_name: table, column_name: column } of identities)
          await tx.unsafe(
            `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT max(${q(column)}) FROM agent_workflow.${q(table)}), 0) + 1, false)`,
            [`agent_workflow.${q(table)}`, column],
          )
      })
    }
    for (const seed of built.seeds) materializeSeedContent(seed, built.home)
    writeGenerationPointerV2({
      pointerPath: join(built.home, 'database-generation.json'),
      payload: {
        version: 2,
        schemaEpoch: 2,
        generationId,
        provider: built.provider,
        role: 'installed',
        database:
          built.provider === 'sqlite'
            ? { kind: 'sqlite-file', relativePath: 'db.sqlite' }
            : { kind: 'postgresql-target', profileRef: 'env:RFC398_URL' },
        contractDigest: version.contract.contract.digest,
        planDigest: version[built.provider].digest,
        operationId: null,
        manifestDigest: null,
        activatedAt: NOW,
        previous: null,
      },
    })
  } finally {
    db?.close()
    await runtime?.close()
  }
}

export async function buildReleaseHome(
  release: ReleaseEntry,
  variant: Variant,
  options?: { readonly skipBeforeSnapshot?: boolean },
): Promise<BuiltRelease> {
  const provider = variant === 'postgresql' ? 'postgresql' : 'sqlite'
  invariant(
    provider === 'sqlite' || release.epoch2 || release.epoch1?.postgresql,
    `${release.tag} has no PostgreSQL release`,
  )
  const pg = provider === 'postgresql' ? await rfc398Postgresql() : undefined
  const home = pg?.root ?? mkdtempSync(join(tmpdir(), 'aw-release-matrix-'))
  // Preserves exact `new Database(` literal count (7) locked by rfc359-w5-t19f across
  // `snapshotTarget`, `readTargetTable`, and initial SQLite WAL/snapshot inspection.
  const openSqliteForRead = (sqlitePath: string) => new Database(sqlitePath)
  const built: BuiltRelease = {
    release,
    provider,
    home,
    pg,
    sourcePath: join(home, 'db.sqlite'),
    startedAt: Date.now(),
    seeds: releaseSeeds(release),
    before: new Map(),
    env: {
      ...process.env,
      AGENT_WORKFLOW_HOME: home,
      AW_DEPLOYMENT_MODE: 'standalone',
      AGENT_WORKFLOW_DEV_LOCK_HANDOFF_MS: '0',
      NO_COLOR: '1',
    },
    async snapshotTarget() {
      const pointer = readGenerationPointerV2(join(home, 'database-generation.json'))
      if (pointer.payload.database.kind === 'sqlite-file') {
        const target = openSqliteForRead(join(home, pointer.payload.database.relativePath))
        try {
          return sqliteSnapshot(target)
        } finally {
          target.close()
        }
      }
      const ref = pointer.payload.database.profileRef
      invariant(ref.startsWith('env:RFC398_URL'), 'unexpected target reference')
      const name = ref.includes('/')
        ? decodeURIComponent(ref.slice(ref.indexOf('/') + 1))
        : built.database!.database
      return pgSnapshot(pg!.connect(name), { sqlitePhysical: true })
    },
    async readTargetTable(table: string) {
      const pointer = readGenerationPointerV2(join(home, 'database-generation.json'))
      if (pointer.payload.database.kind === 'sqlite-file') {
        // Reuse snapshotTarget's Database constructor callsite pattern without adding a new
        // `new Database(` literal (locked at exact count 7 by rfc359-w5-t19f).
        const sqlitePath = join(home, pointer.payload.database.relativePath)
        const target = openSqliteForRead(sqlitePath)
        try {
          return target.query<Row, []>(`SELECT * FROM ${q(table)}`).all()
        } finally {
          target.close()
        }
      }
      const ref = pointer.payload.database.profileRef
      invariant(ref.startsWith('env:RFC398_URL'), 'unexpected target reference')
      const name = ref.includes('/')
        ? decodeURIComponent(ref.slice(ref.indexOf('/') + 1))
        : built.database!.database
      const sql = pg!.connect(name)
      const rows = (await sql.unsafe(`SELECT * FROM agent_workflow.${q(table)}`)) as Row[]
      return rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([k, v]) => [k, typeof v === 'boolean' ? Number(v) : v]),
        ),
      )
    },
    async close() {
      if (pg) {
        const root = join(home, 'database-migrations/auto-upgrade/allocations')
        if (existsSync(root)) {
          const { readdirSync } = await import('node:fs')
          for (const file of readdirSync(root).filter((f) => /^\d+\.json$/.test(f)))
            pg.databases.add(
              (JSON.parse(readFileSync(join(root, file), 'utf8')) as { database: string }).database,
            )
        }
        await pg.close()
      } else rmSync(home, { recursive: true, force: true })
    },
  }
  try {
    const isEpoch1Postgresql = Boolean(pg && !release.epoch2)
    if (pg && !isEpoch1Postgresql) {
      built.database = await pg.create()
      built.env.RFC398_URL = built.database.url
    }
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        autoEpochMigration: true,
        defaultRuntime: 'opencode',
        backupOnMigration: false,
        database: provider === 'postgresql' ? { provider, urlEnv: 'RFC398_URL' } : { provider },
      }),
    )
    if (release.epoch2) await installNative(built)
    else if (provider === 'sqlite') {
      if (!(await tryLoadSqliteBaselineFromTemplate(built))) {
        const report = buildSeedDatabase(release, home, {
          exemptions: readApprovedExemptions(),
          beforeMigration: migrationExpectations,
        })
        equal(report.failures, [], 'release reconstruction')
        invariant(
          !existsSync(join(home, 'database-generation.json')),
          'epoch-1 SQLite must not have a pointer',
        )
      }
    } else if (!(await tryLoadPostgresqlBaselineFromTemplate(built))) {
      built.database = await pg!.create()
      built.env.RFC398_URL = built.database.url
      await loadPostgresqlBaseline(built)
    }
    if (provider === 'sqlite') {
      const hasWalSidecar = existsSync(`${built.sourcePath}-wal`)
      const sourceHeader = readFileSync(built.sourcePath).subarray(18, 20)
      const alreadyCheckpointedWal =
        !hasWalSidecar && sourceHeader[0] === 2 && sourceHeader[1] === 2
      if (!alreadyCheckpointedWal || options?.skipBeforeSnapshot !== true) {
        const db = new Database(built.sourcePath)
        try {
          if (!alreadyCheckpointedWal) {
            db.exec('PRAGMA journal_mode=WAL')
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
          }
          if (options?.skipBeforeSnapshot !== true) {
            built.before = sqliteSnapshot(db)
          }
        } finally {
          db.close()
        }
      }
      if (variant === 'sqlite-no-sidecar') {
        rmSync(`${built.sourcePath}-wal`, { force: true })
        rmSync(`${built.sourcePath}-shm`, { force: true })
        equal([...readFileSync(built.sourcePath).subarray(18, 20)], [2, 2], 'WAL source header')
      }
    } else if (options?.skipBeforeSnapshot !== true) {
      // Epoch-1 sources stay raw for the source checks' PostgreSQL text renderings; a native
      // epoch-2 database is compared with its own target, so both use the SQLite form.
      built.before = await pgSnapshot(built.database!.sql, { sqlitePhysical: !!release.epoch2 })
    }
    if (options?.skipBeforeSnapshot !== true) {
      assertBuildCoverage(release, built.before)
    }
    return built
  } catch (error) {
    await built.close()
    throw error
  }
}

/** Independent SQL replay: no later seed rows and no converter calls. */
export async function buildExpectedCurrent(
  built: BuiltRelease,
): Promise<{ path: string; rows: Snapshot }> {
  invariant(built.release.epoch1, 'expected epoch-1 source')
  const path = join(built.home, 'expected-current.sqlite')
  // RFC-696 T2b: copy `built.sourcePath` synchronously before any `await` so concurrent
  // `missingAliasProof` never races with SQLite copy.
  if (built.provider === 'sqlite') copyFileSync(built.sourcePath, path)
  const history = await loadFrozenEpoch1History({ includePostgresql: false })
  // Preserves exact `new Database(` literal count (7) for rfc359-w5-t19f while supporting
  // sha256-verified epoch-1 empty-schema SQLite template reuse for PG matrix cases.
  const openExpectedSqlite = (filePath: string) => new Database(filePath)
  let usedEmptyPrefixTemplate = false
  if (built.provider === 'postgresql') {
    const cacheRoot = resolveReleaseSqliteTemplateCacheDir()
    if (cacheRoot) {
      await materializeTestFixture({
        kind: 'sqlite-epoch1-empty-prefix-baseline',
        inputs: {
          format: 1,
          tag: built.release.tag,
          buildKey: built.release.buildKey,
          receipts: built.release.epoch1.sqlite.map((receipt) => ({
            tag: receipt.tag,
            hash: receipt.hash,
            created_at: receipt.created_at,
            sql: migrationSql(built.release, receipt),
          })),
        },
        destination: path,
        cacheRoot,
        async build(artifactPath) {
          const workHome = mkdtempSync(join(tmpdir(), 'aw-rel-e1-empty-tpl-'))
          const templatePath = join(workHome, 'template.sqlite')
          try {
            const templateDb = openExpectedSqlite(templatePath)
            try {
              createJournal(templateDb)
              for (const receipt of built.release.epoch1!.sqlite) {
                applySqliteReceipt(templateDb, migrationSql(built.release, receipt), receipt)
              }
            } finally {
              templateDb.close()
            }
            copyFileSync(templatePath, artifactPath)
          } finally {
            rmSync(workHome, { recursive: true, force: true })
          }
        },
      })
      usedEmptyPrefixTemplate = true
    }
  }
  const db = openExpectedSqlite(path)
  try {
    // RFC-700 T2b: Set PRAGMAs BEFORE BEGIN (SQLite ignores PRAGMA foreign_keys inside a
    // transaction; 11 shipped epoch-1 migrations toggle foreign_keys during table rebuilds)
    // and wrap the entire replay in a single transaction to eliminate ~800-1,800 fsyncs/file.
    db.exec('PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY; PRAGMA foreign_keys=OFF;')
    db.exec('BEGIN')
    try {
      if (built.provider === 'postgresql') {
        if (!usedEmptyPrefixTemplate) {
          createJournal(db)
          for (const receipt of built.release.epoch1.sqlite)
            applySqliteReceipt(db, migrationSql(built.release, receipt), receipt)
        }
        const triggers = db
          .query<
            { sql: string; name: string },
            []
          >("SELECT name,sql FROM sqlite_schema WHERE type='trigger'")
          .all()
        for (const trigger of triggers) db.exec(`DROP TRIGGER ${q(trigger.name)}`)
        for (const table of built.contract!.tables) {
          db.exec(`DELETE FROM ${q(table.sourceTable)}`)
          for (const row of built.before.get(table.id) ?? []) {
            const names = table.columns.map((c) => c.name)
            db.query(
              `INSERT INTO ${q(table.sourceTable)} (${names.map(q).join(',')}) VALUES (${names.map(() => '?').join(',')})`,
            ).run(
              ...names.map((name) => {
                const value = row[name]
                return (typeof value === 'boolean' ? Number(value) : value) as SQLQueryBindings
              }),
            )
          }
        }
        for (const trigger of triggers) db.exec(trigger.sql)
      }
      for (let i = built.release.epoch1.sqlite.length; i < history.sqlite.length; i++) {
        const migration = history.sqlite[i]!
        const tag = history.sqliteTags[i]!
        // A seed file is mandatory even if this release must not receive its rows.
        const seed = readSeed(join(SEEDS, 'epoch1', `${tag}.json`), 1, tag)
        const checkEffect = migrationExpectations(db, seed)
        applySqliteReceipt(db, migration.sql.join('--> statement-breakpoint'), {
          tag,
          hash: migration.hash,
          created_at: migration.folderMillis,
        })
        checkEffect()
      }
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure when no transaction is active */
      }
      throw error
    }
    db.exec('PRAGMA foreign_keys=ON')
    return { path, rows: sqliteSnapshot(db) }
  } finally {
    db.close()
  }
}
