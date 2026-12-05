// WebSocket server adapter for Bun.serve().
//
// Bun's WebSocket API splits work between `fetch` (does `server.upgrade()`)
// and `websocket` handlers (open/message/close). This module exposes
// `buildWebSocketAdapter(deps)` which returns both, so the daemon entry point
// stays a thin shim around `Bun.serve({ fetch, websocket })`.
//
// RFC-152 — everything channel-specific (path regex + param parsing, hello
// frame, broadcaster key, upgrade-time gates, per-frame gates, `?since`
// replay) lives in ws/registry.ts as data. This file only owns the
// channel-agnostic transport skeleton:
//
//   tryUpgrade:  parse (registry iteration) → token → registry upgradeGate
//                → server.upgrade
//   open:        registry openWsChannel (gatedSubscribe + hello + onOpenExtra)
//   close:       unsubscribe
//   message:     bounded ping/pong only (domain channels remain server→client)
//
// There must be NO per-channel `kind === '…'` branch in this file — adding a
// channel means adding a registry spec, nothing here. A source-level ratchet
// test (tests/rfc152-ws-task-channel.test.ts) locks that in.
//
// Token auth: `?token=` accepts session tokens (aws_s_…), PATs (aws_pat_…)
// and the legacy daemon token — the same set the HTTP `multiAuth` middleware
// recognises (RFC-036).

import type { ServerWebSocket } from 'bun'
import { type WsControlMessage, WsClientControlMessageSchema } from '@agent-workflow/shared'
import type {
  DirectRequestAuthority,
  AuthenticatedAuthoritySnapshot as Actor,
} from '@/modules/identity-access/public/participants'
import type {
  RealtimeCredential,
  RealtimeIdentityAccess,
  RealtimeRuntime,
} from '@/modules/runtime-management/public/participants'
import { createLogger } from '@/platform/logging/logger'
import {
  checkUpgradeGate,
  openWsChannel,
  parseWsChannel,
  type IdentityAccessWsBinding,
  type WsConnectionData,
  type WsChannelKind,
} from './registry'
import {
  WS_CLOSE_AUTH_REVOKED,
  WS_CLOSE_NOT_VISIBLE,
  type WebSocketConnections,
} from './connections'

const log = createLogger('ws.server')

/**
 * Per-connection data — derived from the registry's channel-params union
 * (RFC-152: the previously hand-written kind union now comes from
 * ChannelParamsByKind).
 */
type ConnectionData = WsConnectionData

/**
 * Provider-session WebSocket admission. Bootstrap closes this handle before it
 * releases a provider: new upgrades are refused, already-open sockets are
 * synchronously untracked/closed, and the returned promise waits for every
 * upgrade that was accepted by Bun but has not reached `open` yet.
 */
export interface WebSocketAdmissionHandle {
  close(): Promise<void>
  open(): void
}

interface UpgradeAdmissionLease {
  isAdmitted(): boolean
  settle(): void
}

interface WebSocketAdmissionController {
  readonly handle: WebSocketAdmissionHandle
  beginUpgrade(): UpgradeAdmissionLease | null
  prepareUpgrade(data: ConnectionData, lease: UpgradeAdmissionLease): void
  cancelUpgrade(data: ConnectionData): void
  acceptConnection(ws: ServerWebSocket<ConnectionData>): boolean
  releaseConnection(ws: ServerWebSocket<ConnectionData>): void
}

export const WS_CLOSE_PROVIDER_TRANSITION = 1012

function createWebSocketAdmissionController(
  connections: WebSocketConnections,
): WebSocketAdmissionController {
  let accepting = true
  let nextLeaseId = 0
  const upgradeLeases = new Set<number>()
  const pendingByData = new Map<ConnectionData, UpgradeAdmissionLease>()
  const admittedConnections = new Set<ServerWebSocket<ConnectionData>>()
  const drainWaiters = new Set<() => void>()

  const drained = (): boolean => upgradeLeases.size === 0 && admittedConnections.size === 0

  const resolveDrainWaiters = (): void => {
    if (!drained()) return
    for (const resolve of drainWaiters) resolve()
    drainWaiters.clear()
  }

  const beginUpgrade = (): UpgradeAdmissionLease | null => {
    if (!accepting) return null
    const leaseId = ++nextLeaseId
    upgradeLeases.add(leaseId)
    let settled = false
    return Object.freeze({
      isAdmitted: () => accepting && !settled,
      settle() {
        if (settled) return
        settled = true
        upgradeLeases.delete(leaseId)
        resolveDrainWaiters()
      },
    })
  }

  const handle: WebSocketAdmissionHandle = Object.freeze({
    async close() {
      accepting = false
      for (const ws of [...admittedConnections]) {
        admittedConnections.delete(ws)
        connections.close(ws, WS_CLOSE_PROVIDER_TRANSITION, 'provider-transition')
      }
      if (drained()) return
      await new Promise<void>((resolve) => drainWaiters.add(resolve))
    },
    open() {
      if (!drained()) {
        throw new Error('websocket-admission-not-drained')
      }
      accepting = true
    },
  })

  return {
    handle,
    beginUpgrade,
    prepareUpgrade(data, lease) {
      pendingByData.set(data, lease)
    },
    cancelUpgrade(data) {
      const lease = pendingByData.get(data)
      pendingByData.delete(data)
      lease?.settle()
    },
    acceptConnection(ws) {
      const lease = pendingByData.get(ws.data)
      pendingByData.delete(ws.data)
      if (!accepting) {
        lease?.settle()
        connections.close(ws, WS_CLOSE_PROVIDER_TRANSITION, 'provider-transition')
        return false
      }
      admittedConnections.add(ws)
      connections.track(ws)
      lease?.settle()
      return true
    },
    releaseConnection(ws) {
      const lease = pendingByData.get(ws.data)
      pendingByData.delete(ws.data)
      admittedConnections.delete(ws)
      lease?.settle()
      resolveDrainWaiters()
    },
  }
}

export interface WebSocketAdapterDeps {
  realtime: RealtimeRuntime
  /** One bootstrap-owned identity-access runtime shared with HTTP and MCP. */
  identityAccess: RealtimeIdentityAccess
  /** RFC-649 — the application's connection instance (live set, epoch, close sequence, revalidation). */
  readonly connections: WebSocketConnections
}

export interface WebSocketAdapter {
  /** Provider lifecycle fence bound directly into DaemonProviderRuntimeSession. */
  admission: WebSocketAdmissionHandle
  /** RFC-649 — the connection instance this adapter tracks into (read-only view for whole-application cases). */
  readonly connections: WebSocketConnections

  /**
   * Try to upgrade a WebSocket request. Returns true if handled (caller
   * should return without producing a Response), false if the request isn't
   * a WS endpoint at all, or a Response to send back when the upgrade is
   * refused (bad token, unknown channel, etc.).
   *
   * Async because token resolution (RFC-036) may consult provider persistence to validate a
   * session token or PAT before the upgrade is allowed.
   */
  tryUpgrade(req: Request, server: { upgrade: BunUpgradeFn }): Promise<true | false | Response>

  /**
   * Bun.serve `websocket` handler tree. Pass directly to Bun.serve().
   */
  handlers: {
    open(ws: ServerWebSocket<ConnectionData>): void | Promise<void>
    close(ws: ServerWebSocket<ConnectionData>): void
    message(ws: ServerWebSocket<ConnectionData>, msg: string | Buffer): void
  }
}

type BunUpgradeFn = (req: Request, opts: { data: ConnectionData }) => boolean

export function buildWebSocketAdapter(deps: WebSocketAdapterDeps): WebSocketAdapter {
  const connections = deps.connections
  const admission = createWebSocketAdmissionController(connections)
  const identityAccess: IdentityAccessWsBinding = Object.freeze({
    directAuthority: deps.identityAccess.directAuthority,
    authorityFence: deps.identityAccess.authorityFence,
    presenceConnections: deps.identityAccess.presenceConnections,
    presenceQuery: deps.identityAccess.presenceQuery,
    requestAuthorityRevalidation(userId: string, revision: number) {
      connections.revalidation.authorityChanged(userId, revision, (error) => {
        log.warn('targeted authority revalidation failed', {
          userId,
          revision,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    },
  })

  async function tryUpgrade(
    req: Request,
    server: { upgrade: BunUpgradeFn },
  ): Promise<true | false | Response> {
    const url = new URL(req.url)
    if (!url.pathname.startsWith('/ws/')) return false
    // RFC-203 T6: WS upgrade rejections use the SAME flat uniform error body
    // as every HTTP route ({ok:false, code, message}) — the old nested
    // {error:{...}} shape needed a defensive branch in the frontend decoder.
    const wsError = (code: string, message: string, status: number): Response =>
      new Response(JSON.stringify({ ok: false, code, message }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    const upgradeLease = admission.beginUpgrade()
    if (upgradeLease === null) {
      return wsError(
        'ws-admission-closed',
        'websocket admission is closed for a provider transition',
        503,
      )
    }
    let pendingData: ConnectionData | null = null
    let transferredToSocket = false
    try {
      const channel = parseWsChannel(url)
      if (channel === null) {
        return wsError('ws-unknown-channel', 'unknown ws channel', 404)
      }
      // The selected Identity Access adapter owns credential extraction.
      // RFC-212 impl-gate finding 2: capture the revocation epoch BEFORE resolving
      // the actor, so a revocation that commits during this upgrade (any of the
      // awaits below) is detectable at open time.
      const upgradeEpoch = connections.epoch()
      let actor: Actor | null = null
      let authority: DirectRequestAuthority | null = null
      // RFC-312 T0 —— 一次解析同时拿到 actor 与凭据指纹。此前这里解析一遍、下面
      // `buildWsCredential` 对同一个 token 再解析一遍，于是每次升级查 5 次、**写两次**
      // `last_used_at`（rolling renewal 被执行了两遍）。合并后 3 读 1 写，对所有 WS 连接生效。
      let credential: RealtimeCredential | null = null
      try {
        const resolved = await deps.realtime.credentials.resolveUpgrade({
          url: req.url,
          header: (name) => req.headers.get(name),
        })
        if (resolved.rejection !== undefined) {
          return wsError(
            resolved.rejection.code,
            resolved.rejection.message,
            resolved.rejection.status,
          )
        }
        actor = resolved.actor
        authority = resolved.authority
        credential = resolved.credential
      } catch (err) {
        log.warn('upgrade-token-resolve-threw', {
          err: err instanceof Error ? err.message : String(err),
        })
      }
      if (actor === null || authority === null || credential === null) {
        return wsError('auth-required', 'invalid or missing token', 401)
      }
      // RFC-247 D2 / §3.5 — the token gates for WebSocket.
      //
      // `/ws/*` is upgraded here in Bun.serve's fetch handler, entirely OUTSIDE
      // `multiAuth` (which is mounted on `/api/*`), and `resolveActor` above
      // accepts PATs. So none of the three gates the route-metadata layer applies
      // to HTTP reach this path — they have to be restated.
      //
      //   · purpose: an `mcp_only` token is for `/api/mcp` and nothing else. Left
      //     unhandled, a token that cannot call `GET /api/tasks` could simply
      //     subscribe to `/ws/tasks/:id` for the same data.
      //   · channel allowlist: DEFAULT DENY. `repo-import` is owner-gated since
      //     RFC-285 B6② (the RFC-152 D4 leftover is closed), and `intent-sessions`
      //     carries a domain RFC-247 D7 puts permanently out of a token's reach.
      //     Denying by default means a channel added later is closed to tokens
      //     until someone decides otherwise, rather than open until someone
      //     notices.
      if (actor.source === 'pat') {
        if (actor.purpose === 'mcp_only') {
          return wsError(
            'token-mcp-only',
            'this token was issued for MCP use only and cannot open a WebSocket',
            403,
          )
        }
        if (!TOKEN_ALLOWED_WS_CHANNELS[channel.kind]) {
          return wsError(
            'token-forbidden-channel',
            `personal access tokens cannot open the '${channel.kind}' channel`,
            403,
          )
        }
      }

      // RFC-152 — upgrade-time whole-connection gates come from the registry:
      //   task               → canViewTask (RFC-054 W2-4; the tasks-list channel
      //                        does per-frame filtering instead because it
      //                        enumerates all tasks system-wide),
      //   memory-distill-jobs → explicit capability gate,
      //   everything else     → gate-less, passes through.
      const verdict = await checkUpgradeGate(deps.realtime.channels, actor, channel)
      if (verdict !== true) {
        return wsError(verdict.code, verdict.message, 403)
      }
      const data: ConnectionData = {
        channel,
        lifecycle: connections,
        actor,
        authority,
        identityAccess,
        channels: deps.realtime.channels,
        credentials: deps.realtime.credentials,
        // RFC-212 / RFC-647 — the opaque handle the selected adapter issued for this upgrade (never the raw token). The
        // adapter keys the fingerprint and expiry by it, so a live socket can be re-checked when a credential is revoked
        // and the frame path can check expiry without the database; only the issuing adapter reads it.
        credential,
        closing: false,
        revalidating: false,
        upgradeEpoch,
        unsubscribe: () => {
          /* set on open */
        },
        visibilityCache: new Map<string, boolean>(),
      }
      if (!upgradeLease.isAdmitted()) {
        return wsError(
          'ws-admission-closed',
          'websocket admission is closed for a provider transition',
          503,
        )
      }
      admission.prepareUpgrade(data, upgradeLease)
      pendingData = data
      const ok = server.upgrade(req, { data })
      if (!ok) {
        return wsError('upgrade-failed', 'websocket upgrade failed', 426)
      }
      transferredToSocket = true
      return true
    } finally {
      if (!transferredToSocket) {
        if (pendingData === null) upgradeLease.settle()
        else admission.cancelUpgrade(pendingData)
      }
    }
  }

  async function handleOpen(ws: ServerWebSocket<ConnectionData>): Promise<void> {
    const ch = ws.data.channel
    log.debug('open', { channel: ch })
    // RFC-212 — join the live set BEFORE subscribing, so a revocation racing
    // this upgrade cannot slip past: either the rescan sees this connection (and
    // re-checks the actor it just resolved), or it completed earlier and the
    // actor resolved above is already newer than that revocation.
    if (!admission.acceptConnection(ws)) return
    // RFC-212 impl-gate finding 2: if a revocation committed DURING this upgrade
    // (epoch changed), this connection was resolved with a possibly-stale actor
    // and was invisible to that rescan's live snapshot. It's tracked now, so
    // re-resolve it once against the post-revocation DB before it can receive any
    // frame — close it if the credential was revoked, refresh the actor otherwise
    // (an access change). The subscribe below then runs under the fresh actor.
    if (connections.epoch() !== ws.data.upgradeEpoch) {
      const fresh = await ws.data.credentials
        .reresolve(ws.data.credential, Date.now())
        .catch(() => null)
      if (fresh === null) {
        connections.close(ws, WS_CLOSE_AUTH_REVOKED, 'auth-revoked-mid-upgrade')
        return
      }
      ws.data.actor = fresh.actor
      ws.data.authority = fresh.authority
      // RFC-312 —— epoch 变了意味着复核期间权限可能已经变化，只重解析 actor 不够：
      // 必须用新 actor 重跑本通道的完整升级门，否则"已失权但恰好卡在升级中"的连接会漏网。
      const verdict = await checkUpgradeGate(ws.data.channels, ws.data.actor, ch)
      if (verdict !== true) {
        connections.close(ws, WS_CLOSE_NOT_VISIBLE, verdict.code)
        return
      }
    }
    // RFC-152/RFC-305 — gatedSubscribe (ACL-bypass shortcut → frameGate → error ⇒
    // drop) + hello frame + onOpenExtra (task `?since` replay), all driven
    // by the channel's registry spec.
    await openWsChannel(ws, ch, ws.data.channels)
  }

  function handleClose(ws: ServerWebSocket<ConnectionData>): void {
    // RFC-312 实现门 P1 —— **必须先置 `closing`**。`installPresence` 的守卫（registry.ts）
    // 依赖它来挡住「客户端在 handleOpen 的 epoch 复核 await 期间断开」这条竞态：那时
    // handleClose 已经跑完、presence 句柄还不存在（releasePresence 是空操作），await 回来
    // 后若 `closing` 仍为 false 就会照常登记，而**再也不会有第二次 close 回调来释放它**
    // ⇒ 该用户永久在线、宽限定时器也回收不掉（connections 恒 ≥ 1）。
    // 此前只有服务端主动关的 `closeConnection` 置位，传输层/客户端关这条路径漏了，
    // 于是那段守卫写了却从不生效。
    ws.data.closing = true
    admission.releaseConnection(ws)
    connections.untrack(ws)
    try {
      ws.data.unsubscribe()
    } catch (err) {
      log.warn('unsubscribe threw', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  function handleMessage(ws: ServerWebSocket<ConnectionData>, msg: string | Buffer): void {
    // Application channels remain read-only. RFC-338 adds one bounded control
    // frame so a browser/soak can distinguish a quiet channel from a blocked
    // server event loop. It carries no domain input and performs no DB work.
    const text = typeof msg === 'string' ? msg : msg.toString('utf-8')
    if (text.length > 256) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    const control = WsClientControlMessageSchema.safeParse(parsed)
    if (!control.success) return
    const response: WsControlMessage = { type: 'pong', nonce: control.data.nonce }
    ws.send(JSON.stringify(response))
  }

  return {
    admission: admission.handle,
    connections,
    tryUpgrade,
    handlers: {
      open: handleOpen,
      close: handleClose,
      message: handleMessage,
    },
  }
}

/**
 * RFC-247 §3.5 — the channels a `general` token may open. DEFAULT DENY: a
 * channel absent from this set is closed to tokens.
 *
 * RFC-317 T56（findings TP-06）—— 这份表此前有两个问题，都已修：
 *   ① 类型是 `ReadonlySet<string>`，不是按 `WsChannelKind` 键控。新增通道**默认落进
 *      拒绝side**且没有任何编译提示；一个拼错的字符串会静默关掉一条本该开放的通道。
 *   ② 注释写着「Two are deliberately excluded」，**实际排除了四个**
 *      （repo-import / intent-sessions / authority / presence）。
 *   ③ 全仓零测试引用——`token-forbidden-channel` 这个错误码只在本文件出现一次。
 * 改成穷尽 `Record<WsChannelKind, boolean>` 之后，新增通道**必须**在这里对
 * 「token 能不能开它」表态，那是一次编译期决定，而不是一个静默的默认拒绝加一句过期注释。
 *
 * 四个排除项各自的理由：
 *   · `repo-import`     — owner-gated since RFC-285 B6②: `ws/registry.ts`
 *     installs an `upgradeGate` requiring `owner === actor.user.id ||
 *     hasResourceAclBypass(actor)`, refusing with an existence-preserving
 *     `batch-not-found`（`rfc152-ws-channel-registry.test.ts` 钉死该 gate 存在）。
 *     它不对 token 开放的理由与那道门无关：导入批次属于**发起导入的那个人**，
 *     token 是机器身份，没有「我的导入」这个概念。
 *
 *     RFC-317 T66 —— 这一条原本写的是「its spec states it has 'no gate of any
 *     kind' (RFC-152 D4 leftover); anyone who guesses a batchId sees another
 *     user's import. That is an existing defect」。那个缺陷**已经关掉**，而同一个
 *     文件在 174 行处就写着它已关闭——**同一份文件里两句话互相矛盾，一句说有门、
 *     一句说没门**。安全面的过期注释是最坏的一种：它要么让人以为存在一个不存在的
 *     漏洞而去重复修，要么在真出问题时被当成「已知缺陷」而不再追。
 *   · `intent-sessions` — RFC-247 D7 puts `intent:*` permanently out of a
 *     token's reach, and every `/api/intent-sessions/*` route 403s for tokens.
 *     Allowing the socket would be a back door to exactly that data.
 *   · `authority`       — 授权变更推送面向的是**交互式会话**的 actor 缓存刷新；
 *     token 连接没有那份缓存，开放它只会多一条泄漏授权版本的旁路。
 *   · `presence`        — RFC-312 的在线状态带 `users:presence` 升级门，是人的在线
 *     状态而非任务数据；token 是机器身份，不参与「谁在线」。
 */
export const TOKEN_ALLOWED_WS_CHANNELS: Readonly<Record<WsChannelKind, boolean>> = {
  task: true,
  'tasks-list': true,
  workflows: true,
  workgroups: true,
  memories: true,
  'memory-distill-jobs': true,
  'scheduled-tasks': true,
  'mcp-runtime-tests': true,
  // RFC-633: a token that may read the statistics may follow their versions (the frames carry no numbers).
  observation: true,
  'repo-import': false,
  'intent-sessions': false,
  authority: false,
  presence: false,
}
