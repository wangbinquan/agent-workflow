// RFC-630 §9.4 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the data
// of the run-observation page.
//
// - The window's end (the anchor) is held in state: it moves when the page opens, when the
//   time range changes and on "refresh" — never when the scope or the aspect changes, so the
//   numbers before and after a drill-down are the same batch (proposal §5.9).
// - Statistics never go stale by themselves (`staleTime: Infinity`); only "right now" and an
//   unfinished unit refetch every 30 seconds, and only while the page is visible (TanStack
//   Query skips interval refetches while the document is hidden).
// - A response is used only when the scope it echoes is the one asked for, and — where it says
//   which window it was computed for — only when that is the window asked for: while a new scope
//   or a new time range loads, the previous one's numbers are never shown under the new one's
//   name (the rule of `ProcessSubject.tsx`, generalised).
// - A 4xx is an answer (not found, the case to open instead, a filter the scope does not offer):
//   asking again would get the same answer, so only other failures are retried.
import { useCallback, useState } from 'react'
import {
  keepPreviousData,
  skipToken,
  useIsFetching,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import {
  isObservationPartKind,
  observationActualOffered,
  observationGrain,
  observationLevel,
  type ObservationActual,
  type ObservationCallPage,
  type ObservationLive,
  type ObservationScopeEcho,
  type ObservationScopes,
  type ObservationSummary,
  type ObservationUnitPage,
  type ObservationUnitType,
} from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import {
  OBSERVATION_STATS_QUERY,
  observationStatsApi,
  observationStatsKeys,
  observationStatsWindow,
  type ObservationActualArgs,
  type ObservationCallsArgs,
  type ObservationLiveArgs,
  type ObservationScopeArgs,
  type ObservationScopesArgs,
  type ObservationSummaryArgs,
  type ObservationUnitArgs,
  type ObservationUnitCallsArgs,
  type ObservationUnitResult,
  type ObservationUnitsArgs,
  type ObservationWindow,
} from './observationClient'
import {
  observationOnlyOf,
  observationPositionOf,
  observationSortOf,
  observationWindow,
  type ObservationSearch,
} from './observationSearch'

/** "Right now" and an unfinished unit refetch this often while the page is visible. */
export const OBSERVATION_POLL_MS = 30_000

// --- the anchor ------------------------------------------------------------------------------

/** What decides where the window ends: the preset, or the custom start and end. */
export function observationRangeKey(
  search: Pick<ObservationSearch, 'range' | 'from' | 'to'>,
): string {
  return search.range === 'custom' ? `custom:${search.from ?? ''}:${search.to ?? ''}` : search.range
}

/** The endpoints whose requests have no window: a new anchor never changes their keys. */
const WINDOWLESS: ReadonlySet<unknown> = new Set(['unit', 'unitCalls', 'live'])

/**
 * Which statistics "刷新" asks for again (proposal §5.9, AC-22): every one of the page except the
 * text-theme analysis, which calls a model and runs only when asked. A windowless request is
 * asked again by its unchanged key. A windowed one is asked again by its key only when the
 * window did not move — a custom range that ended before the previous anchor keeps its window,
 * while what started in it may still be running and spending; when the window moved, its key
 * changed and the new request goes out by itself.
 */
export function observationRefreshes(queryKey: readonly unknown[], windowMoved: boolean): boolean {
  if (queryKey[0] !== OBSERVATION_STATS_QUERY[0] || queryKey[1] !== OBSERVATION_STATS_QUERY[1])
    return false
  const endpoint = queryKey[2]
  if (endpoint === 'insight') return false
  return WINDOWLESS.has(endpoint) || !windowMoved
}

const sameWindow = (
  a: { readonly from: number; readonly to: number },
  b: { readonly from: number; readonly to: number },
) => a.from === b.from && a.to === b.to

/**
 * The end of the window, held in state. It is set when the page opens, again when the time
 * range changes, and on `refresh()`; changing the scope, the "only" filter or the aspect keeps
 * it. `refresh()` also asks again for every statistic whose key the new anchor does not change
 * (`observationRefreshes`).
 */
export function useObservationAnchor(search: Pick<ObservationSearch, 'range' | 'from' | 'to'>): {
  readonly anchor: number
  readonly refresh: () => void
} {
  const client = useQueryClient()
  const key = observationRangeKey(search)
  const [held, setHeld] = useState(() => ({ key, anchor: Date.now() }))
  let current = held
  if (held.key !== key) {
    // A new range: re-anchor during this render, so no request goes out with the old end.
    current = { key, anchor: Date.now() }
    setHeld(current)
  }
  const { range, from, to } = search
  const before = current.anchor
  const refresh = useCallback(() => {
    const now = Date.now()
    setHeld((previous) => ({ key: previous.key, anchor: now }))
    const time = { range, from, to }
    const windowMoved = !sameWindow(observationWindow(time, before), observationWindow(time, now))
    void client.invalidateQueries({
      queryKey: OBSERVATION_STATS_QUERY,
      predicate: (query) => observationRefreshes(query.queryKey, windowMoved),
    })
  }, [client, range, from, to, before])
  return { anchor: current.anchor, refresh }
}

/**
 * Whether the page is waiting on a read of this statistic — what "正在刷新…" in the header says.
 * A read is waited on when it is the first of its key (a new page of a table, another filter: the
 * previous rows stay on screen until the new ones arrive) or when it was asked for again (刷新
 * invalidates). A poll — one unfinished unit and its calls every 30 seconds — is not: it would
 * flash the sign twice a minute. Neither is "right now" (a poll too) nor the text-theme analysis.
 */
export function observationWaitedOn(query: {
  readonly queryKey: readonly unknown[]
  readonly state: { readonly data: unknown; readonly isInvalidated: boolean }
}): boolean {
  const endpoint = query.queryKey[OBSERVATION_STATS_QUERY.length]
  if (endpoint === 'live' || endpoint === 'insight') return false
  return query.state.data === undefined || query.state.isInvalidated
}

/** Whether a statistic the page waits on is being read right now (`observationWaitedOn`). */
export function useObservationFetching(): boolean {
  return useIsFetching({ queryKey: OBSERVATION_STATS_QUERY, predicate: observationWaitedOn }) > 0
}

/**
 * Retry a failed statistics request once, as the app does by default, unless the server answered
 * with a 4xx: an unknown or invisible capability or unit (404), the case an internal host task
 * belongs to (409), a filter the scope does not offer or an invalid range (422).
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
 * aspect shows is the page's business; the summary
 * request does not depend on the aspect, the breakdown dimension or the gate kind.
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

export function observationArgs(search: ObservationSearch, anchor: number): ObservationArgs {
  const position = observationPositionOf(search)
  const only = observationOnlyOf(search)
  const scope: ObservationScopeArgs = { position, only }
  const range = observationWindow(search, anchor)
  const window: ObservationWindow = {
    ...observationStatsWindow(range),
    range: observationRangeKey(search),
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
}

function answered<T>(query: UseQueryResult<T>, matches: (data: T) => boolean): T | undefined {
  return query.data !== undefined && matches(query.data) ? query.data : undefined
}

/**
 * Whether a response was computed for the window asked for. The scope echo says nothing about
 * time, so without this the numbers of the previous time range would stand under the new range's
 * label while it loads (`keepPreviousData`).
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

/**
 * The scope echo and the window. An answer kept while its refresh is out (`keepReading`) is of
 * the same range and stands in for the new one; any other answer must be of the window asked for.
 */
const answers =
  (
    args: ObservationScopeArgs & { readonly window: ObservationWindow },
    query: { readonly isPlaceholderData: boolean },
  ) =>
  (data: { readonly scope: ObservationScopeEcho; readonly from: number; readonly to: number }) =>
    observationEchoMatches(data.scope, args) &&
    (query.isPlaceholderData || observationWindowMatches(data, args.window))

const off = (endpoint: string) => [...OBSERVATION_STATS_QUERY, endpoint, null] as const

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
  return { query, data: query.data }
}

/** The one summary of a scope; every aspect reads it, so changing aspect fetches nothing. */
export function useObservationSummary(
  args: ObservationSummaryArgs | null,
): ObservationQuery<ObservationSummary> {
  const query = useQuery<ObservationSummary>({
    queryKey: args === null ? off('summary') : observationStatsKeys.summary(args),
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.summary(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    placeholderData: args === null ? undefined : keepReading<ObservationSummary>(args.window),
  })
  return { query, data: args === null ? undefined : answered(query, answers(args, query)) }
}

export function useObservationUnits(
  args: ObservationUnitsArgs | null,
): ObservationQuery<ObservationUnitPage> {
  const query = useQuery<ObservationUnitPage>({
    queryKey: args === null ? off('units') : observationStatsKeys.units(args),
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.units(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    placeholderData: args === null ? undefined : keepReading<ObservationUnitPage>(args.window),
  })
  return { query, data: args === null ? undefined : answered(query, answers(args, query)) }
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
  return {
    query,
    data:
      args === null
        ? undefined
        : answered(query, (data) => observationEchoMatches(data.scope, args)),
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
  }
}

/**
 * "Right now": what is running, waiting and interrupted, and the open alerts. Refetched every 30
 * seconds while `enabled` and while the page is visible; not limited by the time range.
 */
export function useObservationLive(
  args: ObservationLiveArgs | null,
  options: { readonly enabled: boolean },
): ObservationQuery<ObservationLive> {
  const query = useQuery<ObservationLive>({
    queryKey: args === null ? off('live') : observationStatsKeys.live(args),
    queryFn:
      args === null || !options.enabled
        ? skipToken
        : ({ signal }) => observationStatsApi.live(args, signal),
    refetchInterval: args !== null && options.enabled ? OBSERVATION_POLL_MS : false,
    retry: observationRetry,
    placeholderData: keepPreviousData,
  })
  return {
    query,
    data:
      args === null || !options.enabled
        ? undefined
        : answered(query, (data) => observationEchoMatches(data.scope, args)),
  }
}

/** What was spent inside the window by the time each call started (the cost aspect's card). */
export function useObservationActual(
  args: ObservationActualArgs | null,
): ObservationQuery<ObservationActual> {
  const query = useQuery<ObservationActual>({
    queryKey: args === null ? off('actual') : observationStatsKeys.actual(args),
    queryFn: args === null ? skipToken : ({ signal }) => observationStatsApi.actual(args, signal),
    staleTime: Infinity,
    retry: observationRetry,
    meta: rangeMeta(args?.window),
    placeholderData: args === null ? undefined : keepReading<ObservationActual>(args.window),
  })
  return { query, data: args === null ? undefined : answered(query, answers(args, query)) }
}
