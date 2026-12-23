// RFC-212 PR-1 / RFC-649 — the registry of live WebSocket connections, one instance per daemon application.
//
// WHY THIS EXISTS
// ---------------
// `ws/server.ts` resolves an actor once at upgrade time and pins it into
// `ws.data`; nothing ever re-checks it. Revocation therefore does not reach an
// already-open socket: a user removed from a task, demoted from admin, or whose
// session/PAT was revoked keeps receiving frames — on the `task` channel that
// includes the agent's full stdout. See design/RFC-212-ws-authorization-revalidation.
//
// The fix (RFC-212 方案 D) runs the re-check in the REVOKER's async context, not
// in the broadcast path — `broadcaster.broadcast` is a synchronous for-of and
// two existing locks (`rfc152-ws-channel-registry.test.ts` "no frameGate ⇒ every
// frame forwards" / "aclBypassShortCircuit sends synchronously") assert that frames
// are delivered without ever awaiting. To rescan on revocation we need one flat
// set of live connections; that is this file. Deliberately NOT a reverse index
// (user→conn, task→conn): the rescan is coarse, so a single set suffices and
// there is nothing per-revocation-kind to keep in sync.
//
// PR-1 ships only the bookkeeping (this file + the two hook calls). The rescan
// itself lands in PR-2 so the infrastructure can be reviewed with zero
// behavioural change.

import type { ServerWebSocket } from 'bun'
import type { WsControlMessage } from '@agent-workflow/shared'
import { createLogger, type Logger } from '@/platform/logging/logger'
import {
  checkUpgradeGate,
  releaseLease,
  type WsConnectionData,
  type WsConnectionLifecycle,
} from './registry'
import type { WebSocketCredentials, WebSocketIdentity, WebSocketPrincipal } from './ports'
import type {
  RevalidationNotice,
  RevalidationTarget,
  RevalidationTrigger,
  WebSocketRevalidation,
} from './revalidation'

/** Private WebSocket close codes (4000-4999) the frontend maps to user copy. */
export const WS_CLOSE_AUTH_REVOKED = 4401
export const WS_CLOSE_NOT_VISIBLE = 4403

/**
 * RFC-305 / RFC-719 — the transport's own trigger: the account fence saw the account's authority change. Every
 * refreshed socket is told its revision (`authority.changed`); a socket that cannot take the frame is closed, because
 * a client that misses it keeps rendering navigation and route guards under revoked authority (RFC-312 impl-gate P2:
 * Bun returns 0 for a dropped frame, so "dropped" and "threw" are told apart).
 */
export const AUTHORITY_REVALIDATION: RevalidationTrigger = Object.freeze({
  reason: 'authority-changed',
  notice: Object.freeze({
    frame: (principal: WebSocketPrincipal, target: RevalidationTarget | undefined) =>
      Object.freeze({
        type: 'authority.changed' as const,
        revision: principal.authorityRevision ?? target?.revision ?? 0,
      }),
    undelivered: Object.freeze({
      dropped: 'authority-notification-dropped',
      failed: 'authority-notification-failed',
    }),
  }),
})

export interface RevalidateStats {
  scanned: number
  closedAuth: number
  closedGate: number
  refreshed: number
}

/**
 * RFC-649 — the live set, the revocation epoch, the close sequence and the revalidation pass of one daemon
 * application. The composition root builds it once (`createWebSocketConnections`), hands it to
 * `buildWebSocketAdapter`, and hands its `revalidation` port to the write points.
 */
export interface WebSocketConnections<
  P extends WebSocketPrincipal = WebSocketPrincipal,
  A = unknown,
> extends WsConnectionLifecycle<P, A> {
  /** Called from `handleOpen`, before the channel subscribes. */
  track(ws: ServerWebSocket<WsConnectionData<P, A>>): void
  /** Called from `handleClose`. Idempotent — a double close must not throw. */
  untrack(ws: ServerWebSocket<WsConnectionData<P, A>>): void
  /** Close a connection, dropping in-flight frames synchronously first. */
  close(ws: ServerWebSocket<WsConnectionData<P, A>>, code: number, reason: string): void
  /** Snapshot of the live set. A COPY: the rescan closes sockets while iterating. */
  live(): ServerWebSocket<WsConnectionData<P, A>>[]
  count(): number
  /** RFC-212 impl-gate finding 2 — bumped on every revocation. */
  epoch(): number
  revalidateAll(
    trigger: RevalidationTrigger,
    now?: number,
    target?: RevalidationTarget,
  ): Promise<RevalidateStats>
  readonly revalidation: WebSocketRevalidation
}

export function createWebSocketConnections<
  P extends WebSocketPrincipal = WebSocketPrincipal,
  A = unknown,
>(input: { readonly log?: Logger } = {}): WebSocketConnections<P, A> {
  const log = input.log ?? createLogger('ws.revalidate')
  type Ws = ServerWebSocket<WsConnectionData<P, A>>
  const live = new Set<Ws>()

  // RFC-212 impl-gate finding 2 (Codex 2026-07-22): a monotonic counter bumped on
  // every revocation. A connection captures it at the START of its upgrade (before
  // its credential is resolved); if it differs by the time the connection is tracked, a
  // revocation raced the upgrade and this connection — resolved with a possibly
  // stale actor and NOT seen by that rescan's live snapshot — must be re-checked.
  let revalidationEpoch = 0

  const track = (ws: Ws): void => {
    live.add(ws)
  }

  const untrack = (ws: Ws): void => {
    live.delete(ws)
    releaseLease(ws)
  }

  const liveConnections = (): Ws[] => [...live]

  const closeConnection = (ws: Ws, code: number, reason: string): void => {
    // Order matters. `broadcaster.broadcast` is a synchronous for-of and Bun's
    // close callback (which untracks) is async, so a frame arriving between
    // ws.close() and that callback would still be delivered. Set `closing` and
    // unsubscribe SYNCHRONOUSLY here; the frame listener short-circuits on
    // `closing`, and untracking now (rather than waiting for handleClose) keeps
    // the rescan's own snapshot honest.
    ws.data.closing = true
    try {
      ws.data.unsubscribe()
    } catch {
      /* already gone */
    }
    untrack(ws)
    try {
      ws.close(code, reason)
    } catch {
      /* socket already closed by the client */
    }
  }

  /**
   * Deliver a trigger's notice to a connection that survived re-resolution. What an undelivered frame costs is the
   * trigger's call: the transport's authority frame closes the socket (RFC-312 impl-gate P2 — a client that missed it
   * keeps rendering under revoked authority, so it must reconnect), resource-catalog's ACL frame is dropped silently
   * (RFC-324 — the client re-reads on reconnect anyway; closing would cost a reconnect storm for one stale read-only
   * state).
   */
  const deliverNotice = (
    ws: Ws,
    notice: RevalidationNotice,
    target: RevalidationTarget | undefined,
  ): void => {
    const undelivered = notice.undelivered
    try {
      const frame: WsControlMessage = notice.frame(ws.data.actor, target)
      if (ws.send(JSON.stringify(frame)) === 0 && undelivered !== 'ignore') {
        closeConnection(ws, WS_CLOSE_AUTH_REVOKED, undelivered.dropped)
      }
    } catch {
      if (undelivered !== 'ignore') closeConnection(ws, WS_CLOSE_AUTH_REVOKED, undelivered.failed)
    }
  }

  /**
   * RFC-212 — re-check every live connection after a revocation. Runs in the
   * REVOKER's async context (NOT the broadcast path), so frame delivery is
   * untouched. For each connection:
   *   ① re-resolve the actor from its credential fingerprint (read-only)
   *   ② null → credential revoked/expired/user disabled → close(4401)
   *   ③ replace ws.data.actor so ACL-bypass / permission gates see the new
   *      effective permission set
   *   ④ clear the visibility cache (only meaningful for channels that have one)
   *   ⑤ if the channel declares rerunUpgradeGate, re-run it; fail → close(4403)
   * Fail-closed: a resolver that throws closes the socket as auth-revoked.
   */
  const revalidateAll = async (
    trigger: RevalidationTrigger,
    now: number = Date.now(),
    target?: RevalidationTarget,
  ): Promise<RevalidateStats> => {
    const reason = trigger.reason
    const stats: RevalidateStats = { scanned: 0, closedAuth: 0, closedGate: 0, refreshed: 0 }
    // One pass observes one committed provider snapshot at one `now`. Connections
    // carrying the same credential therefore have the same actor verdict.
    // Resolve that credential once while still running every socket's cache
    // clear, upgrade gate, notification and close decision below.
    const identityByRuntime = new Map<
      WebSocketCredentials<P, A>,
      Map<string, Promise<WebSocketIdentity<P, A> | null>>
    >()
    // Snapshot: closeConnection mutates `live` while we iterate.
    for (const ws of liveConnections()) {
      if (ws.data.closing) continue
      if (target !== undefined && ws.data.actor.user.id !== target.userId) continue
      stats.scanned += 1
      let freshIdentity
      try {
        const credentialKey = ws.data.credentials.revalidationKey(ws.data.credential)
        let identityByCredential = identityByRuntime.get(ws.data.credentials)
        if (identityByCredential === undefined) {
          identityByCredential = new Map()
          identityByRuntime.set(ws.data.credentials, identityByCredential)
        }
        let resolution = identityByCredential.get(credentialKey)
        if (resolution === undefined) {
          resolution = ws.data.credentials.reresolve(ws.data.credential, now)
          identityByCredential.set(credentialKey, resolution)
        }
        freshIdentity = await resolution
      } catch (err) {
        log.warn('ws-revalidate-resolve-threw', {
          reason,
          err: err instanceof Error ? err.message : String(err),
        })
        freshIdentity = null
      }
      if (ws.data.closing) continue // a concurrent rescan may have closed it
      if (freshIdentity === null) {
        closeConnection(ws, WS_CLOSE_AUTH_REVOKED, 'auth-revoked')
        stats.closedAuth += 1
        continue
      }
      // ③ actor replacement — required for every channel (see ChannelRevalidation).
      ws.data.actor = freshIdentity.actor
      ws.data.authority = freshIdentity.authority
      stats.refreshed += 1
      // ④ cache clear — a no-op for channels that declare cache.kind === 'none'.
      const spec = ws.data.spec
      if (spec.revalidation.cache.kind === 'prefixes') {
        ws.data.visibilityCache.clear()
      }
      // Notify while the freshly resolved credential is still connected. A
      // revocation can make the channel's own gate fail below; sending first lets
      // the app-wide authority socket refresh navigation and route guards even
      // when this particular business socket is about to close with 4403.
      // RFC-324 —— 授权面变了。重扫本身只做「这条连接还能不能留着」，对**降档**
      // （write → read，仍然看得见）什么也不做，于是被降档的人会一直停在可编辑的
      // 界面上，直到他自己刷新——而他没有任何理由去刷新。这一帧就是缺的那个信号。
      // RFC-719: which frame (if any) and what an undelivered one costs is the trigger's notice.
      if (trigger.notice !== undefined) {
        deliverNotice(ws, trigger.notice, target)
        if (ws.data.closing) continue
      }
      // ⑤ re-run the whole-connection gate where the channel has one.
      if (spec.revalidation.rerunUpgradeGate === true) {
        let verdict
        try {
          verdict = await checkUpgradeGate(ws.data.spec, ws.data.actor, ws.data.channel)
        } catch (err) {
          log.warn('ws-revalidate-gate-threw', {
            reason,
            err: err instanceof Error ? err.message : String(err),
          })
          verdict = { code: 'gate-threw', message: 'revalidation gate error' }
        }
        if (ws.data.closing) continue
        if (verdict !== true) {
          closeConnection(ws, WS_CLOSE_NOT_VISIBLE, verdict.code)
          stats.closedGate += 1
          continue
        }
      }
      // Survived the pass with a refreshed actor — unfreeze so the broadcast path
      // delivers again (impl-gate: the frame freeze is only for the pass duration).
      if (!ws.data.closing) {
        ws.data.revalidating = false
        // RFC-312 实现门 P1 —— 冻结期间到达的帧是被**丢弃**的，不是排队。累积式增量流
        // （presence）因此会永久停在旧状态。让通道自己声明如何重同步（数据而非分支）；
        // 没有累积状态的通道不实现该钩子，行为逐字不变。
        ws.data.spec.resync?.(ws)
      }
    }
    if (stats.closedAuth > 0 || stats.closedGate > 0) {
      log.info('ws-revalidate', { reason, ...stats })
    }
    return stats
  }

  // RFC-212 T6 — the write points fan out here through `revalidation`. Fire-and-forget for `revoked`: the write
  // point does not wait for sockets to close.
  const run = (trigger: RevalidationTrigger, target?: RevalidationTarget): Promise<void> => {
    // finding 2: bump the epoch FIRST so an upgrade in flight (which already
    // captured the old epoch) can detect that it raced this revocation.
    revalidationEpoch += 1
    // RFC-212 impl-gate (Codex 2026-07-22): SYNCHRONOUSLY freeze every live
    // connection BEFORE the async pass starts. The revocation write has already
    // committed by the time the trigger fires, so between here and each
    // connection's re-resolve the synchronous broadcast for-of must not deliver a
    // frame under the stale actor. `revalidating` is cleared per-connection by the
    // pass once its actor is refreshed (or the socket is closed).
    const frozen = liveConnections().filter(
      (ws) => target === undefined || ws.data.actor.user.id === target.userId,
    )
    for (const ws of frozen) {
      if (!ws.data.closing) ws.data.revalidating = true
    }
    return revalidateAll(trigger, Date.now(), target)
      .then(() => undefined)
      .catch((err) => {
        log.warn('ws-revalidate-threw', {
          reason: trigger.reason,
          err: err instanceof Error ? err.message : String(err),
        })
        // A failed pass must never leave a live socket frozen indefinitely or
        // restore it under an actor we did not finish checking. Fail closed for
        // every connection captured by this trigger that is still unresolved.
        for (const ws of frozen) {
          if (!ws.data.closing && ws.data.revalidating) {
            closeConnection(ws, WS_CLOSE_AUTH_REVOKED, 'auth-revalidation-failed')
          }
        }
        // Legacy fire-and-forget callers suppress this after the fail-closed
        // cleanup. Targeted RFC-305 callers attach an onFailure observer and
        // must receive the failure for health diagnostics.
        throw err
      })
  }

  const revalidation: WebSocketRevalidation = Object.freeze({
    revoked(trigger: RevalidationTrigger): void {
      void run(trigger).catch(() => {
        // `run` logs and fails closed. This terminal catch protects fire-and-forget callers from an unhandled
        // rejection.
      })
    },
    revokedAndWait(trigger: RevalidationTrigger): Promise<void> {
      return run(trigger)
    },
    authorityChanged(userId: string, revision: number, onFailure?: (error: unknown) => void): void {
      void run(AUTHORITY_REVALIDATION, { userId, revision }).catch((error: unknown) => {
        // `run` fails closed for every targeted socket.
        onFailure?.(error)
      })
    },
  })

  return Object.freeze({
    track,
    untrack,
    close: closeConnection,
    live: liveConnections,
    count: () => live.size,
    epoch: () => revalidationEpoch,
    revalidateAll,
    revalidation,
    // RFC-212 T7 — the frame path (registry.ts) detects an expired credential but delegates the close here, where
    // the close sequence lives (`WsConnectionData.lifecycle`).
    expireCredential(ws: Ws): void {
      closeConnection(ws, WS_CLOSE_AUTH_REVOKED, 'auth-expired')
    },
    // RFC-650 (was the adapter's `IdentityAccessWsBinding.requestAuthorityRevalidation`) — the outbound fence saw a
    // stale authority revision; refresh that account's sockets.
    requestAuthorityRevalidation(userId: string, revision: number): void {
      revalidation.authorityChanged(userId, revision, (error) => {
        log.warn('targeted authority revalidation failed', {
          userId,
          revision,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    },
  })
}
