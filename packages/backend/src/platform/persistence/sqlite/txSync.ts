// RFC-093 — dbTxSync: the ONLY sanctioned way to get transactional atomicity
// in this codebase (audit S-10, design/RFC-093-db-tx-sync/design.md).
//
// Why this exists: bun:sqlite's Database.transaction is a SYNCHRONOUS wrapper.
// An async callback hands a pending promise back at its first await, the
// wrapper sees the callback "return" and COMMITs immediately — every statement
// after that await runs in autocommit, and a later throw rolls back nothing.
// `db.transaction(async (tx) => …)` therefore LOOKS safe and provides zero
// atomicity (verified in scheduler-audit-s10-async-transaction-decorative
// .test.ts; the RFC-052 approve half-commit incident recorded in
// lifecycleRepair/options-R2.ts was exactly this class).
//
// dbTxSync enforces a synchronous body twice over:
//   - type level: a Promise-returning callback makes the NotPromise<T> return
//     type collapse to `never` → compile error;
//   - runtime: a smuggled thenable throws INSIDE the transaction, so drizzle
//     ROLLBACKs — failing loud instead of half-committing.
//
// Inside the callback use drizzle's synchronous execution surface:
// `tx.select(…).all()` / `.get()`, `tx.update(…).run()`, `tx.insert(…).run()`,
// `tx.delete(…).run()`. Never `await`.

import { inheritDatabaseHandle } from '@/platform/persistence/sessionTables'
import type { Database } from 'bun:sqlite'
import type { DbClient } from './databaseClient'
import {
  CrossContextTransactionError,
  foreignExplicitTransactionOpen,
  observeDbTransaction,
} from './transactionScope'

/** The drizzle bun-sqlite transaction handle (sync execution surface). */
export type DbTxSync = Parameters<Parameters<DbClient['transaction']>[0]>[0]

/** Collapses Promise-returning callbacks to `never` at the type level. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T

/** Native installation runs before an ORM handle exists; it has the same synchronous contract. */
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

export function dbTxSync<T>(db: DbClient, fn: (tx: DbTxSync) => NotPromise<T>): T {
  // RFC-359 —— 过渡期共存守卫。统一事务原语（platform/persistence/databaseTransaction.ts）在
  // 同一条连接上用显式 BEGIN IMMEDIATE 划边界，体内可以 await。若此刻**别的** async 上下文
  // 持有那样一笔事务，这里的写入会静默落进它、并随它回滚（2026-09-04 实测：不报错，行消失）。
  // 同上下文的嵌套是合法的（bun:sqlite 走 SAVEPOINT，随外层回滚，语义正确），所以只拦「别人的」。
  if (foreignExplicitTransactionOpen(db)) throw new CrossContextTransactionError()
  const startedAt = performance.now()
  try {
    return db.transaction(
      (tx) => {
        const result: unknown = fn(inheritDatabaseHandle(tx, db))
        if (
          result instanceof Promise ||
          (result !== null &&
            typeof result === 'object' &&
            typeof (result as { then?: unknown }).then === 'function')
        ) {
          // Fail LOUD inside the transaction: this throw makes drizzle ROLLBACK,
          // so a runtime-smuggled async callback can never half-committing.
          throw new Error(
            'dbTxSync callback returned a Promise — async bodies COMMIT at their first await under bun:sqlite (audit S-10). Use the synchronous drizzle surface (.all()/.run()/.get()) inside dbTxSync.',
          )
        }
        return result as T
      },
      // RFC-338 AC-2: every sanctioned write transaction reserves the writer
      // before taking a read snapshot. A deferred read-then-write transaction
      // can otherwise fail its upgrade immediately with SQLITE_BUSY_SNAPSHOT,
      // bypassing busy_timeout while a short maintenance commit is in flight.
      // BEGIN IMMEDIATE waits at the boundary, where the request connection's
      // busy timeout works and the Worker can finish its bounded transaction.
      { behavior: 'immediate' },
    )
  } finally {
    observeDbTransaction(db, performance.now() - startedAt)
  }
}
