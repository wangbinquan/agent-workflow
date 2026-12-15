// RFC-395 II-b V1: real provider fixtures, frozen history installation and existing backup exporters.
import { beforeAll, beforeEach } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { describeR2Providers, type R2Harness, type SourceFixtureMode } from './rfc395R2Harness'
import { Rfc395FixtureGeneration, type FixtureResetStrategy } from './rfc395FixtureGeneration'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { quoteSchemaIdentifier } from '@/platform/persistence/schema/expressions'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { frozenEpoch1Contract } from '@/platform/persistence/migration/epoch1/contract'
import type { SupportedSourceManifest } from '@/platform/persistence/migration/supportedSources'
import { prepareRfc395SourceManifest } from './rfc395SourceManifestFixture'
import { collectSourceFingerprint } from '@/platform/persistence/migration/sourceCatalog'
import {
  applyFrozenSqliteMigrations,
  createFrozenSqliteJournal,
} from '@/platform/persistence/migration/epoch1/sqliteChain'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { openEpoch1SqliteSource } from '@/platform/persistence/migration/sqliteSourceReader'
import { openEpoch1PostgresqlSource } from '@/platform/persistence/migration/postgresqlSourceReader'
import { exportEpoch1PostgresqlSource } from '@/platform/persistence/migration/postgresqlSourceExport'
import type { LogicalTableContract } from '@/platform/persistence/schema/contractTypes'
import type { CanonicalLogicalValue } from '@/platform/persistence/migration/legacy/logicalDatabaseArtifact'
import type {
  SourceFingerprint,
  VersionedSourceReader,
} from '@/platform/persistence/migration/sourceTypes'
import type { SourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import {
  migratePostgresqlSchema,
  activateHostedPostgresqlGeneration,
} from '@/platform/persistence/migration/legacy/postgresqlMigrator'
import { exportLogicalDatabaseArtifact } from '@/platform/persistence/migration/legacy/logicalDatabaseExport'
import {
  writeManifest,
  readDbMigrationIdentity,
} from '@/platform/persistence/migration/legacy/backupManifest'
import { vacuumSqliteInto } from '@/platform/persistence/migration/legacy/sqliteSnapshot'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import type { PostgresqlMigrationVersion } from '@/platform/persistence/migration/legacy/postgresqlMigrationSequence'
import { pinnedSnapshotReader } from '@/platform/persistence/migration/freeze/liveSnapshot'

const sourceManifests = new Map<string, Promise<SupportedSourceManifest>>()

export async function openV1Epoch1SourceReader(
  input:
    | {
        readonly provider: 'sqlite'
        readonly path: string
        readonly manifest: SupportedSourceManifest
        readonly operationRoot: string
        readonly watch?: SourceWatch
      }
    | {
        readonly provider: 'postgresql'
        readonly runtime: PostgresqlDatabaseRuntime
        readonly manifest: SupportedSourceManifest
        readonly contentRoot: string
        readonly watch?: SourceWatch
      },
): Promise<VersionedSourceReader> {
  return input.provider === 'sqlite'
    ? await openEpoch1SqliteSource({
        path: input.path,
        manifest: input.manifest,
        operationRoot: input.operationRoot,
        ...(input.watch ? { watch: input.watch } : {}),
      })
    : await openEpoch1PostgresqlSource({
        runtime: input.runtime,
        manifest: input.manifest,
        contentRoot: input.contentRoot,
        ...(input.watch ? { watch: input.watch } : {}),
      })
}

export interface V1FixtureOptions {
  readonly initialSourceVersion?: 'head' | 'pre-seq' | 'root'
  readonly resetStrategy?: FixtureResetStrategy
  readonly sourceMode?: SourceFixtureMode
}

/** Cache only the declared allocation key; every installation still admits the source afresh. */
export function createV1FixtureResolver<T>(
  initialVersion: V1FixtureOptions['initialSourceVersion'],
  loadFixture: (which: NonNullable<V1FixtureOptions['initialSourceVersion']>) => Promise<{
    key: string
    version: T
  }>,
) {
  let initialKey: Promise<string> | undefined
  return {
    initialKey:
      initialVersion === undefined
        ? undefined
        : () =>
            (initialKey ??= loadFixture(initialVersion)
              .then(({ key }) => key)
              .catch((error: unknown) => {
                initialKey = undefined
                throw error
              })),
    forInstall: loadFixture,
  }
}

async function frozenFixture(which: 'head' | 'pre-seq' | 'root') {
  const history = await loadFrozenEpoch1History()
  // pre-seq: the version just before RFC-374 added node_runs.seq; later heads move the tail.
  const seqStep = history.postgresql.steps.findIndex(
    (step) => step.id === '0036_rfc374_node_run_seq',
  )
  if (which === 'pre-seq' && seqStep < 0)
    throw new Error('frozen history lacks the RFC-374 node_run_seq step')
  const version =
    which === 'root'
      ? history.postgresql.root
      : which === 'pre-seq'
        ? history.postgresql.versions[seqStep]!
        : history.postgresql.head
  return {
    version,
    key: `${history.chainDigest}:${version.plan.digest}:${version.sqliteMigrations.length}`,
  }
}

export interface V1Harness extends R2Harness {
  readonly operationRoot: string
  source(): Promise<VersionedSourceReader>
  manifest(): Promise<SupportedSourceManifest>
  install(which?: 'head' | 'pre-seq' | 'root'): Promise<PostgresqlMigrationVersion>
  fingerprint(): Promise<SourceFingerprint>
  seed(): Promise<void>
  backup(
    version: PostgresqlMigrationVersion,
  ): Promise<{ root: string; artifactRoot: string; envelopeFileDigest: string; close(): void }>
}
export async function installFrozenSqlite(database: Database, through: number): Promise<void> {
  const history = await loadFrozenEpoch1History()
  createFrozenSqliteJournal(database)
  applyFrozenSqliteMigrations(database, history.sqlite.slice(0, through))
  database.exec('PRAGMA foreign_keys = ON')
}
async function exportV1BackupFixture(
  h: Pick<V1Harness, 'provider' | 'sqlitePath' | 'runtime' | 'source' | 'fingerprint'>,
  version: PostgresqlMigrationVersion,
): Promise<{ root: string; artifactRoot: string; envelopeFileDigest: string; close(): void }> {
  const root = mkdtempSync(join(tmpdir(), 'aw-v1-backup-'))
  const artifactRoot = join(root, 'database/logical')
  mkdirSync(artifactRoot, { recursive: true })
  const generationId = 'dbg_rfc395_v1_backup_fixture'
  if (h.provider === 'postgresql') {
    await activateHostedPostgresqlGeneration({
      runtime: h.runtime,
      generation: { generationId, operationId: 'dbm_rfc395_v1_fixture' },
      contractDigest: version.contract.digest,
      planDigest: version.plan.digest,
      now: 123,
    })
  }
  const source = await h.source()
  try {
    const preflight = await source.preflight()
    const fingerprint = await h.fingerprint()
    // The reader exports its immutable copy. Check the live source at both
    // boundaries, not by rescanning both full databases for every empty table.
    const snapshot = pinnedSnapshotReader(source, preflight)
    if (h.provider === 'sqlite') await source.assertUnchanged(preflight)
    const exportInput = {
      operationId: 'dbm_rfc395_v1_export',
      sourceProvider: h.provider,
      sourceGenerationId: generationId,
      contract: version.contract,
      artifactRoot,
      chunkRows: 2,
      expectedTableRows: Object.fromEntries(
        version.contract.tables
          .filter((table) => h.provider === 'sqlite' || table.providerTables.postgresql)
          .map((table) => [
            table.id,
            fingerprint.tableRows[
              h.provider === 'sqlite' ? table.id : `agent_workflow.${table.id}`
            ]!,
          ]),
      ),
      source: {
        provider: h.provider,
        assertUnchanged: () => snapshot.assertUnchanged(preflight),
        async readChunk(
          table: LogicalTableContract,
          afterKey: readonly CanonicalLogicalValue[] | null,
          limit: number,
        ) {
          return (await source.readChunk(table.id, afterKey, limit)).rows
        },
      },
      ...(h.provider === 'postgresql'
        ? {
            emptyArchive: { kind: 'born-hosted' as const, async assertProvenance() {} },
          }
        : {}),
    }
    const receipt =
      h.provider === 'postgresql'
        ? await exportEpoch1PostgresqlSource({ ...exportInput, source })
        : await exportLogicalDatabaseArtifact(exportInput)
    if (h.provider === 'sqlite') {
      await source.assertUnchanged(preflight)
      vacuumSqliteInto({ dbPath: h.sqlitePath, dest: join(root, 'db.sqlite') })
    }
    writeManifest(root, {
      manifestVersion: 2,
      kind: 'manual',
      appVersion: 'v1-fixture',
      createdAt: 123,
      includesWorktrees: false,
      migration:
        h.provider === 'sqlite'
          ? readDbMigrationIdentity(h.sqlitePath)!
          : { lastHash: null, lastCreatedAt: null },
      database: {
        format: 'agent-workflow-logical-database-v1',
        provider: h.provider,
        sourceGenerationId: generationId,
        schemaDigest: version.contract.digest,
        logicalPath: 'database/logical',
        envelopeFileDigest: receipt.envelopeFileDigest,
        rawSqlitePath: h.provider === 'sqlite' ? 'db.sqlite' : null,
      },
    })
    writeFileSync(
      join(root, 'hosted-backup.json'),
      canonicalSchemaJson({
        format: 'aw-hosted-database-backup-v2',
        backupId: 'f3e91d68-6cc4-451f-b9d3-515ce996a7cf',
        kind: 'manual',
        installation: 'fixture',
        objectSpaceId: '3ca3d488-6baa-4d21-a8a8-34efaa75b0d7',
        keyFingerprint: 'a'.repeat(64),
        createdAt: 123,
        snapshotAt: 123,
        schemaDigest: version.contract.digest,
        sourceGenerationId: generationId,
        contents: { workflows: 0, skills: 0 },
      }),
    )
    return {
      root,
      artifactRoot,
      envelopeFileDigest: receipt.envelopeFileDigest,
      close: () => rmSync(root, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  } finally {
    await source.close()
  }
}

export interface IsolatedV1Source {
  readonly provider: DatabaseProvider
  readonly native: V1Harness['native']
  readonly sqlite: Database
  readonly sqlitePath: string
  readonly runtime: PostgresqlDatabaseRuntime
  readonly operationRoot: string
  table(id: string): string
  install(which?: 'head' | 'root' | 'pre-seq'): Promise<PostgresqlMigrationVersion>
  fingerprint(): Promise<SourceFingerprint>
  backup(
    version: PostgresqlMigrationVersion,
  ): Promise<{ root: string; artifactRoot: string; envelopeFileDigest: string; close(): void }>
  close(): Promise<void>
}

/**
 * RFC-704 T3a: Standalone isolated epoch-1 source fixture backed by `Rfc395FixtureGeneration`
 * (using PG cluster template cloning `aw_tpl_e1_*`) for concurrent multi-case tests that manage
 * their own isolated scratch/target databases.
 */
export async function openIsolatedV1Source(options: {
  readonly provider: DatabaseProvider
  readonly sourceUrl?: string
  readonly manifest: () => Promise<SupportedSourceManifest>
}): Promise<IsolatedV1Source> {
  const root = mkdtempSync(join(tmpdir(), `aw-v1-iso-${options.provider}-`))
  const operationRoot = join(root, 'operation')
  mkdirSync(operationRoot, { recursive: true })
  const gen = new Rfc395FixtureGeneration(
    options.provider,
    root,
    options.provider === 'postgresql' ? options.sourceUrl : undefined,
    undefined,
    'clone',
  )
  const table = (id: string) =>
    options.provider === 'sqlite'
      ? quoteSchemaIdentifier(id)
      : `"agent_workflow".${quoteSchemaIdentifier(id)}`
  const readers = new Set<VersionedSourceReader>()
  const handle: IsolatedV1Source = {
    provider: options.provider,
    get native() {
      return gen.native
    },
    get sqlite() {
      return gen.sqlite
    },
    get sqlitePath() {
      return gen.sqlite.filename
    },
    get runtime() {
      return gen.runtime
    },
    operationRoot,
    table,
    async install(which = 'head') {
      const { version, key } = await frozenFixture(which)
      await gen.reset(key)
      await gen.install(key, async () => {
        if (options.provider === 'sqlite')
          await installFrozenSqlite(gen.sqlite, version.sqliteMigrations.length)
        else
          await migratePostgresqlSchema({
            runtime: gen.runtime,
            headContract: frozenEpoch1Contract,
            plan: version.plan,
          })
      })
      return version
    },
    async fingerprint() {
      return options.provider === 'sqlite'
        ? collectSourceFingerprint(gen.sqlite)
        : await collectSourceFingerprint(gen.native)
    },
    async backup(version) {
      return exportV1BackupFixture(
        {
          provider: options.provider,
          get sqlitePath() {
            return gen.sqlite.filename
          },
          get runtime() {
            return gen.runtime
          },
          fingerprint: handle.fingerprint,
          async source() {
            const manifest = await options.manifest()
            const reader =
              options.provider === 'sqlite'
                ? await openEpoch1SqliteSource({
                    path: gen.sqlite.filename,
                    manifest,
                    operationRoot,
                  })
                : await openEpoch1PostgresqlSource({
                    runtime: gen.runtime,
                    manifest,
                    contentRoot: operationRoot,
                  })
            readers.add(reader)
            return reader
          },
        },
        version,
      )
    },
    async close() {
      try {
        await Promise.allSettled([...readers].map((reader) => reader.close()))
        readers.clear()
        await gen.close()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  }
  return handle
}

export function describeV1Providers(
  name: string,
  body: (h: V1Harness) => void,
  options: V1FixtureOptions = {},
): void {
  const sourceMode: SourceFixtureMode = options.sourceMode ?? 'eager'
  if (sourceMode === 'none' && options.initialSourceVersion !== undefined) {
    throw new Error(
      "RFC-395 fixture options cannot combine sourceMode: 'none' with initialSourceVersion",
    )
  }
  const fixtures = createV1FixtureResolver(
    sourceMode === 'none' ? undefined : options.initialSourceVersion,
    frozenFixture,
  )
  describeR2Providers(
    name,
    (h) => {
      const provider = h.provider
      if (sourceMode === 'none') {
        const disabled = (member: string): never => {
          throw new Error(
            `V1 source fixture is disabled (sourceMode: 'none'); cannot access '${member}'`,
          )
        }
        const disabledAsync = (member: string): Promise<never> =>
          Promise.reject(
            new Error(
              `V1 source fixture is disabled (sourceMode: 'none'); cannot call '${member}'`,
            ),
          )
        body({
          get operationRoot() {
            return disabled('operationRoot')
          },
          source: () => disabledAsync('source'),
          get provider() {
            return provider
          },
          get native() {
            return disabled('native')
          },
          get sqlite() {
            return disabled('sqlite')
          },
          get sqlitePath() {
            return disabled('sqlitePath')
          },
          get runtime() {
            return disabled('runtime')
          },
          get pool() {
            return disabled('pool')
          },
          get cache() {
            return disabled('cache')
          },
          table: h.table,
          apply: () => disabledAsync('apply'),
          admit: () => disabledAsync('admit'),
          transaction: () => disabledAsync('transaction'),
          manifest: () => disabledAsync('manifest'),
          install: () => disabledAsync('install'),
          fingerprint: () => disabledAsync('fingerprint'),
          seed: () => disabledAsync('seed'),
          backup: () => disabledAsync('backup'),
        })
        return
      }
      let operationRoot: string
      beforeEach(() => {
        operationRoot = mkdtempSync(join(tmpdir(), 'aw-v1-operation-'))
      }, 5_000)
      const readers = new Set<VersionedSourceReader>()
      h.afterTest(async () => {
        const results = await Promise.allSettled([...readers].map((reader) => reader.close()))
        readers.clear()
        if (operationRoot) rmSync(operationRoot, { recursive: true, force: true })
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason as unknown] : [],
        )
        if (errors.length) throw new AggregateError(errors, 'V1 source reader cleanup')
      })
      let manifest: Promise<SupportedSourceManifest> | undefined
      const getManifest = () => {
        if (manifest !== undefined) return manifest
        // RFC-696 T1d: when an ambient absolute AW_TEST_FIXTURE_CACHE_DIR is configured, let
        // prepareRfc395SourceManifest own both disk materialization and its in-process deeply-frozen
        // cache (avoiding redundant 7.5–20.4 MB deserialization on every suite). Keep the custom
        // `build` wrapper only when fixture caching is disabled.
        const envCacheDir = process.env.AW_TEST_FIXTURE_CACHE_DIR?.trim()
        const useAmbientFixtureCache = Boolean(envCacheDir && isAbsolute(envCacheDir))
        manifest = prepareRfc395SourceManifest({
          provider,
          ensureReferencePool:
            provider === 'postgresql' ? () => h.ensureReferencePool() : undefined,
          identityUrl: provider === 'postgresql' ? h.referenceIdentityUrl : undefined,
          ...(useAmbientFixtureCache
            ? {}
            : {
                build(original, { history, postgresqlMajor, cacheKey }) {
                  const key = cacheKey ?? `${provider}:${history.chainDigest}:${postgresqlMajor}`
                  let pending = sourceManifests.get(key)
                  if (!pending) {
                    pending = original().catch((error: unknown) => {
                      sourceManifests.delete(key)
                      throw error
                    })
                    sourceManifests.set(key, pending)
                  }
                  return pending
                },
              }),
        })
        return manifest
      }
      // Compile every supported source once, outside Bun's default 5s test budget.
      beforeAll(async () => {
        await getManifest()
      }, 90_000)
      const extended: V1Harness = {
        get operationRoot() {
          return operationRoot
        },
        async source() {
          const manifest = await getManifest()
          const reader =
            h.provider === 'sqlite'
              ? await openEpoch1SqliteSource({ path: h.sqlitePath, manifest, operationRoot })
              : await openEpoch1PostgresqlSource({
                  runtime: h.runtime,
                  manifest,
                  contentRoot: operationRoot,
                })
          readers.add(reader)
          return reader
        },
        get provider() {
          return provider
        },
        get native() {
          return h.native
        },
        get sqlite() {
          return h.sqlite
        },
        get sqlitePath() {
          return h.sqlitePath
        },
        get runtime() {
          return h.runtime
        },
        get pool() {
          return h.pool
        },
        get cache() {
          return h.cache
        },
        table: h.table,
        apply: h.apply,
        admit: h.admit,
        transaction: h.transaction,
        manifest: getManifest,
        async install(which = 'head') {
          await getManifest()
          const { version, key } = await fixtures.forInstall(which)
          await h.installFixture(key, async () => {
            if (h.provider === 'sqlite')
              await installFrozenSqlite(h.sqlite, version.sqliteMigrations.length)
            else
              await migratePostgresqlSchema({
                runtime: h.runtime,
                headContract: frozenEpoch1Contract,
                plan: version.plan,
              })
          })
          return version
        },
        async fingerprint() {
          return h.provider === 'sqlite'
            ? collectSourceFingerprint(h.sqlite)
            : await collectSourceFingerprint(h.native)
        },
        async seed() {
          await h.native.execute(`DELETE FROM ${h.table('maintenance_state')}`)
          for (const key of ['v1-z', 'v1-a', 'v1-é']) {
            const parameters = h.provider === 'sqlite' ? '?,?,?' : '$1,$2,$3'
            await h.native.execute(
              `INSERT INTO ${h.table('maintenance_state')} (key,value,updated_at) VALUES (${parameters})`,
              [key, '{ "original": 1 }\n', 123],
            )
          }
        },
        async backup(version) {
          return exportV1BackupFixture(extended, version)
        },
      }
      body(extended)
    },
    fixtures.initialKey,
    options.resetStrategy ?? 'truncate',
    sourceMode,
  )
}
