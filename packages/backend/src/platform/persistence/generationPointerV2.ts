// RFC-395 II-b R2: dormant v2 authority. Existing v1 runtime stays unchanged until A.
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  GenerationPointerV2PayloadSchema,
  parseGenerationPointerV2,
  type GenerationPointerV2,
  type GenerationPointerV2Payload,
} from './generationPointerDocument'
import { canonicalSchemaJson, digestSchemaContract } from './schema/canonical'

export type PointerCrashPoint = 'temp-written' | 'temp-synced' | 'renamed' | 'directory-synced'

/** Deliberately no missing-pointer or epoch-1 fallback in the runtime-facing API. */
export function readGenerationPointerV2(pointerPath: string): GenerationPointerV2 {
  return parseGenerationPointerV2(readFileSync(pointerPath, 'utf8'))
}
function syncDirectory(directory: string): void {
  try {
    const descriptor = openSync(directory, 'r')
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
  } catch (error) {
    // Preserve the existing pointer adapter's Windows filesystem limitation.
    // File flush + atomic rename still apply; directory handles are not supported there.
    if (process.platform !== 'win32') throw error
  }
}
export function replaceGenerationPointerBytes(input: {
  readonly pointerPath: string
  readonly bytes: Uint8Array
  readonly onCrashPoint?: (point: PointerCrashPoint) => void
}): void {
  const directory = dirname(input.pointerPath)
  mkdirSync(directory, { recursive: true })
  const temporary = join(directory, `.database-generation-${crypto.randomUUID()}.tmp`)
  let renamed = false
  try {
    writeFileSync(temporary, input.bytes)
    input.onCrashPoint?.('temp-written')
    const descriptor = openSync(temporary, 'r+')
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    input.onCrashPoint?.('temp-synced')
    renameSync(temporary, input.pointerPath)
    renamed = true
    input.onCrashPoint?.('renamed')
    syncDirectory(directory)
    input.onCrashPoint?.('directory-synced')
  } finally {
    if (!renamed && existsSync(temporary)) unlinkSync(temporary)
  }
}
export function writeGenerationPointerV2(input: {
  readonly pointerPath: string
  readonly payload: GenerationPointerV2Payload
  readonly onCrashPoint?: (point: PointerCrashPoint) => void
}): GenerationPointerV2 {
  const payload = GenerationPointerV2PayloadSchema.parse(input.payload)
  const document = { payload, digest: digestSchemaContract(payload) }
  replaceGenerationPointerBytes({ ...input, bytes: Buffer.from(canonicalSchemaJson(document)) })
  const written = readGenerationPointerV2(input.pointerPath)
  if (
    written.digest !== document.digest ||
    canonicalSchemaJson(written) !== canonicalSchemaJson(document)
  )
    throw new Error('generation-pointer-readback-mismatch')
  return written
}
/** Caller closes connections and obtains the durable marker before invoking this rollback primitive. */
export function restorePreviousPointerBytes(input: {
  readonly pointerPath: string
  readonly previousBytes: Uint8Array | null
  readonly firstLiveWriteAt: number | null
}): void {
  if (input.firstLiveWriteAt !== null) throw new Error('generation-rollback-after-first-write')
  if (input.previousBytes !== null) {
    replaceGenerationPointerBytes({ pointerPath: input.pointerPath, bytes: input.previousBytes })
  } else if (existsSync(input.pointerPath)) {
    unlinkSync(input.pointerPath)
    syncDirectory(dirname(input.pointerPath))
  }
}

/**
 * Retain pointer bytes before activation so a failed move or restore can restore exact authority. Write-once and
 * durable before it becomes visible (RFC-715: the copy used to be written in place without fsync, so a crash could
 * leave a truncated retained pointer that every later call then kept): flushed temporary file, hard link to the final
 * name, directory fsync.
 */
export function retainGenerationPointer(pointerPath: string, operationId: string): void {
  const directory = dirname(pointerPath)
  const retained = join(directory, `.${operationId}-previous-pointer.json`)
  if (existsSync(retained) || !existsSync(pointerPath)) return
  const temporary = `${retained}.${crypto.randomUUID()}.tmp`
  writeFileSync(temporary, readFileSync(pointerPath), { flag: 'wx' })
  try {
    const descriptor = openSync(temporary, 'r+')
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    try {
      linkSync(temporary, retained)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    syncDirectory(directory)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
}
export function restoreRetainedGenerationPointer(pointerPath: string, operationId: string): void {
  replaceGenerationPointerBytes({
    pointerPath,
    bytes: readFileSync(join(dirname(pointerPath), `.${operationId}-previous-pointer.json`)),
  })
}
