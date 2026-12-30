// RFC-349 — the single durable one-click migration application used by CLI,
// Settings and recovery. Transport adapters start/query this runner; they do
// not assemble phases, provider operations or cutover rules themselves.

import type {
  DatabaseMigrationControlPlane,
  DatabaseMigrationStatusView,
} from './databaseMigrationControlPlane'
import {
  databaseMigrationRefusedRowSchema,
  type DatabaseMigrationRefusedRow,
} from '@agent-workflow/shared'
import type { DatabaseGenerationPointer } from './ports/databaseGenerationPointer'
import type { DatabaseMigrationArtifactStorePort } from './ports/databaseMigrationArtifactStore'
import type { SourceTextRules } from '../domain/sourceTexts'
import type {
  DatabaseMigrationFailure,
  DatabaseMigrationFailureInFlight,
  DatabaseMigrationManifest,
  DatabaseMigrationPhase,
  DatabaseMigrationProgress,
} from '../domain/databaseMigration'
import {
  createLegacyArchiveManifest,
  createLogicalArtifactManifest,
  createLogicalTableChunk,
  createLogicalTableChunkSummary,
  type LogicalDatabaseArtifactManifest,
  type LogicalTableArtifactEntry,
} from '@/platform/persistence/logicalDatabaseArtifact'

import type { PostgresqlLogicalTarget } from '@/platform/persistence/postgresqlLogicalTarget'
import { preflightPostgresqlTarget } from '@/platform/persistence/postgresqlPreflight'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import { type LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type {
  SqliteLogicalSource,
  SqliteLogicalSourceSnapshot,
} from '@/platform/persistence/sqliteLogicalSource'
import type { LogicalTargetTableVerification } from '@/platform/persistence/logicalDatabaseRestore'
import { storableRow, storedTexts } from '@/platform/persistence/unstorableText'

export interface DatabaseMigrationAdmissionPort {
  freezeAndDrain(input: {
    readonly operationId: string
    readonly sourceGenerationId: string
    readonly timeoutMs: number
  }): Promise<void>
  reopenSqlite(input: {
    readonly operationId: string
    readonly sourceGenerationId: string
  }): Promise<void>
  activatePostgresql(input: {
    readonly operationId: string
    readonly generationId: string
  }): Promise<void>
  openPostgresqlAdmission(input: {
    readonly operationId: string
    readonly generationId: string
  }): Promise<void>
  /**
   * RFC-714: whether an instant rollback can serve the source in-process — the frozen source composition is held (the
   * standby kept after cutover, or the still-current source of a cutover that never admitted the target). Read before
   * the rollback freezes or retires anything. Absent: an offline admission (the CLI holds the daemon lock) — the next
   * start opens the restored pointer, so it is always available.
   */
  rollbackSourceAvailable?(input: {
    readonly operationId: string
    readonly sourceGenerationId: string
  }): Promise<boolean>
}

export interface DatabaseMigrationSafetyBackupPort {
  create(input: {
    readonly operationId: string
    readonly sourcePath: string
    readonly operationRoot: string
  }): Promise<{ readonly path: string; readonly digest: string }>
}

export interface DatabaseMigrationRunProgress {
  readonly operationId: string
  readonly phase: DatabaseMigrationPhase
  readonly progress: DatabaseMigrationProgress
}

export interface DatabaseMigrationRunner {
  run(
    operationId: string,
    options?: { readonly resumeFailed?: boolean },
  ): Promise<DatabaseMigrationStatusView>
  status(operationId: string): Promise<DatabaseMigrationStatusView>
  rollback(operationId: string): Promise<DatabaseMigrationStatusView>
  finalize(operationId: string): Promise<DatabaseMigrationStatusView>
}

export class DatabaseMigrationRunnerError extends Error {
  constructor(
    public readonly code:
      | 'database-migration-source-mismatch'
      | 'database-migration-manifest-corrupt'
      | 'database-migration-resume-required'
      | 'database-migration-rollback-not-eligible'
      | 'database-migration-rollback-restart-required'
      | 'database-migration-finalize-not-ready',
    message: string,
    /** RFC-714: why a rollback is refused (`rollback-not-eligible`: the eligibility reason). */
    public readonly details?: Readonly<{ reason: string }>,
  ) {
    super(message)
    this.name = 'DatabaseMigrationRunnerError'
  }
}

function rollbackNotEligible(reason: string): DatabaseMigrationRunnerError {
  return new DatabaseMigrationRunnerError(
    'database-migration-rollback-not-eligible',
    `instant rollback is not eligible: ${reason}`,
    Object.freeze({ reason }),
  )
}

const BEFORE_SWITCH = new Set<DatabaseMigrationPhase>([
  'planned',
  'preflighted',
  'source-frozen',
  'backed-up',
  'target-prepared',
  'copying',
  'verifying',
  'cutover-prepared',
])

function phaseKey(operationId: string, phase: DatabaseMigrationPhase): string {
  return `${operationId}:${phase}:v1`
}

function owner(manifest: DatabaseMigrationManifest): {
  readonly ownerId: string
  readonly ownerFence: number
} {
  return { ownerId: manifest.payload.owner.id, ownerFence: manifest.payload.owner.fence }
}

function targetGenerationId(operationId: string): string {
  return `dbg_pg_${operationId.slice(4)}`
}

function phaseCommittedAt(
  manifest: DatabaseMigrationManifest,
  phase: DatabaseMigrationPhase,
): number {
  const checkpoint = manifest.payload.checkpoints.find((candidate) => candidate.phase === phase)
  if (checkpoint === undefined) {
    throw new DatabaseMigrationRunnerError(
      'database-migration-manifest-corrupt',
      `database migration manifest is missing the ${phase} checkpoint`,
    )
  }
  return checkpoint.committedAt
}

export function classifyDatabaseMigrationFailure(
  error: unknown,
  phase?: DatabaseMigrationPhase,
): Pick<DatabaseMigrationFailure, 'category' | 'detailCode' | 'retryable'> {
  const codes: string[] = []
  const messages: string[] = []
  let current: unknown = error
  const seen = new Set<object>()
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    if ('sqlState' in current) {
      const candidate = current.sqlState
      if (typeof candidate === 'string' || typeof candidate === 'number') {
        codes.push(String(candidate))
      }
    }
    if ('errno' in current) {
      const candidate = current.errno
      if (typeof candidate === 'string' || typeof candidate === 'number') {
        codes.push(String(candidate))
      }
    }
    if ('code' in current) {
      const candidate = current.code
      if (typeof candidate === 'string' || typeof candidate === 'number') {
        codes.push(String(candidate))
      }
    }
    if ('message' in current && typeof current.message === 'string') {
      messages.push(current.message)
    }
    current = 'cause' in current ? current.cause : undefined
  }
  const code = codes[0] ?? (error instanceof Error ? error.name : 'unknown')
  const detailCode =
    code
      .toLowerCase()
      .replaceAll(/[^a-z0-9._-]+/g, '-')
      .replaceAll(/^-+|-+$/g, '')
      .slice(0, 128) || 'internal'
  const normalized = codes.length > 0 ? codes.join(' ').toLowerCase() : code.toLowerCase()
  const normalizedMessages = messages.join(' ').toLowerCase()
  if (normalized.includes('drain') && normalized.includes('timeout')) {
    return { category: 'drain-timeout', detailCode, retryable: true }
  }
  // RFC-713: the freeze's pause outlived its budget, or the source is still recovering from one that did. Same
  // retryable category as a drain timeout (the manifest's category set is closed: an older binary must parse it).
  if (
    (normalized.includes('pause') && normalized.includes('timeout')) ||
    normalized.includes('database-admission-recovering')
  ) {
    return { category: 'drain-timeout', detailCode, retryable: true }
  }
  if (normalized.includes('backup') || normalized.includes('vacuum')) {
    return { category: 'backup-failed', detailCode, retryable: true }
  }
  if (normalized.includes('permission')) {
    return { category: 'target-permission', detailCode, retryable: false }
  }
  if (normalized.includes('codec')) {
    return { category: 'source-codec', detailCode, retryable: false }
  }
  if (
    normalized.includes('source-integrity') ||
    normalized.includes('source-schema') ||
    normalized.includes('source-mutated') ||
    normalized.includes('source-mismatch')
  ) {
    return { category: 'source-integrity', detailCode, retryable: false }
  }
  if (normalized.includes('verification') || normalized.includes('chunk-mismatch')) {
    return { category: 'verification-mismatch', detailCode, retryable: false }
  }
  if (
    normalized.includes('owner') ||
    normalized.includes('lock-held') ||
    normalized.includes('operation-locked')
  ) {
    return { category: 'owner-conflict', detailCode, retryable: true }
  }
  if (normalized.includes('manifest') || normalized.includes('artifact-corrupt')) {
    return { category: 'manifest-corrupt', detailCode, retryable: false }
  }
  const connectivityFailure =
    normalized.includes('unreachable') ||
    normalized.includes('readiness') ||
    normalized.includes('connection') ||
    normalized.includes('socket') ||
    normalized.includes('timeout') ||
    normalized.includes('econnrefused') ||
    normalized.includes('econnreset') ||
    normalized.includes('etimedout') ||
    normalized.includes('ehostunreach') ||
    normalized.includes('enetunreach') ||
    normalized.includes('epipe') ||
    (normalized.includes('err_postgres_server_error') &&
      (normalizedMessages.includes('terminating connection') ||
        normalizedMessages.includes('terminated connection') ||
        normalizedMessages.includes('administrator command'))) ||
    // A session the server tore down does not always reach us as a coded
    // PostgresError. `idle_in_transaction_session_timeout` kills the backend
    // outright, and Bun.SQL then surfaces the next use of the dead handle as a
    // bare `Error: connection must be a PostgresSQLConnection` — no `code`, no
    // `sqlState`, nothing for the code-based rules above to match. Read those off
    // the message chain, or an ordinary target outage is recorded as a permanent,
    // unresumable failure (2026-09-04 production forensics).
    normalizedMessages.includes('connection must be a postgressqlconnection') ||
    normalizedMessages.includes('connection closed') ||
    normalizedMessages.includes('connection terminated') ||
    normalizedMessages.includes('idle-in-transaction') ||
    codes.some((candidate) => /^08[0-9a-z]{3}$/i.test(candidate)) ||
    // 55P03 lock_not_available：迁移会话保留了 `lock_timeout`（别人挡住独占目标是真故障、值得快失败），
    // 但快失败不等于永久失败——对方放手后续跑即可，与 57014 / 40P01 同类。
    codes.some((candidate) =>
      ['40001', '40P01', '55P03', '57014', '57P01', '57P02', '57P03'].includes(
        candidate.toUpperCase(),
      ),
    )

  if (phase === 'copying') {
    return connectivityFailure
      ? { category: 'copy-transient', detailCode, retryable: true }
      : { category: 'copy-permanent', detailCode, retryable: false }
  }
  if (
    (phase === 'switched' || phase === 'health-checked') &&
    (normalized.includes('health') || normalized.includes('readiness'))
  ) {
    return { category: 'health-failed', detailCode, retryable: true }
  }
  if (
    phase === 'cutover-prepared' ||
    phase === 'switched' ||
    phase === 'health-checked' ||
    phase === 'accepting-writes'
  ) {
    return { category: 'cutover-failed', detailCode, retryable: false }
  }
  if (connectivityFailure) {
    return { category: 'target-unreachable', detailCode, retryable: true }
  }
  if (normalized.includes('target') || normalized.includes('postgresql')) {
    return { category: 'target-schema', detailCode, retryable: false }
  }
  return { category: 'internal', detailCode, retryable: false }
}

const KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/

/**
 * RFC-713: what the freeze reported as still in flight when it timed out — the admission's drain or pause timeout
 * carries it as `details` (business requests, application work by kind, the handle step the pause waited on). Read by
 * shape: the admission lives in infrastructure.
 */
export function failureInFlightFromError(error: unknown): DatabaseMigrationFailureInFlight | null {
  if (typeof error !== 'object' || error === null || !('details' in error)) return null
  const details = error.details
  if (typeof details !== 'object' || details === null) return null
  const record = details as Record<string, unknown>
  const businessRequests = record.activeBusinessRequests
  const work = record.applicationWork
  const writers = record.pendingBackgroundWriters
  if (typeof businessRequests !== 'number' || !Number.isSafeInteger(businessRequests)) return null
  if (typeof work !== 'object' || work === null) return null
  const applicationWork: Record<string, number> = {}
  for (const [kind, count] of Object.entries(work as Record<string, unknown>)) {
    if (KIND.test(kind) && typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
      applicationWork[kind] = count
  }
  const backgroundWriters = Array.isArray(writers)
    ? writers.filter((id): id is string => typeof id === 'string' && KIND.test(id)).slice(0, 64)
    : []
  return { businessRequests: Math.max(0, businessRequests), applicationWork, backgroundWriters }
}

/** RFC-746: the row the target names when PostgreSQL refuses its text. Read by shape too: the target is an adapter. */
function refusedRowFromError(error: unknown): DatabaseMigrationRefusedRow | undefined {
  if (typeof error !== 'object' || error === null || !('details' in error)) return undefined
  return databaseMigrationRefusedRowSchema.safeParse(error.details).data
}

export function createDatabaseMigrationRunner(deps: {
  readonly controlPlane: DatabaseMigrationControlPlane
  readonly source: SqliteLogicalSource
  readonly sourceSnapshot: SqliteLogicalSourceSnapshot
  readonly target: PostgresqlLogicalTarget
  readonly targetRuntime: PostgresqlDatabaseRuntime
  readonly contract: LogicalSchemaContract
  /** RFC-746: what may be replaced in a text PostgreSQL cannot store, and what follows it in the row. */
  readonly sourceTexts: SourceTextRules
  /** RFC-549: the binary's schema history (the switched pointer records its head). */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly admission: DatabaseMigrationAdmissionPort
  readonly safetyBackup: DatabaseMigrationSafetyBackupPort
  readonly artifacts: DatabaseMigrationArtifactStorePort
  /** What the next start opens: kept before the switch, written with it, put back by a rollback. */
  readonly generationPointer: DatabaseGenerationPointer
  readonly chunkRows?: number
  readonly drainTimeoutMs?: number
  readonly ownerLeaseMs?: number
  readonly now?: () => number
  readonly onProgress?: (event: DatabaseMigrationRunProgress) => void
  readonly preflightTarget?: (
    operationId: string,
  ) => Promise<{ readonly databaseFingerprint: string }>
}): DatabaseMigrationRunner {
  const now = deps.now ?? Date.now
  const chunkRows = deps.chunkRows ?? 250
  const ownerLeaseMs = deps.ownerLeaseMs ?? 60_000
  // The operation is planned while SQLite is still live. The authoritative
  // snapshot is therefore refreshed after admission freezes and drains every
  // writer, then retained for the rest of this runner instance.
  let sourceSnapshot = deps.sourceSnapshot
  const targetVerification = (): readonly LogicalTargetTableVerification[] =>
    deps.contract.tables.map((table) => {
      const rowCount = sourceSnapshot.tableRows[table.id]
      if (rowCount === undefined) {
        throw new DatabaseMigrationRunnerError(
          'database-migration-source-mismatch',
          `SQLite source row census is missing ${table.id}`,
        )
      }
      return Object.freeze({
        table: table.id,
        disposition: table.disposition,
        rowCount,
        chunkCount: rowCount === 0 ? 0 : Math.ceil(rowCount / chunkRows),
      })
    })

  const advance = (
    operationId: string,
    nextPhase: DatabaseMigrationPhase,
    extras: Readonly<Record<string, unknown>> = {},
  ): DatabaseMigrationStatusView => {
    const manifest = deps.controlPlane.readManifest(operationId)
    return deps.controlPlane.advance(operationId, {
      expectedPhase: manifest.payload.phase,
      nextPhase,
      ...owner(manifest),
      idempotencyKey: phaseKey(operationId, nextPhase),
      now: now(),
      ...extras,
    })
  }

  /**
   * RFC-713: the freeze's in-flight detail, beside the manifest (never in it — an older binary's strict parse). Best
   * effort: the recorded failure is authoritative, the detail only explains it. RFC-746: the same for the row whose text
   * PostgreSQL refused.
   */
  const recordFailureDetail = (
    operationId: string,
    failedAt: number,
    detailCode: string,
    error: unknown,
  ): void => {
    const inFlight = failureInFlightFromError(error) ?? undefined
    const sourceText = refusedRowFromError(error)
    if (inFlight === undefined && sourceText === undefined) return
    try {
      deps.artifacts.writeFailureDetail(operationId, {
        version: 1,
        operationId,
        failedAt,
        detailCode,
        inFlight,
        sourceText,
      })
    } catch {
      // The failure itself is recorded; a missing detail only leaves the Settings page with the code.
    }
  }

  const refreshPointer = (operationId: string): void => {
    const manifest = deps.controlPlane.readManifest(operationId)
    const switched = manifest.payload.checkpoints.find(
      (checkpoint) => checkpoint.phase === 'switched',
    )
    const head = deps.schemaHistory.head()
    deps.generationPointer.write({
      version: 2,
      schemaEpoch: 2,
      role: 'installed',
      previous: null,
      database: {
        kind: 'postgresql-target',
        profileRef: `env:${manifest.payload.target.urlEnv}`,
      },
      contractDigest: head.contract.contract.digest,
      planDigest: head.postgresql.digest,
      generationId: targetGenerationId(operationId),
      provider: 'postgresql',
      operationId,
      manifestDigest: deps.artifacts.manifestFileDigest(operationId),
      activatedAt: switched?.committedAt ?? now(),
    })
  }

  const restoreSqliteAfterTargetRetired = async (
    operationId: string,
    generationId: string,
  ): Promise<DatabaseMigrationStatusView> => {
    const manifest = deps.controlPlane.readManifest(operationId)
    // Receipt bodies are immutable write-once artifacts. Derive their time
    // from a durable phase checkpoint so a crash after the file write but
    // before the manifest CAS can replay byte-for-byte.
    const rolledBackAt = phaseCommittedAt(manifest, manifest.payload.phase)
    const receiptDigest = deps.artifacts.writeRollbackReceipt(operationId, {
      version: 1,
      operationId,
      sourceGenerationId: manifest.payload.source.generationId,
      retiredTargetGenerationId: generationId,
      schemaDigest: deps.contract.digest,
      verificationDigest: manifest.payload.verificationDigest,
      firstLiveWriteAt: null,
      rolledBackAt,
    })
    deps.generationPointer.restoreRetained(operationId)
    const status = deps.controlPlane.markRolledBack(operationId, receiptDigest, rolledBackAt)
    await deps.admission.reopenSqlite({
      operationId,
      sourceGenerationId: manifest.payload.source.generationId,
    })
    return status
  }

  const recordTargetLiveWrite = async (
    operationId: string,
    generationId: string,
  ): Promise<DatabaseMigrationStatusView> => {
    const firstLiveWriteAt = await deps.target.firstLiveWriteAt(generationId)
    if (firstLiveWriteAt !== null) {
      const manifest = deps.controlPlane.readManifest(operationId)
      if (manifest.payload.firstLiveWriteAt === null) {
        deps.controlPlane.markFirstLiveWrite(operationId, firstLiveWriteAt)
      }
      refreshPointer(operationId)
    }
    return deps.controlPlane.get(operationId)
  }

  const copy = async (
    operationId: string,
  ): Promise<{
    readonly manifest: LogicalDatabaseArtifactManifest
    readonly archiveDigest: string
  } | null> => {
    const copyingManifest = deps.controlPlane.readManifest(operationId)
    const artifactCreatedAt = phaseCommittedAt(copyingManifest, 'copying')
    const chosen = deps.artifacts.readTextReplacements(operationId)
    const replacedTables = new Set(chosen?.rows.map((row) => row.table))
    const entries: LogicalTableArtifactEntry[] = []
    let rowsCopied = 0
    let bytesCopied = 0
    let tablesCompleted = 0

    for (const table of deps.contract.tables) {
      if (deps.controlPlane.readManifest(operationId).payload.cancellationRequestedAt !== null) {
        return null
      }
      await deps.source.assertUnchanged(sourceSnapshot)
      // RFC-349 —— 逐块折叠，绝不把整张表攒在内存里。原来这里把每个 chunk 都 push 进数组
      // 再一次性汇总（汇总时还要 `flatMap` 出所有行），
      // `node_run_events` 在 full 种子下是 1000 万行，托管取证跑的 daemon 因此在拷贝
      // 阶段被运行环境按内存杀掉（exit 143）。entry 的每个字段都是可折叠的累计量。
      const summary = createLogicalTableChunkSummary(table)
      const replaced = replacedTables.has(table.id) ? storedTexts(table) : []
      const recomputed = deps.sourceTexts.get(table.id) ?? null
      let afterKey = null
      let chunkIndex = 0
      while (true) {
        const read = await deps.source.readChunk(table, afterKey, chunkRows)
        if (read.length === 0) break
        const rows = read.map((row) => storableRow(table, replaced, row, recomputed))
        const chunk = createLogicalTableChunk({
          operationId,
          contract: deps.contract,
          table,
          chunkIndex,
          rows,
        })
        const persisted = deps.artifacts.writeTableChunk(operationId, chunk)
        if (table.disposition !== 'ARCHIVE_THEN_OMIT') {
          await deps.target.copyChunk(table, persisted.chunk, now())
        }
        if (deps.controlPlane.readManifest(operationId).payload.cancellationRequestedAt !== null) {
          return null
        }
        summary.add(persisted.chunk)
        // The key the source has, not the one that was stored: with a replaced character in it the next read would skip rows.
        afterKey = read.at(-1)!.key
        chunkIndex += 1
        rowsCopied += rows.length
        bytesCopied += persisted.bytes
        deps.onProgress?.({
          operationId,
          phase: 'copying',
          progress: {
            table: table.id,
            chunk: chunkIndex,
            tablesCompleted,
            tablesTotal: deps.contract.tables.length,
            rowsCopied,
            bytesCopied,
            lastMigrationKey: afterKey.map((value) => JSON.stringify(value)),
          },
        })
        if (rows.length < chunkRows) break
      }
      const entry = summary.finish()
      const expectedRows = sourceSnapshot.tableRows[table.id]
      if (entry.rowCount !== expectedRows) {
        throw new DatabaseMigrationRunnerError(
          'database-migration-source-mismatch',
          `SQLite source row count changed for ${table.id}`,
        )
      }
      entries.push(entry)
      tablesCompleted += 1
      const current = deps.controlPlane.readManifest(operationId)
      deps.controlPlane.checkpoint(operationId, {
        expectedPhase: 'copying',
        ...owner(current),
        idempotencyKey: `${operationId}:copy:${table.id}`,
        now: now(),
        ownerLeaseExpiresAt: now() + ownerLeaseMs,
        progress: {
          table: table.id,
          chunk: chunkIndex,
          tablesCompleted,
          tablesTotal: deps.contract.tables.length,
          rowsCopied,
          bytesCopied,
          lastMigrationKey: afterKey?.map((value) => JSON.stringify(value)) ?? [],
        },
      })
    }
    await deps.source.assertUnchanged(sourceSnapshot)
    const artifactManifest = createLogicalArtifactManifest({
      operationId,
      sourceProvider: 'sqlite',
      sourceGenerationId: deps.controlPlane.readManifest(operationId).payload.source.generationId,
      contract: deps.contract,
      createdAt: artifactCreatedAt,
      tables: entries,
    })
    deps.artifacts.writeLogicalManifest(operationId, artifactManifest)
    const archiveEntries = entries.filter((entry) => entry.disposition === 'ARCHIVE_THEN_OMIT')
    const archiveDigest = deps.artifacts.writeLegacyArchiveManifest(
      operationId,
      createLegacyArchiveManifest({
        operationId,
        schemaDigest: deps.contract.digest,
        tables: archiveEntries,
      }),
    )
    return { manifest: artifactManifest, archiveDigest }
  }

  const runner: DatabaseMigrationRunner = {
    async run(operationId, options) {
      let manifest = deps.controlPlane.readManifest(operationId)
      if (
        manifest.payload.phase !== 'planned' &&
        manifest.payload.phase !== 'preflighted' &&
        manifest.payload.source.databaseFingerprint !== sourceSnapshot.databaseFingerprint
      ) {
        throw new DatabaseMigrationRunnerError(
          'database-migration-source-mismatch',
          'migration operation source fingerprint differs from the frozen SQLite source',
        )
      }
      if (manifest.payload.rolledBackAt !== null) {
        await deps.admission.reopenSqlite({
          operationId,
          sourceGenerationId: manifest.payload.source.generationId,
        })
        return deps.controlPlane.get(operationId)
      }
      if (manifest.payload.failure !== null) {
        if (options?.resumeFailed !== true) {
          throw new DatabaseMigrationRunnerError(
            'database-migration-resume-required',
            'database migration is failed or cancelled and requires an explicit resume',
          )
        }
        deps.controlPlane.resume(operationId, {
          requesterOwnerId: manifest.payload.owner.id,
          ownerLeaseMs,
          now: now(),
        })
      }

      try {
        while (true) {
          manifest = deps.controlPlane.readManifest(operationId)
          if (manifest.payload.cancellationRequestedAt !== null) {
            const status = deps.controlPlane.settleCancelled(operationId, now())
            if (BEFORE_SWITCH.has(manifest.payload.phase)) {
              await deps.admission.reopenSqlite({
                operationId,
                sourceGenerationId: manifest.payload.source.generationId,
              })
            }
            return status
          }

          switch (manifest.payload.phase) {
            case 'planned': {
              const health = await (deps.preflightTarget === undefined
                ? preflightPostgresqlTarget({ runtime: deps.targetRuntime, operationId })
                : deps.preflightTarget(operationId))
              advance(operationId, 'preflighted', {
                targetDatabaseFingerprint: health.databaseFingerprint,
              })
              break
            }
            case 'preflighted':
              await deps.admission.freezeAndDrain({
                operationId,
                sourceGenerationId: manifest.payload.source.generationId,
                timeoutMs: deps.drainTimeoutMs ?? 30_000,
              })
              sourceSnapshot = await deps.source.preflight()
              await deps.source.assertUnchanged(sourceSnapshot)
              advance(operationId, 'source-frozen', {
                sourceDatabaseFingerprint: sourceSnapshot.databaseFingerprint,
              })
              break
            case 'source-frozen': {
              const backup = await deps.safetyBackup.create({
                operationId,
                sourcePath: deps.source.path,
                operationRoot: deps.artifacts.operationRoot(operationId),
              })
              advance(operationId, 'backed-up', { sourceBackupDigest: backup.digest })
              break
            }
            case 'backed-up':
              await deps.target.prepare(now())
              advance(operationId, 'target-prepared')
              break
            case 'target-prepared':
              advance(operationId, 'copying')
              break
            case 'copying': {
              const copied = await copy(operationId)
              if (copied === null) continue
              advance(operationId, 'verifying', {
                logicalBackupDigest: copied.manifest.digest,
                legacyArchiveDigest: copied.archiveDigest,
              })
              break
            }
            case 'verifying': {
              await deps.source.assertUnchanged(sourceSnapshot)
              if (!deps.source.readMetadata || !deps.target.restoreMetadata)
                throw new Error('epoch2-metadata-transfer-required')
              await deps.target.restoreMetadata(await deps.source.readMetadata())
              await deps.target.finalizeSchema(now(), targetVerification())
              const generationId = targetGenerationId(operationId)
              await deps.target.prepareGeneration({
                generationId,
                sourceGenerationId: manifest.payload.source.generationId,
              })
              const verificationDigest = deps.artifacts.writeVerificationReceipt(operationId, {
                version: 1,
                operationId,
                sourceGenerationId: manifest.payload.source.generationId,
                sourceFingerprint: sourceSnapshot.databaseFingerprint,
                targetFingerprint: manifest.payload.target.databaseFingerprint,
                schemaDigest: deps.contract.digest,
                logicalBackupDigest: manifest.payload.logicalBackupDigest,
                legacyArchiveDigest: manifest.payload.legacyArchiveDigest,
                activeTableCount: deps.contract.activeTableCount,
                archiveOnlyTableCount: deps.contract.archiveOnlyTableCount,
                verifiedAt: phaseCommittedAt(manifest, 'verifying'),
              })
              advance(operationId, 'cutover-prepared', { verificationDigest })
              break
            }
            case 'cutover-prepared':
              advance(operationId, 'switched')
              break
            case 'switched': {
              const generationId = targetGenerationId(operationId)
              deps.generationPointer.retain(operationId)
              await deps.target.activateGeneration(generationId, now())
              refreshPointer(operationId)
              // The logical target owns the operation-scoped advisory-lock
              // session through cutover. Probe the active generation and one
              // representative read on that same session so poolMax=1 cannot
              // deadlock waiting for a second connection.
              await deps.target.assertReady(generationId)
              advance(operationId, 'health-checked')
              refreshPointer(operationId)
              break
            }
            case 'health-checked': {
              const generationId = targetGenerationId(operationId)
              await deps.admission.activatePostgresql({ operationId, generationId })
              advance(operationId, 'accepting-writes')
              refreshPointer(operationId)
              await deps.admission.openPostgresqlAdmission({ operationId, generationId })
              return deps.controlPlane.get(operationId)
            }
            case 'accepting-writes':
            case 'finalized':
              return deps.controlPlane.get(operationId)
          }
        }
      } catch (error) {
        const current = deps.controlPlane.readManifest(operationId)
        if (current.payload.failure === null) {
          const failure = classifyDatabaseMigrationFailure(error, current.payload.phase)
          const failedAt = now()
          deps.controlPlane.fail(operationId, {
            ...owner(current),
            ...failure,
            retryCount: 0,
            nextRetryAt: failure.retryable ? failedAt + 1_000 : null,
            now: failedAt,
          })
          recordFailureDetail(operationId, failedAt, failure.detailCode, error)
        }
        if (
          current.payload.phase === 'switched' ||
          current.payload.phase === 'health-checked' ||
          current.payload.phase === 'accepting-writes'
        ) {
          try {
            const generationId = targetGenerationId(operationId)
            if (await deps.target.retireGenerationIfUnwritten(generationId)) {
              await restoreSqliteAfterTargetRetired(operationId, generationId)
            } else {
              await recordTargetLiveWrite(operationId, generationId)
            }
          } catch {
            // The original migration failure remains authoritative. A later
            // recovery pass resumes the idempotent target/pointer rollback.
          }
        } else if (BEFORE_SWITCH.has(current.payload.phase)) {
          try {
            await deps.admission.reopenSqlite({
              operationId,
              sourceGenerationId: current.payload.source.generationId,
            })
          } catch {
            // The migration failure remains authoritative; admission stays closed.
          }
        }
        throw error
      }
    },

    async status(operationId) {
      let manifest = deps.controlPlane.readManifest(operationId)
      if (manifest.payload.rolledBackAt !== null) {
        return deps.controlPlane.get(operationId)
      }
      if (
        (manifest.payload.phase === 'switched' ||
          manifest.payload.phase === 'health-checked' ||
          manifest.payload.phase === 'accepting-writes') &&
        manifest.payload.firstLiveWriteAt === null
      ) {
        const firstLiveWriteAt = await deps.target.firstLiveWriteAt(targetGenerationId(operationId))
        if (firstLiveWriteAt !== null) {
          deps.controlPlane.markFirstLiveWrite(operationId, firstLiveWriteAt)
          refreshPointer(operationId)
          manifest = deps.controlPlane.readManifest(operationId)
        }
      }
      return deps.controlPlane.get(manifest.payload.operationId)
    },

    async rollback(operationId) {
      let status = await runner.status(operationId)
      if (status.rolledBackAt !== null) {
        await deps.admission.reopenSqlite({
          operationId,
          sourceGenerationId: status.sourceGenerationId,
        })
        return status
      }
      // RFC-714: every refusal is decided before the first irreversible step (freeze, retire, pointer) — an ineligible
      // operation, or a source composition this process no longer holds (a restart since the cutover: roll back offline).
      if (!status.rollback.eligible) throw rollbackNotEligible(status.rollback.reason)
      if (
        deps.admission.rollbackSourceAvailable !== undefined &&
        !(await deps.admission.rollbackSourceAvailable({
          operationId,
          sourceGenerationId: status.sourceGenerationId,
        }))
      ) {
        throw new DatabaseMigrationRunnerError(
          'database-migration-rollback-restart-required',
          'the source composition is no longer held by this daemon (it restarted since the cutover); stop the daemon and roll back offline with `agent-workflow db migration rollback <operation>`',
        )
      }

      const generationId = targetGenerationId(operationId)
      await deps.admission.freezeAndDrain({
        operationId,
        sourceGenerationId: status.sourceGenerationId,
        timeoutMs: deps.drainTimeoutMs ?? 30_000,
      })
      let targetRetired = false
      try {
        targetRetired = await deps.target.retireGenerationIfUnwritten(generationId)
        if (!targetRetired) {
          status = await recordTargetLiveWrite(operationId, generationId)
          throw rollbackNotEligible(status.rollback.reason)
        }
        return await restoreSqliteAfterTargetRetired(operationId, generationId)
      } catch (error) {
        if (!targetRetired) {
          try {
            await deps.admission.openPostgresqlAdmission({ operationId, generationId })
          } catch {
            // The rollback error remains authoritative; admission fails closed.
          }
        }
        throw error
      }
    },

    async finalize(operationId) {
      await runner.status(operationId)
      const manifest = deps.controlPlane.readManifest(operationId)
      if (manifest.payload.rolledBackAt !== null) {
        throw new DatabaseMigrationRunnerError(
          'database-migration-finalize-not-ready',
          'a rolled-back database migration cannot be finalized',
        )
      }
      if (manifest.payload.phase !== 'accepting-writes') {
        if (manifest.payload.phase === 'finalized') {
          const finalizedAt = phaseCommittedAt(manifest, 'accepting-writes')
          await deps.target.markFinalized(finalizedAt)
          refreshPointer(operationId)
          return deps.controlPlane.get(operationId)
        }
        throw new DatabaseMigrationRunnerError(
          'database-migration-finalize-not-ready',
          'database migration can only finalize after PostgreSQL is accepting writes',
        )
      }
      const finalizedAt = phaseCommittedAt(manifest, 'accepting-writes')
      const receiptDigest = deps.artifacts.writeFinalReceipt(operationId, {
        version: 1,
        operationId,
        sourceGenerationId: manifest.payload.source.generationId,
        targetGenerationId: targetGenerationId(operationId),
        schemaDigest: manifest.payload.source.schemaDigest,
        logicalBackupDigest: manifest.payload.logicalBackupDigest,
        legacyArchiveDigest: manifest.payload.legacyArchiveDigest,
        verificationDigest: manifest.payload.verificationDigest,
        firstLiveWriteAt: manifest.payload.firstLiveWriteAt,
        finalizedAt,
      })
      // Commit target metadata first. If the process dies before the external
      // manifest advances, markFinalized and the write-once receipt both
      // replay idempotently from the accepting-writes checkpoint.
      await deps.target.markFinalized(finalizedAt)
      const status = advance(operationId, 'finalized', { receiptDigest })
      refreshPointer(operationId)
      return status
    },
  }
  return Object.freeze(runner)
}
