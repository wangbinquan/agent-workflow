// RFC-663 (RFC-294 W9-C) — where a task command reads its context's ids: the committed events it writes in its own
// transactions, and its one log line.
//
// Convention (RFC-294 design §4.1): an event a command causes records the request's correlation id and, as its cause,
// the command's operation id. `operationRef` and the event group keep their defaults: a cascade writes one event per
// task, and a shared group would collide on `(event_group_id, event_group_ordinal)`.
import { createLogger } from '@/platform/logging/logger'
import type { TaskCommandContext } from './ports/taskCommandContext'

/** The one service name every task command line is written under (route operations and subject launches alike). */
export const taskCommandLog = createLogger('task-command')

export interface TaskCommandEventIdentity {
  readonly correlationRef: string
  readonly causationRef: string
}

/**
 * The identity a command-written task event carries; none without a context (internal callers). RFC-722: a non-null
 * context always yields one, so a write that must carry the command's ids can require it by type.
 */
export function taskCommandEventIdentity(context: TaskCommandContext): TaskCommandEventIdentity
export function taskCommandEventIdentity(
  context: TaskCommandContext | null | undefined,
): TaskCommandEventIdentity | undefined
export function taskCommandEventIdentity(
  context: TaskCommandContext | null | undefined,
): TaskCommandEventIdentity | undefined {
  if (context === null || context === undefined) return undefined
  return Object.freeze({
    correlationRef: context.operation.correlationId,
    causationRef: context.operation.operationId,
  })
}

/** The fields of a task command's log line (`taskId` is null for a launch that failed before it minted one). */
export function taskCommandLogFields(
  context: TaskCommandContext,
  taskId: string | null,
): Readonly<{
  taskId: string | null
  operationId: string
  correlationId: string
  causationId: string | null
  transport: TaskCommandContext['transport']
}> {
  return Object.freeze({
    taskId,
    operationId: context.operation.operationId,
    correlationId: context.operation.correlationId,
    causationId: context.operation.causationId ?? null,
    transport: context.transport,
  })
}

/** The code a failed task command logs: the error's own string code, else its name. */
export function taskCommandErrorCode(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { readonly code?: unknown }).code
    if (typeof code === 'string' && code !== '') return code
  }
  return error instanceof Error ? error.name : 'unknown'
}

/** The logger a task command writes its line on (`platform/logging` loggers satisfy it). */
export interface TaskCommandLog {
  info(message: string, fields: Readonly<Record<string, unknown>>): void
  warn(message: string, fields: Readonly<Record<string, unknown>>): void
}

/**
 * Runs one task command and writes its one log line with the context's ids — on success, and on failure with the
 * error code, so an operation id that reached a committed event (a retry commits before its resume hand-over can
 * fail) always reaches the log too. Internal callers pass no context and write none. `taskIdOf` names the task a
 * launch minted; a launch that failed before minting one logs a null task id.
 */
export async function loggedTaskCommand<T>(
  log: TaskCommandLog,
  command: string,
  context: TaskCommandContext | null | undefined,
  taskId: string | null,
  run: () => Promise<T>,
  taskIdOf?: (result: T) => string,
): Promise<T> {
  // `== null`: an untyped caller's `undefined` runs the command without a line, like `taskCommandEventIdentity`.
  if (context == null) return run()
  let result: T
  try {
    result = await run()
  } catch (error) {
    log.warn('task command', {
      command,
      outcome: 'failed',
      errorCode: taskCommandErrorCode(error),
      ...taskCommandLogFields(context, taskId),
    })
    throw error
  }
  log.info('task command', {
    command,
    outcome: 'ok',
    ...taskCommandLogFields(context, taskIdOf === undefined ? taskId : taskIdOf(result)),
  })
  return result
}
