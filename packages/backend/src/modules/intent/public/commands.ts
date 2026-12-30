import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'

export interface IntentScratchSweepInput {
  readonly retentionHours: number
  readonly now?: number
}

export interface IntentScratchMaintenanceCommand {
  sweep(input: IntentScratchSweepInput): Promise<{
    readonly removed: number
    /** RFC-747: the first scratch directory that could not be removed. */
    readonly failure?: MaintenancePieceFailure
  }>
}

export interface IntentBootRecoveryInput {
  readonly recoverTurnIds: readonly string[]
  readonly now?: number
}

export interface IntentRecoveryCommand {
  recover(input: IntentBootRecoveryInput): Promise<{
    readonly queuedWorkingSets: number
    readonly orphanedTurns: number
    readonly queuedSessionIds: readonly string[]
  }>
}

export interface IntentMaintenanceCommands {
  readonly scratch: IntentScratchMaintenanceCommand
  readonly recovery: IntentRecoveryCommand
}
