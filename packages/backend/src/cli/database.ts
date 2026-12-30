import type { CodeHistoryIndexBuildReceipt } from '@/modules/development-automation/public/types'
// RFC-349 — `agent-workflow db ...` adapter. It calls the same
// system-operations application as Settings; only human/JSON projection and
// the offline daemon-lock boundary live here.

import { sha256Hex } from '@/platform/contracts/hash'
import {
  DATABASE_MIGRATION_SOURCE_TEXT_ROWS_SHOWN,
  databaseMigrationStartIdempotencyKeyWith,
  databaseMigrationStartIdentityFromOverview,
  showNul,
  type DatabaseMigrationRefusedRow,
} from '@agent-workflow/shared'
import type { Lock } from '@/platform/execution/local/daemonLock'
import { acquireLock, DaemonLockHeldError } from '@/platform/execution/local/daemonLock'
import { Paths } from '@/platform/configuration/installationPaths'
import { databaseProviderTraits } from '@/platform/persistence/providerTraits'
import { DATABASE_PROVIDERS } from '@/platform/persistence/databaseProviders'
import { supportsProviderMove } from '@/platform/persistence/migrationSupport'
import type { DatabaseMigrationCommands } from '@/modules/system-operations/public/commands'
import type { DatabaseMigrationQueries } from '@/modules/system-operations/public/queries'
import type {
  DatabaseMigrationArtifactKind,
  DatabaseMigrationLegacyTableView,
  DatabaseMigrationPreflightView,
  DatabaseMigrationStatusView,
  DatabaseMigrationTargetView,
  DatabaseRuntimeOverview,
  LocalSystemOperationContext,
} from '@/modules/system-operations/public/types'

export interface LocalDatabaseMigrationOperations {
  /** Throws what to do instead when this release does not take the installation. */
  readonly admit: () => Promise<void>
  /** Asks the same when it opens the database. */
  readonly codeHistoryRebuild: (lock: Lock) => Promise<CodeHistoryIndexBuildReceipt>
  readonly context: LocalSystemOperationContext
  readonly application: Readonly<{
    readonly commands: DatabaseMigrationCommands
    readonly queries: DatabaseMigrationQueries
  }>
}

export interface DatabaseCliResult {
  readonly status: 'ok' | 'usage-error' | 'error'
  readonly output: string
}

const USAGE =
  'usage:\n' +
  '  agent-workflow db compact\n' +
  '  agent-workflow db rebuild-code-history-index [--json]\n' +
  '  agent-workflow db status [--json]\n' +
  '  agent-workflow db preflight --to postgresql --url-env NAME [pool/timeout flags] [--json]\n' +
  '  agent-workflow db migrate --to postgresql --url-env NAME --auto [--replace-nul] [pool/timeout flags] [--json]\n' +
  '  agent-workflow db migration status|trace|verify|rollback|complete|discard|receipt [arguments] [--json]\n' +
  '  agent-workflow db migration resume|cancel|rollback|finalize <operation-id> [--json]\n' +
  '  agent-workflow db migration artifact <operation-id> logical-backup|legacy-archive|verification|receipt|rollback-receipt|text-replacements\n' +
  '  agent-workflow db legacy inspect <operation-id> <table> [--json]\n' +
  '  agent-workflow db legacy export <operation-id> <table> --chunk N\n'

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index < 0) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`)
  return value
}

function integerFlag(
  argv: readonly string[],
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = flag(argv, name)
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return parsed
}

function requiredChunkFlag(argv: readonly string[]): number {
  const raw = flag(argv, '--chunk')
  if (raw === undefined) throw new Error('--chunk is required')
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('--chunk must be a non-negative integer')
  }
  return parsed
}

function targetFromArgs(argv: readonly string[]): DatabaseMigrationTargetView {
  // RFC-359 AC-10：`--to` 先解析成 `DatabaseProvider`，再问它**能不能当迁移目标**。
  // 原来直接比字面量 `'postgresql'`，于是第三个 provider 会被一句写死 PostgreSQL 的话拒绝掉，
  // 而不是被「这个 provider 不是迁移目标」拒绝。
  const requested = DATABASE_PROVIDERS.find((provider) => provider === flag(argv, '--to'))
  // The matrix supplies target eligibility. The coordinator owns the live-source
  // check and replay of a move already bound to the PostgreSQL generation.
  const target =
    requested &&
    DATABASE_PROVIDERS.map((source) =>
      supportsProviderMove(source, requested) ? requested : null,
    ).find((provider) => provider !== null)
  if (!target) {
    throw new Error(
      `--to must name a provider that can be a migration target (got: ${flag(argv, '--to') ?? '<missing>'})`,
    )
  }
  return {
    provider: target,
    urlEnv: flag(argv, '--url-env') ?? 'AGENT_WORKFLOW_DATABASE_URL',
    poolMax: integerFlag(argv, '--pool-max', 16, 1, 256),
    connectTimeoutMs: integerFlag(argv, '--connect-timeout-ms', 10_000, 1_000, 120_000),
    statementTimeoutMs: integerFlag(argv, '--statement-timeout-ms', 60_000, 1_000, 3_600_000),
    idleTimeoutMs: integerFlag(argv, '--idle-timeout-ms', 30_000, 1_000, 600_000),
  }
}

export function databaseMigrationStartIdempotencyKey(
  overview: DatabaseRuntimeOverview,
  target: DatabaseMigrationTargetView,
): string {
  const identity = databaseMigrationStartIdentityFromOverview(overview, target)
  if (identity === null) {
    if (!supportsProviderMove(overview.provider, target.provider))
      return `cli-replay:${sha256Hex(JSON.stringify({ generationId: overview.generationId, target }))}`
    throw new Error('database migration source identity is unavailable or is not SQLite')
  }
  return databaseMigrationStartIdempotencyKeyWith(identity, sha256Hex)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

/** RFC-746: where the text stands that PostgreSQL cannot store. */
function formatTextRow({ table, key, columns }: DatabaseMigrationRefusedRow): string {
  return `${table}, key ${key.map(showNul).join(', ')}: ${columns.join(', ')}`
}

export function formatDatabaseMigrationStatus(status: DatabaseMigrationStatusView): string {
  const failure =
    status.failure === null
      ? 'none'
      : `${status.failure.category}/${status.failure.detailCode} (retryable=${status.failure.retryable})`
  return [
    `database migration ${status.operationId}:`,
    `  phase:       ${status.phase}`,
    `  target:      postgresql via $${status.target.urlEnv}`,
    `  tables:      ${status.progress.tablesCompleted}/${status.tableCounts.source} source ` +
      `(${status.tableCounts.active} active + ${status.tableCounts.archiveOnly} archive-only)`,
    `  progress:    table=${status.progress.table ?? '-'} chunk=${status.progress.chunk} ` +
      `rows=${status.progress.rowsCopied} bytes=${formatBytes(status.progress.bytesCopied)}`,
    `  cancel:      ${status.cancelEligible ? 'eligible' : 'not eligible'}`,
    `  resume:      ${status.resumeEligible ? 'eligible' : 'not eligible'}`,
    `  rollback:    ${status.rollback.eligible ? 'eligible' : 'not eligible'} (${status.rollback.reason})`,
    `  first write: ${status.firstLiveWriteAt === null ? 'none' : new Date(status.firstLiveWriteAt).toISOString()}`,
    `  failure:     ${failure}`,
    ...(status.failure?.sourceText === undefined
      ? []
      : [`  failed row:  ${formatTextRow(status.failure.sourceText)}`]),
    ...(status.replacedRows === undefined
      ? []
      : [
          `  replaced:    ${status.replacedRows} row(s) got \ufffd in the copy (list: \`db migration artifact ${status.operationId} text-replacements\`)`,
        ]),
  ].join('\n')
}

export function formatDatabaseRuntimeOverview(overview: DatabaseRuntimeOverview): string {
  return [
    'database runtime:',
    `  provider:     ${overview.provider}`,
    `  generation:   ${overview.generationId}`,
    `  schema:       ${overview.schemaDigest}`,
    `  fingerprint:  ${overview.databaseFingerprint ?? 'unavailable'}`,
    `  server:       ${overview.serverVersion ?? databaseProviderTraits(overview.provider).serverVersionFallback}`,
    `  source:       ${overview.source === null ? 'not retained' : `${formatBytes(overview.source.fileBytes)}, ${overview.source.totalRows} rows`}`,
    `  tables:       ${overview.tableCounts.source} source (${overview.tableCounts.active} active + ${overview.tableCounts.archiveOnly} archive-only)`,
  ].join('\n')
}

export function formatDatabasePreflight(
  preflight: DatabaseMigrationPreflightView,
  target: Pick<DatabaseMigrationTargetView, 'urlEnv'>,
): string {
  const { rowCount, fixedRowCount, rows } = preflight.sourceText
  const shown = rows.slice(0, DATABASE_MIGRATION_SOURCE_TEXT_ROWS_SHOWN)
  const to = `--to postgresql --url-env ${target.urlEnv}`
  return [
    `PostgreSQL migration preflight: ${rowCount === 0 ? 'ready' : 'not ready'}`,
    `  target:       PostgreSQL ${preflight.serverMajor}, ${preflight.serverEncoding}, ${preflight.timezone}`,
    `  fingerprint:  ${preflight.databaseFingerprint}`,
    `  state:        ${preflight.targetState}`,
    `  target size:  ${formatBytes(preflight.databaseBytes)}`,
    `  source:       ${formatBytes(preflight.sourceBytes)}, ${preflight.sourceRows} rows`,
    `  tables:       ${preflight.tableCounts.source} source (${preflight.tableCounts.active} active + ${preflight.tableCounts.archiveOnly} archive-only)`,
    ...(rowCount === 0
      ? []
      : [
          `${rowCount} row(s) hold a character that PostgreSQL cannot store (usually NUL, U+0000):`,
          ...shown.map(
            (row) =>
              `  ${formatTextRow(row)}${row.replaceable ? '' : ' (cannot be replaced: change it on its page first)'}`,
          ),
          ...(rowCount > shown.length
            ? [
                `First ${shown.length} rows; all of them with \`agent-workflow db preflight ${to} --json\`.`,
              ]
            : []),
          fixedRowCount === 0
            ? `Change them on their page, or start with \`agent-workflow db migrate ${to} --auto --replace-nul\`: the copy gets \ufffd, this database stays as it is.`
            : `${fixedRowCount} of them cannot be replaced: change them on their page first, then move.`,
        ]),
  ].join('\n')
}

export function formatLegacyTableInspection(table: DatabaseMigrationLegacyTableView): string {
  return [
    `legacy archive ${table.operationId}/${table.table}:`,
    `  rows:         ${table.rowCount}`,
    `  chunks:       ${table.chunkCount}`,
    `  blob bytes:   ${formatBytes(table.blobBytes)}`,
    `  first key:    ${table.firstKey?.join(', ') ?? 'none'}`,
    `  last key:     ${table.lastKey?.join(', ') ?? 'none'}`,
    `  root digest:  ${table.rootDigest}`,
  ].join('\n')
}

async function withOfflineLock<T>(
  operation: (lock: Lock) => Promise<T>,
  lockFactory: (path: string) => Lock,
): Promise<T> {
  let lock: Lock
  try {
    lock = lockFactory(Paths.lock)
  } catch (error) {
    if (error instanceof DaemonLockHeldError) {
      throw new Error(
        `daemon is running (pid ${error.pid}); stop it before an offline database command`,
      )
    }
    throw error
  }
  try {
    return await operation(lock)
  } finally {
    lock.release()
  }
}

export async function databaseCommand(
  argv: readonly string[],
  operations: LocalDatabaseMigrationOperations,
  lockFactory: (path: string) => Lock = acquireLock,
): Promise<DatabaseCliResult> {
  const json = argv.includes('--json')
  const render = (status: DatabaseMigrationStatusView): DatabaseCliResult => ({
    status: 'ok',
    output: json ? `${JSON.stringify(status)}\n` : `${formatDatabaseMigrationStatus(status)}\n`,
  })
  try {
    if (argv[0] === 'rebuild-code-history-index') {
      if (argv.slice(1).some((argument) => argument !== '--json'))
        return { status: 'usage-error', output: USAGE }
      const receipt = await withOfflineLock(operations.codeHistoryRebuild, lockFactory)
      return {
        status: 'ok',
        output: json
          ? `${JSON.stringify(receipt)}\n`
          : receipt.kind === 'fresh-install'
            ? 'No converted code history is installed.\n'
            : `Rebuilt code history index ${receipt.buildId}: ${receipt.records} records.\n`,
      }
    }
    if (['status', 'preflight', 'migrate', 'migration', 'legacy'].includes(argv[0] ?? ''))
      await operations.admit()
    if (argv[0] === 'status') {
      const overview = await operations.application.queries.overview.execute(operations.context)
      return {
        status: 'ok',
        output: json
          ? `${JSON.stringify(overview)}\n`
          : `${formatDatabaseRuntimeOverview(overview)}\n`,
      }
    }
    if (argv[0] === 'preflight') {
      const target = targetFromArgs(argv)
      const receipt = await operations.application.commands.preflight.execute(operations.context, {
        target,
      })
      return {
        // A script that asks whether the move can begin reads the exit code.
        status: receipt.sourceText.rowCount === 0 ? 'ok' : 'error',
        output: json
          ? `${JSON.stringify(receipt)}\n`
          : `${formatDatabasePreflight(receipt, target)}\n`,
      }
    }
    if (argv[0] === 'migrate') {
      if (!argv.includes('--auto')) {
        throw new Error(
          '--auto is required after reviewing the maintenance window, six-table archive and rollback horizon',
        )
      }
      const target = targetFromArgs(argv)
      return render(
        await withOfflineLock(async () => {
          const overview = await operations.application.queries.overview.execute(operations.context)
          return await operations.application.commands.start.execute(operations.context, {
            idempotencyKey: databaseMigrationStartIdempotencyKey(overview, target),
            target,
            ...(argv.includes('--replace-nul') ? { replaceNul: true } : {}),
          })
        }, lockFactory),
      )
    }
    if (argv[0] === 'migration') {
      const action = argv[1]
      const operationId = argv[2]
      if (operationId === undefined) throw new Error('database migration operation id is required')
      const input = { operationId }
      if (action === 'status') {
        return render(await operations.application.queries.get.execute(operations.context, input))
      }
      if (action === 'artifact') {
        const kind = argv[3] as DatabaseMigrationArtifactKind | undefined
        if (kind === undefined) throw new Error('database migration artifact kind is required')
        const artifact = await operations.application.queries.readArtifact.execute(
          operations.context,
          { operationId, kind },
        )
        return { status: 'ok', output: artifact.json }
      }
      if (action === 'resume') {
        return render(
          await withOfflineLock(
            () => operations.application.commands.resume.execute(operations.context, input),
            lockFactory,
          ),
        )
      }
      if (action === 'cancel') {
        return render(
          await withOfflineLock(
            () => operations.application.commands.cancel.execute(operations.context, input),
            lockFactory,
          ),
        )
      }
      if (action === 'rollback') {
        return render(
          await withOfflineLock(
            () => operations.application.commands.rollback.execute(operations.context, input),
            lockFactory,
          ),
        )
      }
      if (action === 'finalize') {
        return render(
          await withOfflineLock(
            () => operations.application.commands.finalize.execute(operations.context, input),
            lockFactory,
          ),
        )
      }
    }
    if (argv[0] === 'legacy') {
      const action = argv[1]
      const operationId = argv[2]
      const table = argv[3]
      if (operationId === undefined) throw new Error('database migration operation id is required')
      if (table === undefined) throw new Error('legacy archive table is required')
      if (action === 'inspect') {
        const inspection = await operations.application.queries.inspectLegacyTable.execute(
          operations.context,
          { operationId, table },
        )
        return {
          status: 'ok',
          output: json
            ? `${JSON.stringify(inspection)}\n`
            : `${formatLegacyTableInspection(inspection)}\n`,
        }
      }
      if (action === 'export') {
        const artifact = await operations.application.queries.readLegacyChunk.execute(
          operations.context,
          { operationId, table, chunkIndex: requiredChunkFlag(argv) },
        )
        return { status: 'ok', output: artifact.json }
      }
    }
    return { status: 'usage-error', output: USAGE }
  } catch (error) {
    if (argv[0] === 'rebuild-code-history-index' && json) {
      const code =
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string'
          ? error.code
          : 'code-history-query-build-failed'
      return {
        status: 'error',
        output: `${JSON.stringify({ code, message: error instanceof Error ? error.message : String(error) })}\n`,
      }
    }
    return {
      status: 'error',
      output: `database command failed: ${error instanceof Error ? error.message : String(error)}\n`,
    }
  }
}
