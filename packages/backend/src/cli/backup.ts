// `agent-workflow backup` — produce a tarball of agent-workflow state.
// RFC-716: `backup list [--json]` and `backup verify <file|--all> [--deep]` read the local catalog of receipts (no
// database is opened); `backup` prints the backup id and the archive digest of the verified, published archive.

import type { RequestBackupCommand } from '@/modules/system-operations/public/commands'
import type { LocalSystemOperationContext } from '@/modules/system-operations/public/types'

export interface BackupCommandResult {
  output: string
  status: 'ok' | 'error'
}

export interface BackupCommandDeps {
  readonly context: LocalSystemOperationContext
  readonly requestBackup: RequestBackupCommand
}

export const BACKUP_USAGE =
  'usage: agent-workflow backup [--include-worktrees]\n' +
  '       agent-workflow backup list [--json]\n' +
  '       agent-workflow backup verify <file|--all> [--deep]\n'

/** RFC-716: the catalog verbs (they open no database). */
export const BACKUP_CATALOG_VERBS = ['list', 'verify'] as const
export type BackupCatalogVerb = (typeof BACKUP_CATALOG_VERBS)[number]

export function isBackupCatalogVerb(value: string | undefined): value is BackupCatalogVerb {
  return (BACKUP_CATALOG_VERBS as readonly (string | undefined)[]).includes(value)
}

interface CatalogEntryLike {
  readonly name: string
  readonly kind: string | null
  readonly state: 'verified' | 'unreceipted' | 'damaged'
  readonly checked: boolean
  readonly restorable: boolean
  readonly reason: string | null
  readonly createdAt: number
  readonly sizeBytes: number
  readonly backupId: string | null
  readonly verifiedAt: number | null
}

interface CatalogViewLike {
  readonly backups: readonly CatalogEntryLike[]
  readonly attempts: readonly {
    readonly backupId: string
    readonly kind: string
    readonly outcome: string
    readonly phase: string
    readonly endedAt: number
    readonly error: { readonly code: string; readonly message: string }
  }[]
  readonly temporaries: { readonly count: number; readonly bytes: number }
}

export interface BackupCatalogCommandDeps {
  list(): CatalogViewLike
  verify(
    target: string | 'all',
    options: { readonly deep: boolean },
  ): Promise<
    readonly {
      readonly path: string
      readonly ok: boolean
      readonly digest: string | null
      readonly receipt: 'matches' | 'differs' | 'none'
      readonly backupId: string | null
      readonly problems: readonly string[]
      readonly deep: { readonly ok: boolean; readonly detail: string } | null
    }[]
  >
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`
const iso = (at: number) => new Date(at).toISOString()

export async function backupCommand(
  argv: string[],
  deps: BackupCommandDeps,
): Promise<BackupCommandResult> {
  const includeWorktrees = argv.includes('--include-worktrees')
  // 开库放在 try **之内**：它自己也会失败（迁移目录解析、schema 准入、
  // integrity check），放在外面时那类失败会绕过下面的 `backup failed:` 前缀，
  // 运维只看到一句 drizzle 内部报错，既不含 backup 字样也不提是哪一步。
  try {
    const r = await deps.requestBackup.execute(deps.context, { includeWorktrees })
    const lines = [
      `backup written: ${r.path}`,
      `  backup id: ${r.backupId}`,
      `  digest:    ${r.archiveDigest}`,
      `  size:      ${mb(r.sizeBytes)}`,
      `  workflows: ${r.contents.workflows}`,
      `  skills:    ${r.contents.skills} files`,
      `  db:        ${r.contents.db ? 'included' : 'missing'}`,
      `  config:    ${r.contents.config ? 'included' : 'missing'}`,
      '  verified:  read back (gzip CRC, sha-256, every entry) before it was published',
    ]
    return { output: lines.join('\n') + '\n', status: 'ok' }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { output: `backup failed: ${msg}\n`, status: 'error' }
  }
}

function describeEntry(entry: CatalogEntryLike): string {
  const state =
    entry.state === 'verified'
      ? 'verified'
      : entry.state === 'damaged'
        ? 'DAMAGED'
        : entry.checked
          ? 'no-receipt (gzip ok)'
          : 'no-receipt'
  const id = entry.backupId ?? '-'
  const note =
    !entry.restorable && entry.reason !== null ? `  [not restorable: ${entry.reason}]` : ''
  return `  ${state.padEnd(20)} ${iso(entry.createdAt)}  ${mb(entry.sizeBytes).padStart(11)}  ${entry.name}  ${id}${note}`
}

export async function backupCatalogCommand(
  verb: BackupCatalogVerb,
  argv: readonly string[],
  deps: BackupCatalogCommandDeps,
): Promise<BackupCommandResult> {
  try {
    if (verb === 'list') {
      const view = deps.list()
      if (argv.includes('--json'))
        return { output: `${JSON.stringify(view, null, 2)}\n`, status: 'ok' }
      const lines: string[] = []
      if (view.backups.length === 0)
        lines.push('no backups yet — create one with `agent-workflow backup`')
      else {
        lines.push(`backups (${view.backups.length}, newest first):`)
        for (const entry of view.backups) lines.push(describeEntry(entry))
      }
      if (view.attempts.length > 0) {
        lines.push('recent failed or interrupted attempts:')
        for (const attempt of view.attempts)
          lines.push(
            `  ${attempt.backupId}  ${attempt.kind}  ${attempt.outcome} at ${attempt.phase} (${iso(attempt.endedAt)}): ${attempt.error.message}`,
          )
      }
      if (view.temporaries.count > 0)
        lines.push(
          `stale temporaries: ${view.temporaries.count} (${mb(view.temporaries.bytes)}; removed at the next daemon start or backup)`,
        )
      return { output: `${lines.join('\n')}\n`, status: 'ok' }
    }
    const deep = argv.includes('--deep')
    const target = argv.includes('--all') ? 'all' : argv.find((value) => !value.startsWith('--'))
    if (target === undefined) return { output: BACKUP_USAGE, status: 'error' }
    const results = await deps.verify(target, { deep })
    if (results.length === 0) return { output: 'no backups to verify\n', status: 'ok' }
    const lines = results.map((result) => {
      const receipt =
        result.receipt === 'matches'
          ? `receipt ${result.backupId}`
          : result.receipt === 'none'
            ? 'no receipt'
            : `receipt ${result.backupId} DIFFERS`
      const deepNote = result.deep === null ? '' : `; deep: ${result.deep.detail}`
      return result.ok
        ? `ok       ${result.path}  (${receipt}, ${result.digest}${deepNote})`
        : `DAMAGED  ${result.path}: ${result.problems.join('; ')}`
    })
    return {
      output: `${lines.join('\n')}\n`,
      status: results.every((result) => result.ok) ? 'ok' : 'error',
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { output: `backup ${verb} failed: ${msg}\n`, status: 'error' }
  }
}
