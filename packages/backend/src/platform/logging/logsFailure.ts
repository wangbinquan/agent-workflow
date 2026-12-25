import { errorText } from '@/platform/errors/errorText'
import type { Logger } from './logger'

/**
 * RFC-739: what background work does with a failure nobody waits for — one line with the failure's text. `fields` says which
 * piece of work it was, where the message alone does not.
 */
export function logsFailure(
  log: Pick<Logger, 'warn' | 'error'>,
  level: 'warn' | 'error',
  message: string,
  fields: Readonly<Record<string, unknown>> = {},
): (error: unknown) => void {
  return (error) => {
    log[level](message, { ...fields, error: errorText(error) })
  }
}

/** The same with the stack, for work whose failures leave no other trace of where they came from. */
export function logsFailureWithStack(
  log: Pick<Logger, 'warn' | 'error'>,
  level: 'warn' | 'error',
  message: string,
): (error: unknown) => void {
  return (error) => {
    log[level](message, {
      error: errorText(error),
      ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
    })
  }
}
