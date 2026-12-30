// RFC-213 — SQLite integrity check (PRAGMA quick_check).
//
// quick_check is ~an order of magnitude faster than integrity_check and still
// catches structural corruption (btree page errors, malformed records). Used
// by: restore (gate the INCOMING backup DB), doctor (read-only health), and the
// boot gate in databaseClient.ts (fail-closed).
//
// Design-gate note: a truncated/header-clobbered file throws at OPEN or the
// first PRAGMA (before quick_check runs); only a header-intact, page-corrupt
// file actually reaches quick_check and returns non-'ok' rows. Both paths must
// be treated as corrupt — hence the catch below folds an open/PRAGMA throw into
// `{ ok: false }` rather than letting it escape. Only a file another process
// holds is let through: nobody looked at that one.

import { Database } from 'bun:sqlite'
import { databaseHeldError } from '@/platform/persistence/sqlite/databaseHeld'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'

export interface IntegrityResult {
  ok: boolean
  /** quick_check output rows (or the open/PRAGMA error message) when not ok. */
  errors: string[]
}

/**
 * Run `PRAGMA quick_check` against `dbPath`. Returns `{ ok:false }` (never
 * throws) for a corrupt / not-a-database file, so callers decide the policy
 * (restore refuses, boot fails closed, doctor reports). Throws when another
 * process held the file for longer than the reader waits: it was not checked.
 *
 * RFC-398: default to the shared WAL-sidecar rule. Existing WAL bytes are never
 * checkpointed by this reader and a missing database is never created. Explicit
 * false retains the strict read-only option for raw snapshots with copied WAL.
 */
export function quickCheckDbFile(
  dbPath: string,
  options: { allowWalSidecarCreation?: boolean } = {},
): IntegrityResult {
  let db: Database | null = null
  try {
    db =
      options.allowWalSidecarCreation === false
        ? new Database(dbPath, { readonly: true })
        : openSqliteForRead(dbPath)
    const rows = db.query('PRAGMA quick_check;').all() as { quick_check: string }[]
    const ok = rows.length === 1 && rows[0]?.quick_check === 'ok'
    return { ok, errors: ok ? [] : rows.map((r) => r.quick_check) }
  } catch (err) {
    const held = databaseHeldError(dbPath, err)
    if (held !== null) throw held
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] }
  } finally {
    db?.close()
  }
}
