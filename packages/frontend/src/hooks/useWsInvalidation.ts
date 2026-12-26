// RFC-152 — table-driven WS → react-query invalidation.
//
// Every WS sync hook used to hand-roll the same shape: useWebSocket +
// if-chains over msg.type + qc.invalidateQueries calls. This hook turns
// that into data: a rules table keyed by the message's `type` discriminant.
//
//   rules[type] = (msg, ctx) => readonly QueryKey[] | void
//
//   - Returning query keys invalidates each of them (one invalidateQueries
//     call per key, same as the hand-written hooks did).
//   - Returning void makes the rule side-effect-only — the slot that carries
//     useWorkflowSync's version gating and useClarifyWs's onDraftUpdated
//     callback (rules may ALSO fire side effects before returning keys).
//   - Every frame type of the channel has a rule; NO_REFRESH is the rule of a
//     frame the surface does not refresh on (RFC-740).
//   - Messages of a type outside the table (a newer daemon, control frames)
//     are ignored.
//
// `path === null` disables the subscription (no socket). Socket sharing is
// inherited from useWebSocket (RFC-152 D5): all rule sets subscribed to the
// same path ride ONE physical connection with refcounted teardown, so e.g.
// useTaskSync + useClarifyWs on the same task never double-connect.
//
// `rules` and `ctx` are read through latest-refs — callers may pass inline
// tables/objects without causing resubscribes.

import type { Query, QueryKey } from '@tanstack/react-query'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { useWebSocket, type WebSocketConnectionState } from './useWebSocket'

/**
 * RFC-740: no key is optional, so a frame type added to the shared union does not compile until every table over it
 * says what to refresh, or says `NO_REFRESH`.
 */
export type WsInvalidationRules<M extends { type: string }, Ctx = void> = {
  [K in M['type']]: (msg: Extract<M, { type: K }>, ctx: Ctx) => readonly QueryKey[] | void
}

/** The rule of a frame this surface does not refresh on. Say why beside the key. */
export const NO_REFRESH = (): void => {}

type ErasedRule = (msg: unknown, ctx: unknown) => readonly QueryKey[] | void

export interface WsInvalidationOptions<Ctx> {
  /**
   * RFC-357：合并窗口可按面调。默认 1 秒服务的是「屏幕上的东西只能靠重取才更新」
   * 的面；一旦某个面能对帧做**就地更新**（任务列表的状态 chip / 删除行），重取就只
   * 剩「把这一页的权威数字对齐」这一个职责，可以放慢一个量级——用户看到的变化仍然
   * 是即时的，而重取次数下降同样的量级。
   */
  coalesceMs?: number
  /**
   * WS frames are notifications, not a replay log. Return the query surfaces
   * that must be reconciled after every physical open (initial, reconnect, or
   * auth rotation) so events missed while disconnected cannot leave stale UI.
   */
  reconcileOnOpen?: (ctx: Ctx | undefined) => readonly QueryKey[]
  /**
   * RFC-633 §10：`false` 时失效**不取消**正在进行的重取——TanStack Query 5 的
   * `invalidateQueries` 默认 `cancelRefetch: true`，会掐掉在飞的请求重新发一次；
   * 一个面的重取若比帧间隔还慢（运行观测的汇总在满量下要几百毫秒到两秒，变化帧
   * 每秒都可能来），默认行为会让它永远取不完。`false` 让在飞的那次跑完，新的
   * 失效由下一帧或版本追取补上。帧失效与 `reconcileOnOpen` 都按此执行。省略时
   * 行为与以前完全相同（单参数调用）。
   */
  cancelRefetch?: boolean
  /**
   * Optional filter for frame-driven invalidations (leading and trailing edges). Queries for
   * which this returns `false` are skipped by change frames; `reconcileOnOpen` still reconciles
   * every key it returns.
   */
  predicate?: (query: Query) => boolean
}

/** RFC-311（audit L5/P1-5）：leading + trailing 合并——同一 queryKey 的首次
 *  失效立即执行（低频面零延迟、既有语义不变），窗口内的后续失效合并为一次
 *  尾沿 invalidate。高频事件面（蒸馏批量产出、intent turn 流、scheduled
 *  fired）此前每条消息都立即 refetch 整张列表——每秒可达多次全量重拉。
 *  reconcileOnOpen 不经合并（重连须立即补齐）。 */
const INVALIDATE_COALESCE_MS = 1_000

export function useWsInvalidation<M extends { type: string }, Ctx = void>(
  path: string | null,
  rules: WsInvalidationRules<M, Ctx>,
  ctx?: Ctx,
  options?: WsInvalidationOptions<Ctx>,
): WebSocketConnectionState {
  const qc = useQueryClient()
  const rulesRef = useRef(rules)
  const ctxRef = useRef(ctx)
  const reconcileOnOpenRef = useRef(options?.reconcileOnOpen)
  const coalesceMsRef = useRef(options?.coalesceMs ?? INVALIDATE_COALESCE_MS)
  const cancelRefetchRef = useRef(options?.cancelRefetch)
  const predicateRef = useRef(options?.predicate)
  useEffect(() => {
    rulesRef.current = rules
    ctxRef.current = ctx
    reconcileOnOpenRef.current = options?.reconcileOnOpen
    coalesceMsRef.current = options?.coalesceMs ?? INVALIDATE_COALESCE_MS
    cancelRefetchRef.current = options?.cancelRefetch
    predicateRef.current = options?.predicate
  })
  // RFC-633: only an explicit `cancelRefetch: false` adds the second argument, so every
  // existing surface keeps the exact single-argument call it always made.
  const invalidate = (key: QueryKey) => {
    const predicate = predicateRef.current
    const filters = predicate === undefined ? { queryKey: key } : { queryKey: key, predicate }
    return cancelRefetchRef.current === false
      ? qc.invalidateQueries(filters, { cancelRefetch: false })
      : qc.invalidateQueries(filters)
  }
  const pendingKeysRef = useRef(new Map<string, QueryKey>())
  const lastSentAtRef = useRef(new Map<string, number>())
  const flushTimerRef = useRef<number | null>(null)
  const flushPending = () => {
    flushTimerRef.current = null
    const keys = [...pendingKeysRef.current.entries()]
    pendingKeysRef.current.clear()
    const now = Date.now()
    for (const [hash, key] of keys) {
      lastSentAtRef.current.set(hash, now)
      void invalidate(key)
    }
  }
  useEffect(
    () => () => {
      // Unmount: fire what's queued so a navigation right after a WS frame
      // cannot strand a stale list for the next visit.
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current)
        flushPending()
      }
    },
    [],
  )
  const connectionState = useWebSocket({
    path: path ?? '',
    enabled: path !== null && path !== '',
    onMessage: (raw) => {
      if (raw === null || typeof raw !== 'object') return
      const type = (raw as { type?: unknown }).type
      if (typeof type !== 'string') return
      const rule = (rulesRef.current as Record<string, ErasedRule | undefined>)[type]
      // A type outside the table: a stale tab behind a newer daemon, or a control frame.
      if (rule === undefined) return
      const keys = rule(raw, ctxRef.current)
      if (keys === undefined) return
      const now = Date.now()
      for (const key of keys) {
        const hash = JSON.stringify(key)
        const lastSentAt = lastSentAtRef.current.get(hash)
        if (lastSentAt === undefined || now - lastSentAt >= coalesceMsRef.current) {
          lastSentAtRef.current.set(hash, now)
          void invalidate(key)
        } else {
          pendingKeysRef.current.set(hash, key)
        }
      }
      if (pendingKeysRef.current.size > 0 && flushTimerRef.current === null) {
        flushTimerRef.current = window.setTimeout(flushPending, coalesceMsRef.current)
      }
    },
  })
  useEffect(() => {
    if (connectionState.connectionEpoch === 0) return
    const keys = reconcileOnOpenRef.current?.(ctxRef.current)
    if (keys === undefined) return
    for (const key of keys) {
      void (cancelRefetchRef.current === false
        ? qc.invalidateQueries({ queryKey: key }, { cancelRefetch: false })
        : qc.invalidateQueries({ queryKey: key }))
    }
  }, [connectionState.connectionEpoch, path, qc])
  return connectionState
}
