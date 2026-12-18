// RFC-212 T6 / RFC-649 — what a credential/authorization write point tells the WebSocket connections.
//
// RFC-649: the registered trigger and its three free functions are retired. The composition root builds one
// `createWebSocketConnections()` instance per daemon application (`platform/websocket/connections.ts`) and hands its
// `revalidation` port (below) to the write points. This module imports types only, so a write point can name the
// port without loading the connection set (single-binary builds are sensitive to module cycles).
//
// RFC-719 (RFC-294 S21): the transport keeps the mechanism only. A revocation is a trigger — a log label and,
// optionally, the control frame a connection that survives the pass receives and what happens when that frame cannot
// be delivered. The write points' owners define their triggers (identity-access its labels, resource-catalog the ACL
// trigger, collaboration the membership trigger) and bootstrap hands them in; the transport's own account fence keeps
// its trigger beside the connections (`AUTHORITY_REVALIDATION`).
import type { WsControlMessage } from '@agent-workflow/shared'
import type { WebSocketPrincipal } from './ports'

export interface RevalidationTarget {
  readonly userId: string
  readonly revision: number
}

/** What a connection that survives a pass is told, before its channel gate re-runs. */
export interface RevalidationNotice {
  /** The control frame, built from the freshly resolved principal (and the targeted revision, if any). */
  frame(principal: WebSocketPrincipal, target: RevalidationTarget | undefined): WsControlMessage
  /**
   * An undelivered frame: `ignore` it, or close the socket with 4401 and the given reason — `dropped` when the socket
   * refused the frame (Bun returns 0 under backpressure / after close), `failed` when sending threw.
   */
  readonly undelivered: 'ignore' | { readonly dropped: string; readonly failed: string }
}

/** One revocation as the connections see it. */
export interface RevalidationTrigger {
  /** The log label of the pass (`ws-revalidate reason=<label>`). */
  readonly reason: string
  readonly notice?: RevalidationNotice
}

/**
 * Fire a WS revalidation after a revocation. MUST be called after the write commits (design §4): the rescan
 * re-reads provider persistence, so firing before commit would read the pre-revocation state and leave the
 * connection alive.
 */
export interface WebSocketRevalidation {
  /** Fire-and-forget; the instance logs and fails closed, a failure never reaches the caller. */
  revoked(trigger: RevalidationTrigger): void
  /** RFC-244: awaited variant for audience-transition notifications; a failed pass rejects. */
  revokedAndWait(trigger: RevalidationTrigger): Promise<void>
  /** RFC-305 targeted account-authority refresh. The commit is already durable; only sockets for the changed
   * subject are frozen and re-resolved. A failed pass is handed to `onFailure`. */
  authorityChanged(userId: string, revision: number, onFailure?: (error: unknown) => void): void
}
