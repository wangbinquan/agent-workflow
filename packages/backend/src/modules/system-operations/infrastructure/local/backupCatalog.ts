// RFC-716 — the local backup catalog and store: `backups/*.tar.gz` with their sidecar receipts
// (`<name>.tar.gz.receipt.json`) and, for archives without one, the one-time gunzip check (`<name>.tar.gz.check.json`).
// Classification is cheap (receipt and size); the archive bytes are read only by the legacy check, `backup verify`,
// the restore door and the publication's own read-back. Every reader of `backups/` goes through here.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { quickCheckDbFile } from '@/platform/persistence/sqlite/integrity'
import { extractTarGz } from '@/platform/persistence/archive'
import { readBackTarGz } from '@/platform/persistence/archiveReadBack'
import { readLogicalDatabaseBackupEnvelope } from '@/platform/persistence/logicalDatabaseExport'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { readManifest } from '@/platform/persistence/sqlite/systemBackupManifest'
import { fsyncFile } from '@/platform/persistence/archivePublication'
import {
  BackupReceiptSchema,
  LegacyArchiveCheckSchema,
  type BackupCatalogFacts,
  type BackupReceipt,
  type LegacyArchiveCheck,
} from '../../domain/backupOperation'
import type {
  BackupArchiveVerification,
  BackupPublicationRequest,
  BackupStore,
} from '../../application/ports/backupOperations'
import {
  backupsDirectoryOf,
  checkPathOf,
  publishBackup,
  readAttemptRecords,
  recordBackupAttempt,
  receiptPathOf,
  sweepBackupTemporaries,
} from './backupPublication'

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown
}

/** One catalog fact per archive (`*.tar.gz` regular files in `backups/`), unsorted. */
export function readBackupCatalogFacts(appHome: string): BackupCatalogFacts[] {
  const directory = backupsDirectoryOf(appHome)
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith('.tar.gz'))
    .flatMap((name): BackupCatalogFacts[] => {
      const path = join(directory, name)
      let stat
      try {
        stat = statSync(path)
      } catch {
        return []
      }
      if (!stat.isFile()) return []
      let receipt: BackupReceipt | null = null
      let receiptProblem: string | null = null
      if (existsSync(receiptPathOf(path)))
        try {
          receipt = BackupReceiptSchema.parse(readJson(receiptPathOf(path)))
        } catch (error) {
          receiptProblem = error instanceof SyntaxError ? 'not JSON' : 'not a backup receipt'
        }
      let check: LegacyArchiveCheck | null = null
      // Design gate N3 (implementation gate SF2): a receipt naming another file (an archive copied or renamed with it)
      // does not describe this one, which is checked once like an archive without a receipt — so its check is read.
      if ((receipt === null || receipt.fileName !== name) && existsSync(checkPathOf(path)))
        try {
          check = LegacyArchiveCheckSchema.parse(readJson(checkPathOf(path)))
        } catch {
          check = null
        }
      return [
        {
          name,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          receipt,
          receiptProblem,
          check,
        },
      ]
    })
}

/** The receipts of the archives present (forensic dedupe; restore naming by digest). */
export function readBackupReceipts(appHome: string): BackupReceipt[] {
  return readBackupCatalogFacts(appHome).flatMap((facts) =>
    facts.receipt === null ? [] : [facts.receipt],
  )
}

function writeCheck(path: string, check: LegacyArchiveCheck): void {
  const temporary = `${path}.${process.pid}-${crypto.randomUUID()}.tmp`
  writeFileSync(temporary, canonicalSchemaJson(LegacyArchiveCheckSchema.parse(check)), 'utf8')
  try {
    fsyncFile(temporary)
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** The one-time gunzip check of an archive without a receipt; its result is written beside the archive. */
export async function checkLegacyBackupArchive(
  appHome: string,
  name: string,
  now: () => number = Date.now,
): Promise<LegacyArchiveCheck> {
  const path = join(backupsDirectoryOf(appHome), basename(name))
  const before = statSync(path)
  let check: LegacyArchiveCheck
  try {
    const readBack = await readBackTarGz(path)
    check = {
      checkVersion: 1,
      fileName: basename(path),
      sizeBytes: before.size,
      mtimeMs: before.mtimeMs,
      result: 'ok',
      archiveDigest: readBack.digest,
      error: null,
      checkedAt: now(),
    }
  } catch (error) {
    check = {
      checkVersion: 1,
      fileName: basename(path),
      sizeBytes: before.size,
      mtimeMs: before.mtimeMs,
      result: 'damaged',
      archiveDigest: null,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
      checkedAt: now(),
    }
  }
  const after = statSync(path)
  // An archive still growing (an older binary writing it) is not judged.
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return check
  writeCheck(checkPathOf(path), check)
  return check
}

export function removeBackupArchive(appHome: string, name: string): void {
  const path = join(backupsDirectoryOf(appHome), basename(name))
  rmSync(path)
  rmSync(receiptPathOf(path), { force: true })
  rmSync(checkPathOf(path), { force: true })
}

/** Resolve a `backup verify` target: a catalog name, or a path (an archive copied elsewhere). */
function resolveTarget(appHome: string, target: string): string {
  if (isAbsolute(target) || target.includes('/') || target.includes('\\')) return resolve(target)
  const inCatalog = join(backupsDirectoryOf(appHome), target)
  return existsSync(inCatalog) ? inCatalog : resolve(target)
}

async function deepCheck(appHome: string, path: string): Promise<{ ok: boolean; detail: string }> {
  const scratch = join(
    backupsDirectoryOf(appHome),
    `.verify-${process.pid}-${crypto.randomUUID().replaceAll('-', '')}`,
  )
  mkdirSync(scratch, { recursive: true })
  try {
    await extractTarGz(path, scratch)
    const details: string[] = []
    let ok = true
    const manifest = readManifest(scratch)
    const db = join(scratch, 'db.sqlite')
    if (existsSync(db)) {
      const check = quickCheckDbFile(db)
      if (check.ok) details.push('db.sqlite quick_check ok')
      else {
        ok = false
        details.push(`db.sqlite quick_check failed: ${check.errors.slice(0, 2).join('; ')}`)
      }
    }
    if (manifest?.manifestVersion === 2) {
      try {
        readLogicalDatabaseBackupEnvelope({
          artifactRoot: join(scratch, manifest.database.logicalPath),
          expectedFileDigest: manifest.database.envelopeFileDigest,
        })
        details.push('logical envelope digest ok')
      } catch (error) {
        ok = false
        details.push(`logical envelope: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (details.length === 0) details.push('no database payload (configuration and skills only)')
    return { ok, detail: details.join('; ') }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** `backup verify`: one full read-back of the archive, compared with its receipt (and `--deep`: the payload). */
export async function verifyBackupArchive(
  appHome: string,
  target: string,
  options: { readonly deep: boolean },
): Promise<BackupArchiveVerification> {
  const path = resolveTarget(appHome, target)
  const problems: string[] = []
  if (!existsSync(path) || !lstatSync(path).isFile())
    return {
      path,
      ok: false,
      digest: null,
      sizeBytes: 0,
      receipt: 'none',
      backupId: null,
      problems: ['no such archive'],
      deep: null,
    }
  let receipt: BackupReceipt | null = null
  try {
    receipt = existsSync(receiptPathOf(path))
      ? BackupReceiptSchema.parse(readJson(receiptPathOf(path)))
      : null
  } catch {
    problems.push('its receipt is not readable')
  }
  let digest: string | null = null
  const sizeBytes = statSync(path).size
  try {
    digest = (await readBackTarGz(path)).digest
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error))
  }
  let receiptState: BackupArchiveVerification['receipt'] = 'none'
  // A receipt naming another file (copied or renamed with this archive) does not describe it: no receipt (design gate
  // N3 — the restore door, too, compares only a receipt that names the archive beside it).
  if (receipt !== null && receipt.fileName !== basename(path)) receipt = null
  if (receipt !== null) {
    receiptState =
      receipt.fileName === basename(path) &&
      receipt.sizeBytes === sizeBytes &&
      digest !== null &&
      receipt.archiveDigest === digest
        ? 'matches'
        : 'differs'
    if (receiptState === 'differs')
      problems.push(`its bytes differ from receipt ${receipt.backupId}`)
  } else if (dirname(path) === backupsDirectoryOf(appHome)) {
    // A catalog archive without a receipt: record the check so retention and the guidance use it.
    await checkLegacyBackupArchive(appHome, basename(path))
  }
  const deep = options.deep && digest !== null ? await deepCheck(appHome, path) : null
  if (deep !== null && !deep.ok) problems.push(`deep check: ${deep.detail}`)
  return {
    path,
    ok: problems.length === 0,
    digest,
    sizeBytes,
    receipt: receiptState,
    backupId: receipt?.backupId ?? null,
    problems,
    deep,
  }
}

/** The local backups directory as the backup use cases' store. */
export function createLocalBackupStore(input: {
  readonly appHome: string
  readonly checkpoint: (point: string) => Promise<void>
  readonly now?: () => number
}): BackupStore {
  const now = input.now ?? Date.now
  return Object.freeze({
    publish: (request: BackupPublicationRequest) =>
      publishBackup(input.appHome, request, input.checkpoint, now),
    sweep: (options) => sweepBackupTemporaries(input.appHome, options),
    staleTemporaries: () =>
      sweepBackupTemporaries(input.appHome, { underDaemonLock: false, dryRun: true }),
    catalog: () => readBackupCatalogFacts(input.appHome),
    receipts: () => readBackupReceipts(input.appHome),
    attempts: (limit) => readAttemptRecords(input.appHome, limit),
    checkLegacy: (name) => checkLegacyBackupArchive(input.appHome, name, now),
    remove: (name) => removeBackupArchive(input.appHome, name),
    recordFailedAttempt: (record) => recordBackupAttempt(input.appHome, record),
    pathOf: (name) => join(backupsDirectoryOf(input.appHome), basename(name)),
    verify: (target, options) => verifyBackupArchive(input.appHome, target, options),
  } satisfies BackupStore)
}
