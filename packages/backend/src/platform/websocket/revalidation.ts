// RFC-212 T6 / RFC-649 — what a credential/authorization write point tells the WebSocket connections.
//
// RFC-649: the registered trigger and its three free functions are retired. The composition root builds one
// `createWebSocketConnections()` instance per daemon application (`platform/websocket/connections.ts`) and hands its
// `revalidation` port (below) to the write points. This module still imports nothing, so a write point can name
// the port and the reasons without loading the connection set (single-binary builds are sensitive to module cycles).

export type RevocationReason =
  | 'session-revoked'
  | 'sessions-revoked-bulk'
  | 'pat-revoked'
  | 'identity-deleted'
  | 'user-patched'
  | 'user-disabled'
  | 'task-members-changed'
  | 'resource-acl-changed'
  | 'bootstrap-completed'
  | 'authority-changed'

export interface RevalidationTarget {
  readonly userId: string
  readonly revision: number
}

/**
 * Fire a WS revalidation after a revocation. MUST be called after the write commits (design §4): the rescan
 * re-reads provider persistence, so firing before commit would read the pre-revocation state and leave the
 * connection alive.
 */
export interface WebSocketRevalidation {
  /** Fire-and-forget; the instance logs and fails closed, a failure never reaches the caller. */
  revoked(reason: RevocationReason): void
  /** RFC-244: awaited variant for audience-transition notifications; a failed pass rejects. */
  revokedAndWait(reason: RevocationReason): Promise<void>
  /** RFC-305 targeted account-authority refresh. The commit is already durable; only sockets for the changed
   * subject are frozen and re-resolved. A failed pass is handed to `onFailure`. */
  authorityChanged(userId: string, revision: number, onFailure?: (error: unknown) => void): void
}
