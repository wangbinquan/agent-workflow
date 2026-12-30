import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'

/** RFC-747: what a maintenance run is recorded as failed with when `piece` could not be done and the rest was. */
export function maintenancePieceFailure(piece: string, error: unknown): MaintenancePieceFailure {
  return { piece, ...recordedFailure(error, 'job-failed') }
}
