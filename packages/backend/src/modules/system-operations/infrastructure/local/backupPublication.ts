// RFC-716 (RFC-294 W9-E, second batch) — the local backup publication protocol.
//
//   backups/.staging-<backupId>-<pid>/
//     attempt.json     id, kind, provider, writer (pid, host), start, source generation, request context
//     root/            the archive's members (the tar source)
//     archive.tar.gz   the tar output — OUTSIDE root/, and never a top-level `*.tar.gz` (older readers do not skip
//                      dot-names, so a temporary archive must live inside a hidden directory); tar writes
//                      `archive.partial`, renamed once complete and flushed
//     receipt.json     written and fsynced after the read-back, renamed beside the archive after publication
//
// tar → fsync → read-back in one pass (gunzip CRC/ISIZE, sha-256, tar entries against the staged inventory, the
// manifest bytes) → receipt → NO-CLOBBER publication under the unchanged final name (`link`; a taken name gets a
// `-<n>` suffix) → receipt renamed to `<name>.tar.gz.receipt.json` → directory fsync → staging removed. The commit point
// is the archive appearing under its final name; a kill between that and the receipt rename is rolled forward by the
// sweep. A failure in the writer's process leaves a `failed` attempt record; a writer that died leaves its staging,
// which the sweep turns into an `interrupted` record.
import { assertSameFileIdentity } from '@/platform/execution/local/fileTrust'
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
import { hostname } from 'node:os'
import { basename, join, relative } from 'node:path'
import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import { createLogger } from '@/platform/logging/logger'
import { sha256Hex } from '@/platform/contracts/hash'
import { isProcessAlive } from '@/platform/execution/local/daemonLock'
import { appVersion } from '@/platform/execution/version'
import { tarGz } from '@/platform/persistence/archive'
import {
  archiveInventoryOf,
  compareArchiveInventory,
  readBackTarGz,
} from '@/platform/persistence/archiveReadBack'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'
import {
  fsyncDirectory,
  fsyncFile,
  publishNoClobber,
} from '@/platform/persistence/archivePublication'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import {
  attemptRecordsToDrop,
  BackupAttemptRecordSchema,
  BackupAttemptSchema,
  BackupOperationError,
  BackupReceiptSchema,
  decideGoneStaging,
  interruptedPhase,
  temporaryWriterGone,
  type BackupAttempt,
  type BackupAttemptRecord,
  type BackupPhase,
  type BackupReceipt,
  type BackupWriter,
  type SweepingProcess,
  type TemporaryWriterFacts,
} from '../../domain/backupOperation'
import type {
  BackupPublicationRequest,
  BackupSweepResult,
  PublishedBackup,
} from '../../application/ports/backupOperations'

const log = createLogger('backup')

/**
 * The archive file name's time part (`2026-12-17T12-00-00-000`), also the portable payload's logical export id (RFC-717:
 * moved here from `platform/persistence/portableBackupArchive.ts` with the payload assembly).
 */
export function stampForFilename(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-').replace(/Z$/, '')
}

export const RECEIPT_SUFFIX = '.receipt.json'
export const CHECK_SUFFIX = '.check.json'
const ATTEMPTS = '.attempts'
const STAGING = /^\.staging-(bkp_[0-9A-HJKMNP-TV-Z]{26})-(\d+)$/
/** Temporaries of writers before RFC-716 (no pid): removed only by age. */
const LEGACY_PIDLESS = [
  /^\.staging-\d{4}-\d{2}-\d{2}T/,
  /^\.raw-staging-/,
  /^\.logical-inspect-dbm_/,
  /^\.logical-restore-/,
]
/** Temporaries that carry their writer's pid (removed when it is gone, or by age). */
const PID_NAMED: readonly RegExp[] = [
  /^\.plan-\d+-(\d+)$/,
  /^\.stage-validate-\d+-(\d+)$/,
  /^\.pre-restore-fs-\d+-(\d+)$/,
  /^\.(?:classify|verify|logical-inspect)-(\d+)-[0-9a-f]{8,}$/,
  // a receipt / check / attempt record being written (`writeJsonDurably`)
  /^.+\.json\.(\d+)-[0-9a-f-]{36}\.tmp$/,
]
/** RFC-715's restore temporaries in the installation home. */
const HOME_PID_NAMED: readonly RegExp[] = [
  /^\.skills\.restore-(\d+)\.tmp$/,
  /^config\.json\.restore-(\d+)-[0-9a-f-]{8,}\.tmp$/,
]
/** RFC-715's config temporary before RFC-716 (no pid): only under the daemon lock, or by age. */
const HOME_PIDLESS_CONFIG = /^config\.json\.[0-9a-f-]{36}\.restore-tmp$/

export const backupsDirectoryOf = (appHome: string): string => join(appHome, 'backups')
export const receiptPathOf = (archivePath: string): string => `${archivePath}${RECEIPT_SUFFIX}`
export const checkPathOf = (archivePath: string): string => `${archivePath}${CHECK_SUFFIX}`

/** The writer recorded in every attempt and receipt. */
export function currentBackupWriter(): BackupWriter {
  return {
    pid: process.pid,
    host: hostname().slice(0, 255) || 'localhost',
    appVersion: appVersion().slice(0, 200) || '0.0.0-dev',
  }
}

/** A JSON file made visible whole: temporary (pid-named), fsync, rename. */
function writeJsonDurably(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}-${crypto.randomUUID()}.tmp`
  writeFileSync(temporary, canonicalSchemaJson(value), 'utf8')
  try {
    fsyncFile(temporary)
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown
}

/**
 * A temporary's last change (see `TemporaryWriterFacts.lastChangedMs`): the newest modification or status-change time
 * of any entry. Not the modification time alone — `tar -x` sets the archive's times on what it extracts (GNU tar on the
 * extraction root too), which would make a fresh extract of an old backup look stale to the age rule while its writer
 * still reads it (implementation gate SF1).
 */
function lastChangedOf(path: string): number {
  let newest = 0
  const visit = (current: string) => {
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      return
    }
    newest = Math.max(newest, stat.mtimeMs, stat.ctimeMs)
    if (stat.isDirectory()) for (const name of readdirSync(current)) visit(join(current, name))
  }
  visit(path)
  return newest
}

function bytesOf(path: string): number {
  let total = 0
  const visit = (current: string) => {
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      return
    }
    if (stat.isDirectory()) for (const name of readdirSync(current)) visit(join(current, name))
    else total += stat.size
  }
  visit(path)
  return total
}

/**
 * RFC-747: goes through leftovers one by one. One that cannot be dealt with stays for the next sweep and is logged; the
 * first of them is kept with its name, so that the run that met it can say which one it was.
 */
function leftoversOf(appHome: string) {
  let stuck: MaintenancePieceFailure | undefined
  const attempt = (path: string, work: () => void): void => {
    try {
      work()
    } catch (error) {
      log.warn('a backup leftover could not be dealt with', { path, error: errorOf(error).message })
      stuck ??= maintenancePieceFailure(relative(appHome, path) || path, error)
    }
  }
  return {
    attempt,
    namesIn(directory: string): string[] {
      let names: string[] = []
      if (existsSync(directory))
        attempt(directory, () => {
          names = readdirSync(directory)
        })
      return names
    },
    firstStuck: () => stuck,
  }
}

/** Record an attempt that did not publish (bounded to the newest `ATTEMPT_RECORDS_KEPT`). */
export function recordBackupAttempt(appHome: string, record: BackupAttemptRecord): void {
  writeAttemptRecord(appHome, record)
}

function writeAttemptRecord(appHome: string, record: BackupAttemptRecord): void {
  const directory = join(backupsDirectoryOf(appHome), ATTEMPTS)
  mkdirSync(directory, { recursive: true })
  writeJsonDurably(
    join(directory, `${record.backupId}.json`),
    BackupAttemptRecordSchema.parse(record),
  )
  boundAttemptRecords(appHome)
}

function boundAttemptRecords(appHome: string, leftovers = leftoversOf(appHome)): void {
  const directory = join(backupsDirectoryOf(appHome), ATTEMPTS)
  const names = leftovers.namesIn(directory)
  const remove = (name: string) => {
    const path = join(directory, name)
    leftovers.attempt(path, () => rmSync(path, { force: true }))
  }
  const ids = names
    .filter((name) => /^bkp_[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(name))
    .map((name) => name.slice(0, -'.json'.length))
  for (const id of attemptRecordsToDrop(ids)) remove(`${id}.json`)
  // A record whose writer died between its temporary and its rename.
  for (const name of names) {
    const match = /\.json\.(\d+)-[0-9a-f-]{36}\.tmp$/.exec(name)
    if (match !== null && Number(match[1]) !== process.pid && !isProcessAlive(Number(match[1])))
      remove(name)
  }
}

const errorOf = (error: unknown) => {
  const { code, message } = recordedFailure(error, 'backup-failed')
  return { code: code.slice(0, 160), message: message.slice(0, 4000) }
}

/** Recent attempt records, newest first. */
export function readAttemptRecords(appHome: string, limit = 10): BackupAttemptRecord[] {
  const directory = join(backupsDirectoryOf(appHome), ATTEMPTS)
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter((name) => /^bkp_[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(name))
    .sort()
    .reverse()
    .flatMap((name) => {
      try {
        return [BackupAttemptRecordSchema.parse(readJson(join(directory, name)))]
      } catch {
        return []
      }
    })
    .slice(0, limit)
}

/**
 * Publish one backup attempt (see the file header). The archive's members are assembled by `request.assemble` into
 * `root/`; everything after that is the protocol. RFC-398's env-gated test checkpoints mark each phase boundary.
 */
export async function publishBackup(
  appHome: string,
  request: BackupPublicationRequest,
  checkpoint: (point: string) => Promise<void>,
  now: () => number = Date.now,
): Promise<PublishedBackup> {
  const backups = backupsDirectoryOf(appHome)
  mkdirSync(backups, { recursive: true })
  const writer = currentBackupWriter()
  const stamp =
    request.stamp === 'epoch-ms' ? String(request.createdAt) : stampForFilename(request.createdAt)
  const intendedName = `${request.fileStem}-${stamp}.tar.gz`
  const staging = join(backups, `.staging-${request.backupId}-${process.pid}`)
  mkdirSync(staging)
  const attempt: BackupAttempt = BackupAttemptSchema.parse({
    attemptVersion: 1,
    backupId: request.backupId,
    kind: request.kind,
    provider: request.provider,
    fileName: intendedName,
    startedAt: request.createdAt,
    writer,
    request: request.request,
    source: request.source,
    restoreOperationId: request.restoreOperationId,
  })
  let phase: BackupPhase = 'staged'
  let published = false
  try {
    writeJsonDurably(join(staging, 'attempt.json'), attempt)
    await checkpoint('backup-staging')
    const root = join(staging, 'root')
    mkdirSync(root)
    const assembled = await request.assemble(root)
    const inventory = archiveInventoryOf(root)
    const manifestPath = join(root, 'manifest.json')
    const manifestBytes = existsSync(manifestPath) ? readFileSync(manifestPath) : null
    await checkpoint('backup-staged')
    // tar writes `archive.partial`; only a complete, flushed archive is renamed to `archive.tar.gz` (the sweep tells a
    // kill during the write from one after it).
    const archive = join(staging, 'archive.tar.gz')
    const partial = join(staging, 'archive.partial')
    await tarGz(root, partial)
    fsyncFile(partial)
    renameSync(partial, archive)
    phase = 'archived'
    const archivedAt = now()
    await checkpoint('backup-archived')
    const readBack = await readBackTarGz(archive, {
      capture: (path) => path === 'manifest.json',
      afterFirstChunk: () => checkpoint('backup-reading'),
    })
    const problems = compareArchiveInventory(inventory, readBack.entries)
    if (manifestBytes !== null && !readBack.captured.get('manifest.json')?.equals(manifestBytes))
      problems.push('manifest.json differs from the staged manifest')
    if (readBack.sizeBytes !== statSync(archive).size)
      problems.push('the archive changed while it was read back')
    if (problems.length > 0)
      throw new BackupOperationError(
        'backup-read-back-failed',
        `backup read-back failed: ${problems.slice(0, 5).join('; ')}`,
      )
    await checkpoint('backup-read-back')
    phase = 'verified'
    const verifiedAt = now()
    const manifestDigest = manifestBytes === null ? null : `sha256:${sha256Hex(manifestBytes)}`
    let suffix = 0
    let name = intendedName
    for (;;) {
      while (existsSync(join(backups, name)))
        name = `${request.fileStem}-${stamp}-${++suffix}.tar.gz`
      const receipt: BackupReceipt = BackupReceiptSchema.parse({
        receiptVersion: 1,
        backupId: request.backupId,
        kind: request.kind,
        provider: request.provider,
        fileName: name,
        createdAt: request.createdAt,
        sizeBytes: readBack.sizeBytes,
        archiveDigest: readBack.digest,
        manifestDigest,
        manifest: assembled.manifest,
        members: { ...assembled.members, entries: readBack.entries.size },
        times: {
          startedAt: request.createdAt,
          snapshotAt: assembled.snapshotAt,
          archivedAt,
          verifiedAt,
          publishedAt: now(),
        },
        writer,
        request: request.request,
        verification: {
          method: 'gunzip-sha256-tar-inventory',
          result: 'ok',
          entries: readBack.entries.size,
        },
        sourceIntegrity: assembled.sourceIntegrity,
        source: assembled.source,
        migration: assembled.migration,
        restoreOperationId: request.restoreOperationId,
        pairedWith: assembled.pairedWith,
      })
      writeJsonDurably(join(staging, 'receipt.json'), receipt)
      await checkpoint('backup-receipt-staged')
      const target = join(backups, name)
      const outcome = publishNoClobber(archive, target)
      if (outcome === 'exists') {
        name = `${request.fileStem}-${stamp}-${++suffix}.tar.gz`
        continue
      }
      // The commit point: the archive exists under its final name.
      phase = 'published'
      published = true
      await checkpoint('backup-published')
      renameSync(join(staging, 'receipt.json'), receiptPathOf(target))
      // Published and described. What follows is cleanup: its failure does not undo the backup (implementation gate
      // nit) — the sweep removes the staging later and, finding this backup's receipt, records nothing.
      try {
        await checkpoint('backup-receipt-published')
        fsyncDirectory(backups)
        rmSync(staging, { recursive: true, force: true })
      } catch (error) {
        log.warn('backup published; its staging was not cleaned up (the sweep removes it)', {
          backupId: receipt.backupId,
          error: errorOf(error).message,
        })
      }
      log.info('backup published', {
        backupId: receipt.backupId,
        kind: receipt.kind,
        path: target,
        sizeBytes: receipt.sizeBytes,
        archiveDigest: receipt.archiveDigest,
      })
      return Object.freeze({ path: target, receipt })
    }
  } catch (error) {
    if (published) {
      // The archive is published; only its receipt rename failed. The staging (with receipt.json) stays for the sweep
      // to roll forward once this process is gone.
      log.error('backup published but its receipt was not moved; the sweep completes it', {
        backupId: request.backupId,
        error: errorOf(error).message,
      })
      throw error
    }
    try {
      writeAttemptRecord(appHome, {
        recordVersion: 1,
        backupId: request.backupId,
        kind: request.kind,
        provider: request.provider,
        outcome: 'failed',
        phase,
        fileName: intendedName,
        startedAt: request.createdAt,
        endedAt: now(),
        writer,
        request: request.request,
        error: errorOf(error),
      })
    } catch (recordError) {
      log.warn('failed backup attempt could not be recorded', {
        backupId: request.backupId,
        error: errorOf(recordError).message,
      })
    }
    rmSync(staging, { recursive: true, force: true })
    log.warn('backup attempt failed', {
      backupId: request.backupId,
      kind: request.kind,
      phase,
      error: errorOf(error).message,
    })
    throw error
  }
}

function readAttempt(staging: string): BackupAttempt | null {
  try {
    return BackupAttemptSchema.parse(readJson(join(staging, 'attempt.json')))
  } catch {
    return null
  }
}

function readStagedReceipt(staging: string): BackupReceipt | null {
  try {
    return BackupReceiptSchema.parse(readJson(join(staging, 'receipt.json')))
  } catch {
    return null
  }
}

/** Did the staged archive reach its final name (same file, or — after the no-hard-link fallback — same size)? */
function stagedArchivePublished(backups: string, staging: string, receipt: BackupReceipt): boolean {
  const target = join(backups, receipt.fileName)
  let final
  try {
    final = statSync(target)
  } catch {
    return false
  }
  if (final.size !== receipt.sizeBytes) return false
  try {
    const staged = statSync(join(staging, 'archive.tar.gz'))
    // The hard link made the final name the same file (Windows without a file index cannot tell: not claimed).
    return assertSameFileIdentity(staged, final, process.platform).trusted
  } catch {
    // Renamed by the fallback (the staged name is gone): the final name holds the archive of this size.
    return true
  }
}

export interface SweepOptions {
  /** The daemon's start holds the lock: the HTTP upload area and RFC-715's pid-less config temporary are stale. */
  readonly underDaemonLock: boolean
  readonly now?: number
  readonly isProcessAlive?: (pid: number) => boolean
  readonly host?: string
  /** Report only (doctor): nothing is removed, rolled forward or recorded. */
  readonly dryRun?: boolean
}

/**
 * Sweep stale temporaries of every backup writer and of RFC-715's restore (design §0.4). Never removes anything whose
 * writer may still be alive (see `temporaryWriterGone`). One that cannot be removed does not keep the others.
 */
export function sweepBackupTemporaries(appHome: string, options: SweepOptions): BackupSweepResult {
  const self: SweepingProcess = {
    pid: process.pid,
    host: options.host ?? currentBackupWriter().host,
    now: options.now ?? Date.now(),
    isProcessAlive: options.isProcessAlive ?? isProcessAlive,
  }
  const result = {
    removed: 0,
    rolledForward: 0,
    interrupted: 0,
    bytes: 0,
    orphanSidecars: 0,
    uploads: 0,
    live: 0,
  }
  const dry = options.dryRun === true
  const leftovers = leftoversOf(appHome)
  const remove = (path: string) => {
    const bytes = bytesOf(path)
    if (!dry) rmSync(path, { recursive: true, force: true })
    result.bytes += bytes
  }
  const backups = backupsDirectoryOf(appHome)
  const names = leftovers.namesIn(backups)
  // The backup ids whose receipt is in place (read on first need): a staging left behind after its backup was
  // published and described is leftover cleanup, not an interrupted attempt (implementation gate nit).
  let publishedIds: Set<string> | undefined
  const isPublished = (backupId: string) => {
    publishedIds ??= new Set(
      names
        .filter((candidate) => candidate.endsWith(`.tar.gz${RECEIPT_SUFFIX}`))
        .flatMap((candidate) => {
          try {
            return [BackupReceiptSchema.parse(readJson(join(backups, candidate))).backupId]
          } catch {
            return []
          }
        }),
    )
    return publishedIds.has(backupId)
  }
  const sweepBackupEntry = (name: string, path: string): void => {
    const staging = STAGING.exec(name)
    if (staging !== null) {
      const attempt = readAttempt(path)
      const facts: TemporaryWriterFacts = {
        // Without attempt.json (a kill between mkdir and its write) nothing names the host: the age rule decides.
        pid: attempt === null ? null : attempt.writer.pid,
        host: attempt?.writer.host ?? null,
        lastChangedMs: lastChangedOf(path),
      }
      if (!temporaryWriterGone(facts, self)) {
        result.live++
        return
      }
      const receipt = readStagedReceipt(path)
      const decision = decideGoneStaging({
        receipt: receipt !== null,
        published: receipt !== null && stagedArchivePublished(backups, path, receipt),
      })
      if (decision === 'roll-forward' && receipt !== null) {
        if (!dry) {
          renameSync(join(path, 'receipt.json'), receiptPathOf(join(backups, receipt.fileName)))
          fsyncDirectory(backups)
          log.warn('rolled forward an interrupted backup publication', {
            backupId: receipt.backupId,
            path: join(backups, receipt.fileName),
          })
        }
        result.rolledForward++
        if (!dry) rmSync(path, { recursive: true, force: true })
        return
      }
      if (receipt === null && isPublished(attempt?.backupId ?? staging[1]!)) {
        remove(path)
        result.removed++
        return
      }
      if (!dry && attempt !== null)
        writeAttemptRecord(appHome, {
          recordVersion: 1,
          backupId: attempt.backupId,
          kind: attempt.kind,
          provider: attempt.provider,
          outcome: 'interrupted',
          phase: interruptedPhase({
            archive: existsSync(join(path, 'archive.tar.gz')),
            receipt: receipt !== null,
          }),
          fileName: attempt.fileName,
          startedAt: attempt.startedAt,
          endedAt: Math.max(attempt.startedAt, Math.floor(facts.lastChangedMs)),
          writer: attempt.writer,
          request: attempt.request,
          error: {
            code: 'backup-interrupted',
            message: `the writer (pid ${attempt.writer.pid} on ${attempt.writer.host}) stopped before the backup was published`,
          },
        })
      remove(path)
      result.interrupted++
      if (!dry)
        log.warn('removed an interrupted backup attempt', {
          backupId: attempt?.backupId ?? staging[1],
        })
      return
    }
    if (LEGACY_PIDLESS.some((pattern) => pattern.test(name))) {
      if (self.now - lastChangedOf(path) > 24 * 60 * 60 * 1000) {
        remove(path)
        result.removed++
      } else result.live++
      return
    }
    const pidNamed = PID_NAMED.map((pattern) => pattern.exec(name)).find((match) => match !== null)
    if (pidNamed !== undefined && pidNamed !== null) {
      if (
        temporaryWriterGone(
          { pid: Number(pidNamed[1]), host: null, lastChangedMs: lastChangedOf(path) },
          self,
        )
      ) {
        remove(path)
        result.removed++
      } else result.live++
      return
    }
    for (const suffix of [RECEIPT_SUFFIX, CHECK_SUFFIX])
      if (
        name.endsWith(`.tar.gz${suffix}`) &&
        !existsSync(join(backups, name.slice(0, -suffix.length)))
      ) {
        remove(path)
        result.orphanSidecars++
      }
  }
  for (const name of names) {
    const path = join(backups, name)
    leftovers.attempt(path, () => sweepBackupEntry(name, path))
  }
  if (!dry) boundAttemptRecords(appHome, leftovers)
  // RFC-715's restore temporaries in the installation home.
  const sweepHomeEntry = (name: string, path: string): void => {
    const pidNamed = HOME_PID_NAMED.map((pattern) => pattern.exec(name)).find(
      (match) => match !== null,
    )
    if (pidNamed !== undefined && pidNamed !== null) {
      if (
        temporaryWriterGone(
          { pid: Number(pidNamed[1]), host: null, lastChangedMs: lastChangedOf(path) },
          self,
        )
      ) {
        remove(path)
        result.removed++
      } else result.live++
      return
    }
    if (HOME_PIDLESS_CONFIG.test(name)) {
      if (options.underDaemonLock || self.now - lastChangedOf(path) > 24 * 60 * 60 * 1000) {
        remove(path)
        result.removed++
      } else result.live++
    }
  }
  for (const name of leftovers.namesIn(appHome)) {
    const path = join(appHome, name)
    leftovers.attempt(path, () => sweepHomeEntry(name, path))
  }
  // The HTTP upload area has one writer: the daemon's ingress. A daemon starting with the lock owns all of it.
  const uploads = join(appHome, '.restore-upload')
  if (options.underDaemonLock)
    for (const name of leftovers.namesIn(uploads)) {
      const path = join(uploads, name)
      leftovers.attempt(path, () => {
        remove(path)
        result.uploads++
      })
    }
  return Object.freeze({ ...result, failure: leftovers.firstStuck() })
}

/** The archive file name a receipt beside `archivePath` would carry (for readers that only have a path). */
export function receiptBeside(archivePath: string): BackupReceipt | null {
  try {
    const receipt = BackupReceiptSchema.parse(readJson(receiptPathOf(archivePath)))
    return receipt.fileName === basename(archivePath) ? receipt : null
  } catch {
    return null
  }
}
