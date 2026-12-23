import type { Query, SQLWrapper } from 'drizzle-orm'

/** The statement a query renders: Drizzle's builders have `toSQL`, the provider-neutral query surface does not name it. */
export const renderedQuery = (query: SQLWrapper): Query =>
  (query as SQLWrapper & { toSQL(): Query }).toSQL()
