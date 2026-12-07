// RFC-633 §10 (design/RFC-633-observability-complete-live-statistics/design.md) — the observation
// page follows the data while it is open. It listens on `/ws/observation`:
//
//   · `observation.changed` names the scopes whose statistics moved to a new version. The queries
//     of those scopes and of every scope above them are invalidated, through the shared
//     `useWsInvalidation` (leading edge at once, the rest of a burst once a second later — once
//     every 10 seconds for a viewer who sees only their own tasks, proposal §10 item 3) and
//     without cancelling a refetch that is already running (`cancelRefetch: false`), so a slow
//     summary is never starved by the frames that keep coming;
//   · a refetch that comes back with an older version than a frame already named for its scope is
//     asked for once more (version catch-up): it was computed before the change it was asked for;
//   · `observation.job` moves a statistic job's progress on screen, and reads the job again when it
//     ends; `observation.backfill` and `observation.lag` say how far the history backfill and the
//     live projection are (`ObservationLiveContext`), and a backfill that reached a window asks
//     again for what that window was refused;
//   · while the channel is down, what does not refetch by itself (a custom period's tables, a
//     finished job's staleness) is read again every 30 seconds; a reconnect reconciles everything.
//
// A fixed period also reads itself again every 30 seconds so that its window slides
// (`observationQueries.ts`). A frame carries no numbers: what a viewer may see is decided by each
// refetch, never by the channel.
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query'
import {
  WS_PATHS,
  type ObservationJob,
  type ObservationViewerScope,
  type ObservationWsMessage,
} from '@agent-workflow/shared'
import { useWsInvalidation, type WsInvalidationRules } from '@/hooks/useWsInvalidation'
import {
  OBSERVATION_STATS_QUERY,
  observationKeyPreset,
  observationKeyWindowStart,
  observationNotCoveredOf,
  type ObservationSummaryResult,
} from './observationClient'
import { OBSERVATION_POLL_MS, observationJobActive } from './observationQueries'

/** Change frames are merged into one refetch a second … */
export const OBSERVATION_COALESCE_MS = 1_000
/** … and into one every 10 seconds for a viewer who sees only their own tasks. */
export const OBSERVATION_OWN_COALESCE_MS = 10_000
/** A first open this long after the page mounted reconciles like a reconnect. */
export const OBSERVATION_LATE_OPEN_MS = 3_000

/** The query families a change frame invalidates (`observationStatsKeys`). */
export const OBSERVATION_CHANGED_FAMILIES = [
  'summary',
  'units',
  'calls',
  'live',
  'scopes',
  'actual',
  'job',
] as const

/** The families whose answers carry the version of their scope (`coverage.version`). */
const VERSIONED: ReadonlySet<unknown> = new Set([
  'summary',
  'units',
  'calls',
  'live',
  'scopes',
  'actual',
])

const isChangedFamily = (family: unknown): boolean =>
  (OBSERVATION_CHANGED_FAMILIES as readonly unknown[]).includes(family)

const isStatisticsKey = (queryKey: readonly unknown[]) =>
  queryKey[0] === OBSERVATION_STATS_QUERY[0] && queryKey[1] === OBSERVATION_STATS_QUERY[1]

interface ScopePosition {
  readonly type: string | null
  readonly capability: string | null
}

/** The position type of calls that belong to no unit (`ObservationType`). */
const PLATFORM_TYPE = 'platform'

/** `all`, `type:<type>` or `capability:<type>:<id>` (the id may hold colons); null otherwise. */
export function observationScopePosition(scope: string): ScopePosition | null {
  if (scope === 'all') return { type: null, capability: null }
  if (scope.startsWith('type:')) {
    const type = scope.slice('type:'.length)
    return type === '' ? null : { type, capability: null }
  }
  if (scope.startsWith('capability:')) {
    const rest = scope.slice('capability:'.length)
    const at = rest.indexOf(':')
    if (at <= 0 || at === rest.length - 1) return null
    return { type: rest.slice(0, at), capability: rest.slice(at + 1) }
  }
  return null
}

/**
 * The scope a statistics key is of, in the words of the change frames; null for a key of another
 * family. Every statistics key holds the position's type and capability right after its endpoint.
 */
export function observationKeyScope(queryKey: readonly unknown[]): string | null {
  if (!isStatisticsKey(queryKey)) return null
  const family = queryKey[OBSERVATION_STATS_QUERY.length]
  if (!isChangedFamily(family)) return null
  const type = queryKey[OBSERVATION_STATS_QUERY.length + 1]
  const capability = queryKey[OBSERVATION_STATS_QUERY.length + 2]
  if (typeof type !== 'string') return 'all'
  // Platform calls belong to no unit: the server answers them at the version of everything.
  if (type === PLATFORM_TYPE) return 'all'
  return typeof capability === 'string' ? `capability:${type}:${capability}` : `type:${type}`
}

/**
 * The query keys a change frame invalidates: every family, for each scope it names and every
 * scope above it — a change of one capability is a change of its type and of everything. A frame
 * the page cannot read invalidates every family, so nothing is ever left behind.
 */
export function observationChangedKeys(scopes: readonly string[]): QueryKey[] {
  const positions = new Map<string, ScopePosition>()
  const add = (position: ScopePosition) =>
    positions.set(JSON.stringify([position.type, position.capability]), position)
  for (const scope of scopes) {
    const position = observationScopePosition(scope)
    if (position === null) continue
    add(position)
    if (position.capability !== null) add({ type: position.type, capability: null })
    add({ type: null, capability: null })
  }
  if (positions.size === 0)
    return OBSERVATION_CHANGED_FAMILIES.map((family) => [...OBSERVATION_STATS_QUERY, family])
  return OBSERVATION_CHANGED_FAMILIES.flatMap((family) => [
    ...[...positions.values()].map((position) => [
      ...OBSERVATION_STATS_QUERY,
      family,
      position.type,
      position.capability,
    ]),
    // A change of everything is a change of the platform calls too (their pages are keyed by the
    // type `platform`, with or without one system kind): they move with the scope `all`.
    [...OBSERVATION_STATS_QUERY, family, PLATFORM_TYPE],
  ])
}

/** What a reconnect reconciles: every family. */
export function observationReconcileKeys(): QueryKey[] {
  return OBSERVATION_CHANGED_FAMILIES.map((family) => [...OBSERVATION_STATS_QUERY, family])
}

/** The version of its scope an answer of this key was computed at; null where it has none. */
export function observationResponseVersion(
  queryKey: readonly unknown[],
  data: unknown,
): number | null {
  if (!isStatisticsKey(queryKey)) return null
  const family = queryKey[OBSERVATION_STATS_QUERY.length]
  if (!VERSIONED.has(family) || data === null || typeof data !== 'object') return null
  const body =
    family === 'summary'
      ? (data as ObservationSummaryResult).kind === 'summary'
        ? (data as Extract<ObservationSummaryResult, { kind: 'summary' }>).summary
        : null
      : data
  const version = (body as { coverage?: { version?: unknown } } | null)?.coverage?.version
  return typeof version === 'number' ? version : null
}

/**
 * Version catch-up: the version to ask for once more when an answer is older than the newest
 * frame seen for its scope; null when it is up to date (or carries no version).
 */
export function observationCatchUpTarget(
  queryKey: readonly unknown[],
  data: unknown,
  seen: ReadonlyMap<string, number>,
): number | null {
  const scope = observationKeyScope(queryKey)
  if (scope === null) return null
  const version = observationResponseVersion(queryKey, data)
  if (version === null) return null
  const target = seen.get(scope)
  return target !== undefined && version < target ? target : null
}

/**
 * What is read again every 30 seconds while the channel is down: the windowed answers of a custom
 * period and the jobs. A fixed period and "right now" read themselves again every 30 seconds
 * anyway.
 */
export function observationPolledWhileOffline(queryKey: readonly unknown[]): boolean {
  if (!isStatisticsKey(queryKey)) return false
  const family = queryKey[OBSERVATION_STATS_QUERY.length]
  if (!isChangedFamily(family) || family === 'live') return false
  return observationKeyPreset(queryKey) === null
}

/**
 * Whether a query is waiting on the history backfill to reach its window: refused with 409
 * `observation-not-covered` (excluding the windowless `unfinished` refusal of "right now") and
 * with no answer yet. While the backfill runs, `observation.changed` fires every second for newly
 * projected scopes; asking an uncovered window again on every change frame would just receive the
 * same 409 until `observation.backfill` reaches its start (`observationNewlyCovered`).
 */
export function observationWaitingForBackfill(query: {
  readonly state: { readonly status: string; readonly data: unknown; readonly error: unknown }
}): boolean {
  if (query.state.data !== undefined || query.state.status !== 'error') return false
  const notCovered = observationNotCoveredOf(query.state.error)
  return notCovered !== null && !notCovered.unfinished
}

/**
 * A window refused as not yet covered is covered once the backfill has reached its start: then it
 * is asked for again. A windowless refusal ("right now") retries with its own 30-second poll.
 */
export function observationNewlyCovered(
  query: {
    readonly queryKey: readonly unknown[]
    readonly state: { readonly status: string; readonly error: unknown }
  },
  coveredFrom: number | null,
  now: number,
): boolean {
  if (coveredFrom === null || query.state.status !== 'error') return false
  if (observationNotCoveredOf(query.state.error) === null) return false
  const from = observationKeyWindowStart(query.queryKey, now)
  return from !== null && coveredFrom <= from
}

type JobFrame = Extract<ObservationWsMessage, { type: 'observation.job' }>

/** A job's state and progress as a frame states them; the rest (the result) as it was. */
export function observationJobWithFrame(job: ObservationJob, frame: JobFrame): ObservationJob {
  return {
    ...job,
    state: frame.state,
    progress: { done: frame.done, total: frame.total, step: frame.step },
  }
}

const jobQueryOf =
  (id: string) =>
  (query: { readonly queryKey: readonly unknown[] }): boolean =>
    query.queryKey[OBSERVATION_STATS_QUERY.length] === 'job' &&
    query.queryKey[OBSERVATION_STATS_QUERY.length + 3] === id

function applyJobFrame(client: QueryClient, frame: JobFrame): void {
  const predicate = jobQueryOf(frame.id)
  client.setQueriesData<ObservationJob>(
    { queryKey: [...OBSERVATION_STATS_QUERY, 'job'], predicate },
    (job) => (job === undefined ? job : observationJobWithFrame(job, frame)),
  )
  // An ended job is read again: its result (or why it failed) is not in the frame.
  if (!observationJobActive(frame.state))
    void client.invalidateQueries(
      { queryKey: [...OBSERVATION_STATS_QUERY, 'job'], predicate },
      { cancelRefetch: false },
    )
}

/** The latest word of the channel about how complete and how fresh the statistics are. */
export interface ObservationLiveState {
  readonly connected: boolean
  /** The latest `observation.lag` frame, and when it arrived. */
  readonly lag: { readonly lagMs: number; readonly at: number } | null
  /** The latest `observation.backfill` frame, and when it arrived. */
  readonly backfill: {
    readonly done: number
    readonly total: number
    readonly coveredFrom: number | null
    readonly at: number
  } | null
}

const NOT_LISTENING: ObservationLiveState = { connected: false, lag: null, backfill: null }

const wholePercent = (done: number, total: number) =>
  total > 0 ? Math.floor((done / total) * 100) : -1

/** What the page's channel last said; the cards read it through `useObservationLiveState`. */
export const ObservationLiveContext = createContext<ObservationLiveState>(NOT_LISTENING)

export function useObservationLiveState(): ObservationLiveState {
  return useContext(ObservationLiveContext)
}

/**
 * The page's subscription to `/ws/observation` (see the head of this file). `viewerScope` is the
 * one the server answered with; `own` merges the frames into one refresh every 10 seconds and
 * asks for no catch-up beyond it.
 */
export function useObservationLiveRefresh(options: {
  readonly enabled: boolean
  readonly viewerScope: ObservationViewerScope | undefined
}): ObservationLiveState {
  const client = useQueryClient()
  const seenRef = useRef(new Map<string, number>())
  const openedRef = useRef(false)
  const mountedAtRef = useRef<number | null>(null)
  useEffect(() => {
    mountedAtRef.current ??= Date.now()
  }, [])
  const ownRef = useRef(options.viewerScope === 'own')
  useEffect(() => {
    ownRef.current = options.viewerScope === 'own'
  })
  const [lag, setLag] = useState<ObservationLiveState['lag']>(null)
  const [backfill, setBackfill] = useState<ObservationLiveState['backfill']>(null)
  const lagRef = useRef<ObservationLiveState['lag']>(null)
  const backfillRef = useRef<ObservationLiveState['backfill']>(null)

  const rules: WsInvalidationRules<ObservationWsMessage> = {
    'observation.changed': (message) => {
      for (const { scope, version } of message.changed) {
        const seen = seenRef.current.get(scope)
        if (seen === undefined || version > seen) seenRef.current.set(scope, version)
      }
      return observationChangedKeys(message.changed.map((entry) => entry.scope))
    },
    'observation.job': (message) => {
      applyJobFrame(client, message)
    },
    'observation.backfill': (message) => {
      const now = Date.now()
      // The page re-renders only when what it shows moves: the whole percent or the covered start.
      const previous = backfillRef.current
      if (
        previous === null ||
        previous.coveredFrom !== message.coveredFrom ||
        wholePercent(previous.done, previous.total) !== wholePercent(message.done, message.total)
      ) {
        const next = {
          done: message.done,
          total: message.total,
          coveredFrom: message.coveredFrom,
          at: now,
        }
        backfillRef.current = next
        setBackfill(next)
      }
      void client.invalidateQueries(
        {
          queryKey: OBSERVATION_STATS_QUERY,
          predicate: (query) => observationNewlyCovered(query, message.coveredFrom, now),
        },
        { cancelRefetch: false },
      )
    },
    'observation.lag': (message) => {
      // Likewise: only a change of the whole seconds the page could say.
      const previous = lagRef.current
      if (
        previous === null ||
        Math.round(previous.lagMs / 1_000) !== Math.round(message.lagMs / 1_000)
      ) {
        const next = { lagMs: message.lagMs, at: Date.now() }
        lagRef.current = next
        setLag(next)
      }
    },
  }

  const connection = useWsInvalidation<ObservationWsMessage>(
    options.enabled ? WS_PATHS.observation : null,
    rules,
    undefined,
    {
      coalesceMs:
        options.viewerScope === 'own' ? OBSERVATION_OWN_COALESCE_MS : OBSERVATION_COALESCE_MS,
      cancelRefetch: false,
      predicate: (query) => !observationWaitingForBackfill(query),
      // The first open follows the page's first reads by a moment: nothing to catch up on —
      // unless it came late (the first attempts failed). Every later one is a reconnect, and
      // what changed while the channel was down is read again.
      reconcileOnOpen: () => {
        if (!openedRef.current) {
          openedRef.current = true
          const mountedAt = mountedAtRef.current
          if (mountedAt === null || Date.now() - mountedAt < OBSERVATION_LATE_OPEN_MS) return []
        }
        return observationReconcileKeys()
      },
    },
  )

  // Bounded backoff catch-up retries: when the server's SWR `resultCache` returns the previous
  // version while recomputing the new one (or waiting out its cooldown), retrying with bounded
  // backoff converges well within AC-3 (10 s) without ever looping indefinitely.
  const catchUpDelaysMs = [250, 750, 1_500, 3_000] as const
  useEffect(() => {
    if (!options.enabled) return
    const attempts = new Map<string, { target: number; count: number; timer: number | null }>()
    const clearEntry = (queryHash: string) => {
      const entry = attempts.get(queryHash)
      if (entry?.timer !== null && entry !== undefined) window.clearTimeout(entry.timer)
      attempts.delete(queryHash)
    }
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return
      if (ownRef.current) return
      const { queryKey, queryHash } = event.query
      const target = observationCatchUpTarget(queryKey, event.query.state.data, seenRef.current)
      if (target === null) {
        clearEntry(queryHash)
        return
      }
      const existing = attempts.get(queryHash)
      if (existing !== undefined && existing.target !== target) {
        clearEntry(queryHash)
      }
      const current = attempts.get(queryHash) ?? { target, count: 0, timer: null }
      if (current.timer !== null || current.count >= catchUpDelaysMs.length) return
      const delay = catchUpDelaysMs[current.count]!
      current.count += 1
      current.timer = window.setTimeout(() => {
        current.timer = null
        void client.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false })
      }, delay)
      attempts.set(queryHash, current)
    })
    return () => {
      unsubscribe()
      for (const queryHash of [...attempts.keys()]) clearEntry(queryHash)
    }
  }, [client, options.enabled])

  // While the channel is down, every 30 seconds.
  const connected = connection.connected
  useEffect(() => {
    if (!options.enabled || connected) return
    const timer = window.setInterval(() => {
      void client.invalidateQueries(
        {
          queryKey: OBSERVATION_STATS_QUERY,
          predicate: (query) => observationPolledWhileOffline(query.queryKey),
        },
        { cancelRefetch: false },
      )
    }, OBSERVATION_POLL_MS)
    return () => window.clearInterval(timer)
  }, [client, connected, options.enabled])

  return { connected: options.enabled && connected, lag, backfill }
}
