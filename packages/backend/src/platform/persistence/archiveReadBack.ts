// RFC-716 — read-back of a written archive (kept out of `archive.ts`, whose surface RFC-572 locks: the tar spawn helpers).
import { createReadStream, lstatSync, readdirSync, readlinkSync } from 'node:fs'
import { join, posix } from 'node:path'
import { createGunzip } from 'node:zlib'
import { createSha256DigestBuilder } from '@/platform/contracts/hash'

// ---------------------------------------------------------------------------------------------------------------------
// RFC-716 — read-back of a written archive in ONE streaming pass: the compressed bytes are hashed (sha-256 — the value a
// restore operation records as `artifactDigest`), gunzip checks every member's CRC-32 and ISIZE (a flipped byte or a
// truncation fails here; `tar -t` misses a flipped byte, research P14), and the tar headers are walked so the entries
// can be compared with what was staged. The walk reads the three header dialects the platforms' tars write: ustar with
// its `prefix` field and pax extended headers (bsdtar on macOS and Windows' tar.exe), GNU long names (`L` / `K`, GNU tar
// on Linux), and base-256 sizes. macOS bsdtar stores a file's extended attributes as an AppleDouble `._<name>` entry.
// ---------------------------------------------------------------------------------------------------------------------

export type ArchiveEntryType = 'file' | 'directory' | 'symlink' | 'hardlink' | 'other'

export interface ArchiveEntry {
  readonly type: ArchiveEntryType
  readonly size: number
}

export interface ArchiveReadBack {
  /** `sha256:<hex>` of the archive file bytes. */
  readonly digest: string
  readonly sizeBytes: number
  /** Normalised paths (`a/b.txt`, no `./`, no trailing `/`; the root entry omitted). */
  readonly entries: ReadonlyMap<string, ArchiveEntry>
  /** The bytes of the members `capture` selected (small files such as `manifest.json`). */
  readonly captured: ReadonlyMap<string, Buffer>
}

export class ArchiveReadBackError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArchiveReadBackError'
  }
}

function normaliseEntryPath(raw: string): string {
  let path = raw.replaceAll('\\', '/')
  while (path.startsWith('./')) path = path.slice(2)
  while (path.endsWith('/')) path = path.slice(0, -1)
  return path === '.' ? '' : path
}

function cString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

function numeric(block: Buffer, start: number, length: number): number {
  const field = block.subarray(start, start + length)
  if ((field[0]! & 0x80) !== 0) {
    // GNU base-256: big-endian, the first byte's top bit is the marker.
    let value = field[0]! & 0x7f
    for (let index = 1; index < field.length; index++) value = value * 256 + field[index]!
    return value
  }
  const text = field
    .toString('ascii')
    .replace(/[\0 ]+$/g, '')
    .trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text))
    throw new ArchiveReadBackError(`tar header field is not octal: ${text}`)
  return parseInt(text, 8)
}

function headerChecksumOk(block: Buffer): boolean {
  const stored = numeric(block, 148, 8)
  let unsigned = 0
  for (let index = 0; index < 512; index++)
    unsigned += index >= 148 && index < 156 ? 32 : block[index]!
  return unsigned === stored
}

function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>()
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(32, offset)
    if (space === -1) break
    const length = Number(data.subarray(offset, space).toString('ascii'))
    if (!Number.isSafeInteger(length) || length <= 0)
      throw new ArchiveReadBackError('malformed pax record')
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1))
    offset += length
  }
  return records
}

/** An incremental tar header walker over the decompressed stream. */
class TarWalker {
  private buffer: Buffer = Buffer.alloc(0)
  private remaining = 0 // data bytes of the current entry still to read
  private padding = 0
  private capturing: { path: string; chunks: Buffer[] } | null = null
  private meta: { kind: 'pax' | 'gnu-name' | 'gnu-link'; chunks: Buffer[] } | null = null
  private pendingPath: string | null = null
  private pendingSize: number | null = null
  private zeroBlocks = 0
  ended = false
  readonly entries = new Map<string, ArchiveEntry>()
  readonly captured = new Map<string, Buffer>()

  constructor(private readonly capture: (path: string) => boolean) {}

  push(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.remaining > 0 || this.padding > 0) {
        if (this.buffer.length === 0) return
        if (this.remaining > 0) {
          const take = Math.min(this.remaining, this.buffer.length)
          const part = this.buffer.subarray(0, take)
          this.capturing?.chunks.push(Buffer.from(part))
          this.meta?.chunks.push(Buffer.from(part))
          this.buffer = this.buffer.subarray(take)
          this.remaining -= take
          if (this.remaining === 0) this.finishData()
          continue
        }
        const skip = Math.min(this.padding, this.buffer.length)
        this.buffer = this.buffer.subarray(skip)
        this.padding -= skip
        continue
      }
      if (this.ended) {
        this.buffer = Buffer.alloc(0) // record padding after the end-of-archive marker
        return
      }
      if (this.buffer.length < 512) return
      const block = this.buffer.subarray(0, 512)
      this.buffer = this.buffer.subarray(512)
      this.header(block)
    }
  }

  private finishData(): void {
    if (this.capturing !== null) {
      this.captured.set(this.capturing.path, Buffer.concat(this.capturing.chunks))
      this.capturing = null
    }
    if (this.meta !== null) {
      const data = Buffer.concat(this.meta.chunks)
      if (this.meta.kind === 'pax') {
        const records = paxRecords(data)
        if (records.has('path')) this.pendingPath = records.get('path')!
        if (records.has('size')) this.pendingSize = Number(records.get('size'))
      } else if (this.meta.kind === 'gnu-name') {
        const end = data.indexOf(0)
        this.pendingPath = data.subarray(0, end === -1 ? data.length : end).toString('utf8')
      }
      this.meta = null
    }
  }

  private header(block: Buffer): void {
    if (block.every((byte) => byte === 0)) {
      this.zeroBlocks++
      if (this.zeroBlocks >= 2) this.ended = true
      return
    }
    if (this.zeroBlocks > 0) throw new ArchiveReadBackError('data after a tar end-of-archive block')
    if (!headerChecksumOk(block)) throw new ArchiveReadBackError('tar header checksum mismatch')
    const typeflag = String.fromCharCode(block[156]!)
    let size = numeric(block, 124, 12)
    const magic = block.subarray(257, 262).toString('ascii')
    const name = cString(block, 0, 100)
    const prefix = magic === 'ustar' && block[262] === 0 ? cString(block, 345, 155) : ''
    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K') {
      this.remaining = size
      this.padding = (512 - (size % 512)) % 512
      this.meta =
        typeflag === 'x'
          ? { kind: 'pax', chunks: [] }
          : typeflag === 'L'
            ? { kind: 'gnu-name', chunks: [] }
            : typeflag === 'K'
              ? { kind: 'gnu-link', chunks: [] }
              : null // a global pax header changes no entry this walk reads
      if (size === 0) this.finishData()
      return
    }
    const rawPath = this.pendingPath ?? (prefix === '' ? name : `${prefix}/${name}`)
    if (this.pendingSize !== null) size = this.pendingSize
    this.pendingPath = null
    this.pendingSize = null
    const path = normaliseEntryPath(rawPath)
    const type: ArchiveEntryType =
      typeflag === '0' || typeflag === '\0' || typeflag === '7'
        ? 'file'
        : typeflag === '5'
          ? 'directory'
          : typeflag === '2'
            ? 'symlink'
            : typeflag === '1'
              ? 'hardlink'
              : 'other'
    if (path !== '') this.entries.set(path, { type, size: type === 'file' ? size : 0 })
    // Only regular files carry data (a hard link's or symlink's size field is 0 in every dialect read here).
    const dataSize = type === 'file' || type === 'other' ? size : 0
    this.remaining = dataSize
    this.padding = (512 - (dataSize % 512)) % 512
    if (dataSize > 0 && type === 'file' && this.capture(path)) this.capturing = { path, chunks: [] }
    else if (dataSize === 0 && type === 'file' && this.capture(path))
      this.captured.set(path, Buffer.alloc(0))
  }

  finish(): void {
    if (this.remaining > 0 || this.meta !== null)
      throw new ArchiveReadBackError('tar stream ended inside an entry')
    if (!this.ended && this.zeroBlocks === 0)
      throw new ArchiveReadBackError('tar stream ended without its end-of-archive marker')
  }
}

/**
 * Read a `.tar.gz` back in one pass. Throws `ArchiveReadBackError` (or the zlib error: `incorrect data check`,
 * `unexpected end of file`) when the bytes are not a complete, intact archive.
 */
export async function readBackTarGz(
  path: string,
  options: {
    /** Which members' bytes to keep (small files). */
    readonly capture?: (entryPath: string) => boolean
    /** Called once after the first chunk (RFC-716's kill-matrix checkpoint "during read-back"). */
    readonly afterFirstChunk?: () => Promise<void>
  } = {},
): Promise<ArchiveReadBack> {
  const hash = createSha256DigestBuilder()
  const walker = new TarWalker(options.capture ?? (() => false))
  let sizeBytes = 0
  const source = createReadStream(path, { highWaterMark: 1024 * 1024 })
  const gunzip = createGunzip()
  source.on('data', (chunk) => {
    const bytes = chunk as Buffer
    sizeBytes += bytes.byteLength
    hash.update(bytes)
  })
  source.on('error', (error) => gunzip.destroy(error))
  const sourceDone = new Promise<void>((resolveDone, rejectDone) => {
    source.on('close', () => resolveDone())
    source.on('error', rejectDone)
  })
  source.pipe(gunzip)
  let first = true
  try {
    for await (const chunk of gunzip) {
      walker.push(chunk as Buffer)
      if (first) {
        first = false
        await options.afterFirstChunk?.()
      }
    }
  } catch (error) {
    source.destroy()
    throw new ArchiveReadBackError(
      `archive is not intact: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  await sourceDone
  walker.finish()
  return Object.freeze({
    digest: `sha256:${hash.digestHex()}`,
    sizeBytes,
    entries: walker.entries,
    captured: walker.captured,
  })
}

/** The staged inventory: every entry under `root` by its archive path (lstat; symlinks are not followed). */
export function archiveInventoryOf(
  root: string,
): Map<string, ArchiveEntry & { readonly link?: string }> {
  const inventory = new Map<string, ArchiveEntry & { readonly link?: string }>()
  const walk = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory)) {
      const absolute = join(directory, name)
      const relative = prefix === '' ? name : `${prefix}/${name}`
      const stat = lstatSync(absolute)
      if (stat.isSymbolicLink())
        inventory.set(relative, { type: 'symlink', size: 0, link: readlinkSync(absolute) })
      else if (stat.isDirectory()) {
        inventory.set(relative, { type: 'directory', size: 0 })
        walk(absolute, relative)
      } else if (stat.isFile()) inventory.set(relative, { type: 'file', size: stat.size })
      else inventory.set(relative, { type: 'other', size: 0 })
    }
  }
  walk(root, '')
  return inventory
}

/** macOS bsdtar's AppleDouble member for a file's extended attributes (`._<name>` beside `<name>`). */
function isAppleDoubleOf(path: string, inventory: ReadonlyMap<string, unknown>): boolean {
  // Member names inside a tar are POSIX paths on every platform.
  const base = posix.basename(path)
  if (!base.startsWith('._')) return false
  const directory = posix.dirname(path)
  const original = directory === '.' ? base.slice(2) : posix.join(directory, base.slice(2))
  return inventory.has(original)
}

/** Every difference between the staged inventory and the archive's entries (empty: they agree). */
export function compareArchiveInventory(
  staged: ReadonlyMap<string, ArchiveEntry>,
  archived: ReadonlyMap<string, ArchiveEntry>,
): string[] {
  const problems: string[] = []
  for (const [path, entry] of staged) {
    const found = archived.get(path)
    if (found === undefined) {
      problems.push(`missing from the archive: ${path}`)
      continue
    }
    if (entry.type === 'file' && found.type === 'hardlink') continue
    if (found.type !== entry.type)
      problems.push(`${path}: ${found.type} in the archive, ${entry.type} staged`)
    else if (entry.type === 'file' && found.size !== entry.size)
      problems.push(`${path}: ${found.size} bytes in the archive, ${entry.size} staged`)
  }
  for (const [path, entry] of archived) {
    if (staged.has(path)) continue
    if (entry.type === 'file' && isAppleDoubleOf(path, staged)) continue
    problems.push(`not staged but in the archive: ${path}`)
  }
  return problems
}
