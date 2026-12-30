import { DomainError } from '@/platform/errors/domainErrors'

// RFC-480: the code vocabulary moved here from public/types — its only reader is this error (no other context names it).
/** Safe failure codes; durable owner identities never cross here. */
export type TaskExecutionCommandErrorCode =
  | 'task-continuation-conflict'
  | 'task-continuation-stale'
  | 'task-terminal-maintenance-conflict'
  | 'task-execution-owner-conflict'
  | 'task-execution-resource-conflict'
  | 'task-execution-stale-owner'
  | 'task-execution-recovery-required'
  | 'task-execution-outcome-unknown'
  | 'task-execution-shutting-down'

/** Somebody else holds the task, or its execution plane is still settling: a later pass takes it up, nothing failed. */
export const isTerminalMaintenanceConflict = (error: unknown): boolean =>
  error instanceof DomainError && error.code === 'task-terminal-maintenance-conflict'

export class TaskExecutionError extends DomainError {
  constructor(
    code: TaskExecutionCommandErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(
      code,
      message,
      code === 'task-execution-shutting-down' ? 'unavailable' : 'conflict',
      details,
    )
    this.name = 'TaskExecutionError'
  }
}
