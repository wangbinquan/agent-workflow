// RFC-630 §9.4 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the data
// of the run-observation page.
//
// - The window's end (the anchor) is held in state: it moves when the page opens, when the
//   time range changes and on "refresh" — never when the scope or the aspect changes.
// - A response is used only when the scope it echoes is the one asked for; while a new scope or
//   a new time range loads, the previous one's numbers are never shown under the new one's name
//   (the rule of `ProcessSubject.tsx`, generalised): a previous answer stands in only while it is
//   a reading of the same range (`keepReading`).
// - A 4xx is an answer (not found, the case to open instead, a filter the scope does not offer, a
//   window the history backfill has not reached): asking again would get the same answer, so only
//   other failures are retried.
//
// RFC-633 §8.10 / §10 (design/RFC-633-observability-complete-live-statistics/design.md) — the
// numbers follow the data while the page is open, superseding RFC-630 §5.9's "one batch":
// - A fixed period is keyed by its preset and asks for the period up to the moment of each request
//   (`observationRequestWindow`); it is read again every 30 seconds so the window slides, and on
//   every change frame (`observationLive.ts`) — always by the same key, so what is on screen stays
//   until the new reading arrives, and "正在刷新…" never flashes for it.
// - A custom period's summary and actual spend come from a background statistic job
//   (`useObservationStatistics`): started by asking, followed by its id every second while it runs
//   and by `observation.job` frames, its result kept for the request while a new run computes. The
//   unit and call tables of a custom period are read directly, like any other page of a table.
// - The summary asks only for the breakdown the page shows (`observationLazyBreakdowns`).
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  keepPreviousData,
  skipToken,
  useIsFetching,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import {
  OBSERVATION_DIMENSIONS,
  isObservationPartKind,
  observationActualOffered,
  observationGrain,
  observationLevel,
  type ObservationActual,
  type ObservationAlertPage,
  type ObservationBy,
  type ObservationCallPage,
  type ObservationDimension,
  type ObservationJob,
  type ObservationJobState,
  type ObservationLive,
  type ObservationPosition,
  type ObservationScopeEcho,
  type ObservationScopes,
  type ObservationSummary,
  type ObservationUnitPage,
  type ObservationUnitType,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import { shownBreakdown } from './aspectSpec'
import {
  OBSERVATION_STATS_QUERY,
  observationKeyPreset,
  observationNotCoveredOf,
  observationStatsApi,
  observationStatsKeys,
  observationStatsWindow,
  type ObservationActualArgs,
  type ObservationCallsArgs,
  type ObservationLiveArgs,
  type ObservationScopeArgs,
  type ObservationScopesArgs,
  type ObservationSummaryArgs,
  type ObservationSummaryResult,
  type ObservationUnitArgs,
  type ObservationUnitCallsArgs,
  type ObservationUnitResult,
  type ObservationUnitsArgs,
  type ObservationWindow,
} from './observationClient'
import {
  OBSERVATION_DEFAULT_RANGE,
  breakdownChoices,
  observationOnlyOf,
  observationPositionOf,
  observationSortOf,
  observationWindow,
  type ObservationSearch,
} from './observationSearch'

/**
 * "Right now", an unfinished unit and every fixed period refetch this often while the page is
 * visible (TanStack Query skips interval refetches while the document is hidden); so does every
 * custom-period table while the change channel is disconnected (`observationLive.ts`).
 */
export const OBSERVATION_POLL_MS = 30_000

/** RFC-633 §11: a running statistic job is asked about this often, besides its frames. */
export const OBSERVATION_JOB_POLL_MS = 1_000

// --- the anchor ------------------------------------------------------------------------------

/** What decides where the window ends: the preset, or the custom start and end. */
export function observationRangeKey(
  search: Pick<ObservationSearch, 'range' | 'from' | 'to'>,
): string {
  return search.range === 'custom' ? `custom:${search.from ?? ''}:${search.to ?? ''}` : search.range
}

/** The endpoints whose requests have no window: a new anchor never changes their keys. */
const WINDOWLESS: ReadonlySet<unknown> = new Set(['unit', 'unitCalls', 'live', 'job'])

/**
 * Which statistics "刷新" asks for again (proposal §5.9, AC-22): every one of the page except the
 * text-theme analysis, which calls a model and runs only when asked. A windowless request, and a
 * fixed period's (RFC-633: its key holds the preset, not the anchor), is asked again by its
 * unchanged key. A custom period's is asked again by its key only when the window did not move —
 * a custom range that ended before the previous anchor keeps its window, while what started in it
 * may still be running and spending; when the window moved, its key changed and the new request
 * goes out by itself.
 */
export function observationRefreshes(queryKey: readonly unknown[], windowMoved: boolean): boolean {
  if (queryKey[0] !== OBSERVATION_STATS_QUERY[0] || queryKey[1] !== OBSERVATION_STATS_QUERY[1])
    return false
  const endpoint = queryKey[2]
  if (endpoint === 'insight') return false
  return WINDOWLESS.has(endpoint) || observationKeyPreset(queryKey) !== null || !windowMoved
}

const sameWindow = (
  a: { readonly from: number; readonly to: number },
  b: { readonly from: number; readonly to: number },
) => a.from === b.from && a.to === b.to

/**
 * The end of the window, held in state. It is set when the page opens, again when the time
 * range changes, and on `refresh()`; changing the scope, the "only" filter or the aspect keeps
 * it. `refresh()` also asks again for every statistic whose key the new anchor does not change
 * (`observationRefreshes`), and `refreshedAt` says when it was last pressed — the reads it asked
 * for are what "正在刷新…" waits on (`observationWaitedOn`).
 */
export function useObservationAnchor(search: Pick<ObservationSearch, 'range' | 'from' | 'to'>): {
  readonly anchor: number
  readonly refresh: () => void
  readonly refreshedAt: number | null
} {
  const client = useQueryClient()
  const key = observationRangeKey(search)
  const [held, setHeld] = useState(() => ({ key, anchor: Date.now() }))
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null)
  const refreshSeqRef = useRef(0)
  useEffect(
    () => () => {
      refreshSeqRef.current += 1
    },
    [],
  )
  let current = held
  let currentRefreshedAt = refreshedAt
  if (held.key !== key) {
    // A new range: re-anchor during this render, so no request goes out with the old end.
    current = { key, anchor: Date.now() }
    setHeld(current)
    if (refreshedAt !== null) {
      setRefreshedAt(null)
      currentRefreshedAt = null
    }
  }
  const { range, from, to } = search
  const before = current.anchor
  const refresh = useCallback(() => {
    const now = Date.now()
    const seq = ++refreshSeqRef.current
    setHeld((previous) => ({ key: previous.key, anchor: now }))
    setRefreshedAt(now)
    const time = { range, from, to }
    const windowMoved = !sameWindow(observationWindow(time, before), observationWindow(time, now))
    void client
      .invalidateQueries({
        queryKey: OBSERVATION_STATS_QUERY,
        predicate: (query) => observationRefreshes(query.queryKey, windowMoved),
      })
      .finally(() => {
        if (refreshSeqRef.current === seq) setRefreshedAt(null)
      })
  }, [client, range, from, to, before])
  return { anchor: current.anchor, refresh, refreshedAt: currentRefreshedAt }
}

/**
 * Whether the page is waiting on a read of this statistic — what "正在刷新…" in the header says.
 * A read is waited on when it is the first of its key (a new page of a table, another filter: the
 * previous rows stay on screen until the new ones arrive) or when "刷新" asked for it again
 * (`refreshedAt`: the numbers or refusal on screen are older than the press). A refetch the page
 * makes by itself — the 30-second refetch, one after a change frame or backfill frame (RFC-633),
 * a poll of an unfinished unit — is not: the sign would flash every few seconds. Neither is "right
 * now" (a poll too), a statistic job (its progress bar says it) nor the text-theme analysis.
 */
export function observationWaitedOn(
  query: {
    readonly queryKey: readonly unknown[]
    readonly state: {
      readonly data: unknown
      readonly dataUpdatedAt: number
      readonly errorUpdateCount?: number
      readonly errorUpdatedAt?: number
    }
  },
  refreshedAt: number | null = null,
): boolean {
  const endpoint = query.queryKey[OBSERVATION_STATS_QUERY.length]
  if (
    endpoint === 'live' ||
    endpoint === 'insight' ||
    endpoint === 'job' ||
    endpoint === 'jobStart'
  )
    return false
  // TanStack Query clears `error` when an errored query with `data === undefined` refetches, while
  // keeping `errorUpdateCount` / `errorUpdatedAt`. Treat a query that already answered (with data
  // or with an error such as 409 `observation-not-covered`) as settled so background refetches do
  // not flash "正在刷新…".
  const neverAnswered = query.state.data === undefined && (query.state.errorUpdateCount ?? 0) === 0
  if (neverAnswered) return true
  const settledAt = Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt ?? 0)
  return refreshedAt !== null && settledAt < refreshedAt
}

/** Whether a statistic the page waits on is being read right now (`observationWaitedOn`). */
export function useObservationFetching(refreshedAt: number | null = null): boolean {
  return (
    useIsFetching({
      queryKey: OBSERVATION_STATS_QUERY,
      predicate: (query) => observationWaitedOn(query, refreshedAt),
    }) > 0
  )
}

/**
 * Retry a failed statistics request once, as the app does by default, unless the server answered
 * with a 4xx: an unknown or invisible capability or unit (404), the case an internal host task
 * belongs to or a window the history backfill has not reached (409), a filter the scope does not
 * offer or an invalid range (422).
 */
export function observationRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false
  return failureCount < 1
}

// --- from the address to the requests --------------------------------------------------------

/**
 * The request of every endpoint for one address of the page, at one anchor. A field is null
 * where its endpoint does not answer this scope: no summary, units, calls, live or actual
 * spend for one unit; no unit table at part grain or for platform calls; no unit endpoints
 * above the unit level; no "right now" for a part of each run; no actual spend for a stage or
 * cause filter, or for platform calls (`observationActualOffered`, design §7). Which of them an
 * aspect shows is the page's business; the summary request depends on the aspect only through
 * the breakdown it shows (RFC-633 §8.4, `observationLazyBreakdowns`).
 */
export interface ObservationArgs {
  readonly scope: ObservationScopeArgs
  readonly window: ObservationWindow
  /** The custom range lies wholly in the future and fell back to the last 30 days. */
  readonly future: boolean
  readonly scopes: ObservationScopesArgs
  readonly summary: ObservationSummaryArgs | null
  readonly units: ObservationUnitsArgs | null
  readonly calls: ObservationCallsArgs | null
  readonly unit: ObservationUnitArgs | null
  readonly unitCalls: ObservationUnitCallsArgs | null
  readonly live: ObservationLiveArgs | null
  readonly actual: ObservationActualArgs | null
}

/** Stage and cause come with every summary that offers them; the others only when asked for. */
const ALWAYS_RETURNED: ReadonlySet<ObservationDimension> = new Set(['stage', 'cause'])

const isDimension = (value: string): value is ObservationDimension =>
  (OBSERVATION_DIMENSIONS as readonly string[]).includes(value)

/**
 * RFC-633 §8.4 — the breakdowns a summary asks for besides stage and cause: the one the "按…看"
 * card of this address shows (`shownBreakdown`, the card's own rule), when it is a dimension of
 * the summary and not one that always comes. Where the card shows none of the summary's own — the
 * records, "by unit" (read from the unit list), the two gate dimensions (read from the gate
 * details), stage or cause — the summary asks for what the overview's card shows, so that
 * switching aspect keeps the one summary. Picking another dimension asks for it then.
 */
export function observationLazyBreakdowns(
  search: ObservationSearch,
  viewerScope: ObservationViewerScope,
): readonly ObservationDimension[] {
  const position = observationPositionOf(search)
  const only = observationOnlyOf(search)
  const grain = observationGrain(position, only)
  const lazy = (by: ObservationBy | null): by is ObservationDimension =>
    by !== null && isDimension(by) && !ALWAYS_RETURNED.has(by)
  const shown = shownBreakdown(
    search.aspect,
    breakdownChoices(search.aspect, position, only, viewerScope, grain),
    search.by,
  )
  if (lazy(shown)) return [shown]
  const usual = shownBreakdown(
    'overview',
    breakdownChoices('overview', position, only, viewerScope, grain),
    undefined,
  )
  return lazy(usual) ? [usual] : []
}

export function observationArgs(
  search: ObservationSearch,
  anchor: number,
  viewerScope: ObservationViewerScope = 'all',
): ObservationArgs {
  const position = observationPositionOf(search)
  const only = observationOnlyOf(search)
  const scope: ObservationScopeArgs = { position, only }
  const range = observationWindow(search, anchor)
  // RFC-633: a preset — or a custom range wholly in the future, shown as the last 30 days — is a
  // fixed period with an open end.
  const preset = range.future
    ? OBSERVATION_DEFAULT_RANGE
    : search.range === 'custom'
      ? undefined
      : search.range
  const window: ObservationWindow = {
    ...observationStatsWindow(range),
    range: observationRangeKey(search),
    ...(preset === undefined ? {} : { preset }),
  }
  const level = observationLevel(position)
  const grain = observationGrain(position, only)
  const page = search.page ?? 1
  const unitType: ObservationUnitType | null =
    level === 'unit' && position.type !== null && position.type !== 'platform'
      ? position.type
      : null
  const unit: ObservationUnitArgs | null =
    unitType !== null && position.unit !== null
      ? { type: unitType, unitId: position.unit, only }
      : null
  const sort = observationSortOf(search)
  const aggregate = level !== 'unit'
  return {
    scope,
    window,
    future: range.future,
    scopes: {
      position: { type: position.type, capability: position.capability, unit: null },
      window,
    },
    summary: aggregate
      ? {
          ...scope,
          window,
          compare: search.compare ?? 'off',
          split: search.compare === 'version' ? (search.split ?? null) : null,
          breakdowns: observationLazyBreakdowns(search, viewerScope),
        }
      : null,
    units:
      aggregate && grain === 'unit'
        ? {
            ...scope,
            window,
            status: search.status ?? 'all',
            q: search.q ?? null,
            sort: sort.sort,
            direction: sort.direction,
            page,
          }
        : null,
    calls: aggregate && grain === 'part' ? { ...scope, window, page } : null,
    unit,
    unitCalls: unit === null ? null : { ...unit, page },
    live: aggregate && grain === 'unit' ? scope : null,
    actual: observationActualOffered(position, only) ? { ...scope, window } : null,
  }
}

/** "Right now" is shown on the overview, human and stability aspects of whole runs. */
export function observationLiveEnabled(search: ObservationSearch): boolean {
  const position = observationPositionOf(search)
  const only = observationOnlyOf(search)
  return (
    (search.aspect === 'overview' || search.aspect === 'human' || search.aspect === 'stability') &&
    observationLevel(position) !== 'unit' &&
    position.type !== 'platform' &&
    (only === null || !isObservationPartKind(only.kind))
  )
}

// --- matching answers to questions -------------------------------------------------------------

/** Whether a response's scope echo is the scope that was asked for. */
export function observationEchoMatches(
  echo: ObservationScopeEcho,
  scope: ObservationScopeArgs,
): boolean {
  const { position, only } = scope
  if (echo.type !== position.type) return false
  if (position.unit !== null) {
    // A unit is asked for by its id alone; the echo names the capability it belongs to.
    if (echo.unit?.id !== position.unit) return false
  } else if (echo.unit !== null || (echo.capability?.id ?? null) !== position.capability) {
    return false
  }
  if (only === null) return echo.only === null
  return echo.only !== null && echo.only.kind === only.kind && echo.only.key === only.key
}

const unitScope = (args: ObservationUnitArgs): ObservationScopeArgs => ({
  position: { type: args.type, capability: null, unit: args.unitId },
  only: args.only,
})

/** A unit has ended when it succeeded, failed or was canceled; interrupted is not an end. */
export function observationUnitEnded(unit: { readonly status: string }): boolean {
  return unit.status === 'succeeded' || unit.status === 'failed' || unit.status === 'canceled'
}

export interface ObservationQuery<T> {
  /** Loading, error, `refetch`, `isFetching`, … of the query itself. */
  readonly query: UseQueryResult<T>
  /** The answer, only when it is about the scope that was asked for. */
  readonly data: T | undefined
  /**
   * The query's error, retaining the same key's last 409 `observation-not-covered` refusal across
   * in-flight background refetches so progress bars do not flash back to a loading spinner.
   */
  readonly error: unknown
}

/**
 * Keeps the last 409 `observation-not-covered` refusal of the same query key while that query is
 * refetching (`fetchStatus !== 'idle'`) without a real answer yet. TanStack Query clears `error`
 * to `null` and sets `status: 'pending'` whenever an errored query with `data === undefined`
 * refetches (30-second poll, backfill reaching the window, `observation.changed` for unfinished
 * units, reconnect). Switching to another key immediately drops the retained refusal.
 */
function useRetainedNotCovered(
  key: readonly unknown[],
  query: Pick<UseQueryResult, 'data' | 'error' | 'fetchStatus' | 'isPlaceholderData'>,
): unknown {
  const keyHash = JSON.stringify(key)
  const [held, setHeld] = useState<{ readonly key: string; readonly error: unknown } | null>(null)
  const hasRealData = query.data !== undefined && !query.isPlaceholderData
  const isNotCovered = !hasRealData && observationNotCoveredOf(query.error) !== null

  let current = held
  if (hasRealData || (held !== null && held.key !== keyHash)) {
    if (held !== null) setHeld(null)
    current = null
  } else if (isNotCovered) {
    if (held?.key !== keyHash || held.error !== query.error) {
      current = { key: keyHash, error: query.error }
      setHeld(current)
    }
  } else if (query.error !== null || query.fetchStatus === 'idle') {
    if (held !== null) setHeld(null)
    current = null
  }

  if (query.error !== null) return query.error
  if (!hasRealData && query.fetchStatus !== 'idle' && current?.key === keyHash) return current.error
  return null
}

function answered<T>(query: UseQueryResult<T>, matches: (data: T) => boolean): T | undefined {
  return query.data !== undefined && matches(query.data) ? query.data : undefined
}

/**
 * Whether a response was computed for the window asked for. The scope echo says nothing about
 * time, so without this the numbers of the previous time range would stand under the new range's
 * label while it loads (`keepPreviousData`): a previous answer stands in for a new one only when it
 * is of the same window, or a reading of the same range (`keepReading`).
 */
export function observationWindowMatches(
  data: { readonly from: number; readonly to: number },
  window: { readonly from: number; readonly to: number },
): boolean {
  return data.from === window.from && data.to === window.to
}

/** Where a query says which time range of the address it was asked for (`ObservationWindow.range`). */
const RANGE_META = 'observationRange'

const rangeMeta = (window: ObservationWindow | undefined) =>
  window?.range === undefined ? undefined : { [RANGE_META]: window.range }

/**
 * Whether the previous query was a reading of the same time range of the address. "刷新" on a
 * rolling range ("近 30 天") asks for a window that ends some seconds later: until that answer
 * arrives the reading taken a moment ago stays on screen, with the time it was computed at and
 * "正在刷新…". A reading of another range never stays under this range's label.
 */
export function observationSameRange(
  previousQuery: { readonly meta?: Record<string, unknown> } | undefined,
  window: ObservationWindow,
): boolean {
  return window.range !== undefined && previousQuery?.meta?.[RANGE_META] === window.range
}

/** The previous answer while a request is out: a reading of the same range, or of the same window. */
const keepReading =
  <T extends { readonly from: number; readonly to: number }>(window: ObservationWindow) =>
  (
    previous: T | undefined,
    previousQuery: { readonly meta?: Record<string, unknown> } | undefined,
  ): T | undefined =>
    previous !== undefined &&
    (observationSameRange(previousQuery, window) || observationWindowMatches(previous, window))
      ? previous
      : undefined

/** `keepReading` for the summary endpoint's two kinds of answer. */
const keepReadingResult =
  (window: ObservationWindow) =>
  (
    previous: ObservationSummaryResult | undefined,
    previousQuery: { readonly meta?: Record<string, unknown> } | undefined,
  ): ObservationSummaryResult | undefined =>
    previous !== undefined &&
    (observationSameRange(previousQuery, window) ||
      (previous.kind === 'summary' && observationWindowMatches(previous.summary, window)))
      ? previous
      : undefined

/**
 * The scope echo. The window needs no second check: an answer of this key was asked for with this
 * window (a fixed period's, up to the moment of the request), and a previous answer stands in only
 * when `keepReading` let it — a reading of the same range, or of the same window.
 */
const answers =
  (args: ObservationScopeArgs) =>
  (data: { readonly scope: ObservationScopeEcho }): boolean =>
    observationEchoMatches(data.scope, args)

const off = (endpoint: string) => [...OBSERVATION_STATS_QUERY, endpoint, null] as const

/** A fixed period slides: read again every 30 seconds while the page is visible. */
const slides = (window: ObservationWindow | undefined): number | false =>
  window?.preset !== undefined ? OBSERVATION_POLL_MS : false

// --- the hooks -----------------------------------------------------------------------------------

/** Types, capabilities and the newest units of one capability, for the scope bar. */
export function useObservationScopes(
  args: ObservationScopesArgs | null,
): ObservationQuery<ObservationScopes> {
  const key = args === null ? off('scopes') : observationStatsKeys.scopes(args)
  const query = useQuery<ObservationScopes>({
    queryKey: key,
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.scopes(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    refetchInterval: slides(args?.window),
    // The answer carries no scope echo: keep the previous one only for the same position, and
    // only when it is a reading of the same time range — the counts of the pickers and the
    // newest units are of a window too.
    placeholderData: (previous, previousQuery) =>
      previous !== undefined &&
      previousQuery !== undefined &&
      args !== null &&
      previousQuery.queryKey[3] === key[3] &&
      previousQuery.queryKey[4] === key[4] &&
      (observationSameRange(previousQuery, args.window) ||
        observationWindowMatches(previous, args.window))
        ? previous
        : undefined,
  })
  const error = useRetainedNotCovered(key, query)
  return { query, data: query.data, error }
}

export interface ObservationSummaryQuery extends ObservationQuery<ObservationSummaryResult> {
  /** The summary, only when it is about the scope that was asked for. */
  readonly summary: ObservationSummary | undefined
  /** RFC-633: the server computes this summary in the background — the job to follow. */
  readonly deferred: ObservationJob | null
}

/**
 * The one summary of a fixed period; every aspect reads it, so changing aspect fetches nothing
 * unless the "按…看" card shows another dimension (RFC-633 §8.4). The answer may be the job the
 * server computes it in (`deferred`); then it is not read every 30 seconds — the change frames,
 * at most one every 10 seconds for a viewer of their own tasks, ask for it again.
 */
export function useObservationSummary(
  args: ObservationSummaryArgs | null,
): ObservationSummaryQuery {
  const key = args === null ? off('summary') : observationStatsKeys.summary(args)
  const query = useQuery<ObservationSummaryResult>({
    queryKey: key,
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.summary(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    placeholderData: args === null ? undefined : keepReadingResult(args.window),
    refetchInterval: (current) =>
      current.state.data?.kind === 'deferred' ? false : slides(args?.window),
  })
  const error = useRetainedNotCovered(key, query)
  const result = query.data
  const summary =
    args !== null && result?.kind === 'summary' && answers(args)(result.summary)
      ? result.summary
      : undefined
  return {
    query,
    data: result,
    error,
    summary,
    deferred: result?.kind === 'deferred' && !query.isPlaceholderData ? result.job : null,
  }
}

/**
 * RFC-633: one page of the resolved alerts of a summary's window. The first page comes with the
 * summary itself; another is read with the same request at that page, keeping the page on screen
 * until the next one arrives.
 */
export function useObservationResolvedAlerts(
  args: ObservationSummaryArgs | null,
  page: number,
  first: ObservationAlertPage | undefined,
): {
  readonly data: ObservationAlertPage | undefined
  readonly error: unknown
  readonly query: UseQueryResult<unknown>
} {
  const paged: ObservationSummaryArgs | null =
    args === null || page <= 1 ? null : { ...args, breakdowns: [], resolvedPage: page }
  const key = paged === null ? off('resolved') : observationStatsKeys.summary(paged)
  const query = useQuery<ObservationSummaryResult>({
    queryKey: key,
    queryFn:
      paged === null
        ? skipToken
        : async ({ signal }) => {
            const result = await observationStatsApi.summary(paged, signal)
            // A page of alerts is a plain read; an answer that defers it to a job has none.
            if (result.kind === 'deferred')
              throw new ApiError(202, 'observation-deferred', 'resolved alerts were deferred')
            return result
          },
    staleTime: Infinity,
    retry: observationRetry,
    placeholderData: keepPreviousData,
    refetchInterval: slides(paged?.window),
  })
  const error = useRetainedNotCovered(key, query)
  if (paged === null) return { data: first, error: null, query }
  const result = query.data
  return {
    query,
    error,
    data:
      result?.kind === 'summary' && answers(paged)(result.summary)
        ? result.summary.resolvedAlerts
        : undefined,
  }
}

/** A job is still computing. */
export function observationJobActive(state: ObservationJobState): boolean {
  return state === 'pending' || state === 'running'
}

/**
 * Between two snapshots of the same statistic job (one from `GET /jobs/:id` or `observation.job`,
 * the other from `GET /summary` 202 or `POST /jobs`), pick the further-along one so a slower
 * response never moves the progress bar backwards or drops an already-received result.
 */
function pickFurtherJob(
  status: ObservationJob,
  statusAt: number,
  origin: ObservationJob,
  originAt: number,
): ObservationJob {
  if (status.id !== origin.id) return origin
  const rank = (entry: ObservationJob): number => {
    if (entry.state === 'done' && entry.result !== null) return 3
    if (!observationJobActive(entry.state)) return 2
    return entry.state === 'running' ? 1 : 0
  }
  const statusRank = rank(status)
  const originRank = rank(origin)
  if (statusRank !== originRank) return statusRank > originRank ? status : origin
  if (statusRank === 3 && status.stale !== origin.stale) return status.stale ? status : origin
  if (statusRank === 1) {
    if (status.progress.total > 0 && origin.progress.total === 0) return status
    if (origin.progress.total > 0 && status.progress.total === 0) return origin
    if (
      status.progress.total === origin.progress.total &&
      status.progress.done !== origin.progress.done
    )
      return status.progress.done > origin.progress.done ? status : origin
  }
  return statusAt >= originAt ? status : origin
}

/** What the page shows about the statistic job behind its numbers. */
export interface ObservationJobView {
  /** The newest known state of the job being followed; undefined until it is known. */
  readonly job: ObservationJob | undefined
  /** When the numbers on screen were computed; null while there are none. */
  readonly computedAt: number | null
  /** The numbers on screen are of an earlier run, while this job computes or after it failed. */
  readonly previous: boolean
  /** The numbers on screen are out of date: the window changed after they were computed. */
  readonly stale: boolean
  /** The viewer dropped their interest in this job ("取消"). */
  readonly canceled: boolean
  readonly cancel: () => void
  /** Start over: "重新统计". */
  readonly rerun: () => void
}

/** What the page reads its statistics from: the summary, or the job that computes it. */
export interface ObservationStatistics {
  /** The summary on screen, of the scope asked for; undefined while there is none. */
  readonly summary: ObservationSummary | undefined
  /** With a job: the actual spend it computed (null: the scope has none); undefined otherwise. */
  readonly actual: ObservationActual | null | undefined
  /** The summary on screen is an earlier reading while a new one (another dimension) is read. */
  readonly pending: boolean
  readonly error: unknown
  readonly retry: () => void
  /** Non-null when the numbers come from a background statistic job. */
  readonly job: ObservationJobView | null
}

const NO_POSITION: Pick<ObservationPosition, 'type' | 'capability'> = {
  type: null,
  capability: null,
}

/**
 * RFC-633 §9 / §11 — the statistics of an aggregate scope. A fixed period is read directly
 * (`useObservationSummary`), unless the server answers with a job. A custom period is a job: asked
 * for by its request (the server hands back the one the same request already has, so coming back
 * finds it), followed by its id every second while it computes (and by `observation.job` frames),
 * and its result kept for the request — while a new run computes after "重新统计", the previous
 * numbers stay with the time they were computed at.
 */
export function useObservationStatistics(
  args: ObservationSummaryArgs | null,
): ObservationStatistics {
  const client = useQueryClient()
  const custom = args !== null && args.window.preset === undefined
  const fixed = useObservationSummary(custom ? null : args)
  const startArgs = custom ? args : null
  const forceRerunRef = useRef(false)
  const startKey = startArgs === null ? off('jobStart') : observationStatsKeys.jobStart(startArgs)
  const start = useQuery<ObservationJob>({
    queryKey: startKey,
    queryFn:
      startArgs === null
        ? skipToken
        : ({ signal }) => {
            const force = forceRerunRef.current
            forceRerunRef.current = false
            return observationStatsApi.startJob(
              startArgs,
              signal,
              force ? { force: true } : undefined,
            )
          },
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(startArgs?.window),
  })
  const startError = useRetainedNotCovered(startKey, start)
  const origin: ObservationJob | null = custom ? (start.data ?? null) : fixed.deferred
  const originAt = custom ? start.dataUpdatedAt : fixed.query.dataUpdatedAt
  const [canceled, setCanceled] = useState<string | null>(null)
  const position = args?.position ?? NO_POSITION
  const statusKey = origin === null ? off('job') : observationStatsKeys.job(position, origin.id)
  const status = useQuery<ObservationJob>({
    queryKey: statusKey,
    queryFn:
      origin === null ? skipToken : ({ signal }) => observationStatsApi.job(origin.id, signal),
    initialData: origin ?? undefined,
    initialDataUpdatedAt: origin === null ? undefined : originAt,
    staleTime: Infinity,
    retry: observationRetry,
    refetchInterval: (query) => {
      const current = query.state.data ?? origin
      return origin !== null &&
        canceled !== origin.id &&
        current !== null &&
        (observationJobActive(current.state) ||
          (current.state === 'done' && current.result === null))
        ? OBSERVATION_JOB_POLL_MS
        : false
    },
  })
  const statusError = useRetainedNotCovered(statusKey, status)
  // The further-along of the two words about the job: its own read, or what handed it over.
  const job =
    status.data !== undefined && origin !== null
      ? pickFurtherJob(status.data, status.dataUpdatedAt, origin, originAt)
      : (status.data ?? origin ?? undefined)

  // The newest result of this request, kept while another run computes.
  const memoKey = args === null ? null : JSON.stringify(observationStatsKeys.jobStart(args))
  const done = job !== undefined && job.state === 'done' && job.result !== null ? job : null
  const [kept, setKept] = useState<{ readonly key: string; readonly job: ObservationJob } | null>(
    null,
  )
  useEffect(() => {
    if (memoKey === null || done === null) return
    setKept((previous) =>
      previous !== null && previous.key === memoKey && previous.job === done
        ? previous
        : { key: memoKey, job: done },
    )
  }, [memoKey, done])
  const shown = done ?? (kept !== null && kept.key === memoKey ? kept.job : null)
  const jobMode = custom || origin !== null
  const result = jobMode ? (shown?.result ?? null) : null
  const jobSummary =
    result !== null && args !== null && answers(args)(result.summary) ? result.summary : undefined

  const cancel = () => {
    if (job === undefined) return
    const id = job.id
    setCanceled(id)
    void observationStatsApi.cancelJob(id).then(
      (next) => client.setQueryData(observationStatsKeys.job(position, id), next),
      // The interest is dropped on screen either way; the job ends with the next read of it.
      () => undefined,
    )
  }
  const rerun = () => {
    setCanceled(null)
    if (custom) {
      forceRerunRef.current = true
      void start.refetch()
    } else void fixed.query.refetch()
  }

  const error = custom
    ? (startError ?? statusError)
    : (fixed.error ?? (fixed.deferred !== null ? statusError : null))
  return {
    summary: jobMode ? jobSummary : fixed.summary,
    actual: jobMode && result !== null ? result.actual : undefined,
    pending: !jobMode && fixed.query.isPlaceholderData,
    error,
    retry: () => {
      if (custom) void (startError ? start.refetch() : status.refetch())
      else void (fixed.error ? fixed.query.refetch() : status.refetch())
    },
    job: jobMode
      ? {
          job,
          computedAt: shown?.finishedAt ?? null,
          // A fixed-period summary deferred to a job refreshes itself silently on change frames
          // once numbers are on screen; only a custom period's explicit rerun shows the progress
          // card or stale banner above the previous numbers.
          previous: custom && shown !== null && job !== undefined && shown.id !== job.id,
          stale: custom && shown?.stale === true,
          canceled: job !== undefined && canceled === job.id,
          cancel,
          rerun,
        }
      : null,
  }
}

export function useObservationUnits(
  args: ObservationUnitsArgs | null,
): ObservationQuery<ObservationUnitPage> {
  const key = args === null ? off('units') : observationStatsKeys.units(args)
  const query = useQuery<ObservationUnitPage>({
    queryKey: key,
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.units(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    refetchInterval: slides(args?.window),
    placeholderData: args === null ? undefined : keepReading<ObservationUnitPage>(args.window),
  })
  const error = useRetainedNotCovered(key, query)
  return { query, data: args === null ? undefined : answered(query, answers(args)), error }
}

export function useObservationCalls(
  args: ObservationCallsArgs | null,
): ObservationQuery<ObservationCallPage> {
  const key = args === null ? off('calls') : observationStatsKeys.calls(args)
  const query = useQuery<ObservationCallPage>({
    queryKey: key,
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.calls(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    refetchInterval: slides(args?.window),
    // A page of calls does not say which window it was computed for; its key does. The previous
    // page stays while the next one loads only when it is of the same window, or a reading of
    // the same range taken a moment ago.
    placeholderData: (previous, previousQuery) =>
      previousQuery !== undefined &&
      ((args !== null && observationSameRange(previousQuery, args.window)) ||
        sameKeyWindow(previousQuery.queryKey, key))
        ? previous
        : undefined,
  })
  const error = useRetainedNotCovered(key, query)
  return {
    query,
    data: args === null ? undefined : answered(query, answers(args)),
    error,
  }
}

/**
 * Where the window sits in the key of the call list: after the root, the endpoint and the four
 * parts of the scope (`observationStatsKeys.calls`).
 */
const CALLS_WINDOW_AT = OBSERVATION_STATS_QUERY.length + 1 + 4

function sameKeyWindow(a: readonly unknown[], b: readonly unknown[]): boolean {
  for (let index = CALLS_WINDOW_AT; index < CALLS_WINDOW_AT + 3; index += 1)
    if (a[index] !== b[index]) return false
  return a[OBSERVATION_STATS_QUERY.length] === b[OBSERVATION_STATS_QUERY.length]
}

/**
 * One task or case over its whole course, refetched every 30 seconds until it has ended. A task
 * that is an internal host of a digital-employee round answers with the case to open instead.
 */
export function useObservationUnit(
  args: ObservationUnitArgs | null,
): ObservationQuery<ObservationUnitResult> {
  const query = useQuery<ObservationUnitResult>({
    queryKey: args === null ? off('unit') : observationStatsKeys.unit(args),
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.unit(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    placeholderData: keepPreviousData,
    refetchInterval: (current) => {
      const result = current.state.data
      return result?.kind === 'detail' && !observationUnitEnded(result.detail.unit)
        ? OBSERVATION_POLL_MS
        : false
    },
  })
  return {
    query,
    data:
      args === null
        ? undefined
        : answered(
            query,
            (result) =>
              result.unitId === args.unitId &&
              (result.kind === 'redirect' ||
                observationEchoMatches(result.detail.scope, unitScope(args))),
          ),
    error: query.error,
  }
}

/** The calls of one unit; refetched every 30 seconds while the unit has not ended. */
export function useObservationUnitCalls(
  args: ObservationUnitCallsArgs | null,
  options: { readonly unfinished: boolean },
): ObservationQuery<ObservationCallPage> {
  const query = useQuery<ObservationCallPage>({
    queryKey: args === null ? off('unitCalls') : observationStatsKeys.unitCalls(args),
    queryFn:
      args === null ? skipToken : ({ signal }) => observationStatsApi.unitCalls(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    placeholderData: keepPreviousData,
    refetchInterval: args !== null && options.unfinished ? OBSERVATION_POLL_MS : false,
  })
  return {
    query,
    data:
      args === null
        ? undefined
        : answered(query, (data) => observationEchoMatches(data.scope, unitScope(args))),
    error: query.error,
  }
}

/**
 * "Right now": what is running, waiting and interrupted, and the open alerts — a page of the
 * waiting list and a page of the alerts (RFC-633). Refetched every 30 seconds while `enabled` and
 * while the page is visible, and on change frames; not limited by the time range.
 */
export function useObservationLive(
  args: ObservationLiveArgs | null,
  options: { readonly enabled: boolean },
): ObservationQuery<ObservationLive> {
  const key = args === null ? off('live') : observationStatsKeys.live(args)
  const query = useQuery<ObservationLive>({
    queryKey: key,
    queryFn:
      args === null || !options.enabled
        ? skipToken
        : ({ signal }) => observationStatsApi.live(args, signal),
    refetchInterval: args !== null && options.enabled ? OBSERVATION_POLL_MS : false,
    retry: observationRetry,
    placeholderData: keepPreviousData,
  })
  const error = useRetainedNotCovered(key, query)
  return {
    query,
    data:
      args === null || !options.enabled
        ? undefined
        : answered(query, (data) => observationEchoMatches(data.scope, args)),
    error,
  }
}

/** What was spent inside the window by the time each call started (the cost aspect's card). */
export function useObservationActual(
  args: ObservationActualArgs | null,
): ObservationQuery<ObservationActual> {
  const key = args === null ? off('actual') : observationStatsKeys.actual(args)
  const query = useQuery<ObservationActual>({
    queryKey: key,
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.actual(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    refetchInterval: slides(args?.window),
    placeholderData: args === null ? undefined : keepReading<ObservationActual>(args.window),
  })
  const error = useRetainedNotCovered(key, query)
  return { query, data: args === null ? undefined : answered(query, answers(args)), error }
}
