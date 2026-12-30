import type { MaintenanceJobKey } from '@agent-workflow/shared'
import type { MaintenanceWorkerDelta } from '@/platform/background/maintenanceProtocol'

/**
 * RFC-747: one piece of a run's work (a task, a directory, a file) that could not be done, and why. Plain data, because it
 * passes through the modules' public receipts and, in a hosted deployment, comes out of a task's container.
 */
export interface MaintenancePieceFailure {
  readonly piece: string
  readonly code: string
  readonly message: string
}

export interface MaintenanceJobExecutionResult {
  readonly counters: Readonly<Record<string, number>>
  readonly delta: MaintenanceWorkerDelta
  /**
   * The first piece that could not be done. The others are done and counted all the same, and the run is recorded as
   * failed. What is skipped because its time has not come or because somebody uses it is not a failure.
   */
  readonly failure?: MaintenancePieceFailure
  readonly continuation?: {
    readonly cursor: object
    readonly resumeAfterMs: number
  }
}

export interface MaintenanceJobHandlerInput {
  readonly appHome: string
  readonly payload: unknown
  readonly cursor?: unknown
}

export type MaintenanceJobHandler = (
  input: MaintenanceJobHandlerInput,
) => Promise<MaintenanceJobExecutionResult>

/** The historical human-gate slot is settled by the neutral dispatcher itself. */
export type MaintenanceJobHandlers = Readonly<
  Record<Exclude<MaintenanceJobKey, 'humanGateRecovery'>, MaintenanceJobHandler>
>
