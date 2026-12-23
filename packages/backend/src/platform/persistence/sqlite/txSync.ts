// RFC-093 — the synchronous transaction for work that runs before an ORM handle exists: writing the baseline and its
// metadata into a fresh SQLite database (`baseline.ts`). Business writes do not come here: `../databaseTransaction.ts`
// opens BEGIN IMMEDIATE itself, so its body may await (RFC-359).
//
// Why the body must be synchronous (audit S-10, design/RFC-093-db-tx-sync/design.md):
// bun:sqlite's Database.transaction is a SYNCHRONOUS wrapper.
// An async callback hands a pending promise back at its first await, the
// wrapper sees the callback "return" and COMMITs immediately — every statement
// after that await runs in autocommit, and a later throw rolls back nothing.
// `db.transaction(async (tx) => …)` therefore LOOKS safe and provides zero
// atomicity (verified in scheduler-audit-s10-async-transaction-decorative
// .test.ts; the RFC-052 approve half-commit incident recorded in
// lifecycleRepair/options-R2.ts was exactly this class).
//
// nativeTransactionSync enforces a synchronous body twice over:
//   - type level: a Promise-returning callback makes the NotPromise<T> return
//     type collapse to `never` → compile error;
//   - runtime: a smuggled thenable throws INSIDE the transaction, so it
//     ROLLBACKs — failing loud instead of half-committing.

import type { Database } from 'bun:sqlite'
import type { DbClient } from './databaseClient'

/** The drizzle bun-sqlite transaction handle (sync execution surface). */
export type DbTxSync = Parameters<Parameters<DbClient['transaction']>[0]>[0]

/** Collapses Promise-returning callbacks to `never` at the type level. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T

/** One write transaction (BEGIN IMMEDIATE) on the native connection, with a synchronous body. */
export function nativeTransactionSync<T>(database: Database, body: () => NotPromise<T>): T {
  return database
    .transaction(() => {
      const result = body()
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        'then' in result &&
        typeof result.then === 'function'
      ) {
        void Promise.resolve(result).catch(() => {})
        throw new Error('nativeTransactionSync callback returned a Promise')
      }
      return result
    })
    .immediate()
}
