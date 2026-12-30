// Public maintenance commands owned by the development-automation context.
// The Worker bootstrap composes the SQLite implementation once; the platform
// runner receives only this owner-facing command port.

import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'

export interface DevelopmentRetentionSweepResult {
  readonly missionsScanned: number
  readonly prunedAttempts: number
  readonly markedBundleRefs: number
  readonly expiredBundleRefsPending: number
  /** RFC-747: the first mission that was left as it is because its policy cannot be read. */
  readonly failure?: MaintenancePieceFailure
}

export interface DevelopmentAutomationMaintenanceCommands {
  sweepExpiredUploads(now: number, limit: number): Promise<number>
  sweepRetention(now: number): Promise<DevelopmentRetentionSweepResult>
}

// RFC-579: the mission input upload use case left with the upload routes (now this module's inbound layer).
