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

/**
 * The same with the stack, for work whose failures leave no other trace of where they came from. One message serves several
 * background jobs: the caller names the one the failure happened in.
 */
export function logsFailureWithStack(
  log: Pick<Logger, 'warn' | 'error'>,
  level: 'warn' | 'error',
  message: string,
): (error: unknown, job?: string) => void {
  return (error, job) => {
    log[level](message, {
      ...(job === undefined ? {} : { job }),
      error: errorText(error),
      ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
    })
  }
}
