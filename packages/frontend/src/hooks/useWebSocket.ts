// Generic JSON-WebSocket subscription hook.
//
// RFC-152 (D5) — sockets are SHARED per path: a module-level connection
// manager keeps one physical WebSocket per path with a refcount of hook
// mounts. Every listener on that path receives every JSON message, so two
// hooks subscribing to the same `/ws/tasks/{id}` (e.g. useTaskSync +
// useClarifyWs on a clarify detail page, or reviews.detail's task sync) ride
// ONE connection instead of two. The last unmount closes the socket.
//
// Reconnects with exponential-backoff up to 30s while at least one
// subscriber is mounted. Token + baseUrl are read from the auth store on
// each (re)connect, and any auth-store change (re-login, remote-daemon
// switch) force-rotates every pooled socket so no subscriber — existing or
// later-mounted — keeps riding stale credentials. Messages are routed to the
// listeners after JSON-parse; non-JSON frames are silently dropped.

import { useEffect, useRef, useState } from 'react'
import { ACTOR_QUERY_KEY } from '@/hooks/useActor'
import { appQueryClient } from '@/lib/query-client'
import {
  GATEWAY_SESSION_TOKEN,
  clearToken,
  getBaseUrl,
  getToken,
  subscribeAuth,
} from '@/stores/auth'

type Listener = (msg: unknown) => void
type ConnectionStateListener = (state: WebSocketConnectionState) => void

export interface WebSocketConnectionState {
  /** True only while the current physical socket is OPEN. */
  connected: boolean
  /** Increments once for every OPEN physical socket in this shared connection lifetime. */
  connectionEpoch: number
}

export interface UseWebSocketOptions {
  /** Path on the daemon, e.g. `/ws/workflows` or `/ws/tasks/01XYZ`. */
  path: string
  /** Receives every JSON message. */
  onMessage: Listener
  /** Synchronous physical lifecycle notification, before any later socket frame. */
  onConnectionStateChange?: ConnectionStateListener
  /** When false the connection is torn down (useful when no taskId yet). */
  enabled?: boolean
}

// RFC-212 — the daemon closes a socket with 4401 when its credential was revoked
// / expired / the account disabled (private WS close-code range 4000-4999). The
// token is now dead, so keep reconnecting on it would be a silent 30s-interval
// loop; clear it and let the app fall back to the login flow (mirrors the HTTP
// 401 handling in api/client.ts).
const WS_CLOSE_AUTH_REVOKED = 4401
/**
 * RFC-312 实现门 P2 —— 后端 `WS_CLOSE_NOT_VISIBLE`（connections.ts:51）。含义与 4401 不同：
 * **凭据仍然有效，只是这条通道所需的权限被收回了**（例如 `users:presence`）。所以不能
 * `clearToken()` 把人踢去登录，正确处置是让 `/me` 失效，`usePermission` 随即转 false、
 * 订阅方自己停订。此前只认 4401，于是 4403 走到默认分支一路重连——而控制帧
 * `authority.changed` 又可能在发送时被丢，两者叠加就是永久 403 循环且 `/me` 永不刷新。
 */
const WS_CLOSE_NOT_VISIBLE = 4403
const BASE_BACKOFF_MS = 500
const MAX_BACKOFF_MS = 30_000

// -----------------------------------------------------------------------------
// Shared connection manager (module scope). One entry per live path.
// -----------------------------------------------------------------------------

interface SharedConn {
  path: string
  listeners: Set<Listener>
  connectionStateListeners: Set<ConnectionStateListener>
  socket: WebSocket | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  backoff: number
  connected: boolean
  connectionEpoch: number
  /** Flipped when the last subscriber releases — no further reconnects. */
  stopped: boolean
}

const sharedConns = new Map<string, SharedConn>()

/** Test-only teardown: close and clear every pooled WebSocket so shared-worker tests stay isolated. */
export function resetWebSocketPoolForTest(): void {
  for (const conn of sharedConns.values()) {
    conn.stopped = true
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer)
      conn.reconnectTimer = null
    }
    const old = conn.socket
    conn.socket = null
    conn.listeners.clear()
    conn.connectionStateListeners.clear()
    closeSocket(old)
  }
  sharedConns.clear()
}

;(
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for('agent-workflow.vitest.moduleResets')] as
    | Set<() => void>
    | undefined
)?.add(resetWebSocketPoolForTest)

// The pool is keyed by path only, so a live socket would otherwise pin the
// token/baseUrl it was created with — after a re-login or a remote-daemon
// switch, later subscribers would ride the stale connection (the pre-share
// hook at least gave every new mount a fresh socket). Rotate the whole pool
// whenever the auth store changes: physical sockets reconnect with current
// credentials while listener registrations stay untouched.
subscribeAuth(() => {
  for (const conn of sharedConns.values()) forceReconnect(conn)
})

function forceReconnect(conn: SharedConn): void {
  if (conn.stopped) return
  if (conn.reconnectTimer !== null) {
    clearTimeout(conn.reconnectTimer)
    conn.reconnectTimer = null
  }
  const old = conn.socket
  conn.socket = null // detach BEFORE closing — old's close handler must not reschedule
  markDisconnected(conn)
  closeSocket(old)
  conn.backoff = BASE_BACKOFF_MS
  connect(conn)
}

/**
 * Register `listener` on the shared connection for `path`, creating the
 * connection when it's the first subscriber. Returns a release fn; the last
 * release tears the socket down (timers cancelled, no reconnect).
 */
function acquireSharedConn(
  path: string,
  listener: Listener,
  connectionStateListener: ConnectionStateListener,
): () => void {
  let conn = sharedConns.get(path)
  if (conn === undefined) {
    conn = {
      path,
      listeners: new Set(),
      connectionStateListeners: new Set(),
      socket: null,
      reconnectTimer: null,
      backoff: BASE_BACKOFF_MS,
      connected: false,
      connectionEpoch: 0,
      stopped: false,
    }
    sharedConns.set(path, conn)
    connect(conn)
  }
  conn.listeners.add(listener)
  conn.connectionStateListeners.add(connectionStateListener)
  // A hook may join an already-open pooled socket. Give it the current epoch
  // immediately so it performs the same open-time reconciliation as the
  // subscribers that witnessed the physical `open` event.
  connectionStateListener(connectionStateOf(conn))
  const acquired = conn
  let released = false
  return () => {
    if (released) return
    released = true
    acquired.listeners.delete(listener)
    acquired.connectionStateListeners.delete(connectionStateListener)
    if (acquired.listeners.size > 0) return
    acquired.stopped = true
    sharedConns.delete(path)
    if (acquired.reconnectTimer !== null) clearTimeout(acquired.reconnectTimer)
    const old = acquired.socket
    acquired.socket = null
    markDisconnected(acquired)
    closeSocket(old)
  }
}

function connect(conn: SharedConn): void {
  if (conn.stopped) return
  const token = getToken()
  if (token === null) {
    // No token → don't churn; we'll retry once the user logs in.
    conn.reconnectTimer = setTimeout(() => connect(conn), 2000)
    return
  }
  const url = wsUrl(conn.path, token)
  let ws: WebSocket
  try {
    ws = new WebSocket(url)
  } catch {
    scheduleReconnect(conn)
    return
  }
  conn.socket = ws
  ws.addEventListener('message', (e) => {
    // A superseded socket (auth rotation detached it; closeSocket may be
    // waiting on its deferred CONNECTING→open close) can still complete and
    // flush queued frames — those carry the OLD token/daemon's view and must
    // never reach listeners that now represent the new credentials.
    if (conn.socket !== ws || conn.stopped) return
    let msg: unknown
    try {
      msg = JSON.parse(String(e.data))
    } catch {
      return /* ignore non-JSON frames */
    }
    if (
      msg !== null &&
      typeof msg === 'object' &&
      (msg as { type?: unknown }).type === 'authority.changed'
    ) {
      void appQueryClient.invalidateQueries({ queryKey: ACTOR_QUERY_KEY })
    }
    // RFC-324 —— 某个资源的授权面变了：让页面持有的**授权判定**失效。整个
    // `['resource-access']` 前缀一起失效是刻意的：一个会话同时持有的判定至多是屏幕上
    // 那一两个，逐 id 精确失效要服务端算出"谁关心这一行"，那份账比它防的问题贵。
    //
    // 这条帧是「降档后不刷新页面也切只读」的唯一信号：连接重扫只回答"这条连接还能不能
    // 留着"，而 write → read 的人**仍然看得见**，重扫对他什么也不做。
    //
    // 刻意**不碰** `['acl', …]`（AclPanel 的编辑态快照）：owner 自己也会收到这一帧，
    // 而把面板正在编辑的那份快照打成 fetching 会绊倒它「管理会话是否仍有效」的守卫
    // （要求 fetchStatus 为 idle），后果是 owner 每次保存权限后弹窗都不关闭。
    if (
      msg !== null &&
      typeof msg === 'object' &&
      (msg as { type?: unknown }).type === 'resource-acl.changed'
    ) {
      void appQueryClient.invalidateQueries({ queryKey: ['resource-access'] })
      // RFC-330 —— 数字员工类型页的三张列表把档位（`access`）带在列表项上（一页
      // 三列表 N 卡，逐卡 hook 太贵）；被降档的人不刷新页面也要收敛卡片控件，
      // 所以这帧同时让三张列表重取。
      for (const prefix of [
        'digital-employee-tools',
        'digital-employee-job-templates',
        'digital-employees',
      ]) {
        void appQueryClient.invalidateQueries({ queryKey: [prefix] })
      }
    }
    // Snapshot so a listener that (un)subscribes mid-dispatch doesn't mutate
    // the live set; swallow listener throws so one bad subscriber can't
    // starve its siblings on the shared socket (the pre-share hook swallowed
    // its own listener's throw the same way).
    for (const l of [...conn.listeners]) {
      try {
        l(msg)
      } catch {
        /* ignore listener errors */
      }
    }
  })
  ws.addEventListener('open', () => {
    if (conn.socket !== ws) return // superseded — don't reset the live backoff
    conn.backoff = BASE_BACKOFF_MS
    // Browsers emit one open per socket. The guard also prevents a malformed
    // test/polyfill from advancing the epoch twice for the same live socket.
    if (conn.connected) return
    conn.connected = true
    conn.connectionEpoch += 1
    publishConnectionState(conn)
  })
  ws.addEventListener('close', (e) => {
    // A socket superseded by forceReconnect (or detached on release) is no
    // longer the conn's current socket — its close must not reschedule, or
    // an auth rotation would end up with TWO live sockets on the path.
    if (conn.socket !== ws) return
    conn.socket = null
    markDisconnected(conn)
    // RFC-212 — an auth-revoked close means the token is dead. Clearing it
    // stops the reconnect loop from retrying a doomed token every 30s and
    // surfaces the login flow. connect() already no-ops on a null token, so
    // the scheduled reconnect below becomes a harmless 2s recheck.
    if (e?.code === WS_CLOSE_AUTH_REVOKED) clearToken()
    // 权限被收回（而非凭据失效）：刷新 /me。关闭码是比控制帧更可靠的信道——
    // 帧可能在背压下被丢，关闭码不会。
    else if (e?.code === WS_CLOSE_NOT_VISIBLE) {
      void appQueryClient.invalidateQueries({ queryKey: ACTOR_QUERY_KEY })
    }
    scheduleReconnect(conn)
  })
  ws.addEventListener('error', () => {
    // The close handler will fire next and reschedule.
  })
}

function scheduleReconnect(conn: SharedConn): void {
  if (conn.stopped) return
  const wait = Math.min(conn.backoff, MAX_BACKOFF_MS)
  conn.backoff = Math.min(conn.backoff * 2, MAX_BACKOFF_MS)
  conn.reconnectTimer = setTimeout(() => connect(conn), wait)
}

const DISCONNECTED_STATE: WebSocketConnectionState = {
  connected: false,
  connectionEpoch: 0,
}

export function useWebSocket({
  path,
  onMessage,
  onConnectionStateChange,
  enabled = true,
}: UseWebSocketOptions): WebSocketConnectionState {
  // Latest-listener ref so we don't resubscribe every render when the caller
  // passes an inline arrow function.
  const listenerRef = useRef<Listener>(onMessage)
  const connectionListenerRef = useRef(onConnectionStateChange)
  const [connectionState, setConnectionState] =
    useState<WebSocketConnectionState>(DISCONNECTED_STATE)
  useEffect(() => {
    listenerRef.current = onMessage
    connectionListenerRef.current = onConnectionStateChange
  }, [onMessage, onConnectionStateChange])

  useEffect(() => {
    if (!enabled) {
      connectionListenerRef.current?.(DISCONNECTED_STATE)
      return
    }
    return acquireSharedConn(
      path,
      (msg) => listenerRef.current(msg),
      (state) => {
        connectionListenerRef.current?.(state)
        setConnectionState(state)
      },
    )
  }, [path, enabled])

  return enabled ? connectionState : DISCONNECTED_STATE
}

function connectionStateOf(conn: SharedConn): WebSocketConnectionState {
  return {
    connected: conn.connected,
    connectionEpoch: conn.connectionEpoch,
  }
}

function publishConnectionState(conn: SharedConn): void {
  const state = connectionStateOf(conn)
  for (const listener of [...conn.connectionStateListeners]) {
    try {
      listener(state)
    } catch {
      /* one React subscriber must not starve its siblings */
    }
  }
}

function markDisconnected(conn: SharedConn): void {
  if (!conn.connected) return
  conn.connected = false
  publishConnectionState(conn)
}

// `readyState === 0` is CONNECTING per the WebSocket spec; hard-coded to
// keep us off `WebSocket.CONNECTING`, which is undefined in vitest's jsdom
// mock WebSocket and used to crash every ws hook test with "Cannot read
// properties of undefined (reading 'CONNECTING')".
const WS_CONNECTING = 0

function closeSocket(ws: WebSocket | null): void {
  if (ws === null) return
  // Closing a CONNECTING socket triggers a browser warning ("WebSocket is
  // closed before the connection is established"). React StrictMode's
  // double-invoke of effects in dev hits this on every mount. Defer the
  // close until the handshake finishes so the warning stays silent; the
  // conn's `stopped` flag keeps the eventual close handler from reconnecting.
  if (ws.readyState === WS_CONNECTING) {
    ws.addEventListener('open', () => ws.close(), { once: true })
  } else {
    ws.close()
  }
}

function wsUrl(path: string, token: string): string {
  const base = getBaseUrl()
  const u = new URL(path, base)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  // RFC-370 M0: behind the gateway the upgrade request carries the platform identity.
  if (token !== GATEWAY_SESSION_TOKEN) u.searchParams.set('token', token)
  return u.toString()
}
