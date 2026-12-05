// RFC-650 — the platform-owned contracts of the WebSocket transport.
//
// The transport is generic over the principal `P` it reads (the platform request principal plus the account's
// authority revision) and an opaque authority `A` it only carries; it never names a module type. The deployment hands
// in a credential participant, an account fence and the channel table (`./registry`); bootstrap wires the
// identity-access and runtime-management implementations.
import type { OpaqueIdentity } from '@/platform/contracts/opaqueIdentity'
import type { RequestPrincipal } from '@/platform/http/requestPrincipal'

/** What the transport reads of a principal: user id, source, purpose, permissions and the authority revision. */
export interface WebSocketPrincipal extends RequestPrincipal {
  /** RFC-305 OCC / revalidation fence for role + per-account grants. */
  readonly authorityRevision?: number
}

/** An adapter-owned in-memory reference; the transport never inspects its shape (RFC-647). */
export type WebSocketCredential = OpaqueIdentity<'websocket-credential'>

export interface WebSocketIdentity<P extends WebSocketPrincipal, A> {
  readonly authority: A
  readonly actor: P
}

/** Identity mechanism selected once by bootstrap, shared by upgrade, open and active revalidation. */
export interface WebSocketCredentials<P extends WebSocketPrincipal, A> {
  resolveUpgrade(
    request: { readonly url: string; header(name: string): string | null },
    now?: number,
  ): Promise<{
    readonly actor: P | null
    readonly authority: A | null
    readonly credential: WebSocketCredential
    readonly rejection?: {
      readonly code: string
      readonly message: string
      readonly status: 401 | 403
    }
  }>
  reresolve(credential: WebSocketCredential, now?: number): Promise<WebSocketIdentity<P, A> | null>
  revalidationKey(credential: WebSocketCredential): string
  expiresAt(credential: WebSocketCredential): number | null
}

/** RFC-305 outbound fence verdict: deliver, close as expired, or freeze and refresh to the committed revision. */
export type WebSocketAccountVerdict = 'current' | 'closed' | { readonly stale: number }

/** Synchronous by contract: the frame path decides in the current tick. */
export interface WebSocketAccountFence<P extends WebSocketPrincipal> {
  verdict(principal: P): WebSocketAccountVerdict
}

/** A per-connection lease a channel installs on open; released exactly once when the connection leaves. */
export interface WebSocketLease {
  release(): void
}
