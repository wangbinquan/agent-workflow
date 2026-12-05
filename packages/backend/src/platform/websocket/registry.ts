// RFC-152 — WS channel registry (double-ended, backend half). RFC-650 — the channel vocabulary and the generic machinery
// only; the channel table (each channel's gates, replay and presence) is runtime-management's
// (`modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts`) and bootstrap hands it to the adapter.
//
// Single source of truth for every WS channel's wire surface: path regex +
// param parsing, hello frame name, broadcaster channel key, and the channel's
// auth form. RFC-147-style rule: the three auth forms are NOT flattened into
// one slot (D1) —
//   (a) `upgradeGate`  — whole-connection gate at upgrade time;
//   (b) `frameGate`    — per-frame filtering, with an optional
//                        `shortCircuitPermission` that sends synchronously without consulting the gate;
//   (c) neither        — every frame forwards.
//
// `gatedSubscribe` is the one subscription pipeline every channel goes
// through (permission short-circuit → frameGate → error ⇒ drop the frame).

import type { ServerWebSocket } from 'bun'
import type {
  IntentSessionWsMessage,
  McpRuntimeTestWsMessage,
  ObservationWsMessage,
  Permission,
  PresenceWsMessage,
  MemoryDistillJobWsMessage,
  ScheduledTaskWsMessage,
  MemoryWsMessage,
  RepoImportWsMessage,
  TaskWsMessage,
  TasksListWsMessage,
  WorkgroupsWsMessage,
  WorkflowsWsMessage,
  WsControlMessage,
} from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
import type {
  WorkgroupsBroadcastContext,
  WorkflowsBroadcastContext,
  McpRuntimeTestBroadcastContext,
  ObservationBroadcastContext,
  TasksListBroadcastContext,
} from './broadcaster'
import type {
  WebSocketAccountFence,
  WebSocketCredential,
  WebSocketCredentials,
  WebSocketLease,
  WebSocketPrincipal,
} from './ports'

const log = createLogger('ws.registry')

// -----------------------------------------------------------------------------
// Channel params / message maps — ConnectionData's channel union and
// safeSend's outbound union both derive from these.
// -----------------------------------------------------------------------------

export interface ChannelParamsByKind {
  authority: { kind: 'authority' }
  task: { kind: 'task'; taskId: string; since?: number }
  'tasks-list': { kind: 'tasks-list' }
  workflows: { kind: 'workflows' }
  workgroups: { kind: 'workgroups' }
  'repo-import': { kind: 'repo-import'; batchId: string }
  memories: { kind: 'memories' }
  'memory-distill-jobs': { kind: 'memory-distill-jobs' }
  'scheduled-tasks': { kind: 'scheduled-tasks' }
  'intent-sessions': { kind: 'intent-sessions' }
  'mcp-runtime-tests': { kind: 'mcp-runtime-tests' }
  presence: { kind: 'presence' }
  observation: { kind: 'observation' }
}

export interface ChannelMessageByKind {
  authority: WsControlMessage
  task: TaskWsMessage
  'tasks-list': TasksListWsMessage
  workflows: WorkflowsWsMessage
  workgroups: WorkgroupsWsMessage
  'repo-import': RepoImportWsMessage
  memories: MemoryWsMessage
  'memory-distill-jobs': MemoryDistillJobWsMessage
  'scheduled-tasks': ScheduledTaskWsMessage
  'intent-sessions': IntentSessionWsMessage
  'mcp-runtime-tests': McpRuntimeTestWsMessage
  presence: PresenceWsMessage
  observation: ObservationWsMessage
}

/** Process-local metadata delivered beside frames; never part of JSON wire. */
export interface ChannelBroadcastContextByKind {
  authority: never
  task: never
  'tasks-list': TasksListBroadcastContext
  workflows: WorkflowsBroadcastContext
  workgroups: WorkgroupsBroadcastContext
  'repo-import': never
  memories: never
  'memory-distill-jobs': never
  'scheduled-tasks': never
  'intent-sessions': never
  'mcp-runtime-tests': McpRuntimeTestBroadcastContext
  presence: never
  observation: ObservationBroadcastContext
}

export type WsChannelKind = keyof ChannelParamsByKind
export type AnyChannelParams = ChannelParamsByKind[WsChannelKind]
export type AnyChannelMessage = ChannelMessageByKind[WsChannelKind]
/** Everything the WS server may write to a socket (channel frames + control). */
export type WsOutboundMessage = AnyChannelMessage | WsControlMessage

/** Adapter-owned reference; the transport never interprets local token kinds. */
export type WsCredential = WebSocketCredential

/**
 * RFC-649 / RFC-650 — the connection lifecycle the frame path calls for an expired credential, a failed account fence
 * or a stale authority revision. server.ts fills it with the application's `WebSocketConnections` instance, which owns
 * the close sequence and the revalidation, so registry.ts never imports connections.ts.
 */
export interface WsConnectionLifecycle<
  P extends WebSocketPrincipal = WebSocketPrincipal,
  A = unknown,
> {
  expireCredential(ws: ServerWebSocket<WsConnectionData<P, A>>): void
  requestAuthorityRevalidation(userId: string, revision: number): void
}

export interface WsConnectionData<P extends WebSocketPrincipal = WebSocketPrincipal, A = unknown> {
  channel: AnyChannelParams
  /** RFC-650 — the erased declaration of this connection's channel, taken from the adapter's table at upgrade. */
  readonly spec: ErasedChannelSpec<P, A>
  /** RFC-649 — the owning connection instance's lifecycle (expiry close, authority refresh). */
  readonly lifecycle: WsConnectionLifecycle<P, A>
  /**
   * Resolved actor. RFC-212 makes this MUTABLE: the revalidation pass replaces
   * it wholesale so that the permission short-circuit and permission-set gates
   * pick up an access change.
   * Its only writer is that pass.
   */
  actor: P
  /** Same opaque handle minted with `actor` at credential admission. */
  authority: A
  /** Bound auth persistence used only by upgrade/revalidation, never frame delivery. */
  credentials: WebSocketCredentials<P, A>
  /** RFC-650 — the synchronous account fence the outbound path consults. */
  accountFence: WebSocketAccountFence<P>
  /** RFC-212 / RFC-647 — the adapter's opaque handle, handed back for revalidation, frame expiry and re-resolve. */
  credential: WsCredential
  /**
   * RFC-312 / RFC-650 —— a channel's **single-release lease** (presence today).
   *
   * Why a handle and not a flag: the same connection's release path is called twice —
   * `closeConnection` untracks synchronously, Bun's close callback (`handleClose`) once more.
   * The release side clears this field before calling it, so it runs at most once in any re-entry order.
   */
  lease?: WebSocketLease
  /**
   * RFC-212 — set synchronously right before `ws.close()`, so a frame that
   * arrives between the close call and Bun's async close callback is dropped.
   */
  closing: boolean
  /**
   * RFC-212 impl-gate (Codex 2026-07-22): set SYNCHRONOUSLY by the revocation
   * trigger BEFORE the async revalidation pass runs, so the synchronous broadcast
   * for-of cannot deliver a frame under the connection's OLD actor/permissions
   * while the pass is still re-resolving it.
   */
  revalidating: boolean
  /** RFC-312 —— `sendJson` 补发快照时的重入守卫（见该函数注释）。 */
  resyncing?: boolean
  /**
   * RFC-212 impl-gate finding 2 (Codex 2026-07-22): the revocation epoch captured
   * at the START of this connection's upgrade (before resolveActor).
   */
  upgradeEpoch: number
  unsubscribe: () => void
  /** RFC-054 W2-4 — per-connection visibility cache. Dropped with the connection. */
  visibilityCache: Map<string, boolean>
}

/** Upgrade-time refusal; server.ts maps it onto a 403 JSON response. */
export interface WsUpgradeRefusal {
  code: string
  message: string
}

/** Context handed to per-frame gates. */
export interface FrameGateCtx<P extends WebSocketPrincipal = WebSocketPrincipal, A = unknown> {
  actor: P
  authority?: A
  cache: Map<string, boolean>
}

/** Structural view of a TypedBroadcaster — gatedSubscribe only subscribes. */
export interface WsBroadcasterLike<M, C = never> {
  subscribe(channel: string, listener: (msg: M, context: C | undefined) => void): () => void
}

/**
 * RFC-212 — how a channel must be re-checked when authorization is revoked.
 * REQUIRED on every ChannelSpec (`WsChannelTable` is a mapped type over `WsChannelKind`).
 */
export interface ChannelRevalidation {
  readonly refreshActor: true
  readonly cache:
    | { readonly kind: 'none'; readonly why: string }
    | { readonly kind: 'prefixes'; readonly prefixes: readonly string[] }
  readonly rerunUpgradeGate: boolean | { readonly na: string }
}

export interface ChannelSpec<
  K extends WsChannelKind,
  M,
  P extends WebSocketPrincipal = WebSocketPrincipal,
  A = unknown,
> {
  kind: K
  /** RFC-212 — required; see ChannelRevalidation. */
  revalidation: ChannelRevalidation
  /**
   * RFC-650 (was RFC-247 §3.5 `TOKEN_ALLOWED_WS_CHANNELS`) — whether a `general` personal access token may open this
   * channel. Required, so a new channel states it at compile time; `false` refuses with `token-forbidden-channel`.
   */
  tokenAccess: boolean
  /** hello-frame channel name (parametrized channels compose with params). */
  helloName: (p: ChannelParamsByKind[K]) => string
  pathRe: RegExp
  /** RFC-317 T56 —— 一条**能被 `pathRe` 匹中**的样例路径（必填）。 */
  samplePath: string
  parse: (m: RegExpMatchArray, url: URL) => ChannelParamsByKind[K] | null
  broadcaster: WsBroadcasterLike<M, ChannelBroadcastContextByKind[K]>
  /** Broadcaster channel key — always delegates to the broadcaster.ts constants so producers can never drift. */
  channelKeyOf: (p: ChannelParamsByKind[K]) => string
  /** (a) whole-connection gate at upgrade time. */
  upgradeGate?: (actor: P, p: ChannelParamsByKind[K]) => Promise<true | WsUpgradeRefusal>
  /** (b) per-frame filter. */
  frameGate?: (
    ctx: FrameGateCtx<P, A>,
    msg: M,
    context?: ChannelBroadcastContextByKind[K],
  ) => Promise<boolean>
  /**
   * RFC-650 (was `aclBypassShortCircuit`) — an actor holding this effective permission is sent the frame synchronously
   * without consulting frameGate. The shortcut is an optimization only; the owner's frameGate must reach the same verdict.
   */
  shortCircuitPermission?: Permission
  /** open-time extra (task `?since` replay, presence). Runs after the hello frame. */
  onOpenExtra?: (
    ws: ServerWebSocket<WsConnectionData<P, A>>,
    p: ChannelParamsByKind[K],
  ) => Promise<void>
  /** RFC-312 实现门 P1 —— 复核解冻后 / 发帧被丢弃后的重同步（累积式增量流才实现）。 */
  resync?: (ws: ServerWebSocket<WsConnectionData<P, A>>) => void
}

/**
 * RFC-650 — releases the connection's lease, **at most once**: clear the handle first, then call it, so the double
 * close (`closeConnection` + Bun's close callback) cannot release twice.
 */
export function releaseLease<P extends WebSocketPrincipal, A>(
  ws: ServerWebSocket<WsConnectionData<P, A>>,
): void {
  const lease = ws.data.lease
  ws.data.lease = undefined
  lease?.release()
}

/**
 * RFC-312 / RFC-650 —— install a lease **only while the connection is not closing** (`handleOpen` may await the epoch
 * re-check while the client disconnects; a lease installed after `handleClose` ran would never be released).
 */
export function installLease<P extends WebSocketPrincipal, A>(
  ws: ServerWebSocket<WsConnectionData<P, A>>,
  open: () => WebSocketLease | null,
): void {
  if (ws.data.closing) return
  ws.data.lease = open() ?? undefined
  // 双保险：若在 open() 与装句柄之间连接已被标记关闭，立即对消。
  if (ws.data.closing) releaseLease(ws)
}

// -----------------------------------------------------------------------------
// The table type.
// -----------------------------------------------------------------------------

export type WsChannelTable<P extends WebSocketPrincipal = WebSocketPrincipal, A = unknown> = {
  [K in WsChannelKind]: ChannelSpec<K, ChannelMessageByKind[K], P, A>
}

/** Registry iteration order == the pre-registry parseChannel check order. */
export function channelKindsOf<P extends WebSocketPrincipal, A>(
  table: WsChannelTable<P, A>,
): readonly WsChannelKind[] {
  return Object.keys(table) as WsChannelKind[]
}

// -----------------------------------------------------------------------------
// Erased dispatch — the ONE place where the spec/params correlation is cast away.
// -----------------------------------------------------------------------------

export interface ErasedChannelSpec<P extends WebSocketPrincipal = WebSocketPrincipal, A = unknown> {
  kind: WsChannelKind
  revalidation: ChannelRevalidation
  tokenAccess: boolean
  helloName: (p: AnyChannelParams) => string
  pathRe: RegExp
  parse: (m: RegExpMatchArray, url: URL) => AnyChannelParams | null
  channelKeyOf: (p: AnyChannelParams) => string
  broadcaster: WsBroadcasterLike<AnyChannelMessage, AnyBroadcastContext>
  upgradeGate?(actor: P, p: AnyChannelParams): Promise<true | WsUpgradeRefusal>
  frameGate?(
    ctx: FrameGateCtx<P, A>,
    msg: AnyChannelMessage,
    context?: AnyBroadcastContext,
  ): Promise<boolean>
  shortCircuitPermission?: Permission
  onOpenExtra?(ws: ServerWebSocket<WsConnectionData<P, A>>, p: AnyChannelParams): Promise<void>
  resync?(ws: ServerWebSocket<WsConnectionData<P, A>>): void
}

type AnyBroadcastContext = ChannelBroadcastContextByKind[WsChannelKind]

export function erasedSpecOf<P extends WebSocketPrincipal, A>(
  table: WsChannelTable<P, A>,
  kind: WsChannelKind,
): ErasedChannelSpec<P, A> {
  return table[kind] as unknown as ErasedChannelSpec<P, A>
}

// -----------------------------------------------------------------------------
// Public pipeline.
// -----------------------------------------------------------------------------

/** Iterate the table's pathRes; first match parses. null = unknown channel. */
export function parseWsChannel<P extends WebSocketPrincipal, A>(
  table: WsChannelTable<P, A>,
  url: URL,
): AnyChannelParams | null {
  for (const kind of channelKindsOf(table)) {
    const spec = erasedSpecOf(table, kind)
    const m = spec.pathRe.exec(url.pathname)
    if (m !== null) return spec.parse(m, url)
  }
  return null
}

/** Run the channel's upgrade gate, if any. true = proceed with the upgrade. */
export async function checkUpgradeGate<P extends WebSocketPrincipal, A>(
  spec: ErasedChannelSpec<P, A>,
  actor: P,
  params: AnyChannelParams,
): Promise<true | WsUpgradeRefusal> {
  if (spec.upgradeGate === undefined) return true
  return spec.upgradeGate(actor, params)
}

/**
 * The one subscription pipeline (design §1): register on the broadcaster
 * channel, emit the hello frame (with `since` echoed for replay channels),
 * and gate every outgoing frame:
 *
 *   permission short-circuit (sync send) → frameGate (async) → gate error ⇒ DROP.
 */
export function gatedSubscribe<P extends WebSocketPrincipal, A>(
  ws: ServerWebSocket<WsConnectionData<P, A>>,
  spec: ErasedChannelSpec<P, A>,
  params: AnyChannelParams,
): void {
  const erased = spec
  const channelKey = erased.channelKeyOf(params)
  ws.data.unsubscribe = erased.broadcaster.subscribe(channelKey, (msg, context) => {
    // RFC-212 — closing / revalidating are synchronous short-circuits; both are false on the hot path.
    if (ws.data.closing || ws.data.revalidating) return
    // RFC-212 T7 — natural expiry: a purely local `now > expiresAt` comparison, zero DB.
    const expiresAt = ws.data.credentials.expiresAt(ws.data.credential)
    if (expiresAt !== null && Date.now() > expiresAt) {
      ws.data.lifecycle.expireCredential(ws)
      return
    }
    // Row-level permission fast path (RFC-650: the permission is the channel's declaration).
    if (
      erased.shortCircuitPermission !== undefined &&
      ws.data.actor.permissions.has(erased.shortCircuitPermission)
    ) {
      sendJson(ws, msg)
      return
    }
    if (erased.frameGate === undefined) {
      sendJson(ws, msg)
      return
    }
    // Fire-and-forget the async gate; a throwing gate (DB blip) falls back
    // to NOT sending — same safer-default as the unknown-shape drops.
    const gateActor = ws.data.actor
    erased
      .frameGate(
        {
          actor: gateActor,
          authority: ws.data.authority,
          cache: ws.data.visibilityCache,
        },
        msg,
        context,
      )
      .then((visible) => {
        // RFC-305 async-continuation fence: a verdict minted by the prior authority must never authorize a later send.
        if (visible && ws.data.actor === gateActor) sendJson(ws, msg)
      })
      .catch((err) => {
        log.warn('frame gate threw', {
          channel: channelKey,
          err: err instanceof Error ? err.message : String(err),
        })
      })
  })
  const hello: WsControlMessage = { type: 'hello', channel: erased.helloName(params) }
  // Replay channels (task ?since=N) echo the anchor back in the hello frame.
  const since = (params as { since?: unknown }).since
  if (typeof since === 'number') hello.since = since
  sendJson(ws, hello)
}

/** open-time entry: gatedSubscribe + the channel's onOpenExtra (task replay, presence). */
export async function openWsChannel<P extends WebSocketPrincipal, A>(
  ws: ServerWebSocket<WsConnectionData<P, A>>,
  params: AnyChannelParams,
): Promise<void> {
  const spec = ws.data.spec
  gatedSubscribe(ws, spec, params)
  if (spec.onOpenExtra !== undefined) {
    await spec.onOpenExtra(ws, params)
  }
}

/** RFC-650 — exported for the channel table's open-time and resync frames (task replay, presence snapshot). */
export function sendJson<P extends WebSocketPrincipal, A>(
  ws: ServerWebSocket<WsConnectionData<P, A>>,
  msg: WsOutboundMessage,
): void {
  if (!authorityRevisionCurrent(ws)) return
  try {
    // RFC-312 实现门 P1 —— Bun 的 `ws.send()` 用**返回 0 表示这一帧被丢弃**（背压 / 已关闭）。
    const written = ws.send(JSON.stringify(msg))
    if (written === 0) {
      const spec = ws.data.spec
      // 重入守卫：补发的快照本身也可能被丢（背压未缓解）。只尝试一次，避免在压力下自激。
      if (spec.resync !== undefined && !ws.data.resyncing) {
        ws.data.resyncing = true
        try {
          spec.resync(ws)
        } finally {
          ws.data.resyncing = false
        }
      }
    }
  } catch (err) {
    log.warn('send failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** RFC-305 DB/current outbound fence. **同步**是硬约束：发帧要在当前 tick 内定夺。RFC-650: the judgement is
 * identity-access's (`WebSocketAccountFence`); a fence that throws fails closed exactly like `closed`. */
function authorityRevisionCurrent<P extends WebSocketPrincipal, A>(
  ws: ServerWebSocket<WsConnectionData<P, A>>,
): boolean {
  let verdict
  try {
    verdict = ws.data.accountFence.verdict(ws.data.actor)
  } catch (error) {
    log.warn('authority revision fence failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    ws.data.lifecycle.expireCredential(ws)
    return false
  }
  if (verdict === 'current') return true
  if (verdict === 'closed') {
    ws.data.lifecycle.expireCredential(ws)
    return false
  }
  // Drop this frame, synchronously freeze later ones, and ask the targeted
  // revalidation pass to rebuild the actor from the committed revision.
  ws.data.revalidating = true
  ws.data.lifecycle.requestAuthorityRevalidation(ws.data.actor.user.id, verdict.stale)
  return false
}
