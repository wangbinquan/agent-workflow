// RFC-349 — durable filesystem adapter for migration chunks, manifests and
// receipts. Application code never derives or reads these physical paths.

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { ZodType } from 'zod'
import type { DatabaseMigrationArtifactStorePort } from '../application/ports/databaseMigrationArtifactStore'
import {
  DatabaseMigrationFailureDetailSchema,
  DatabaseMigrationTextReplacementsSchema,
} from '../domain/databaseMigration'
import { digestDatabaseArtifact } from '@/platform/persistence/generationStore'
import {
  persistLogicalTableChunk,
  writeDurableLogicalArtifact,
  writeLogicalArtifactManifest,
} from '@/platform/persistence/logicalArtifactFiles'

/** RFC-713: the failure detail's file, beside the operation's `manifest.json` (which it never changes). */
export const DATABASE_MIGRATION_FAILURE_DETAIL_FILE = 'failure-detail.json'
/** RFC-746: the rows a person chose to have replaced; it stands there too, and for the same reason. */
export const DATABASE_MIGRATION_TEXT_REPLACEMENTS_FILE = 'text-replacements.json'

function fsyncPath(path: string): void {
  // FlushFileBuffers on Windows needs a write-capable handle (see the manifest store).
  const handle = openSync(path, 'r+')
  try {
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }
}

/** Durable replace: temporary file, fsync, rename, directory fsync where the platform has it. */
function replaceDurably(directory: string, name: string, body: string): void {
  const temporary = join(
    directory,
    `.${name}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID()}`,
  )
  let replaced = false
  try {
    writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    fsyncPath(temporary)
    renameSync(temporary, join(directory, name))
    replaced = true
    try {
      fsyncPath(directory)
    } catch {
      // Directory fsync is not available on every Windows/filesystem pair.
    }
  } finally {
    if (!replaced && existsSync(temporary)) unlinkSync(temporary)
  }
}

export function createFileDatabaseMigrationArtifactStore(input: {
  readonly operationsRoot: string
}): DatabaseMigrationArtifactStorePort {
  const operationRoot = (operationId: string): string => join(input.operationsRoot, operationId)
  /** A record beside the manifest, or null: there is none, or this binary does not know its shape. */
  const readRecord = <T extends { readonly operationId: string }>(
    operationId: string,
    name: string,
    schema: ZodType<T>,
  ): T | null => {
    const path = join(operationRoot(operationId), name)
    try {
      if (!existsSync(path)) return null
      const parsed = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
      return parsed.success && parsed.data.operationId === operationId ? parsed.data : null
    } catch {
      return null
    }
  }

  const store: DatabaseMigrationArtifactStorePort = {
    operationRoot,
    manifestFileDigest(operationId) {
      return digestDatabaseArtifact(readFileSync(join(operationRoot(operationId), 'manifest.json')))
    },
    writeTableChunk(operationId, chunk) {
      // 不再写完再读回来：见 `persistLogicalTableChunk` 的说明——读回那一步是四成的同步
      // 耗时与同等比例的临时垃圾，却证明不了任何事（刚 fsync 完，读的是页缓存）。
      const persisted = persistLogicalTableChunk(operationRoot(operationId), chunk)
      return { chunk: persisted.chunk, bytes: persisted.bytes }
    },
    writeLogicalManifest(operationId, manifest) {
      writeLogicalArtifactManifest(operationRoot(operationId), manifest)
    },
    writeLegacyArchiveManifest(operationId, manifest) {
      return writeDurableLogicalArtifact(
        join(operationRoot(operationId), 'legacy-archive', 'manifest.json'),
        manifest,
      )
    },
    writeRollbackReceipt(operationId, receipt) {
      return writeDurableLogicalArtifact(
        join(operationRoot(operationId), 'rollback-receipt.json'),
        receipt,
      )
    },
    writeVerificationReceipt(operationId, receipt) {
      return writeDurableLogicalArtifact(
        join(operationRoot(operationId), 'verification.json'),
        receipt,
      )
    },
    writeFinalReceipt(operationId, receipt) {
      return writeDurableLogicalArtifact(join(operationRoot(operationId), 'receipt.json'), receipt)
    },
    writeFailureDetail(operationId, detail) {
      const parsed = DatabaseMigrationFailureDetailSchema.parse(detail)
      replaceDurably(
        operationRoot(operationId),
        DATABASE_MIGRATION_FAILURE_DETAIL_FILE,
        `${JSON.stringify(parsed)}\n`,
      )
    },
    readFailureDetail: (operationId) =>
      readRecord(
        operationId,
        DATABASE_MIGRATION_FAILURE_DETAIL_FILE,
        DatabaseMigrationFailureDetailSchema,
      ),
    writeTextReplacements(operationId, replacements) {
      const parsed = DatabaseMigrationTextReplacementsSchema.parse(replacements)
      replaceDurably(
        operationRoot(operationId),
        DATABASE_MIGRATION_TEXT_REPLACEMENTS_FILE,
        `${JSON.stringify(parsed)}\n`,
      )
    },
    readTextReplacements: (operationId) =>
      readRecord(
        operationId,
        DATABASE_MIGRATION_TEXT_REPLACEMENTS_FILE,
        DatabaseMigrationTextReplacementsSchema,
      ),
  }
  return Object.freeze(store)
}
