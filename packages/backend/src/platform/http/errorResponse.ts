// RFC-662 — the inbound side of the error contract: the Hono error handler that
// renders every error as `{ ok: false, code, message, details? }` (design.md
// §4.2.1) with the status of `errorStatus.ts`, the one category → status table.
//
// REST mounts the handler with `app.onError(errorHandler)`; MCP tools invoke the
// same handler chain in process (`platform/operations/boundOperationInvoker.ts`),
// so both transports answer the same status and body.
//
// RFC-721: one error family. Every typed error is a `DomainError` (identity-access's account error included); an owner
// whose collaborator throws a foreign error translates it where the two meet (task-execution: the shared state
// machine's transition refusal). Anything else is an internal error.

import type { ErrorHandler } from 'hono'
import { DomainError, type ErrorPayload } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { unwrapQueryError } from '@/platform/persistence/queryErrorCause'
import { HTTP_STATUS_BY_CATEGORY, httpStatusOf } from './errorStatus'

const log = createLogger('errors')

/** Hono error handler. Mounted via `app.onError(errorHandler)`. */
export const errorHandler: ErrorHandler = (err, c) => {
  // A database write-admission error is thrown on the statement's own
  // transaction. Drizzle wraps builder callbacks; keep the original typed
  // response without exposing SQL/parameters from its query-error message.
  err = unwrapQueryError(err)
  if (err instanceof DomainError) {
    return c.json(err.toPayload(), httpStatusOf(err))
  }
  log.error('unhandled error', {
    name: err.name,
    message: err.message,
    stack: err.stack,
  })
  return c.json<ErrorPayload>(
    { ok: false, code: 'internal-error', message: 'internal server error' },
    HTTP_STATUS_BY_CATEGORY.internal,
  )
}
