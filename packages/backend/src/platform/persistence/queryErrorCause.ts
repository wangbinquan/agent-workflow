// RFC-662 (RFC-294 W9-C step 1). An error thrown inside a statement's builder callback — a database write-admission
// refusal, a business conflict — reaches callers wrapped in Drizzle's `DrizzleQueryError`, one wrapper per callback.
// The inbound error handler answers with the original typed error, so it asks the persistence layer to unwrap: the
// transport adapter does not know the query builder (RFC-661 counts `drizzle-orm` in a transport as a violation).

import { DrizzleQueryError } from 'drizzle-orm'

/** The innermost error behind `DrizzleQueryError` wrappers; anything else is returned unchanged. */
export function unwrapQueryError(error: Error): Error {
  const seen = new Set<Error>()
  let current = error
  while (
    current instanceof DrizzleQueryError &&
    current.cause instanceof Error &&
    !seen.has(current)
  ) {
    seen.add(current)
    current = current.cause
  }
  return current
}
