// RFC-662 — the inbound side of the error contract: the Hono error handler that
// renders every error as `{ ok: false, code, message, details? }` (design.md
// §4.2.1) with the status of `errorStatus.ts`, the one category → status table.
//
// REST mounts the handler with `app.onError(errorHandler)`; MCP tools invoke the
// same handler chain in process (`platform/operations/boundOperationInvoker.ts`),
// so both transports answer the same status and body.

import type { ErrorHandler } from 'hono'
import { DomainError, type ErrorPayload } from '@/platform/errors/domainErrors'
import type { AppErrorCategory } from '@/platform/errors/errorCategory'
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
  // RFC-053 PR-B — IllegalNodeRunTransition (defined in shared/lifecycle.ts
  // as plain `extends Error` to keep the shared layer free of backend
  // dependencies). At the HTTP boundary it is a validation failure (caller
  // asked for a transition that the state machine doesn't allow), structurally
  // identical to ValidationError on the wire.
  if (isIllegalNodeRunTransition(err)) {
    return c.json<ErrorPayload>(
      { ok: false, code: err.code, message: err.message },
      HTTP_STATUS_BY_CATEGORY.validation,
    )
  }
  // Identity-access keeps its UserAccessError free of HTTP types; its kind is a
  // category. A route that forwards one unmapped (e.g. a launch rejected for a
  // missing account email) must still answer with the account problem, not an
  // internal error.
  if (isUserAccessError(err)) {
    const payload: ErrorPayload = { ok: false, code: err.code, message: err.message }
    if (err.details !== undefined) payload.details = err.details
    return c.json<ErrorPayload>(payload, HTTP_STATUS_BY_CATEGORY[err.kind])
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

function isIllegalNodeRunTransition(
  err: unknown,
): err is { code: 'illegal-node-run-transition'; message: string } {
  return err instanceof Error && (err as { code?: unknown }).code === 'illegal-node-run-transition'
}

/** identity-access's `UserAccessErrorKind`: the categories an account error may name. */
const USER_ACCESS_KINDS: ReadonlySet<string> = new Set([
  'validation',
  'conflict',
  'forbidden',
  'not-found',
] as const satisfies ReadonlyArray<AppErrorCategory>)

function isUserAccessError(err: unknown): err is Error & {
  kind: 'validation' | 'conflict' | 'forbidden' | 'not-found'
  code: string
  details?: unknown
} {
  if (!(err instanceof Error) || err.name !== 'UserAccessError') return false
  const { kind, code } = err as { kind?: unknown; code?: unknown }
  return typeof code === 'string' && typeof kind === 'string' && USER_ACCESS_KINDS.has(kind)
}
