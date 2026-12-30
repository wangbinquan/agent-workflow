import { migrationPostgresqlRuntime } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { retainedSqlitePath } from '@/platform/persistence/databaseProviderRuntime'
import { settleEpochSwitchBeforePointerReplacement } from './epochSwitch/pointerReplacement'
import { assertNoConflictingPhysicalOperation } from '../application/physicalOperations'
import { createFilePhysicalOperationsView } from './local/filePhysicalOperationsView'
import { dirname } from 'node:path'
import { supportsProviderMove } from '@/platform/persistence/migrationSupport'
// RFC-349 — production coordinator for the durable one-click operation. It is
// the only place that assembles source, target, control-plane and admission
// mechanisms; public commands never receive provider clients or transactions.

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  DATABASE_MIGRATION_SOURCE_TEXT_ROWS_SHOWN,
  type DatabaseConfig,
  type DatabaseMigrationSourceText,
} from '@agent-workflow/shared'
import { createDatabaseMigrationControlPlane } from '../application/databaseMigrationControlPlane'
import {
  classifyDatabaseMigrationFailure,
  DatabaseMigrationRunnerError,
  createDatabaseMigrationRunner,
  type DatabaseMigrationAdmissionPort,
  type DatabaseMigrationSafetyBackupPort,
} from '../application/databaseMigrationRunner'
import type { DatabaseMigrationCoordinatorPort } from '../application/ports/databaseMigrationCoordinator'
import { createFileDatabaseGenerationPointer } from './fileDatabaseGenerationPointer'
import { createFileDatabaseMigrationStore } from './fileDatabaseMigrationStore'
import { createFileDatabaseMigrationArtifactStore } from './fileDatabaseMigrationArtifactStore'
import { createDatabaseMigrationArtifactReader } from './databaseMigrationArtifactReader'
import { createSqliteMigrationSafetyBackup } from './sqliteMigrationSafetyBackup'
import type {
  DatabaseMigrationOperationInput,
  DatabaseMigrationPreflightInput,
  DatabaseMigrationPreflightView,
  DatabaseMigrationStatusView,
  DatabaseMigrationTargetView,
  DatabaseRuntimeOverview,
  StartDatabaseMigrationInput,
} from '../public/types'
import {
  readDatabaseGeneration,
  readDatabaseGenerationForBootstrap,
  DatabaseGenerationError,
  type DatabaseGenerationBootstrapCandidate,
  type DatabaseGenerationPayload,
} from '@/platform/persistence/generationStore'
import {
  DATABASE_MIGRATION_PHASES,
  failureInFlightOf,
  failureSourceTextOf,
  verifyDatabaseMigrationManifest,
  type DatabaseMigrationPhase,
} from '../domain/databaseMigration'
import { sourceTextOf, sourceTextRules } from '../domain/sourceTexts'
import { loadPostgresqlMigrationHistory } from '@/platform/persistence/schema/history/logicalHistory'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import {
  resolvePostgresqlAdditiveRowBridge,
  type PostgresqlMigrationHistory,
} from '@/platform/persistence/postgresqlMigrationSequence'
import {
  openPostgresqlLogicalTarget,
  type PostgresqlLogicalTarget,
} from '@/platform/persistence/postgresqlLogicalTarget'
import {
  createPostgresqlDatabaseRuntime,
  PostgresqlRuntimeError,
} from '@/platform/persistence/postgresqlRuntime'
import { preflightPostgresqlTarget } from '@/platform/persistence/postgresqlPreflight'
import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'
import { type LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type {
  SqliteLogicalSource,
  SqliteLogicalSourceSnapshot,
} from '@/platform/persistence/sqliteLogicalSource'
import { openSqliteLogicalSourceWorker } from '@/platform/persistence/sqliteLogicalSourceWorkerSupervisor'
import type { RecomputedColumns } from '@/platform/persistence/unstorableText'
import type { FileSnapshotTracker } from '@/platform/persistence/fileSnapshots'

type PostgresqlConfig = Extract<DatabaseConfig, { provider: 'postgresql' }>

function mapPostgresqlPreflightConfigurationError(error: unknown, urlEnv: string): never {
  if (!(error instanceof PostgresqlRuntimeError)) throw error
  if (error.code === 'postgresql-url-env-missing') {
    throw new ValidationError(
      error.code,
      `PostgreSQL connection environment variable ${urlEnv} is not available to the running daemon. Set it in the daemon startup environment, restart the daemon, then test the target again.`,
      { field: 'urlEnv', urlEnv },
    )
  }
  if (error.code === 'postgresql-url-invalid') {
    throw new ValidationError(
      error.code,
      `PostgreSQL connection environment variable ${urlEnv} must contain a postgresql:// URL in the daemon startup environment.`,
      { field: 'urlEnv', urlEnv },
    )
  }
  throw error
}

export class DatabaseMigrationCoordinatorError extends Error {
  constructor(
    public readonly code:
      | 'database-migration-source-not-sqlite'
      | 'database-migration-target-config-mismatch'
      | 'database-migration-resume-required'
      | 'database-migration-auto-resume-blocked',
    message: string,
  ) {
    super(message)
    this.name = 'DatabaseMigrationCoordinatorError'
  }
}

export interface DatabaseMigrationCoordinatorOptions {
  readonly headContract: LogicalSchemaContract
  /** RFC-549: the binary's schema history. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly sqlitePath: string
  readonly operationsRoot: string
  readonly generationPointerPath: string
  readonly contract: LogicalSchemaContract
  /** RFC-746: collaboration's digests in a gate operation whose text the copy replaces. */
  readonly gateOperationDigests: RecomputedColumns
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly admission: DatabaseMigrationAdmissionPort
  readonly safetyBackup?: DatabaseMigrationSafetyBackupPort
  /** RFC-539: the tracker the default safety backup counts its snapshots on (the daemon: its own database's). */
  readonly fileSnapshots: FileSnapshotTracker
  /** Persist the safe target config at cutover; the URL value is never passed. */
  readonly activateTargetConfig: (target: DatabaseMigrationTargetView) => Promise<void> | void
  /** Restore the provider selector only after a durable instant rollback. */
  readonly activateSourceConfig: () => Promise<void> | void
  /** HTTP/Settings returns the durable planned status and runs in-process in
   * the background; offline CLI and boot recovery keep inline completion. */
  readonly executionMode?: 'inline' | 'background'
  /** Boot recovery pins the operation discovered before any schema upgrade. */
  readonly interruptedOperationId?: string
  readonly onBackgroundFailure?: (input: {
    readonly operationId: string
    readonly error: unknown
  }) => void
  /**
   * RFC-714: a finalize committed (the serving composition closes its rollback window: its standby source is released and
   * its deferred maintenance starts). The daemon wires its own provider runtime; the offline CLI has none.
   */
  readonly onFinalized?: (operationId: string) => void
  /**
   * RFC-714: how long a rollback waits for the operation's run to settle (its tail still holds the operation-scoped
   * target lock right after cutover) before it answers busy. Default 30 s.
   */
  readonly rollbackRunWaitMs?: number
  readonly now?: () => number
}

/** RFC-714: the bounded wait a rollback gives the operation's run before it answers busy. */
export const DATABASE_MIGRATION_ROLLBACK_RUN_WAIT_MS = 30_000
const ROLLBACK_LOCK_RETRY_MS = 250

function reached(phase: DatabaseMigrationPhase, step: DatabaseMigrationPhase): boolean {
  return DATABASE_MIGRATION_PHASES.indexOf(phase) >= DATABASE_MIGRATION_PHASES.indexOf(step)
}

/** RFC-746: a move does not begin while the database holds a text PostgreSQL refuses and nobody has said what to do about it. */
function assertTextsSettled(
  found: DatabaseMigrationSourceText,
  replaceNul: boolean,
  target: DatabaseMigrationTargetView,
): void {
  if (found.rowCount === 0 || (replaceNul && found.fixedRowCount === 0)) return
  const to = `--to postgresql --url-env ${target.urlEnv}`
  const wayOut =
    found.fixedRowCount === 0
      ? `Change them on their page first, or have the character replaced in the copy (\`agent-workflow db migrate ${to} --auto --replace-nul\`).`
      : `${found.fixedRowCount} of them cannot be replaced: change them on their page first.`
  throw new ConflictError(
    'database-migration-source-text',
    `${found.rowCount} row(s) hold a character that PostgreSQL cannot store (usually NUL, U+0000); the move has not started. ` +
      `\`agent-workflow db preflight ${to}\` lists them. ${wayOut}`,
    {
      count: found.rowCount,
      fixedRowCount: found.fixedRowCount,
      rows: found.rows.slice(0, DATABASE_MIGRATION_SOURCE_TEXT_ROWS_SHOWN),
    },
  )
}

function targetConfig(target: DatabaseMigrationTargetView): PostgresqlConfig {
  return {
    provider: 'postgresql',
    urlEnv: target.urlEnv,
    poolMax: target.poolMax,
    connectTimeoutMs: target.connectTimeoutMs,
    statementTimeoutMs: target.statementTimeoutMs,
    idleTimeoutMs: target.idleTimeoutMs,
  }
}

function sameTarget(
  left: DatabaseMigrationTargetView,
  right: DatabaseMigrationTargetView,
): boolean {
  return (
    left.provider === right.provider &&
    left.urlEnv === right.urlEnv &&
    left.poolMax === right.poolMax &&
    left.connectTimeoutMs === right.connectTimeoutMs &&
    left.statementTimeoutMs === right.statementTimeoutMs &&
    left.idleTimeoutMs === right.idleTimeoutMs
  )
}

/**
 * A status probe that loses the operation-scoped advisory lock means "someone
 * else is driving this operation right now", not "the status request failed".
 * The daemon composes one coordinator per provider composition, so the runner
 * holding that lock is routinely a different instance from the one serving the
 * poll — reporting the durable manifest is the correct answer for the caller.
 */
export function isDatabaseMigrationTargetProbeUnavailable(error: unknown): boolean {
  // Matched structurally: the error class lives in `platform/persistence`, and
  // this context has no reason to take a value dependency on it just to read a
  // code that is already part of that port's contract.
  return (
    error instanceof Error &&
    error.name === 'PostgresqlLogicalTargetError' &&
    (error as { readonly code?: unknown }).code === 'postgresql-target-lock-held'
  )
}

/** Discovery admits no runtime. An operation checkpoint may explain a stale
 * manifest link only when the complete original copy and target identity agree. */
export function readDatabaseSchemaUpgradeGeneration(options: {
  readonly generationPointerPath: string
  readonly operationsRoot: string
  readonly contract: LogicalSchemaContract
  readonly history: PostgresqlMigrationHistory
  /** Only the explicit operation command may resume a failed target. */
  readonly explicitOperationId?: string
  /** Boot pins a healthy interrupted target without granting failed resume. */
  readonly pendingOperationId?: string
}): DatabaseGenerationBootstrapCandidate {
  const selectedOperationId = options.explicitOperationId ?? options.pendingOperationId
  const verifyInterruptedOperation = ({
    payload,
    manifestText,
  }: {
    readonly payload: DatabaseGenerationPayload
    readonly manifestText: string
  }): void => {
    const manifest = verifyDatabaseMigrationManifest(JSON.parse(manifestText))
    const operation = manifest.payload
    if (
      options.explicitOperationId !== operation.operationId &&
      (operation.failure !== null ||
        operation.cancelledAt !== null ||
        operation.cancellationRequestedAt !== null)
    ) {
      throw new DatabaseMigrationRunnerError(
        'database-migration-resume-required',
        'migration is failed or cancelled and requires an explicit resume before schema upgrade',
      )
    }
    if (
      (selectedOperationId !== undefined && selectedOperationId !== operation.operationId) ||
      !supportsProviderMove(operation.source.provider, payload.provider) ||
      payload.operationId !== operation.operationId ||
      payload.generationId !== `dbg_pg_${operation.operationId.slice(4)}` ||
      operation.rolledBackAt !== null ||
      !['switched', 'health-checked', 'accepting-writes', 'finalized'].includes(operation.phase) ||
      operation.sourceBackupDigest === null ||
      operation.logicalBackupDigest === null ||
      operation.legacyArchiveDigest === null ||
      operation.verificationDigest === null
    ) {
      throw new DatabaseGenerationError(
        'generation-manifest-digest-mismatch',
        'database generation manifest does not identify a recoverable copy checkpoint',
      )
    }
    const bridge = resolvePostgresqlAdditiveRowBridge(options.history, {
      fromContractDigest: operation.source.schemaDigest,
      toContractDigest: payload.schemaDigest,
    })
    const controlPlane = createDatabaseMigrationControlPlane({
      store: createFileDatabaseMigrationStore({ root: options.operationsRoot }),
    })
    createDatabaseMigrationArtifactReader({
      operationsRoot: options.operationsRoot,
      controlPlane,
      contract: bridge.source,
    }).readArtifact({ operationId: operation.operationId, kind: 'verification' })
  }
  const candidate = readDatabaseGenerationForBootstrap({
    pointerPath: options.generationPointerPath,
    migrationsDir: options.operationsRoot,
    expectedSchemaDigest: options.contract.digest,
    supportedSchemaDigests: options.history.versions.map((version) => version.contract.digest),
    verifyInterruptedOperation,
  })
  const payload = candidate.kind === 'current' ? candidate.generation.payload : candidate.payload
  if (
    selectedOperationId !== undefined &&
    payload.operationId === selectedOperationId &&
    candidate.kind !== 'operation-recovery'
  ) {
    // A pending operation can have a fully refreshed pointer. Apply the same
    // target/phase/receipt checks before recovery as for a stale manifest link.
    verifyInterruptedOperation({
      payload,
      manifestText: readFileSync(
        join(options.operationsRoot, selectedOperationId, 'manifest.json'),
        'utf8',
      ),
    })
  }
  return candidate
}

export function createDatabaseMigrationCoordinator(
  options: DatabaseMigrationCoordinatorOptions,
): DatabaseMigrationCoordinatorPort {
  // Asked when it is needed. The commands make their coordinator before they ask whether this release takes the
  // installation, and the pointer of one it does not take is of another format.
  const sourceSqlitePath = () =>
    retainedSqlitePath(options.generationPointerPath, options.sqlitePath)
  const contract = options.contract
  const plan = buildPostgresqlSchemaPlan(contract, { schemaHistory: options.schemaHistory })
  const store = createFileDatabaseMigrationStore({ root: options.operationsRoot })
  const controlPlane = createDatabaseMigrationControlPlane({ store })
  const artifacts = createFileDatabaseMigrationArtifactStore({
    operationsRoot: options.operationsRoot,
  })
  const artifactReader = createDatabaseMigrationArtifactReader({
    operationsRoot: options.operationsRoot,
    controlPlane,
    contract,
  })
  const safetyBackup =
    options.safetyBackup ?? createSqliteMigrationSafetyBackup(options.fileSnapshots)
  const now = options.now ?? Date.now
  const sourceTexts = sourceTextRules(options.gateOperationDigests)
  // A daemon owns one coordinator instance. Keep execution singular so
  // duplicate resume requests cannot race the same durable owner fence, and
  // let the active runner settle cancellation at a safe phase/chunk boundary.
  const activeRuns = new Map<string, Promise<DatabaseMigrationStatusView>>()
  let historyPromise: Promise<PostgresqlMigrationHistory> | undefined
  const history = () =>
    (historyPromise ??= loadPostgresqlMigrationHistory({
      headContract: options.headContract,
      schemaHistory: options.schemaHistory,
    }))
  const operationVersion = async (operationId: string) => {
    const manifest = controlPlane.readManifest(operationId)
    if (manifest.payload.source.schemaDigest === contract.digest) return { contract, plan }
    const verified = await history()
    resolvePostgresqlAdditiveRowBridge(verified, {
      fromContractDigest: manifest.payload.source.schemaDigest,
      toContractDigest: contract.digest,
    })
    const version = verified.versions.find(
      (candidate) => candidate.contract.digest === manifest.payload.source.schemaDigest,
    )
    if (version === undefined)
      throw new Error('database migration historical schema is unavailable')
    return version
  }
  const readOperationArtifact = async (operationId: string) => {
    const version = await operationVersion(operationId)
    return version.contract === contract
      ? artifactReader
      : createDatabaseMigrationArtifactReader({
          operationsRoot: options.operationsRoot,
          controlPlane,
          contract: version.contract,
        })
  }

  const liveGeneration = () =>
    readDatabaseGeneration({
      pointerPath: options.generationPointerPath,
      migrationsDir: options.operationsRoot,
      expectedSchemaDigest: contract.digest,
    })

  const assertSqliteSource = (generation = liveGeneration().payload): string => {
    // RFC-359 AC-10：问能力（这一代能不能当迁移的**源**端），不问品牌名。同文件 :719 / :729
    // 这里检查已选中的 source provider，安装与升级统一由 epoch-2 history 负责。
    if (!supportsProviderMove(generation.provider, 'postgresql')) {
      throw new DatabaseMigrationCoordinatorError(
        'database-migration-source-not-sqlite',
        'one-click migration requires the live database generation to be SQLite',
      )
    }
    return generation.generationId
  }

  const inspectSqliteSource = async () => {
    const source = await openSqliteLogicalSourceWorker({
      path: sourceSqlitePath(),
      contract,
      schemaHistory: options.schemaHistory,
    })
    try {
      return {
        snapshot: await source.preflight(),
        text: sourceTextOf(await source.unstorableTexts(), sourceTexts),
      }
    } finally {
      await source.close()
    }
  }

  /** Lightweight polling projection. Full integrity/FK/184-table counts are
   * reserved for explicit preflight so Settings cannot recreate an hourly scan. */
  const inspectRetainedSqlite = (sourceGenerationId: string): DatabaseRuntimeOverview['source'] => {
    const path = sourceSqlitePath()
    if (!existsSync(path)) return null
    const stat = statSync(path)
    const latest = controlPlane
      .list()
      .filter((status) => status.sourceGenerationId === sourceGenerationId)
      .sort((left, right) => right.updatedAt - left.updatedAt)[0]
    const databaseFingerprint =
      latest === undefined
        ? `sqlite-file:${sha256Hex(`${contract.digest}:${stat.size}:${stat.mtimeMs}`).slice(0, 24)}`
        : controlPlane.readManifest(latest.operationId).payload.source.databaseFingerprint
    return Object.freeze({
      databaseFingerprint,
      fileBytes: stat.size,
      totalRows:
        latest !== undefined && latest.progress.tablesCompleted === latest.tableCounts.source
          ? latest.progress.rowsCopied
          : null,
    })
  }

  const withRunner = async <T>(
    operationId: string,
    operation: (runner: ReturnType<typeof createDatabaseMigrationRunner>) => Promise<T>,
    requireSourcePreflight = true,
  ): Promise<T> => {
    const manifest = controlPlane.readManifest(operationId)
    const version = await operationVersion(operationId)
    // A copy made with an older contract: its live target must be a checkpoint this binary can take over.
    if (version.contract.digest !== contract.digest) {
      const pointer = readDatabaseSchemaUpgradeGeneration({
        generationPointerPath: options.generationPointerPath,
        operationsRoot: options.operationsRoot,
        contract,
        history: await history(),
        explicitOperationId: operationId,
      })
      const live = pointer.kind === 'current' ? pointer.generation.payload : pointer.payload
      if (
        supportsProviderMove(manifest.payload.source.provider, live.provider) &&
        live.operationId === operationId &&
        live.generationId === `dbg_pg_${operationId.slice(4)}`
      )
        resolvePostgresqlAdditiveRowBridge(await history(), {
          fromContractDigest: version.contract.digest,
          toContractDigest: live.schemaDigest,
        })
    }
    const target = manifest.payload.target
    const runtime = migrationPostgresqlRuntime(
      createPostgresqlDatabaseRuntime({
        config: targetConfig(target),
        generationId: `dbg_pg_${operationId.slice(4)}`,
        env: options.env,
      }),
    )
    let source: SqliteLogicalSource
    try {
      source = requireSourcePreflight
        ? await openSqliteLogicalSourceWorker({
            path: sourceSqlitePath(),
            contract: version.contract,
            schemaHistory: options.schemaHistory,
          })
        : {
            provider: 'sqlite',
            path: sourceSqlitePath(),
            preflight() {
              throw new Error('SQLite source preflight is unavailable in status-only mode')
            },
            unstorableTexts() {
              throw new Error('SQLite source texts are not read in status-only mode')
            },
            assertUnchanged() {
              throw new Error('SQLite source mutation checks are unavailable in status-only mode')
            },
            readChunk() {
              throw new Error('SQLite source reads are unavailable in status-only mode')
            },
            async close() {},
          }
    } catch (error) {
      await runtime.close()
      throw error
    }
    let sourceSnapshot: SqliteLogicalSourceSnapshot
    try {
      sourceSnapshot = requireSourcePreflight
        ? await source.preflight()
        : {
            databaseFingerprint: manifest.payload.source.databaseFingerprint,
            dataVersion: 0,
            pageCount: 0,
            pageSize: 0,
            fileBytes: 0,
            totalRows: 0,
            tableRows: Object.freeze({}),
          }
    } catch (error) {
      try {
        await source.close()
      } finally {
        await runtime.close()
      }
      throw error
    }
    // Opening the logical target reserves one PostgreSQL session for the
    // operation-scoped advisory lock. Keep it lazy so planned-phase readiness
    // and permission probes can run even when the configured pool has max=1.
    // Cancellation before prepare likewise never opens or mutates the target.
    let openingTarget: Promise<PostgresqlLogicalTarget> | null = null
    const openTarget = (): Promise<PostgresqlLogicalTarget> => {
      openingTarget ??= openPostgresqlLogicalTarget({
        headContract: options.headContract,
        runtime,
        operationId,
        sourceGenerationId: manifest.payload.source.generationId,
        contract: version.contract,
        plan: version.plan,
        schemaHistory: options.schemaHistory,
      })
      return openingTarget
    }
    const logicalTarget: PostgresqlLogicalTarget = {
      async restoreMetadata(snapshot) {
        await (
          await openTarget()
        ).restoreMetadata!(snapshot)
      },
      provider: 'postgresql' as const,
      operationId,
      async prepare(now) {
        await (await openTarget()).prepare(now)
      },
      async copyChunk(table, chunk, now) {
        await (await openTarget()).copyChunk(table, chunk, now)
      },
      async finalizeSchema(now, expectedTables) {
        await (await openTarget()).finalizeSchema(now, expectedTables)
      },
      async prepareGeneration(input) {
        await (await openTarget()).prepareGeneration(input)
      },
      async activateGeneration(generationId, activatedAt) {
        await (await openTarget()).activateGeneration(generationId, activatedAt)
      },
      async assertReady(generationId) {
        await (await openTarget()).assertReady(generationId)
      },
      async firstLiveWriteAt(generationId) {
        return await (await openTarget()).firstLiveWriteAt(generationId)
      },
      async retireGenerationIfUnwritten(generationId) {
        return await (await openTarget()).retireGenerationIfUnwritten(generationId)
      },
      async markFinalized(finalizedAt) {
        await (await openTarget()).markFinalized(finalizedAt)
      },
      async close() {
        if (openingTarget === null) return
        let target: PostgresqlLogicalTarget
        try {
          target = await openingTarget
        } catch {
          // A failed open has no successfully reserved target session to
          // release. The opening failure remains authoritative.
          return
        }
        await target.close()
      },
    }
    Object.freeze(logicalTarget)
    const admission: DatabaseMigrationAdmissionPort = {
      freezeAndDrain: (input) => options.admission.freezeAndDrain(input),
      async reopenSqlite(input) {
        await options.activateSourceConfig()
        await options.admission.reopenSqlite(input)
      },
      async activatePostgresql(input) {
        await options.activateTargetConfig(targetConfig(target))
        await options.admission.activatePostgresql(input)
      },
      openPostgresqlAdmission: (input) => options.admission.openPostgresqlAdmission(input),
      ...(options.admission.rollbackSourceAvailable === undefined
        ? {}
        : { rollbackSourceAvailable: options.admission.rollbackSourceAvailable }),
    }
    const runner = createDatabaseMigrationRunner({
      controlPlane,
      source,
      sourceSnapshot,
      target: logicalTarget,
      targetRuntime: runtime,
      contract: version.contract,
      sourceTexts,
      schemaHistory: options.schemaHistory,
      admission,
      safetyBackup,
      artifacts,
      generationPointer: createFileDatabaseGenerationPointer(options.generationPointerPath),
      now,
    })
    try {
      return await operation(runner)
    } finally {
      await logicalTarget.close()
      await source.close()
      await runtime.close()
    }
  }

  // RFC-349 —— status 是只读的，但 `withRunner` 会为它新建一个 target runtime
  // （自带 poolMax 条 PostgreSQL 连接）并抢 operation 级 advisory lock。割接完成
  // 到 finalize 之间，每一次 `GET /api/database/migrations/:id` 与 `GET /api/database`
  // 都走这条路：托管取证跑里 8 个并发轮询因此既互相抢锁
  // （`another process owns the PostgreSQL logical migration target`），又把服务端
  // 连接数打爆（`sorry, too many clients already`），随后整条 PostgreSQL 面级联失败。
  //
  // 真正需要 target 的只有一件事：manifest 还没记下 firstLiveWriteAt 时去探一次。
  // 记下之后再探没有任何意义。所以：只在确实要探时开 runner，并且同一 operation
  // 的并发探测共用同一次。
  const statusProbes = new Map<string, Promise<DatabaseMigrationStatusView>>()
  const probeStatus = (operationId: string): Promise<DatabaseMigrationStatusView> => {
    const active = statusProbes.get(operationId)
    if (active !== undefined) return active
    const probe = withRunner(operationId, (runner) => runner.status(operationId), false).finally(
      () => {
        statusProbes.delete(operationId)
      },
    )
    statusProbes.set(operationId, probe)
    return probe
  }
  /**
   * What the records beside the manifest add to a status. RFC-713: what was in flight, while the failure it belongs to is
   * the current one. RFC-746: the row whose text PostgreSQL refused, on the same terms, and once the copy is done, how many
   * rows were replaced.
   */
  const withRecords = (status: DatabaseMigrationStatusView): DatabaseMigrationStatusView => {
    const detail = status.failure === null ? null : artifacts.readFailureDetail(status.operationId)
    const inFlight = failureInFlightOf(status.failure, detail)
    const sourceText = failureSourceTextOf(status.failure, detail)
    const replaced = reached(status.phase, 'verifying')
      ? artifacts.readTextReplacements(status.operationId)
      : null
    return Object.freeze({
      ...status,
      failure:
        status.failure === null
          ? null
          : Object.freeze({
              ...status.failure,
              ...(inFlight === null ? {} : { inFlight }),
              ...(sourceText === null ? {} : { sourceText }),
            }),
      ...(replaced === null ? {} : { replacedRows: replaced.rows.length }),
    })
  }
  const projectStatus = async (
    status: DatabaseMigrationStatusView,
  ): Promise<DatabaseMigrationStatusView> => withRecords(await projectLiveWrite(status))
  const projectLiveWrite = async (
    status: DatabaseMigrationStatusView,
  ): Promise<DatabaseMigrationStatusView> => {
    if (
      status.phase !== 'accepting-writes' ||
      status.rolledBackAt !== null ||
      status.firstLiveWriteAt !== null
    ) {
      return status
    }
    // The operation reaches `accepting-writes` one beat before its own runner
    // releases the operation-scoped advisory lock, and the daemon composes one
    // coordinator per provider composition — so the runner that still holds the
    // lock is not necessarily this instance's. The probe is only an
    // optimisation (the run records the marker itself), so a lock conflict must
    // read as "not right now" and fall back to the durable manifest instead of
    // failing every concurrent status request with
    // `another process owns the PostgreSQL logical migration target`.
    if (activeRuns.has(status.operationId)) return status
    try {
      return await probeStatus(status.operationId)
    } catch (error) {
      if (isDatabaseMigrationTargetProbeUnavailable(error)) return status
      throw error
    }
  }

  const runOperation = (
    operationId: string,
    runOptions?: { readonly resumeFailed?: boolean },
  ): Promise<DatabaseMigrationStatusView> => {
    const active = activeRuns.get(operationId)
    if (active !== undefined) return active
    const run = (async () => {
      try {
        return await withRunner(operationId, (runner) => runner.run(operationId, runOptions))
      } catch (error) {
        // Source Worker / PostgreSQL runtime / history / target construction
        // happens before a runner exists. Persist those failures too; otherwise
        // a connection refusal or missing compiled asset strands the operation
        // forever in `planned` with no resumable failure receipt.
        const manifest = controlPlane.readManifest(operationId)
        if (manifest.payload.failure === null) {
          const failure = classifyDatabaseMigrationFailure(error, manifest.payload.phase)
          controlPlane.fail(operationId, {
            ownerId: manifest.payload.owner.id,
            ownerFence: manifest.payload.owner.fence,
            ...failure,
            retryCount: 0,
            nextRetryAt: failure.retryable ? now() + 1_000 : null,
            now: now(),
          })
        }
        throw error
      } finally {
        activeRuns.delete(operationId)
      }
    })()
    activeRuns.set(operationId, run)
    return run
  }

  const executeOperation = async (
    operationId: string,
    runOptions?: { readonly resumeFailed?: boolean },
  ): Promise<DatabaseMigrationStatusView> => {
    const run = runOperation(operationId, runOptions)
    if (options.executionMode !== 'background') return withRecords(await run)
    void run.catch((error) => options.onBackgroundFailure?.({ operationId, error }))
    return withRecords(controlPlane.get(operationId))
  }

  /**
   * RFC-714: a rollback or finalize right after cutover meets the run's tail, which still holds the operation-scoped
   * target lock (and may still be opening the target's admission). The run lives in the composition that started it —
   * the source's coordinator, not necessarily this one (one coordinator per provider composition) — so the wait is on
   * the lock itself, bounded; a run still holding it afterwards answers busy (the application maps the lock refusal to
   * 409), never a 500.
   */
  const afterRunSettles = async (
    operationId: string,
    command: (
      runner: ReturnType<typeof createDatabaseMigrationRunner>,
    ) => Promise<DatabaseMigrationStatusView>,
  ): Promise<DatabaseMigrationStatusView> => {
    const deadline = now() + (options.rollbackRunWaitMs ?? DATABASE_MIGRATION_ROLLBACK_RUN_WAIT_MS)
    const active = activeRuns.get(operationId)
    if (active !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        active.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - now()))
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer)
      })
    }
    for (;;) {
      try {
        return withRecords(await withRunner(operationId, command, false))
      } catch (error) {
        if (!isDatabaseMigrationTargetProbeUnavailable(error) || now() >= deadline) throw error
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(ROLLBACK_LOCK_RETRY_MS, Math.max(0, deadline - now()))),
        )
      }
    }
  }

  const coordinator: DatabaseMigrationCoordinatorPort = {
    async preflight(
      input: DatabaseMigrationPreflightInput,
    ): Promise<DatabaseMigrationPreflightView> {
      assertSqliteSource()
      const source = await inspectSqliteSource()
      const token = randomUUID().replaceAll('-', '')
      let runtime: ReturnType<typeof createPostgresqlDatabaseRuntime>
      try {
        runtime = createPostgresqlDatabaseRuntime({
          config: targetConfig(input.target),
          generationId: `dbg_preflight_${token}`,
          env: options.env,
        })
      } catch (error) {
        mapPostgresqlPreflightConfigurationError(error, input.target.urlEnv)
      }
      try {
        const target = await preflightPostgresqlTarget({
          runtime,
          operationId: `dbm_preflight_${token}`,
        })
        return Object.freeze({
          ...target,
          sourceDatabaseFingerprint: source.snapshot.databaseFingerprint,
          sourceBytes: source.snapshot.fileBytes,
          sourceRows: source.snapshot.totalRows,
          sourceText: source.text,
          tableCounts: Object.freeze({
            source: contract.tables.length,
            active: contract.activeTableCount,
            archiveOnly: contract.archiveOnlyTableCount,
          }),
        })
      } finally {
        await runtime.close()
      }
    },

    async start(input: StartDatabaseMigrationInput) {
      await settleEpochSwitchBeforePointerReplacement({
        appHome: dirname(options.generationPointerPath),
        env: options.env,
        schemaHistory: options.schemaHistory,
      })
      // RFC-715: one physical recovery operation at a time — a staged or interrupted restore refuses a new move
      // (it used to be applied over the move at the next boot, research M13).
      await assertNoConflictingPhysicalOperation({
        kind: 'provider-move',
        view: createFilePhysicalOperationsView({
          appHome: dirname(options.generationPointerPath),
          restores: true,
        }),
      })
      const generation = liveGeneration().payload
      // A successful cutover changes the live provider. Replay the operation
      // bound to that verified generation before requiring a SQLite source;
      // never re-open the retained source or start another migration here.
      if (
        generation.operationId !== null &&
        controlPlane
          .list()
          .some(
            (status) =>
              status.operationId === generation.operationId &&
              generation.generationId === `dbg_pg_${status.operationId.slice(4)}`,
          )
      ) {
        const operation = controlPlane.readManifest(generation.operationId).payload
        if (!sameTarget(operation.target, input.target)) {
          throw new DatabaseMigrationCoordinatorError(
            'database-migration-target-config-mismatch',
            'idempotent migration start reused an operation with a different target config',
          )
        }
        if (
          operation.failure === null &&
          operation.rolledBackAt === null &&
          operation.cancelledAt === null &&
          (operation.phase === 'accepting-writes' || operation.phase === 'finalized')
        ) {
          return withRecords(controlPlane.get(generation.operationId))
        }
      }
      const sourceGenerationId = assertSqliteSource(generation)
      const source = await inspectSqliteSource()
      assertTextsSettled(source.text, input.replaceNul === true, input.target)
      const status = controlPlane.start({
        idempotencyKey: input.idempotencyKey,
        sourceGenerationId,
        sourceSchemaDigest: contract.digest,
        sourceDatabaseFingerprint: source.snapshot.databaseFingerprint,
        target: input.target,
        tableCounts: {
          source: contract.tables.length,
          active: contract.activeTableCount,
          archiveOnly: contract.archiveOnlyTableCount,
        },
        ownerLeaseMs: 60_000,
        now: now(),
      })
      const manifest = controlPlane.readManifest(status.operationId)
      if (!sameTarget(manifest.payload.target, input.target)) {
        throw new DatabaseMigrationCoordinatorError(
          'database-migration-target-config-mismatch',
          'idempotent migration start reused an operation with a different target config',
        )
      }
      if (source.text.rowCount > 0 && !reached(status.phase, 'copying')) {
        artifacts.writeTextReplacements(status.operationId, {
          version: 1,
          operationId: status.operationId,
          rows: source.text.rows.map(({ table, key, columns }) => ({ table, key, columns })),
        })
      }
      if (
        status.failure === null &&
        status.rolledBackAt === null &&
        status.phase !== 'accepting-writes' &&
        status.phase !== 'finalized'
      ) {
        return await executeOperation(status.operationId)
      }
      return withRecords(status)
    },

    async resume(input: DatabaseMigrationOperationInput) {
      const version = await operationVersion(input.operationId)
      const readExplicitTarget = async () =>
        readDatabaseSchemaUpgradeGeneration({
          generationPointerPath: options.generationPointerPath,
          operationsRoot: options.operationsRoot,
          contract,
          history: await history(),
          explicitOperationId: input.operationId,
        })
      let generation: DatabaseGenerationBootstrapCandidate
      try {
        generation = readDatabaseGenerationForBootstrap({
          pointerPath: options.generationPointerPath,
          migrationsDir: options.operationsRoot,
          expectedSchemaDigest: contract.digest,
          supportedSchemaDigests: [version.contract.digest],
        })
      } catch (error) {
        if (
          !(error instanceof DatabaseGenerationError) ||
          error.code !== 'generation-manifest-digest-mismatch'
        )
          throw error
        generation = await readExplicitTarget()
      }
      const payload =
        generation.kind === 'current' ? generation.generation.payload : generation.payload
      const operation = controlPlane.readManifest(input.operationId).payload
      if (
        payload.generationId === `dbg_pg_${operation.operationId.slice(4)}` &&
        (operation.phase === 'finalized' ||
          (operation.phase === 'accepting-writes' && operation.failure === null))
      ) {
        throw new DatabaseMigrationCoordinatorError(
          'database-migration-source-not-sqlite',
          'one-click migration requires the live database generation to be SQLite',
        )
      }
      if (
        payload.generationId === `dbg_pg_${operation.operationId.slice(4)}` &&
        generation.kind !== 'operation-recovery'
      ) {
        await readExplicitTarget()
      }
      // RFC-746: a start keeps the rows to replace right after it has made the operation. Stopped between the two, the copy
      // would meet them halfway, and a target that is no longer empty takes no second start.
      if (
        !reached(operation.phase, 'copying') &&
        artifacts.readTextReplacements(input.operationId) === null
      ) {
        assertTextsSettled((await inspectSqliteSource()).text, false, operation.target)
      }
      return await executeOperation(input.operationId, { resumeFailed: true })
    },

    async cancel(input: DatabaseMigrationOperationInput) {
      const requested = controlPlane.requestCancel(input.operationId, now())
      if (activeRuns.has(input.operationId)) return withRecords(requested)
      const settled = controlPlane.settleCancelled(input.operationId, now())
      await options.activateSourceConfig()
      await options.admission.reopenSqlite({
        operationId: input.operationId,
        sourceGenerationId: settled.sourceGenerationId,
      })
      return withRecords(settled)
    },

    async rollback(input: DatabaseMigrationOperationInput) {
      return await afterRunSettles(input.operationId, (runner) =>
        runner.rollback(input.operationId),
      )
    },

    async finalize(input: DatabaseMigrationOperationInput) {
      // RFC-714 (design gate N1): finalize right after cutover meets the same run tail as a rollback.
      const status = await afterRunSettles(input.operationId, (runner) =>
        runner.finalize(input.operationId),
      )
      if (status.phase === 'finalized') options.onFinalized?.(input.operationId)
      return status
    },

    async get(input: DatabaseMigrationOperationInput) {
      return await projectStatus(controlPlane.get(input.operationId))
    },

    async list() {
      const projected = []
      for (const status of controlPlane.list()) projected.push(await projectStatus(status))
      return projected
    },

    async overview(): Promise<DatabaseRuntimeOverview> {
      const generation = liveGeneration().payload
      // One named question — "is the live generation a migration target?" — instead
      // of four independent provider-literal comparisons in this one function.
      const liveRole =
        generation.operationId !== null &&
        controlPlane
          .list()
          .some(
            (status) =>
              status.operationId === generation.operationId &&
              generation.generationId === `dbg_pg_${status.operationId.slice(4)}`,
          )
          ? 'target'
          : 'source'
      const postgresqlOperationId = liveRole === 'target' ? generation.operationId : null
      let sourceGenerationId = generation.generationId
      if (liveRole === 'target') {
        if (postgresqlOperationId === null) {
          throw new DatabaseMigrationCoordinatorError(
            'database-migration-target-config-mismatch',
            'PostgreSQL live generation is missing its migration operation',
          )
        }
        sourceGenerationId =
          controlPlane.readManifest(postgresqlOperationId).payload.source.generationId
      }
      const source = inspectRetainedSqlite(sourceGenerationId)

      let databaseFingerprint = liveRole === 'source' ? (source?.databaseFingerprint ?? null) : null
      let serverVersion: string | null = null
      let target: DatabaseMigrationTargetView | null = null
      if (liveRole === 'target' && postgresqlOperationId !== null) {
        const manifest = controlPlane.readManifest(postgresqlOperationId)
        target = targetConfig(manifest.payload.target)
        const runtime = createPostgresqlDatabaseRuntime({
          config: targetConfig(target),
          generationId: generation.generationId,
          env: options.env,
        })
        try {
          const health = await runtime.health()
          databaseFingerprint = health.databaseFingerprint
          serverVersion = health.serverVersion
        } finally {
          await runtime.close()
        }
      }
      return Object.freeze({
        provider: generation.provider,
        generationId: generation.generationId,
        schemaDigest: generation.schemaDigest,
        databaseFingerprint,
        serverVersion,
        operationId: generation.operationId,
        target,
        source,
        tableCounts: Object.freeze({
          source: contract.tables.length,
          active: contract.activeTableCount,
          archiveOnly: contract.archiveOnlyTableCount,
        }),
      })
    },

    async readArtifact(input) {
      return (await readOperationArtifact(input.operationId)).readArtifact(input)
    },

    async inspectLegacyTable(input) {
      return (await readOperationArtifact(input.operationId)).inspectLegacyTable(input)
    },

    async readLegacyChunk(input) {
      return (await readOperationArtifact(input.operationId)).readLegacyChunk(input)
    },

    async resumeInterrupted(target: DatabaseMigrationTargetView) {
      const candidate = controlPlane
        .list()
        .filter((status) => status.phase !== 'finalized' && status.rolledBackAt === null)
        .filter(
          (status) =>
            options.interruptedOperationId === undefined ||
            status.operationId === options.interruptedOperationId,
        )
        .sort((left, right) => right.updatedAt - left.updatedAt)[0]
      if (candidate === undefined) return null
      if (!sameTarget(candidate.target, target)) {
        throw new DatabaseMigrationCoordinatorError(
          'database-migration-target-config-mismatch',
          'interrupted migration target differs from the requested boot target',
        )
      }
      const manifest = controlPlane.readManifest(candidate.operationId)
      if (
        manifest.payload.failure !== null ||
        manifest.payload.cancelledAt !== null ||
        manifest.payload.cancellationRequestedAt !== null
      ) {
        throw new DatabaseMigrationCoordinatorError(
          'database-migration-resume-required',
          `database migration ${candidate.operationId} is failed or cancelled; explicitly resume it before starting on its target`,
        )
      }
      return await runOperation(candidate.operationId)
    },
  }
  return Object.freeze(coordinator)
}
