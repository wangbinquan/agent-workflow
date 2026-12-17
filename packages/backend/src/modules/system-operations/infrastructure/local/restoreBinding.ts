// RFC-715 — provider-neutral pieces of the restore mechanisms (implementation gate: the PostgreSQL mechanism imported
// them from the SQLite one): the binding a restore takes from the home's pointer, and the verification failure.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import type { RestoreBinding } from '../../application/ports/restoreOperations'

export class RestoreVerificationError extends Error {
  readonly code = 'restore-verification-failed'
  constructor(message: string) {
    super(message)
    this.name = 'RestoreVerificationError'
  }
}

const POINTER = 'database-generation.json'

/** The pointer v2 of a home, or null (no pointer); an epoch-1 pointer is refused (`db migration restore-backup`). */
export function readRestoreBinding(appHome: string): RestoreBinding {
  const pointerPath = join(appHome, POINTER)
  if (!existsSync(pointerPath))
    return { generationId: null, pointerDigest: null, activatedAt: null, provider: null }
  const version = (
    JSON.parse(readFileSync(pointerPath, 'utf8')) as { payload?: { version?: number } }
  ).payload?.version
  if (version !== 2)
    throw new Error(
      'This is an epoch-1 installation. Use db migration restore-backup for an epoch-1 restore.',
    )
  const pointer = readGenerationPointerV2(pointerPath)
  return {
    generationId: pointer.payload.generationId,
    pointerDigest: pointer.digest,
    activatedAt: pointer.payload.activatedAt,
    provider: pointer.payload.provider,
  }
}
