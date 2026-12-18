// RFC-718 — read one hosted backup archive object back. The object client checks the size and SHA-256 of a download
// when the stream ends (`platform/crewstation/objectStorage.ts`), against the object's upload receipt:
//   · a backup downloads its object once before it becomes ready and discards the bytes (`downloadHostedBackupObject`,
//     `databaseBackups.ts`) — the local archive was read back by RFC-716 before the upload, and the same digest means
//     the same bytes, so no disposable file and no second walk;
//   · the catalog's verify downloads it into a disposable file and runs RFC-716's one-pass read-back
//     (`platform/persistence/archiveReadBack.ts`: gzip CRC and length, tar walk) with `manifest.json` and the hosted
//     sidecar captured, then compares them with the catalog row (`readBackHostedBackupObject`, `databaseBackupCatalog.ts`).
import { mkdtempSync, rmSync } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  CrewStationStreamObjectStorage,
  HostedStoredObject,
} from '@/platform/crewstation/objectStorage'
import { CrewStationApiError } from '@/platform/crewstation/platformApi'
import { readBackTarGz } from '@/platform/persistence/archiveReadBack'
import { canonicalSchemaJson } from '@/platform/persistence/schemaContract'
import { HOSTED_BACKUP_SIDECAR, HostedBackupSidecar } from './databaseBackupFormat'

const MANIFEST = 'manifest.json'

/** The parts of the archive's manifest a hosted restore accepts (`databaseRestoreArtifact.ts`). */
const HostedArchiveManifest = z
  .object({
    manifestVersion: z.literal(2),
    includesWorktrees: z.literal(false),
    database: z
      .object({
        format: z.literal('agent-workflow-logical-database-v1'),
        provider: z.literal('postgresql'),
        sourceGenerationId: z.string().min(1),
        schemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        logicalPath: z.literal('database/logical'),
        rawSqlitePath: z.null(),
      })
      .passthrough(),
  })
  .passthrough()

/** The object no longer exists in object storage. */
export class HostedBackupArchiveUnavailableError extends Error {
  constructor() {
    super('hosted-backup-archive-unavailable')
    this.name = 'HostedBackupArchiveUnavailableError'
  }
}

/** The object exists but its bytes are not the recorded archive, or not an intact hosted backup archive. */
export class HostedBackupArchiveDamagedError extends Error {
  constructor(readonly reason: string) {
    super(`hosted-backup-archive-damaged: ${reason}`)
    this.name = 'HostedBackupArchiveDamagedError'
  }
}

export interface HostedBackupArchiveFacts {
  readonly sidecar: HostedBackupSidecar
  /** The sidecar exactly as archived (canonical JSON). */
  readonly sidecarText: string
  readonly manifest: z.infer<typeof HostedArchiveManifest>
  readonly entries: number
}

const DOWNLOAD_FAILURES = new Set([
  'hosted-object-download-receipt-mismatch',
  'hosted-object-download-content-mismatch',
])

const damagedByDownload = (error: unknown): HostedBackupArchiveDamagedError | null =>
  error instanceof Error && DOWNLOAD_FAILURES.has(error.message)
    ? new HostedBackupArchiveDamagedError(error.message)
    : null

/** A failed download as this module's errors: the platform's 404 is a missing object, a size or digest mismatch at the end
 * of the stream is a damaged one, anything else (network, platform outage) is returned unchanged. */
const downloadFailure = (error: unknown): unknown =>
  error instanceof CrewStationApiError && error.status === 404
    ? new HostedBackupArchiveUnavailableError()
    : (damagedByDownload(error) ?? error)

/** Read a download to its end without keeping it (the client's size and digest check runs at the end). */
async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader()
  try {
    for (;;) if ((await reader.read()).done) break
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/**
 * Download `object` once, to its end, and discard it: the object client checks its size and SHA-256 against the upload
 * receipt when the stream ends. Throws like `readBackHostedBackupObject`'s download.
 */
export async function downloadHostedBackupObject(input: {
  readonly objects: Pick<CrewStationStreamObjectStorage, 'open'>
  readonly object: HostedStoredObject
}): Promise<void> {
  try {
    await drain(await input.objects.open(input.object))
  } catch (error) {
    throw downloadFailure(error)
  }
}

async function download(stream: ReadableStream<Uint8Array>, path: string): Promise<void> {
  const file = await openFile(path, 'wx', 0o600)
  const reader = stream.getReader()
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      let offset = 0
      while (offset < chunk.value.byteLength) {
        const { bytesWritten } = await file.write(
          chunk.value,
          offset,
          chunk.value.byteLength - offset,
        )
        if (bytesWritten === 0) throw new Error('hosted-backup-read-back-write-stalled')
        offset += bytesWritten
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
    await file.close()
  }
}

/**
 * Download `object` and read it back once. Throws `HostedBackupArchiveUnavailableError` when the object is gone (the
 * platform answers 404), `HostedBackupArchiveDamagedError` when the bytes or the archive are not what the object
 * records, and any other error (network, platform outage) unchanged.
 */
export async function readBackHostedBackupObject(input: {
  readonly objects: Pick<CrewStationStreamObjectStorage, 'open'>
  readonly object: HostedStoredObject
  readonly workDirectory?: string
}): Promise<HostedBackupArchiveFacts> {
  const directory = mkdtempSync(join(input.workDirectory ?? tmpdir(), 'aw-hosted-backup-read-'))
  try {
    const path = join(directory, 'backup.tar.gz')
    try {
      await download(await input.objects.open(input.object), path)
    } catch (error) {
      throw downloadFailure(error)
    }
    let readBack
    try {
      readBack = await readBackTarGz(path, {
        capture: (entry) => entry === MANIFEST || entry === HOSTED_BACKUP_SIDECAR,
      })
    } catch (error) {
      throw new HostedBackupArchiveDamagedError(
        error instanceof Error ? error.message : String(error),
      )
    }
    if (
      readBack.digest !== `sha256:${input.object.sha256}` ||
      readBack.sizeBytes !== input.object.size
    )
      throw new HostedBackupArchiveDamagedError('the archive bytes differ from the object record')
    const manifestBytes = readBack.captured.get(MANIFEST)
    const sidecarBytes = readBack.captured.get(HOSTED_BACKUP_SIDECAR)
    if (manifestBytes === undefined)
      throw new HostedBackupArchiveDamagedError('the archive has no manifest.json')
    if (sidecarBytes === undefined)
      throw new HostedBackupArchiveDamagedError(`the archive has no ${HOSTED_BACKUP_SIDECAR}`)
    let manifest: z.infer<typeof HostedArchiveManifest>
    let sidecar: HostedBackupSidecar
    const sidecarText = sidecarBytes.toString('utf8')
    try {
      manifest = HostedArchiveManifest.parse(JSON.parse(manifestBytes.toString('utf8')))
      sidecar = HostedBackupSidecar.parse(JSON.parse(sidecarText))
    } catch {
      throw new HostedBackupArchiveDamagedError(
        'the archive manifest or hosted sidecar is not a hosted backup',
      )
    }
    if (sidecarText !== canonicalSchemaJson(sidecar))
      throw new HostedBackupArchiveDamagedError('the hosted sidecar is not canonical')
    if (
      manifest.database.sourceGenerationId !== sidecar.sourceGenerationId ||
      manifest.database.schemaDigest !== sidecar.schemaDigest
    )
      throw new HostedBackupArchiveDamagedError(
        'the archive manifest and the hosted sidecar disagree',
      )
    return Object.freeze({ sidecar, sidecarText, manifest, entries: readBack.entries.size })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
