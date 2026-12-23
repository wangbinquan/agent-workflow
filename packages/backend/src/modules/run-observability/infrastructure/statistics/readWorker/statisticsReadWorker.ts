// RFC-633 D6 — the statistics read Worker (SQLite). The daemon serves every request from one
// synchronous connection, so a long statistics read on it would hold the whole event loop. The
// page's reads and the statistic jobs' reads therefore each run in a Worker like this one, over a
// read-only connection of its own to the daemon's database file; the main thread hands over the
// path and the connection's budgets (`protocol.ts`). The Worker reads only the projection's tables
// and answers with keys and numbers: names and other modules' facts are added on the main thread
// (design §8.1).
//
// This file wires the connection opener, the message handler (`statisticsReadWorkerHandler.ts`) and
// the Worker's own error boundary. The Worker's entry is bootstrap's `statisticsReadWorker.ts`, which
// hands over the live schema (RFC-733); its import graph is locked by
// rfc633-statistics-read-worker-entry.test.ts.

import { bindSqliteClient } from '@/platform/persistence/sqlite/databaseClient'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import type { StatisticsReadWorkerDatabase } from './protocol'
import { buildStatisticsReadPorts } from './readPorts'
import {
  createStatisticsReadWorkerHandler,
  type StatisticsReadConnection,
} from './statisticsReadWorkerHandler'

interface StatisticsReadWorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void
  addEventListener(
    type: 'unhandledrejection',
    listener: (event: { readonly reason: unknown; preventDefault(): void }) => void,
  ): void
  close(): void
}

declare const self: Worker

type LiveSchema = Parameters<typeof bindSqliteClient>[0]

/** A read-only connection to the daemon's database file, and the statistics ports over it. */
function openReadConnection(
  liveSchema: LiveSchema,
  database: StatisticsReadWorkerDatabase,
): StatisticsReadConnection {
  // Read-only while the daemon's WAL exists; otherwise read-write without creating anything
  // (`openForRead.ts`). `query_only` keeps the connection from writing either way.
  const sqlite = openSqliteForRead(database.path)
  try {
    sqlite.exec(`PRAGMA busy_timeout = ${database.busyTimeoutMs};`)
    sqlite.exec('PRAGMA query_only = ON;')
    sqlite.exec(`PRAGMA cache_size = ${-database.pageCacheMib * 1024};`)
    sqlite.exec(`PRAGMA mmap_size = ${database.mmapMib * 1024 * 1024};`)
    // The sorts and window functions of whole-scope aggregates keep their scratch in memory.
    sqlite.exec('PRAGMA temp_store = MEMORY;')
    return {
      ports: buildStatisticsReadPorts(bindSqliteClient(liveSchema, sqlite)),
      close: () => sqlite.close(),
    }
  } catch (error) {
    sqlite.close()
    throw error
  }
}

/** Serve the statistics ports from this Worker thread. */
export function runStatisticsReadWorker(liveSchema: LiveSchema): void {
  const scope = self as unknown as StatisticsReadWorkerScope
  const handler = createStatisticsReadWorkerHandler({
    open: (database) => openReadConnection(liveSchema, database),
    emit: (event) => postMessage(event),
    exit: () => scope.close(),
  })

  // An error nothing caught must not reach the daemon (Bun can carry an uncaught Worker error into
  // the owning process): cancel it here and tell the supervisor, which replaces this Worker.
  scope.addEventListener('error', (event) => {
    event.preventDefault()
    handler.fatal(event.error ?? event.message)
  })
  scope.addEventListener('unhandledrejection', (event) => {
    event.preventDefault()
    handler.fatal(event.reason)
  })
  scope.onmessage = (event) => {
    handler.receive(event.data).catch((error: unknown) => handler.fatal(error))
  }
}
