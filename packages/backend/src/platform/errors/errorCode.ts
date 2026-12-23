/**
 * RFC-294 AC-17 — the code a failure is logged and stored under: its own, else the first one along its causes. A failed
 * query keeps the database's error there, and without this step PostgreSQL failures read "Error" where SQLite ones name
 * their code. The PostgreSQL driver gives every server error the same `code` and keeps the SQLSTATE beside it in `errno`,
 * as text; everywhere else `errno` is a number. Null when nothing along the way carries a code.
 */
export function errorCodeOf(error: unknown): string | null {
  let current = error
  // A cause may point back at its error; eight steps are more than any real chain has.
  for (let depth = 0; depth < 8 && typeof current === 'object' && current !== null; depth += 1) {
    const { errno, code, cause } = current as Readonly<Record<'errno' | 'code' | 'cause', unknown>>
    for (const own of [errno, code]) if (typeof own === 'string' && own !== '') return own
    current = cause
  }
  return null
}
