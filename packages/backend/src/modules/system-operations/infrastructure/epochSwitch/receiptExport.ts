// RFC-395 V3-R: the receipts of a validated run, exported once. RFC-637: page by page, so that no
// string, buffer, database value or journal artifact grows with the rows of the run — the format
// before it nested every file in one JSON string, past the 2^31−1 characters a string can hold.
import {
  link,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { createSha256DigestBuilder } from '@/platform/contracts/hash'
import { bytesDigest } from '@/platform/persistence/migration/conversion/digest'
import { createFileDigestInput } from '@/platform/persistence/migration/fileDigestInput'
import type { MigrationProgressCallback } from '@/platform/persistence/migration/run/progress'
import type {
  ConversionTargetConnection,
  EpochSwitchArtifactPort,
  MigrationReceiptBundle,
  ReceiptExport,
} from '@/platform/persistence/migration/run/types'
import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import type { MigrationMetaStore } from './metaStore'
import { syncEpochDirectory } from './fileJournal'

export const RECEIPT_EXPORT_FORMAT = 'migration-receipt-export@2'
/** Named after the format, so an export of another format never meets these files (§3.3). */
export const RECEIPT_EXPORT_DIRECTORY = 'receipt-export-v2'
const ROW_FILES = [
  'units.ndjson',
  'records.ndjson',
  'restrictions.ndjson',
  'dispositions.ndjson',
  'artifacts.ndjson',
] as const
type RowFile = (typeof ROW_FILES)[number]
export type ReceiptExportFile = 'receipt.json' | RowFile
/** A manifest is about a kilobyte; anything larger stored as an export is an earlier format. */
const MANIFEST_LIMIT = 64 * 1024
/** Lines are handed to the file in chunks of about this many characters. */
const CHUNK_CHARACTERS = 1024 * 1024
/** Bytes compared per read when a file is checked against the start of another. */
const COMPARE_BYTES = 4 * 1024 * 1024

const FileEntrySchema = z.strictObject({
  bytes: z.number().int().nonnegative(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  rows: z.number().int().nonnegative().nullable(),
})
type FileEntry = z.infer<typeof FileEntrySchema>
export const ReceiptExportManifestSchema = z.strictObject({
  files: z.strictObject({
    'artifacts.ndjson': FileEntrySchema,
    'dispositions.ndjson': FileEntrySchema,
    'receipt.json': FileEntrySchema,
    'records.ndjson': FileEntrySchema,
    'restrictions.ndjson': FileEntrySchema,
    'units.ndjson': FileEntrySchema,
  }),
  format: z.literal(RECEIPT_EXPORT_FORMAT),
  /** How the target orders the keys the lines follow (§2.2). Informational only. */
  order: z.strictObject({ provider: z.enum(['sqlite', 'postgresql']), collation: z.string() }),
  runId: z.string().min(1),
})
export type ReceiptExportManifest = z.infer<typeof ReceiptExportManifestSchema>

/** The manifest an export row holds, or null when the row holds an export of an earlier format. */
export function parseReceiptExportManifest(bytes: Uint8Array | null): ReceiptExportManifest | null {
  if (!bytes || bytes.byteLength > MANIFEST_LIMIT) return null
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    return null
  }
  const parsed = ReceiptExportManifestSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * §3.3 / §3.4: where the files go. A local deployment writes them under its operation root; a
 * hosted one streams them into the operation's (unregistered) artifact store. Without a store
 * only the digests are computed.
 */
export type ReceiptExportDestination =
  | { readonly kind: 'operation-root'; readonly operationRoot: string }
  | { readonly kind: 'artifact-port'; readonly artifacts: EpochSwitchArtifactPort | undefined }

/** One line per row: canonical JSON without whitespace, as `migration-receipt-export@1` wrote. */
function receiptLine(row: unknown): string {
  return `${JSON.stringify(JSON.parse(canonicalSchemaJson(row)))}\n`
}
async function* single(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes
}
/** The lines of `rows`, a chunk of about a megabyte at a time; `count.rows` follows them. */
async function* receiptLines(
  rows: AsyncIterable<unknown>,
  count: { rows: number },
  report: () => void,
): AsyncGenerator<Uint8Array> {
  let pending: string[] = []
  let size = 0
  for await (const row of rows) {
    const text = receiptLine(row)
    pending.push(text)
    size += text.length
    count.rows++
    if (size >= CHUNK_CHARACTERS) {
      yield Buffer.from(pending.join(''))
      pending = []
      size = 0
      report()
    }
  }
  if (pending.length) yield Buffer.from(pending.join(''))
}

interface Written {
  readonly digest: string
  readonly bytes: number
}
interface ReceiptSink {
  /** Stores one file; `committed` is the entry an existing manifest has for it. */
  file(
    name: ReceiptExportFile,
    chunks: AsyncIterable<Uint8Array>,
    committed: FileEntry | undefined,
  ): Promise<Written>
  /** After the manifest: the export's own digest file, and the path the export row records. */
  finish(digest: string): Promise<string | null>
}
const conflict = (where: string) => new Error(`v3-receipt-export-conflict: ${where}`)

/** Fills `buffer` from `position` up to `size` bytes; fewer only at the end of the file. */
async function readAt(
  handle: FileHandle,
  buffer: Buffer,
  size: number,
  position: number,
): Promise<number> {
  let read = 0
  while (read < size) {
    const { bytesRead } = await handle.read(buffer, read, size - read, position + read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  return read
}
/** Whether the first `length` bytes of `longer` are exactly the bytes of `shorter`. */
async function startsWith(longer: string, shorter: string, length: number): Promise<boolean> {
  const left = await open(longer, 'r')
  try {
    const right = await open(shorter, 'r')
    try {
      const a = Buffer.allocUnsafe(COMPARE_BYTES)
      const b = Buffer.allocUnsafe(COMPARE_BYTES)
      for (let position = 0; position < length; position += COMPARE_BYTES) {
        const size = Math.min(COMPARE_BYTES, length - position)
        if (
          (await readAt(left, a, size, position)) !== size ||
          (await readAt(right, b, size, position)) !== size ||
          !a.subarray(0, size).equals(b.subarray(0, size))
        )
          return false
      }
      return true
    } finally {
      await right.close()
    }
  } finally {
    await left.close()
  }
}

/** §3.3: files under the operation root, each written once. */
function operationRootSink(directory: string): ReceiptSink {
  const digestInput = createFileDigestInput()
  const fileDigest = async (path: string) => {
    const hash = createSha256DigestBuilder()
    await digestInput.update(hash, path)
    return `sha256:${hash.digestHex()}`
  }
  const writeOnce = async (
    path: string,
    chunks: AsyncIterable<Uint8Array>,
    committed: FileEntry | undefined,
  ): Promise<Written> => {
    const temporary = `${path}.${crypto.randomUUID()}.tmp`
    const hash = createSha256DigestBuilder()
    let bytes = 0
    try {
      const handle = await open(temporary, 'wx')
      try {
        for await (const chunk of chunks) {
          for (let offset = 0; offset < chunk.byteLength; ) {
            const { bytesWritten } = await handle.write(
              chunk,
              offset,
              chunk.byteLength - offset,
              bytes + offset,
            )
            offset += bytesWritten
          }
          hash.update(chunk)
          bytes += chunk.byteLength
        }
        await handle.sync()
      } finally {
        await handle.close()
      }
      const digest = `sha256:${hash.digestHex()}`
      // A committed manifest decides before a file of the export is touched.
      if (committed && (committed.digest !== digest || committed.bytes !== bytes))
        throw conflict(path)
      try {
        await link(temporary, path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const present = (await stat(path)).size
        if (present === bytes) {
          if ((await fileDigest(path)) !== digest) throw conflict(path)
        } else if (present < bytes && (await startsWith(temporary, path, present))) {
          // The same bytes cut short: what an interrupted write leaves. Completed in place.
          await rename(temporary, path)
        } else throw conflict(path)
      }
      syncEpochDirectory(dirname(path))
      return { digest, bytes }
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
  }
  return {
    file: (name, chunks, committed) => writeOnce(join(directory, name), chunks, committed),
    async finish(digest) {
      await writeOnce(
        join(directory, 'receipt.digest'),
        single(Buffer.from(`${digest}\n`)),
        undefined,
      )
      return directory
    },
  }
}
/** §3.4: files in the operation's artifact store (hosted), or digests only. */
function artifactSink(artifacts: EpochSwitchArtifactPort | undefined, runId: string): ReceiptSink {
  return {
    async file(name, chunks, committed) {
      const hash = createSha256DigestBuilder()
      let bytes = 0
      async function* counted(): AsyncGenerator<Uint8Array> {
        for await (const chunk of chunks) {
          hash.update(chunk)
          bytes += chunk.byteLength
          yield chunk
        }
      }
      let stored: string | null = null
      if (artifacts)
        stored = await artifacts.put(`runs/${runId}/${RECEIPT_EXPORT_DIRECTORY}/${name}`, counted())
      else
        for await (const _chunk of counted()) {
          // No store to keep the bytes in: only the digest is wanted.
        }
      const digest = `sha256:${hash.digestHex()}`
      if (
        (stored !== null && stored !== digest) ||
        (committed && (committed.digest !== digest || committed.bytes !== bytes))
      )
        throw conflict(name)
      return { digest, bytes }
    },
    finish: async () => null,
  }
}
/** §3.3: the export's directory, made durable in its parents, without an earlier attempt's temporaries. */
async function prepareDirectory(directory: string): Promise<void> {
  for (const path of [dirname(dirname(directory)), dirname(directory), directory]) {
    await mkdir(path, { recursive: true })
    syncEpochDirectory(dirname(path))
  }
  // An interrupted export leaves its temporary file behind, as large as the file it was writing.
  // The run's operation is locked while it exports, so nothing else writes here.
  for (const name of await readdir(directory))
    if (name.endsWith('.tmp')) await rm(join(directory, name), { force: true })
}

export async function exportMigrationReceipts(input: {
  target: ConversionTargetConnection
  meta: MigrationMetaStore
  runId: string
  destination: ReceiptExportDestination
  /** §3.5: whether the operation journal already holds this run's `receipt-export.json`. */
  published: boolean
  progress?: MigrationProgressCallback
}): Promise<ReceiptExport> {
  const { meta, runId } = input
  const run = await meta.migrationRun(runId)
  if (!run?.validation?.passed || !['validated', 'activated', 'retired'].includes(run.state))
    throw new Error('v3-receipt-export-before-validation')
  // The bytes are read only when they can be a manifest: an export of the earlier format holds the
  // whole document, up to a gigabyte, and is never needed in memory (implementation gate P2-2).
  const head = await meta.receiptExportHead(runId)
  let existing =
    head && head.size !== null && head.size <= MANIFEST_LIMIT
      ? await meta.receiptExport(runId)
      : null
  const committed = existing ? parseReceiptExportManifest(existing.bytes) : null
  // §3.5: an activated or retired run keeps its export as it is, and so does an export of an
  // earlier format that the journal already holds (the activation binds its digest).
  if (head && (run.state !== 'validated' || (committed === null && input.published)))
    return { digest: head.digest, path: head.path }
  if (head && committed === null) {
    // An earlier format nothing outside the target holds yet: v0.20.0 stored it, then could not
    // publish it (a hosted callback takes 32 MiB at most). It is exported again in this format.
    await input.target.transaction((tx) => meta.withConnection(tx).discardExport(runId))
    existing = null
  }
  let sink: ReceiptSink
  if (input.destination.kind === 'operation-root') {
    const directory = join(input.destination.operationRoot, 'runs', runId, RECEIPT_EXPORT_DIRECTORY)
    await prepareDirectory(directory)
    sink = operationRootSink(directory)
  } else sink = artifactSink(input.destination.artifacts, runId)
  const bundle: MigrationReceiptBundle = {
    version: 2,
    run: { ...run, receiptExportDigest: null },
    tableReceipts: await meta.tableReceipts(runId),
    identityHighWater: await meta.identityHighWater(runId),
  }
  input.progress?.({ phase: 'validation', detail: 'receipt export receipt.json', boundary: true })
  const receipt = await sink.file(
    'receipt.json',
    single(Buffer.from(canonicalSchemaJson(bundle))),
    committed?.files['receipt.json'],
  )
  input.progress?.({
    phase: 'validation',
    detail: 'receipt export receipt.json',
    completed: 1,
    unit: 'files',
    boundary: true,
  })
  const files: Record<ReceiptExportFile, FileEntry> = {
    'receipt.json': { ...receipt, rows: null },
    'units.ndjson': { digest: '', bytes: 0, rows: 0 },
    'records.ndjson': { digest: '', bytes: 0, rows: 0 },
    'restrictions.ndjson': { digest: '', bytes: 0, rows: 0 },
    'dispositions.ndjson': { digest: '', bytes: 0, rows: 0 },
    'artifacts.ndjson': { digest: '', bytes: 0, rows: 0 },
  }
  const rows: Record<RowFile, () => AsyncIterable<unknown>> = {
    'units.ndjson': () => meta.units(runId),
    'records.ndjson': () => meta.records(runId),
    'restrictions.ndjson': () => meta.restrictionRows(runId),
    'dispositions.ndjson': () => meta.dispositions({ runId }),
    'artifacts.ndjson': () => meta.artifacts({ runId }),
  }
  for (const name of ROW_FILES) {
    const detail = `receipt export ${name}`
    const count = { rows: 0 }
    const report = () =>
      input.progress?.({ phase: 'validation', detail, completed: count.rows, unit: 'rows' })
    input.progress?.({ phase: 'validation', detail, completed: 0, unit: 'rows', boundary: true })
    const written = await sink.file(
      name,
      receiptLines(rows[name](), count, report),
      committed?.files[name],
    )
    files[name] = { ...written, rows: count.rows }
    input.progress?.({
      phase: 'validation',
      detail,
      completed: count.rows,
      unit: 'rows',
      boundary: true,
    })
  }
  const keyOrder = persistenceDialect(input.target.provider).keyOrder
  // Parsed so that a file the loop above missed cannot be stored with its placeholder entry.
  const manifest: ReceiptExportManifest = ReceiptExportManifestSchema.parse({
    files,
    format: RECEIPT_EXPORT_FORMAT,
    order: {
      provider: input.target.provider,
      collation:
        'fixed' in keyOrder
          ? keyOrder.fixed
          : String((await input.target.execute(keyOrder.query))[0]?.collation ?? ''),
    },
    runId,
  })
  const bytes = Buffer.from(canonicalSchemaJson(manifest))
  const digest = bytesDigest(bytes)
  if (
    existing &&
    (existing.digest !== digest || !existing.bytes || !Buffer.from(existing.bytes).equals(bytes))
  )
    throw new Error('v3-receipt-export-conflict')
  const path = await sink.finish(digest)
  await input.target.transaction((tx) =>
    meta.withConnection(tx).saveExport(runId, { digest, path, bytes }),
  )
  return { digest, path }
}
