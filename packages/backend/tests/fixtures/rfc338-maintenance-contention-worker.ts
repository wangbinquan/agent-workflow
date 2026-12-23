import { openDb } from '../helpers/sqliteDatabase'
import type { DbClient } from '../../src/platform/persistence/sqlite/databaseClient'
import type { TokenAuditPruneCursorV1 } from '../../src/modules/identity-access/application/tokenCallAudit'
import { createTokenCallAudit } from '../../src/modules/identity-access/composition'

declare const self: Worker

let db: DbClient | null = null

self.onmessage = async (
  event: MessageEvent<
    | { type: 'init'; dbPath: string; migrationsFolder: string }
    | { type: 'slice'; cursor: TokenAuditPruneCursorV1 }
  >,
) => {
  if (event.data.type === 'init') {
    db = openDb({
      path: event.data.dbPath,

      skipMigrations: true,
      skipIntegrityCheck: true,
      journalMode: 'preserve',
      busyTimeoutMs: 50,
      slowQueryMs: 0,
    })
    postMessage({ type: 'ready' })
    return
  }
  if (db === null) throw new Error('contention-worker-not-initialised')
  const started = performance.now()
  try {
    const result = await createTokenCallAudit(db).pruneSlice(90, event.data.cursor, Date.now(), 10)
    postMessage({ type: 'result', ok: true, elapsedMs: performance.now() - started, result })
  } catch (error) {
    postMessage({
      type: 'result',
      ok: false,
      elapsedMs: performance.now() - started,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
