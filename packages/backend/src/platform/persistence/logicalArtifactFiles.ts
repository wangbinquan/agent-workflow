// RFC-349 — the durable files of a logical backup: chunks and manifests, written once and read back checked. Their format is
// `logicalDatabaseArtifact.ts`.

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  checkedLogicalTableChunk,
  LogicalDatabaseCodecError,
  LogicalTableIdSchema,
  verifyLogicalArtifactManifest,
  verifyLogicalTableChunk,
  type LogicalDatabaseArtifactManifest,
  type LogicalTableChunk,
} from './logicalDatabaseArtifact'
import { canonicalSchemaJson, type LogicalTableContract } from './schemaContract'

function fsyncDirectory(path: string): void {
  try {
    const handle = openSync(path, 'r')
    try {
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
  } catch {
    // Directory fsync is unavailable on some Windows/filesystem combinations.
  }
}

export interface DurableLogicalArtifactSyncMechanics {
  readonly open: (path: string, flags: 'r+') => number
  readonly fsync: (handle: number) => void
  readonly close: (handle: number) => void
}

const DEFAULT_DURABLE_LOGICAL_ARTIFACT_SYNC_MECHANICS: DurableLogicalArtifactSyncMechanics = {
  open: openSync,
  fsync: fsyncSync,
  close: closeSync,
}

function durableWriteOnce(
  path: string,
  body: string,
  syncMechanics: DurableLogicalArtifactSyncMechanics = DEFAULT_DURABLE_LOGICAL_ARTIFACT_SYNC_MECHANICS,
): void {
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path)) {
    if (readFileSync(path, 'utf8') === body) return
    throw new LogicalDatabaseCodecError(
      'logical-artifact-conflict',
      `logical database artifact conflicts with an existing checkpoint: ${path}`,
    )
  }
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID()}`
  let installed = false
  try {
    writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    // FlushFileBuffers on Windows requires a write-capable handle. The file is
    // already exclusively created above, so r+ preserves write-once semantics.
    const handle = syncMechanics.open(temporary, 'r+')
    try {
      syncMechanics.fsync(handle)
    } finally {
      syncMechanics.close(handle)
    }
    renameSync(temporary, path)
    installed = true
    fsyncDirectory(dirname(path))
  } finally {
    if (!installed && existsSync(temporary)) unlinkSync(temporary)
  }
}

export function writeDurableLogicalArtifact(
  path: string,
  value: unknown,
  syncMechanics: DurableLogicalArtifactSyncMechanics = DEFAULT_DURABLE_LOGICAL_ARTIFACT_SYNC_MECHANICS,
): string {
  const body = canonicalSchemaJson(value)
  durableWriteOnce(path, body, syncMechanics)
  return `sha256:${sha256Hex(body)}`
}

export function logicalChunkPath(
  operationRoot: string,
  table: LogicalTableContract,
  chunkIndex: number,
): string {
  const area = table.disposition === 'ARCHIVE_THEN_OMIT' ? 'legacy-archive' : 'chunks'
  return join(operationRoot, area, table.id, `chunk-${String(chunkIndex).padStart(8, '0')}.json`)
}

export interface PersistedLogicalTableChunk {
  readonly path: string
  /** The verified, canonical chunk exactly as written. */
  readonly chunk: LogicalTableChunk
  readonly bytes: number
}

/**
 * 写一块并把**写下去的那一份**原样交回。
 *
 * 拷贝循环此前的写法是 `write` 之后再 `readLogicalTableChunk(path)` 读回来——同一块因此要
 * 被 `JSON.parse` + Zod 校验 + 摘要各多做一遍。实测（250 行）：普通块 write 4.1ms /
 * readback 3.0ms，`tasks` 这种 70 列的宽表 write 32.3ms / readback 23.3ms。一次全量迁移
 * 有 5 万多块，读回这一步既是**四成**的同步耗时，也是同样比例的临时字符串垃圾——而它证明
 * 不了什么：文件刚 fsync 完，读回来命中的是页缓存。
 *
 * 写路径本来就在 `verifyLogicalTableChunk` 里做了 Zod + 摘要校验，`durableWriteOnce` 又对
 * 已存在的文件逐字节比对（不一致直接判冲突），所以交回内存里那一份与读回来完全等价。
 */
export function persistLogicalTableChunk(
  operationRoot: string,
  chunk: LogicalTableChunk,
): PersistedLogicalTableChunk {
  const verified = checkedLogicalTableChunk(chunk)
  const table = LogicalTableIdSchema.parse(verified.payload.table)
  const area = verified.payload.disposition === 'ARCHIVE_THEN_OMIT' ? 'legacy-archive' : 'chunks'
  const path = join(
    operationRoot,
    area,
    table,
    `chunk-${String(verified.payload.chunkIndex).padStart(8, '0')}.json`,
  )
  const body = canonicalSchemaJson(verified)
  durableWriteOnce(path, body)
  return { path, chunk: verified, bytes: Buffer.byteLength(body, 'utf8') }
}

export function writeLogicalTableChunk(operationRoot: string, chunk: LogicalTableChunk): string {
  return persistLogicalTableChunk(operationRoot, chunk).path
}

export function readLogicalTableChunk(path: string): LogicalTableChunk {
  try {
    return verifyLogicalTableChunk(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if (error instanceof LogicalDatabaseCodecError) throw error
    throw new LogicalDatabaseCodecError(
      'logical-artifact-corrupt',
      `logical database chunk is unreadable: ${path}`,
    )
  }
}

export function writeLogicalArtifactManifest(
  operationRoot: string,
  manifest: LogicalDatabaseArtifactManifest,
): string {
  const path = join(operationRoot, 'logical-manifest.json')
  durableWriteOnce(path, canonicalSchemaJson(verifyLogicalArtifactManifest(manifest)))
  return path
}

export function readLogicalArtifactManifest(path: string): LogicalDatabaseArtifactManifest {
  try {
    return verifyLogicalArtifactManifest(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if (error instanceof LogicalDatabaseCodecError) throw error
    throw new LogicalDatabaseCodecError(
      'logical-artifact-corrupt',
      `logical database manifest is unreadable: ${path}`,
    )
  }
}

export function logicalArtifactFileDigest(path: string): string {
  return `sha256:${sha256Hex(readFileSync(path))}`
}
