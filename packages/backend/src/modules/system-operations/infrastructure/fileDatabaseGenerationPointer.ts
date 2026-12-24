// RFC-736: the generation pointer as the migration run changes it, on this machine's disk.
import {
  restoreRetainedGenerationPointer,
  retainGenerationPointer,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import type { DatabaseGenerationPointer } from '../application/ports/databaseGenerationPointer'

export function createFileDatabaseGenerationPointer(
  pointerPath: string,
): DatabaseGenerationPointer {
  return Object.freeze<DatabaseGenerationPointer>({
    retain: (operationId) => retainGenerationPointer(pointerPath, operationId),
    write(payload) {
      writeGenerationPointerV2({ pointerPath, payload })
    },
    restoreRetained: (operationId) => restoreRetainedGenerationPointer(pointerPath, operationId),
  })
}
