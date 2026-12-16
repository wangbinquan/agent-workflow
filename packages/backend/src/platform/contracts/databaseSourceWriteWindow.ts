/**
 * RFC-349 T10 — is the selected database source accepting writes right now?
 *
 * A migration freezes the source and then proves it did not change while the
 * copy runs (`sqliteLogicalSource.assertUnchanged`). The route layer already
 * refuses business requests with 503 for the duration, but the migration must
 * stay watchable, so `/api/database/*` and `/api/health` are deliberately
 * exempt — and those requests still run authentication, which writes two
 * best-effort *activity projections*: `user_sessions.last_used_at` (throttled
 * to once per second) and `user_pats.last_used_at` (every request). One such
 * page write is enough to fail the copy with `sqlite-source-mutated`, so
 * watching a migration was guaranteed to break it.
 *
 * These projections are not the credential validity fence: skipping them costs
 * a few minutes of "last used" resolution inside a maintenance window, which is
 * strictly better than being unable to migrate at all.
 *
 * RFC-712: moved from identity-access's authentication port to the platform contracts — the REST token audit and run
 * observation read it too. The MCP transport's token audit deliberately does not (design §0 item 8): the window closes
 * at `draining`, while the drain still waits for admitted tool calls, so it would drop their audit rows; the
 * application's work admission is that audit's window.
 */
export interface DatabaseSourceWriteWindow {
  writable(): boolean
}

/** The default for every composition that has no migration admission. */
export const ALWAYS_WRITABLE_DATABASE_SOURCE: DatabaseSourceWriteWindow = Object.freeze({
  writable: () => true,
})
