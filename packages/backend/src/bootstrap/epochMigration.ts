import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { measureMigrationCapacity } from '@/platform/persistence/migration/freeze/capacity'
import type { MigrationProgressCallback } from '@/platform/persistence/migration/run/progress'
import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import { createExternalTargetPreflight } from '@/platform/persistence/migration/target/preflightAdapter'
import { epochMigrationKeys } from './epochMigrationKeys'
// RFC-395 V3-S: offline composition only; package A owns dispatch and startup wiring.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { deserialize as jscDeserialize, serialize as jscSerialize } from 'bun:jsc'
import { sha256Hex } from '@/platform/contracts/hash'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { frozenEpoch1Contract } from '@/platform/persistence/migration/epoch1/contract'
import { Database } from 'bun:sqlite'
import type { Config } from '@agent-workflow/shared'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'
import {
  HistoryCatalogCache,
  type PostgresqlCatalogArtifact,
} from '@/platform/persistence/schema/history/catalog'
import { postgresqlHistoryConnection } from '@/platform/persistence/schema/history/connection'
import {
  loadSupportedSourceManifest,
  type SupportedSourceManifest,
} from '@/platform/persistence/migration/supportedSources'
import { collectSourceFingerprint } from '@/platform/persistence/migration/sourceCatalog'
import { tableCatalogDigest } from '@/platform/persistence/migration/sourceDispositions'
import {
  prepareConversion,
  runConversion,
} from '@/platform/persistence/migration/conversion/engine'
import { readSourceTable } from '@/platform/persistence/migration/conversion/readSource'
import {
  planConversion,
  resolveContributions,
} from '@/platform/persistence/migration/conversion/plan'
import { createBootUpgradeFacts } from '@/platform/persistence/migration/conversion/bootUpgradeFacts'
import type { ConversionContribution } from '@/platform/persistence/migration/conversion/rule'
import type { SourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { encodeMigrationKey } from '@/platform/persistence/migration/conversion/migrationKey'
import { explainSourceRow } from '@/platform/persistence/migration/conversion/trace'
import {
  postgresqlRuntimeFor,
  openPostgresqlScratch,
} from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { captureLiveSqliteSnapshot } from '@/platform/persistence/migration/freeze/liveSnapshot'
import {
  unpackOldEpochBackup,
  materializeOldEpochBackup,
} from '@/platform/persistence/migration/freeze/oldEpochBackup'
import { openConversionTarget } from '@/platform/persistence/migration/target/connection'
import type {
  ConversionRunRequest,
  EpochSourceLocation,
  ReadOnlyProbe,
  MigrationRun,
  FrozenSourceHandle,
  FreezeContentManifest,
  SourceArchiveInput,
  EpochTargetLocation,
} from '@/platform/persistence/migration/run/types'
import { createEpochSwitchApplication } from '@/modules/system-operations/composition/epochMigration'
import {
  type EpochSwitchDependencies,
  type EpochSwitchApplicationWithWithdrawal,
  epochRunArtifacts,
  relocateEpochPath,
} from '@/modules/system-operations/composition/epochMigration'
import { createMigrationTraceQuery } from '@/modules/system-operations/composition/epochMigration'
import {
  EpochSwitchError,
  type EpochSwitchFaults,
  type EpochSwitchJournal,
} from '@/modules/system-operations/composition/epochMigration'
import { createFileEpochSwitchJournal } from '@/modules/system-operations/composition/epochMigration'
import { composeFilePhysicalOperationsView } from '@/modules/system-operations/composition'
import { pruneEpochPlanContent } from '@/modules/system-operations/composition/epochMigration'
import { createEpochSourceAdapter } from '@/modules/system-operations/composition/epochMigration'
import { createEpochBackupAdapter } from '@/modules/system-operations/composition/epochMigration'
import { createContentInventoryAdapter } from '@/modules/system-operations/composition/epochMigration'
import { createTargetGenerationPort } from '@/modules/system-operations/composition/epochMigration'
import { createDryRunSink } from '@/modules/system-operations/composition/epochMigration'
import { createPointerEpochActivation } from '@/modules/system-operations/composition/epochMigration'
import { createEpochSourceRetention } from '@/modules/system-operations/composition/epochMigration'
import { createEpochRestoreFiles } from '@/modules/system-operations/composition/epochMigration'
import { verifyDatabaseMigrationManifest } from '@/modules/system-operations/composition/epochMigration'
import { parseDatabaseGenerationText } from '@/platform/persistence/generationValidation'
import { frozenSourceDetails } from '@/platform/persistence/migration/freeze/sourceAccess'
import { loadOperationSourceManifest } from '@/platform/persistence/migration/freeze/sourceManifest'
import {
  createEpochInstallationProbe,
  readEpochTargetEvidence,
} from '@/modules/system-operations/composition/epochMigration'
import { createLocalEpochQuiesce } from '@/modules/system-operations/composition/epochMigration'
import { readEpochBootFactsForConfig } from '@/modules/system-operations/composition/epochBootAdmission'

import {
  composeConversionInput,
  conversionContributions,
  composeBootUpgradeEnvironment,
  conversionReadOnlyProbes,
} from './conversionRules'
import { persistenceSchema } from './persistenceSchema'

export type EpochMigrationEnv = Readonly<Record<string, string | undefined>>
export interface LocalEpochSwitchOptions {
  readonly progress?: MigrationProgressCallback
  appHome: string
  config: Config
  env: EpochMigrationEnv
  head: HistoryVersion
  catalogArtifacts:
    | readonly PostgresqlCatalogArtifact[]
    | (() => readonly PostgresqlCatalogArtifact[])
  sourceManifest?: () => Promise<SupportedSourceManifest>
  probes?: readonly ReadOnlyProbe[]
  acceptanceProbes?: readonly ReadOnlyProbe[]
  candidateBuild?: string
  faults?: EpochSwitchFaults
  sourceBornOnPostgresql?: boolean
  /**
   * RFC-398 §3.7: automatic sessions infer native PG only when no retained archive is recorded.
   * RFC-626 §4.2: and they alone run the switch in one pass (`EpochSwitchDependencies.direct`).
   */
  autoUpgrade?: boolean
  /**
   * RFC-626 §4.1: what the automatic session remembers about the old database between the
   * times it opens it. The session's assembly owns it and closes it when the session ends;
   * every source handle only borrows it. The manual flow and the hosted deployment have none.
   */
  sourceWatch?: SourceWatch
  postgresqlArchive?: EpochSwitchDependencies['postgresqlArchive']
  nextTargetLocation?: EpochSwitchDependencies['nextTargetLocation']
  sessionLock?: EpochSwitchDependencies['sessionLock']
  autoUpgradeRecords?: EpochSwitchDependencies['autoUpgradeRecords']
  retainedDatabases?: EpochSwitchDependencies['retainedDatabases']
  autoUpgradeCheckpoint?: EpochSwitchDependencies['autoUpgradeCheckpoint']
}

export function epochConversionInput(request: ConversionRunRequest) {
  return composeConversionInput({
    ...request,
    source: request.source.reader,
    preflight: request.source.preflight,
    ...(request.source.preUpgrade
      ? {
          preUpgradeSource: request.source.preUpgrade.reader,
          preUpgradePreflight: request.source.preUpgrade.preflight,
        }
      : {}),
  })
}

export function composeEpochTrace(
  deps: Pick<
    EpochSwitchDependencies,
    'journal' | 'source' | 'sourceFor' | 'content' | 'postgresqlArchive'
  >,
): NonNullable<EpochSwitchDependencies['trace']> {
  return (meta, input) => {
    const withSource = async <T>(
      run: MigrationRun,
      body: (
        source: FrozenSourceHandle,
        operation: EpochSwitchJournal,
        localPath: (path: string) => string,
      ) => Promise<T>,
    ) => {
      const operation = await deps.journal.read(run.operationId)
      if (!operation?.payload.inputs.contentRoot)
        throw new EpochSwitchError('v3-trace-frozen-source-required')
      const root = deps.journal.operationRoot(run.operationId)
      let location = operation.payload.source.location
      const storedRoot = location.kind === 'backup' ? location.root : null
      let backupRoot: string | null = null
      if (storedRoot) {
        const bytes = await deps.journal.readArtifact(run.operationId, 'inputs/backup.json')
        const artifacts = deps.journal.artifacts?.(run.operationId)
        if (bytes && artifacts)
          backupRoot = (
            await materializeOldEpochBackup({
              digest: (JSON.parse(Buffer.from(bytes).toString('utf8')) as { digest: string })
                .digest,
              artifacts,
            })
          ).root
      }
      const localPath = (path: string): string =>
        storedRoot && backupRoot && (path === storedRoot || path.startsWith(storedRoot + '/'))
          ? join(backupRoot, path.slice(storedRoot.length))
          : operation.payload.deployment === 'crewstation'
            ? relocateEpochPath(path, run.operationId, root)
            : path
      if (location.kind === 'backup') location = { ...location, root: localPath(location.root) }
      if (location.kind === 'sqlite-file') {
        const name = `runs/${run.runId}/trace/source-pointer.json`
        if (operation.payload.source.pointer.bytesBase64 !== null)
          await deps.journal.writeOnce(
            run.operationId,
            name,
            Buffer.from(operation.payload.source.pointer.bytesBase64, 'base64'),
          )
        location = {
          ...location,
          path:
            !existsSync(location.path) && existsSync(join(root, 'source/db.sqlite'))
              ? join(root, 'source/db.sqlite')
              : location.path,
          pointerPath: join(root, name),
        }
      }
      const source = await (deps.sourceFor?.(operation) ?? deps.source).freeze({
        location,
        ...(location.kind === 'postgresql-database'
          ? {
              async postgresqlArchive(source: FrozenSourceHandle) {
                if (!deps.postgresqlArchive)
                  throw new EpochSwitchError('v3-postgresql-archive-required', {
                    category: 'source-blocked',
                  })
                return deps.postgresqlArchive(source, operation)
              },
            }
          : {}),
        emptyTables: run.emptyTables,
        operationRoot: join(root, `runs/${run.runId}/source`),
        artifacts: epochRunArtifacts(operation, deps.journal.artifacts?.(run.operationId)),
        // RFC-626: read the source the way the run read it.
        ...(run.conversionPlan.resolution ? { resolution: run.conversionPlan.resolution } : {}),
        expected: {
          watermark: run.binding.sourceWatermark,
          preUpgradeWatermark: run.binding.preUpgradeWatermark,
          sourceGenerationId: run.binding.sourceGenerationId,
        },
      })
      try {
        return await body(source, operation, localPath)
      } finally {
        await source.close()
      }
    }
    return createMigrationTraceQuery({
      meta,
      sourceProbe: {
        async groupKeys(query) {
          if (query.unit.kind !== 'group') return []
          const unit = query.unit
          return withSource(query.run, async (source) => {
            const rule = resolveContributions({
              preflight: source.preflight,
              preUpgradePreflight: source.preUpgrade?.preflight,
              target: persistenceSchema,
              contributions: conversionContributions,
            }).rules.find(
              (rule) =>
                rule.ref.id === unit.rule && (rule.sourcePhase ?? 'current') === query.sourcePhase,
            )
            if (rule?.unit.kind !== 'group') return []
            const column =
              rule.unit.driver === query.sourceTable
                ? rule.unit.groupColumn
                : rule.unit.members.find((member) => member.table === query.sourceTable)?.column
            if (!column) return []
            const reader =
              query.sourcePhase === 'pre-upgrade' ? source.preUpgrade?.reader : source.reader
            if (!reader) return []
            // RFC-626: an automatic run converts tables that hold rows the frozen codec
            // rejects; the strict chunk reader throws on those. Such a table is read the way
            // the conversion read it. A row that could not be decoded has its own disposition
            // and needs no group.
            if (query.run.conversionPlan.resolution === 'automatic') {
              const preflight =
                query.sourcePhase === 'pre-upgrade'
                  ? source.preUpgrade!.preflight
                  : source.preflight
              const row = (
                await readSourceTable({
                  source: reader,
                  preflight,
                  table: query.sourceTable,
                  phase: query.sourcePhase,
                  limit: query.run.conversionPlan.chunkLimit,
                })
              ).find((entry) => entry.encodedKey === query.sourceKey)
              const group = row && !row.codecFailure ? row.values[column] : undefined
              return typeof group === 'string' ? [group] : []
            }
            let afterKey: Parameters<typeof reader.readChunk>[1] = null
            for (;;) {
              const chunk = await reader.readChunk(
                query.sourceTable,
                afterKey,
                query.run.conversionPlan.chunkLimit,
              )
              const index = chunk.rows.findIndex(
                (row) => encodeMigrationKey(query.sourceTable, row.key) === query.sourceKey,
              )
              if (index >= 0) {
                const group = chunk.decodedRows[index]?.[column]
                return typeof group === 'string' ? [group] : []
              }
              if (!chunk.rows.length || !chunk.lastKey) return []
              afterKey = chunk.lastKey
            }
          })
        },
      },
      replay: {
        replay(query) {
          return withSource(query.run, async (source, operation, localPath) => {
            const bytes = await deps.journal.readArtifact(
              query.operationId,
              `runs/${query.run.runId}/frozen/content-manifest.json`,
            )
            if (!bytes) throw new EpochSwitchError('v3-trace-manifest-missing')
            const manifest = JSON.parse(
              Buffer.from(bytes).toString('utf8'),
            ) as FreezeContentManifest
            // RFC-626: a replay converts exactly as the run did — same resolution, the tasks
            // the run ended, and the refusals it recorded.
            const resolution = query.run.conversionPlan.resolution
            const inventory = await deps.content.open({
              source,
              manifest: { ...manifest, roots: manifest.roots.map(localPath) },
              root: {
                ...operation.payload.inputs.contentRoot!,
                root: localPath(operation.payload.inputs.contentRoot!.root),
                ...(operation.payload.inputs.contentRoot!.runContentRoot
                  ? {
                      runContentRoot: localPath(
                        operation.payload.inputs.contentRoot!.runContentRoot,
                      ),
                    }
                  : {}),
              },
              ...(resolution ? { resolution } : {}),
            })
            const result = await explainSourceRow(
              epochConversionInput({
                source,
                content: inventory,
                scratchRoot: join(
                  deps.journal.operationRoot(query.operationId),
                  `runs/${query.run.runId}/trace-scratch`,
                ),
                planTime: query.run.conversionPlan.planTime,
                chunkLimit: query.run.conversionPlan.chunkLimit,
                targetGeneration: query.run.conversionPlan.targetGeneration,
                candidateBuild: query.run.conversionPlan.candidateBuild,
                sourceBackupId: query.run.conversionPlan.sourceBackupId,
                contentManifestDigest: query.run.conversionPlan.contentManifestDigest,
                operatorDecisions: query.run.conversionPlan.operatorDecisions,
                ...(resolution
                  ? { resolution, settlements: query.run.conversionPlan.settlements ?? [] }
                  : {}),
              }),
              query.table,
              query.key,
              query.phase,
              resolution ? await meta.loadRejections?.(query.run.runId) : undefined,
            )
            return {
              runId: query.run.runId,
              sourceTable: result.sourceTable,
              sourceKey: result.sourceKey,
              sourcePhase: result.sourcePhase,
              proof: result.found ? ('replay' as const) : ('not-found' as const),
              class: result.class,
              dispositions: result.dispositions,
              unit: null,
              targets: await Promise.all(
                result.targets.map(async (target) => ({
                  ...target,
                  probed: true,
                  present: await meta.probeTarget(target),
                })),
              ),
              artifacts: [],
              restrictions: result.dispositions.flatMap((row) =>
                row.history ? [row.history] : [],
              ),
              blocks: result.blocks,
              archive: result.dispositions.find((row) => row.archive)?.archive ?? null,
            }
          })
        },
      },
    })(input)
  }
}

const SQLITE_MANIFEST_CACHE_MAGIC = Buffer.from('AWSM\x01', 'binary')
const SQLITE_MANIFEST_CACHE_HEADER_BYTES = SQLITE_MANIFEST_CACHE_MAGIC.length + 64

/**
 * RFC-704 T1b: test-only opt-in disk cache for the pure-SQLite supported-source
 * manifest (active only when `AW_TEST_FIXTURE_CACHE_DIR` is an absolute path).
 * Always verifies all 345 frozen epoch-1 migration files before accepting a hit
 * and verifies SHA-256 over the `bun:jsc` serialized payload, failing closed to
 * a fresh `loadSupportedSourceManifest()` on any mismatch or corruption.
 */
export async function loadSqliteSourceManifestWithOptionalTestCache(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<SupportedSourceManifest> {
  const cacheRoot = env.AW_TEST_FIXTURE_CACHE_DIR
  if (!cacheRoot || !isAbsolute(cacheRoot)) return await loadSupportedSourceManifest()
  // Always verify all 345 frozen epoch-1 migration files first (zero PG replay).
  const history = await loadFrozenEpoch1History({ includePostgresql: false })
  const key = sha256Hex(
    JSON.stringify({
      v: 1,
      bun: Bun.version,
      rev: Bun.revision,
      chainDigest: history.chainDigest,
      headDigest: frozenEpoch1Contract.digest,
      sqliteCount: history.sqlite.length,
    }),
  )
  const cacheDir = join(cacheRoot, 'sqlite-source-manifest')
  const cachePath = join(cacheDir, `${key}.jscbin`)
  try {
    if (existsSync(cachePath)) {
      const raw = readFileSync(cachePath)
      if (
        raw.length > SQLITE_MANIFEST_CACHE_HEADER_BYTES &&
        raw.subarray(0, SQLITE_MANIFEST_CACHE_MAGIC.length).equals(SQLITE_MANIFEST_CACHE_MAGIC)
      ) {
        const expectedDigest = raw
          .subarray(SQLITE_MANIFEST_CACHE_MAGIC.length, SQLITE_MANIFEST_CACHE_HEADER_BYTES)
          .toString('utf8')
        const payload = raw.subarray(SQLITE_MANIFEST_CACHE_HEADER_BYTES)
        if (sha256Hex(payload) === expectedDigest) {
          const parsed = jscDeserialize(payload) as SupportedSourceManifest
          if (
            parsed &&
            parsed.headDigest === frozenEpoch1Contract.digest &&
            Array.isArray(parsed.sources) &&
            parsed.sources.length > 0
          ) {
            return parsed
          }
        }
      }
    }
  } catch {
    // Fail-closed: rebuild fresh below.
  }
  const manifest = await loadSupportedSourceManifest()
  try {
    mkdirSync(cacheDir, { recursive: true })
    const payload = Buffer.from(jscSerialize(manifest))
    const digestBuf = Buffer.from(sha256Hex(payload), 'utf8')
    const tmpPath = `${cachePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      writeFileSync(tmpPath, Buffer.concat([SQLITE_MANIFEST_CACHE_MAGIC, digestBuf, payload]))
      renameSync(tmpPath, cachePath)
    } catch {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath)
        } catch {
          // ignore cleanup failure
        }
      }
    }
  } catch {
    // Best-effort cache write only; never fail admission.
  }
  return manifest
}

export function composeLocalEpochSwitch(
  options: LocalEpochSwitchOptions,
): EpochSwitchApplicationWithWithdrawal {
  return createEpochSwitchApplication(composeLocalEpochSwitchDependencies(options))
}

export function composeLocalEpochSwitchDependencies(
  options: LocalEpochSwitchOptions,
): EpochSwitchDependencies {
  const { appHome, env, head, faults } = options
  let resolvedCatalogArtifacts: readonly PostgresqlCatalogArtifact[] | undefined
  const getCatalogArtifacts = (): readonly PostgresqlCatalogArtifact[] =>
    (resolvedCatalogArtifacts ??=
      typeof options.catalogArtifacts === 'function'
        ? options.catalogArtifacts()
        : options.catalogArtifacts)
  // RFC-705 T2a: Memoize verified SQLite source manifest within this switch-dependencies
  // instance closure (zero module-level mutable state; stays rfc546-clean).
  let cachedSqliteManifest: Promise<SupportedSourceManifest> | undefined
  const loadCachedSqliteManifest = (): Promise<SupportedSourceManifest> => {
    cachedSqliteManifest ??= loadSqliteSourceManifestWithOptionalTestCache(
      env ?? process.env,
    ).catch((error) => {
      cachedSqliteManifest = undefined
      throw error
    })
    return cachedSqliteManifest
  }
  const pointerPath = join(appHome, 'database-generation.json')
  const journal = createFileEpochSwitchJournal({
    root: join(appHome, 'database-migrations'),
    async prunePlanContent(root, references) {
      pruneEpochPlanContent(root, references)
    },
  })
  const config = options.config.database
  const sourceLocation: EpochSourceLocation =
    'urlEnv' in config
      ? { kind: 'postgresql-database', profileRef: `env:${config.urlEnv}` }
      : { kind: 'sqlite-file', path: join(appHome, 'db.sqlite'), pointerPath }
  const runtimeFor = (profileRef: string, generationId = 'dbg_epoch2_offline') =>
    postgresqlRuntimeFor({
      profileRef,
      base: config,
      generationId,
      env,
    })
  const sourceFor = (operation?: EpochSwitchJournal) => {
    const runtimes: ReturnType<typeof runtimeFor>[] = []
    const adapter = createEpochSourceAdapter({
      async resolve(request) {
        const location = request.location
        const sourceRuntime =
          location.kind === 'postgresql-database' ? runtimeFor(location.profileRef) : null
        if (sourceRuntime) runtimes.push(sourceRuntime)
        const sourceFingerprint = sourceRuntime
          ? (await sourceRuntime.readiness()).databaseFingerprint
          : null
        const scratch = operation?.payload.inputs.scratchProfileRef ?? request.scratchProfileRef
        const operationId = operation?.payload.operationId ?? request.scratchOwner
        const manifest = options.sourceManifest
          ? await options.sourceManifest()
          : scratch && operationId
            ? await loadOperationSourceManifest({
                runtime: runtimeFor(scratch),
                profileRef: scratch,
                sourceFingerprint,
                supportedMajors: getCatalogArtifacts().map((a) => a.postgresqlMajor),
                cache: {
                  read: (name) => journal.readArtifact(operationId, name),
                  writeOnce: (name, bytes) => journal.writeOnce(operationId, name, bytes),
                },
              })
            : await loadCachedSqliteManifest()
        if (!options.sourceManifest && sourceRuntime && !scratch)
          throw new EpochSwitchError('v3-scratch-required', { category: 'scratch-required' })
        const openScratch = (requireEmpty: boolean) => {
          if (!scratch)
            throw new EpochSwitchError('v3-scratch-required', { category: 'scratch-required' })
          return openPostgresqlScratch({
            runtime: runtimeFor(scratch),
            profileRef: scratch,
            sourceFingerprint,
            supportedMajors: getCatalogArtifacts().map((a) => a.postgresqlMajor),
            requireEmpty,
          })
        }
        return {
          manifest,
          ...(sourceRuntime ? { postgresql: () => sourceRuntime } : {}),
          ...(operation?.payload.inputs.scratchProfileRef
            ? {
                createScratchPostgresql: () => openScratch(true),
                reopenScratchPostgresql: () => openScratch(false),
              }
            : {}),
          // RFC-626 §4.1: borrowed by every handle of the session, closed by none of them.
          ...(options.sourceWatch ? { watch: options.sourceWatch } : {}),
        }
      },
      // RFC-626 §3.5: the check before an automatic session is recorded creates nothing. A
      // PostgreSQL source has no scratch database yet and may not get one here — compiling
      // the catalogs of the released versions fills the scratch and stores them under the
      // operation directory — so its structure is left to the freeze (`manifest: null`) and
      // the check reports whether the database can be read, its server version and its size.
      async resolvePrecheck(request) {
        const location = request.location
        const sourceRuntime =
          location.kind === 'postgresql-database' ? runtimeFor(location.profileRef) : null
        if (sourceRuntime) runtimes.push(sourceRuntime)
        const majors = sourceRuntime ? getCatalogArtifacts().map((a) => a.postgresqlMajor) : []
        return {
          manifest: options.sourceManifest
            ? await options.sourceManifest()
            : sourceRuntime
              ? null
              : await loadCachedSqliteManifest(),
          ...(sourceRuntime ? { postgresql: () => sourceRuntime } : {}),
          ...(majors.length ? { supportedPostgresqlMajors: majors } : {}),
        }
      },
    })
    const wrap = async (open: () => ReturnType<typeof adapter.discover>) => {
      try {
        const handle = await open()
        const close = handle.close.bind(handle)
        handle.close = async () => {
          try {
            await close()
          } finally {
            for (const runtime of runtimes.splice(0)) await runtime.close()
          }
        }
        return handle
      } catch (error) {
        for (const runtime of runtimes.splice(0)) await runtime.close()
        throw error
      }
    }
    const precheck = adapter.precheck?.bind(adapter)
    return {
      discover: (input: Parameters<typeof adapter.discover>[0]) =>
        wrap(() => adapter.discover(input)),
      freeze: (input: Parameters<typeof adapter.freeze>[0]) => wrap(() => adapter.freeze(input)),
      // RFC-626 §3.5: read-only. It returns no handle, so the runtimes it resolved are closed
      // here instead of by a handle's close.
      ...(precheck
        ? {
            async precheck(input: Parameters<NonNullable<typeof adapter.precheck>>[0]) {
              try {
                return await precheck(input)
              } finally {
                for (const runtime of runtimes.splice(0)) await runtime.close()
              }
            },
          }
        : {}),
    }
  }
  const pgPreflight = createExternalTargetPreflight({
    runtime: runtimeFor,
    catalogArtifacts: getCatalogArtifacts,
  })
  let targetProfile: string | null = null
  const catalogCache = new HistoryCatalogCache(async (plan) => {
    if (!targetProfile) throw new EpochSwitchError('v3-target-profile-missing')
    const runtime = runtimeFor(targetProfile)
    try {
      const rows = await runtime
        .providerPool()
        .unsafe("SELECT current_setting('server_version_num') AS version")
      const major = Math.floor(Number(rows[0]?.version) / 10_000)
      const artifact = getCatalogArtifacts().find(
        (a) => a.planDigest === plan.digest && a.postgresqlMajor === major,
      )
      if (!artifact)
        throw new EpochSwitchError('v3-catalog-unavailable', { category: 'catalog-unavailable' })
      return artifact
    } finally {
      await runtime.close()
    }
  })
  const target = createTargetGenerationPort({
    appHome,
    registry: persistenceSchema,
    head,
    catalogCache,
    postgresql: {
      async open(location) {
        targetProfile = location.profileRef
        const runtime = runtimeFor(location.profileRef)
        const connection = openConversionTarget({ runtime })
        return {
          ...connection,
          async close() {
            try {
              await connection.close()
            } finally {
              await runtime.close()
            }
          },
        }
      },
      async preflight(request) {
        if (request.location.kind === 'postgresql-target')
          targetProfile = request.location.profileRef
        let fingerprint = request.sourceFingerprint
        if (sourceLocation.kind === 'postgresql-database') {
          const runtime = runtimeFor(sourceLocation.profileRef)
          try {
            fingerprint = (await runtime.readiness()).databaseFingerprint
          } finally {
            await runtime.close()
          }
        }
        return pgPreflight.preflight({ ...request, sourceFingerprint: fingerprint })
      },
    },
  })
  const targetEvidence = async (generationId: string, location: EpochTargetLocation) => {
    if (location.kind === 'sqlite-file') {
      const path = join(appHome, location.relativePath)
      if (!existsSync(path)) return null
      const database = openSqliteForRead(path)
      try {
        const row = database
          .query(
            'SELECT state, activation_receipt_digest FROM aw_meta_generations WHERE generation_id = ?',
          )
          .get(generationId) as {
          state: 'prepared' | 'active' | 'retired'
          activation_receipt_digest: string | null
        } | null
        return row
          ? { state: row.state, activationReceiptDigest: row.activation_receipt_digest }
          : null
      } finally {
        database.close()
      }
    }
    const runtime = runtimeFor(location.profileRef)
    const connection = openConversionTarget({ runtime })
    try {
      return await readEpochTargetEvidence(connection, generationId)
    } finally {
      await connection.close()
      await runtime.close()
    }
  }
  // RFC-626 §4.4: in one pass the execution step takes the listing of the plan step as it is.
  const content = createContentInventoryAdapter(
    options.autoUpgrade === true ? { handOver: true } : {},
  )
  const deps: EpochSwitchDependencies = {
    // RFC-626 §4.2: the automatic upgrade — and only it — runs the switch in one pass.
    ...(options.autoUpgrade === true ? { direct: true } : {}),
    // §4.7: between its steps it collects what the step before left behind.
    ...(options.autoUpgrade === true ? { reclaim: () => Bun.gc(true) } : {}),
    sessionLock: options.sessionLock,
    autoUpgradeRecords: options.autoUpgradeRecords,
    retainedDatabases: options.retainedDatabases,
    autoUpgradeCheckpoint: options.autoUpgradeCheckpoint,
    // RFC-715: an open restore operation refuses a new switch (`restore-backup` included).
    physicalOperations: composeFilePhysicalOperationsView({ appHome, restores: true }),
    journal,
    source: sourceFor(),
    sourceFor,
    backup: createEpochBackupAdapter({
      async artifacts(receipt) {
        const operation = (await journal.list()).find(
          (j) =>
            j.payload.backup?.id === receipt.id ||
            j.payload.artifacts?.some((ref) =>
              ref.name.startsWith(`switch-backups/${receipt.id}/`),
            ),
        )
        if (!operation) throw new EpochSwitchError('v3-backup-operation-missing')
        return journal.artifacts!(operation.payload.operationId)
      },
    }),
    targetEvidence,
    postgresqlArchive:
      options.postgresqlArchive ??
      (async (source, operation) => {
        // The current pointer becomes epoch 2 at activation. Replay must keep
        // resolving the source installation's RFC-349 archive from its journal.
        const bytes = operation.payload.source.pointer.bytesBase64
        const pointer =
          bytes === null
            ? null
            : parseDatabaseGenerationText(
                Buffer.from(bytes, 'base64').toString('utf8'),
                'epoch-switch source pointer',
              )
        let retained: Extract<SourceArchiveInput, { kind: 'retained-epoch1-archive' }> | undefined
        if (pointer?.payload.version === 1 && pointer.payload.operationId) {
          const root = join(appHome, 'database-migrations', pointer.payload.operationId)
          const migration = verifyDatabaseMigrationManifest(
            JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')),
          )
          if (!migration.payload.legacyArchiveDigest && !options.autoUpgrade)
            throw new EpochSwitchError('v3-postgresql-archive-required')
          if (migration.payload.legacyArchiveDigest)
            retained = {
              kind: 'retained-epoch1-archive',
              path: root,
              digest: migration.payload.legacyArchiveDigest,
            }
        }
        return epochSourceArchiveInput(source, {
          retained,
          bornOnPostgresql: options.autoUpgrade === true || options.sourceBornOnPostgresql === true,
        })
      }),
    content,
    target,
    nextTargetLocation: options.nextTargetLocation,
    conversionPlan: (request) => planConversion(epochConversionInput(request)),
    conversion: {
      bootUpgradeEnvironment: composeBootUpgradeEnvironment(epochMigrationKeys(undefined, appHome)),
      async dryRun(request) {
        const sink = createDryRunSink()
        let stagingPeakBytes = 0
        await runConversion(
          {
            ...epochConversionInput(request),
            onStagingPeak: (bytes) => {
              stagingPeakBytes = bytes
            },
          },
          sink,
        )
        return { ...sink.result, stagingPeakBytes }
      },
      run: (request, sink) => runConversion(epochConversionInput(request), sink),
      // RFC-626 §3.1: staging and — with automatic resolution — the tasks the conversion
      // ends, before a target run exists; the run is registered with the plan this returns.
      prepare: (request) => prepareConversion(epochConversionInput(request)),
      // RFC-626 §3.3: the references a row survives without, for the finalize step. They are
      // declarations of the contributions and do not depend on the source, so they are taken
      // the way `resolveContributions` takes them, without a source to resolve against.
      references: (conversionContributions as readonly ConversionContribution[])
        .map((entry) => entry.withBootUpgrade?.(createBootUpgradeFacts([])) ?? entry)
        .flatMap((contribution) => contribution.references ?? []),
    },
    activation: createPointerEpochActivation({ pointerPath, journal, faults }),
    quiesce: createLocalEpochQuiesce({
      sessionLock: options.sessionLock,
      lockPath: join(appHome, '.daemon.lock'),
      controlPath: join(appHome, '.daemon.control'),
      faults,
    }),
    retention: createEpochSourceRetention({ journal, faults }),
    installation: createEpochInstallationProbe({
      sourceExists: async () =>
        (await readEpochBootFactsForConfig({ appHome, database: config, env })).sourceExists,
      pointerPath,
      migrationsRoot: join(appHome, 'database-migrations'),
      provider: config.provider,
      source: sourceLocation,
      journal,
      async targetState(generationId) {
        const operation = (await journal.list()).find(
          (j) => j.payload.target.generationId === generationId,
        )
        if (!operation?.payload.target.location) return null
        return (
          (await targetEvidence(generationId, operation.payload.target.location))?.state ?? null
        )
      },
    }),
    defaultContentRoot: { kind: 'app-home', root: appHome, runsSupplied: true, objects: 'none' },
    candidateBuild: options.candidateBuild ?? env.AGENT_WORKFLOW_BUILD ?? 'rfc395-epoch2-candidate',
    targetContractDigest: head.contract.contract.digest,
    targetPlanDigest: (provider) => head[provider].digest,
    probes: options.probes ?? conversionReadOnlyProbes,
    acceptanceProbes: options.acceptanceProbes,
    faults,
    progress: options.progress,
    async unpackBackup(artifact, destination, artifacts) {
      const unpacked = await unpackOldEpochBackup({ artifact, destination, artifacts })
      return {
        ...unpacked,
        runsSupplied: ['runs', 'logs', 'evidence'].some((name) =>
          existsSync(join(unpacked.root, name)),
        ),
      }
    },
    materializeBackup: (digest, artifacts) => materializeOldEpochBackup({ digest, artifacts }),
    restoreFiles: createEpochRestoreFiles({ appHome, faults }),
    async measureCapacity(source, operationRoot) {
      return measureMigrationCapacity(source, operationRoot, async () => {
        if (source.kind !== 'postgresql-database') throw new Error('postgresql-source-required')
        const runtime = runtimeFor(source.profileRef)
        try {
          const rows = await runtime
            .providerPool('migration')
            .unsafe('SELECT pg_database_size(current_database()) AS bytes')
          return Number(rows[0]!.bytes)
        } finally {
          await runtime.close()
        }
      })
    },
    async resolveEmptyTables({ source, decisions, operationRoot }) {
      if (!decisions.length) return []
      let fingerprint
      if (source.kind === 'sqlite-file') {
        const snapshot = captureLiveSqliteSnapshot({ ...source, operationRoot })
        // RFC-398 allow-list: captureLiveSqliteSnapshot just used VACUUM INTO.
        const db = new Database(snapshot.path, { readonly: true })
        try {
          fingerprint = collectSourceFingerprint(db)
        } finally {
          db.close()
          await snapshot.close()
        }
      } else if (source.kind === 'postgresql-database') {
        const runtime = runtimeFor(source.profileRef)
        const connection = await runtime.providerPool().reserve()
        try {
          fingerprint = await collectSourceFingerprint(postgresqlHistoryConnection(connection))
        } finally {
          connection.release()
          await runtime.close()
        }
      } else
        throw new EpochSwitchError('v3-backup-empty-table-decisions-require-source-catalog', {
          category: 'source-blocked',
        })
      return decisions.map((decision) => {
        if (fingerprint.tableRows[decision.table] !== 0)
          throw new EpochSwitchError('v3-empty-table-not-empty', { category: 'source-blocked' })
        return {
          ...decision,
          catalogDigest: tableCatalogDigest(fingerprint, decision.table),
          disposition: 'archived' as const,
        }
      })
    },
    trace: composeEpochTrace({ journal, source: sourceFor(), sourceFor, content }),
  }
  return deps
}

/** Composition supplies provenance; the exact frozen catalog supplies the absence proof. */
export function epochSourceArchiveInput(
  source: FrozenSourceHandle,
  input: {
    retained?: Extract<SourceArchiveInput, { kind: 'retained-epoch1-archive' }>
    bornOnPostgresql: boolean
  },
): SourceArchiveInput {
  if (input.retained) return input.retained
  const preflight = frozenSourceDetails(source).originalPreflight
  const tables =
    preflight.contract?.tables
      .filter((t) => t.disposition === 'ARCHIVE_THEN_OMIT')
      .map((t) => t.id) ?? []
  if (
    !input.bornOnPostgresql ||
    !persistenceDialect(preflight.fingerprint.provider).externalArchive ||
    tables.length !== 6 ||
    tables.some(
      (name) =>
        !preflight.expectedAbsent.includes(name) ||
        Object.hasOwn(preflight.fingerprint.tableRows, name),
    )
  )
    throw new EpochSwitchError('v3-postgresql-archive-required', { category: 'backup-failed' })
  return {
    kind: 'never-installed',
    evidence: {
      sourceBornOn: 'postgresql',
      sourceGenerationId: preflight.sourceGenerationId,
      sourceWatermark: preflight.watermark,
      catalogDigest: preflight.fingerprint.catalogDigest,
      expectedAbsent: [...tables].sort(),
    },
  }
}
