// RFC-662 (RFC-294 W9-C step 1). An error thrown inside a statement's builder callback — a database write-admission
// refusal, a business conflict — reaches callers wrapped in Drizzle's `DrizzleQueryError`, one wrapper per callback.
// The inbound error handler answers with the original typed error, so it asks the persistence layer to unwrap: the
// transport adapter does not know the query builder (RFC-661 counts `drizzle-orm` in a transport as a violation).

import { DrizzleError, DrizzleQueryError } from 'drizzle-orm'
import { errorCodeOf } from '../errors/errorCode'

/**
 * The innermost error behind the query builder's wrappers; anything else is returned unchanged. PostgreSQL wraps every
 * failed query in a `DrizzleQueryError`; SQLite wraps only a raw statement (`db.run(sql…)`), in a `DrizzleError`.
 */
export function unwrapQueryError(error: Error): Error {
  const seen = new Set<Error>()
  let current = error
  while (
    (current instanceof DrizzleQueryError || current instanceof DrizzleError) &&
    current.cause instanceof Error &&
    !seen.has(current)
  ) {
    seen.add(current)
    current = current.cause
  }
  return current
}

/**
 * What a failure is recorded with (RFC-294 AC-17): a failed query leaves the database's own code and reason, not the
 * statement it was. A failure without a code is recorded under its name, or under `fallback` when it has none of its own.
 * What was recorded once, on the other side of a contract, stays as it is.
 */
export function recordedFailure(
  error: unknown,
  fallback: string,
): { readonly code: string; readonly message: string } {
  const failure = error instanceof Error ? unwrapQueryError(error) : error
  const name = failure instanceof Error && failure.name !== 'Error' ? failure.name : fallback
  const message = (failure as { readonly message?: unknown } | null | undefined)?.message
  return {
    code: errorCodeOf(failure) ?? name,
    message: typeof message === 'string' ? message : String(failure),
  }
}
