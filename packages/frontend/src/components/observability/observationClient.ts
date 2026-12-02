// RFC-371 v2 §5 — the run observation HTTP contract on the client side: the price lines of
// Settings › 运行时 › Token 成本.
//
// RFC-630 §7 / §9.4 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the
// eight read endpoints of the observation page (`observationStatsApi`), which replaced the
// statistics endpoints of the old page. Each takes an argument object that does not know the
// page's URL — a position in the scope tree, an optional "only" filter, a window with the
// browser's UTC offset, and the endpoint's own fields — so any caller can ask for any scope.
// Their query keys live under `['observability', 'stats', …]`, apart from the pricing keys:
// refreshing the statistics never re-reads prices.
//
// RFC-633 §8–§10 (design/RFC-633-observability-complete-live-statistics/design.md):
//   · a fixed period (近 24 小时 · 7 天 · 30 天 · 90 天) is a window with an open end: its key holds
//     the preset, not two times, and every request asks for the period up to the moment it is
//     sent (`observationRequestWindow`) — so a refetch after a change frame, or the 30-second
//     refetch, brings in what started since without a new key;
//   · the summary asks only for the breakdowns the page shows (`breakdowns`) and one page of the
//     resolved alerts (`resolvedPage`); "right now" pages its waiting list and its open alerts;
//   · a custom period is computed by a background statistic job (`startJob` / `job` /
//     `cancelJob`), and the summary itself may answer 202 with a job to follow (a large scope of
//     a viewer who sees only some units) — `ObservationSummaryResult` tells the two apart;
//   · a window the history backfill has not reached is answered 409 `observation-not-covered`
//     (`observationNotCoveredOf`).
import {
  OBSERVATION_NOT_COVERED_CODE,
  PROCESS_NO_SUBJECT,
  type ObservationActual,
  type ObservationCallPage,
  type ObservationDimension,
  type ObservationJob,
  type ObservationLive,
  type ObservationOnly,
  type ObservationPosition,
  type ObservationPrice,
  type ObservationPriceHistory,
  type ObservationPricingDirectory,
  type ObservationScopes,
  type ObservationSummary,
  type ObservationSummaryDeferred,
  type ObservationUnitDetail,
  type ObservationUnitFilter,
  type ObservationUnitPage,
  type ObservationUnitRedirect,
  type ObservationUnitSort,
  type ObservationUnitType,
  type ProcessCompareMode,
  type ProcessInsightAccepted,
  type ProcessInsightView,
  type ProcessSubjectKind,
  type SaveObservationPrice,
} from '@agent-workflow/shared'
import { ApiError, api } from '@/api/client'
import { OBSERVATION_RANGE_MS, type ObservationRangePreset } from './observationSearch'

export interface ObservationWindow {
  readonly from: number
  readonly to: number
  readonly tzOffset: number
  /**
   * The time range as the address states it: a preset, or the two ends of a custom range
   * (`observationRangeKey`). It is neither sent nor part of a key. It tells a reading of the
   * same range taken a moment ago — "刷新" on a rolling range moves the window by the seconds
   * since — from a reading of another range.
   */
  readonly range?: string
  /**
   * RFC-633: a fixed period. Its end is open — each request is the period up to the moment it is
   * sent (`observationRequestWindow`), and the key holds the preset instead of `from` / `to`,
   * which then only say where the period stood at the page's anchor (for the sentences and the
   * text-theme analysis). Absent: a custom period, sent and keyed by its two ends.
   */
  readonly preset?: ObservationRangePreset
}

/**
 * The window a request sends. A custom period is sent as it is; a fixed period is the period up to
 * `now` (the moment the request goes out), with the browser's UTC offset at that moment — the
 * server recognises it by its length and treats its end as open (RFC-633 §8.10).
 */
export function observationRequestWindow(
  window: ObservationWindow,
  now: number,
): { readonly from: number; readonly to: number; readonly tzOffset: number } {
  if (window.preset === undefined)
    return { from: window.from, to: window.to, tzOffset: window.tzOffset }
  return {
    from: now - OBSERVATION_RANGE_MS[window.preset],
    to: now,
    tzOffset: observationTzOffset(now),
  }
}

export const PRICING_QUERY = ['observability', 'pricing'] as const

export const pricingApi = {
  directory: (signal?: AbortSignal) =>
    api.get<ObservationPricingDirectory>('/api/observability/pricing', undefined, signal),
  history: (runtimeId: string, model: string, signal?: AbortSignal) =>
    api.get<ObservationPriceHistory>(
      `/api/observability/pricing/${encodeURIComponent(runtimeId)}/history`,
      { model },
      signal,
    ),
  save: (runtimeId: string, input: SaveObservationPrice) =>
    api.post<ObservationPrice>(
      `/api/observability/pricing/${encodeURIComponent(runtimeId)}`,
      input,
    ),
}

// --- RFC-630: the statistics of one scope ------------------------------------------------

/** Every statistics query lives under this key; it is not a prefix of the pricing keys. */
export const OBSERVATION_STATS_QUERY = ['observability', 'stats'] as const

/** Minutes east of UTC at `at` in this browser, so time buckets start at local hours and days. */
export function observationTzOffset(at: number): number {
  return -new Date(at).getTimezoneOffset()
}

/** A window of the page with the browser's UTC offset at its end. */
export function observationStatsWindow(value: {
  readonly from: number
  readonly to: number
}): ObservationWindow {
  return { from: value.from, to: value.to, tzOffset: observationTzOffset(value.to) }
}

/** A place in the scope tree and an optional "only" filter. */
export interface ObservationScopeArgs {
  readonly position: ObservationPosition
  readonly only: ObservationOnly | null
}

export interface ObservationScopesArgs {
  readonly position: ObservationPosition
  readonly window: ObservationWindow
}

export interface ObservationSummaryArgs extends ObservationScopeArgs {
  readonly window: ObservationWindow
  readonly compare: ProcessCompareMode
  /** With `compare: 'version'`: the revision that starts the current group. */
  readonly split: number | null
  /**
   * RFC-633 §8.4: the breakdowns to return besides stage and cause, which always come where the
   * scope offers them. Absent: every dimension the scope offers.
   */
  readonly breakdowns?: readonly ObservationDimension[]
  /** RFC-633: the page of the resolved alerts; absent or 1 is the first. */
  readonly resolvedPage?: number
}

export interface ObservationUnitsArgs extends ObservationScopeArgs {
  readonly window: ObservationWindow
  readonly status: ObservationUnitFilter
  readonly q: string | null
  readonly sort: ObservationUnitSort
  readonly direction: 'asc' | 'desc'
  readonly page: number
}

export interface ObservationCallsArgs extends ObservationScopeArgs {
  readonly window: ObservationWindow
  readonly page: number
}

export interface ObservationUnitArgs {
  readonly type: ObservationUnitType
  readonly unitId: string
  readonly only: ObservationOnly | null
}

export interface ObservationUnitCallsArgs extends ObservationUnitArgs {
  readonly page: number
}

export interface ObservationLiveArgs extends ObservationScopeArgs {
  /** RFC-633: the page of the waiting list; absent or 1 is the first. */
  readonly waitingPage?: number
  /** RFC-633: the page of the open alerts; absent or 1 is the first. */
  readonly alertsPage?: number
}

export interface ObservationActualArgs extends ObservationScopeArgs {
  readonly window: ObservationWindow
}

/**
 * The answer of the summary endpoint: the summary, or — HTTP 202 — the background statistic job
 * the server decided to compute it in (RFC-633 §8.1 / §9).
 */
export type ObservationSummaryResult =
  | { readonly kind: 'summary'; readonly summary: ObservationSummary }
  | { readonly kind: 'deferred'; readonly job: ObservationJob }

/** A 202 body carries the job and no numbers; a summary always has its totals. */
export function observationSummaryResultOf(
  body: ObservationSummary | ObservationSummaryDeferred,
): ObservationSummaryResult {
  return 'job' in body && !('totals' in body)
    ? { kind: 'deferred', job: body.job }
    : { kind: 'summary', summary: body as ObservationSummary }
}

/** How far the history backfill has got, as a 409 `observation-not-covered` reports it. */
export interface ObservationNotCovered {
  /** Units that started at or after it are all counted; null before the backfill started. */
  readonly coveredFrom: number | null
  readonly done: number
  readonly total: number
  /**
   * The read has no time range ("right now", a list of unfinished units): what is not ready is
   * the statistics of the units that have not ended, not an earlier range.
   */
  readonly unfinished: boolean
}

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/**
 * The backfill progress of a window the server has no numbers for yet (RFC-633 §6, proposal
 * §4.4); null for any other error. The details are the response's coverage — read both the flat
 * shape and one nested under `coverage`, and never fail on a missing field.
 */
export function observationNotCoveredOf(error: unknown): ObservationNotCovered | null {
  if (!(error instanceof ApiError) || error.code !== OBSERVATION_NOT_COVERED_CODE) return null
  const raw = typeof error.details === 'object' && error.details !== null ? error.details : {}
  const nested = (raw as { coverage?: unknown }).coverage
  const details = (typeof nested === 'object' && nested !== null ? nested : raw) as {
    coveredFrom?: unknown
    backfill?: { done?: unknown; total?: unknown }
    done?: unknown
    total?: unknown
  }
  const backfill = typeof details.backfill === 'object' && details.backfill !== null
  return {
    coveredFrom: finiteOrNull(details.coveredFrom),
    done: finiteOrNull(backfill ? details.backfill?.done : details.done) ?? 0,
    total: finiteOrNull(backfill ? details.backfill?.total : details.total) ?? 0,
    unfinished: (raw as { reason?: unknown }).reason === 'unfinished',
  }
}

/**
 * The answer about one unit. A task that is an internal host of a digital-employee round is
 * not a unit of its own: the server answers 409 with its case, and the page opens that.
 */
export type ObservationUnitResult =
  | { readonly kind: 'detail'; readonly unitId: string; readonly detail: ObservationUnitDetail }
  | {
      readonly kind: 'redirect'
      readonly unitId: string
      readonly redirect: ObservationUnitRedirect
    }

type Query = Record<string, string | number | undefined>

export interface ObservationRequest {
  readonly path: string
  readonly query: Query
}

const BASE = '/api/observability'

const scopeQuery = (position: ObservationPosition): Query => ({
  type: position.type ?? undefined,
  capability: position.capability ?? undefined,
})

const onlyQuery = (only: ObservationOnly | null): Query =>
  only === null ? {} : { onlyKind: only.kind, only: only.key }

const windowQuery = (value: ObservationWindow): Query => ({
  from: value.from,
  to: value.to,
  tzOffset: value.tzOffset,
})

/**
 * RFC-633 §8.4: the `breakdowns` parameter. An empty list — nothing besides stage and cause — is
 * sent as a lone comma: the API client drops empty values, and an absent parameter means every
 * dimension. The server's schema splits on commas and drops the empty items.
 */
export function observationBreakdownsParam(
  breakdowns: readonly ObservationDimension[] | undefined,
): string | undefined {
  if (breakdowns === undefined) return undefined
  return breakdowns.length === 0 ? ',' : [...breakdowns].sort().join(',')
}

/** A page number as a parameter: the first page is the default and is not sent. */
const pageParam = (page: number | undefined) => (page === undefined || page <= 1 ? undefined : page)

const unitPath = (args: ObservationUnitArgs) =>
  `${BASE}/units/${args.type}/${encodeURIComponent(args.unitId)}`

/** The path and query string of each endpoint (design §7); the unit itself is a path segment. */
export const observationRequests = {
  scopes: (args: ObservationScopesArgs): ObservationRequest => ({
    path: `${BASE}/scopes`,
    query: { ...scopeQuery(args.position), ...windowQuery(args.window) },
  }),
  summary: (args: ObservationSummaryArgs): ObservationRequest => ({
    path: `${BASE}/summary`,
    query: {
      ...scopeQuery(args.position),
      ...onlyQuery(args.only),
      ...windowQuery(args.window),
      compare: args.compare,
      split: args.compare === 'version' ? (args.split ?? undefined) : undefined,
      breakdowns: observationBreakdownsParam(args.breakdowns),
      resolvedPage: pageParam(args.resolvedPage),
    },
  }),
  units: (args: ObservationUnitsArgs): ObservationRequest => ({
    path: `${BASE}/units`,
    query: {
      ...scopeQuery(args.position),
      ...onlyQuery(args.only),
      ...windowQuery(args.window),
      status: args.status,
      q: args.q ?? undefined,
      sort: args.sort,
      direction: args.direction,
      page: args.page,
    },
  }),
  calls: (args: ObservationCallsArgs): ObservationRequest => ({
    path: `${BASE}/calls`,
    query: {
      ...scopeQuery(args.position),
      ...onlyQuery(args.only),
      ...windowQuery(args.window),
      page: args.page,
    },
  }),
  unit: (args: ObservationUnitArgs): ObservationRequest => ({
    path: unitPath(args),
    query: onlyQuery(args.only),
  }),
  unitCalls: (args: ObservationUnitCallsArgs): ObservationRequest => ({
    path: `${unitPath(args)}/calls`,
    query: { ...onlyQuery(args.only), page: args.page },
  }),
  live: (args: ObservationLiveArgs): ObservationRequest => ({
    path: `${BASE}/live`,
    query: {
      ...scopeQuery(args.position),
      ...onlyQuery(args.only),
      waitingPage: pageParam(args.waitingPage),
      alertsPage: pageParam(args.alertsPage),
    },
  }),
  actual: (args: ObservationActualArgs): ObservationRequest => ({
    path: `${BASE}/actual`,
    query: { ...scopeQuery(args.position), ...onlyQuery(args.only), ...windowQuery(args.window) },
  }),
}

/**
 * RFC-633 §9: the body of `POST /api/observability/jobs` — the summary request of a custom period
 * without the parts a job does not take (it computes every breakdown and the first page of
 * everything at once).
 */
export function observationJobBody(
  args: ObservationSummaryArgs,
  options?: { readonly force?: boolean },
): Record<string, unknown> {
  return {
    ...scopeQuery(args.position),
    ...onlyQuery(args.only),
    ...windowQuery(args.window),
    compare: args.compare,
    ...(args.compare === 'version' && args.split !== null ? { split: args.split } : {}),
    ...(options?.force === true ? { force: true } : {}),
  }
}

/** Every job is read and cancelled by its id. */
const jobPath = (id: string) => `${BASE}/jobs/${encodeURIComponent(id)}`

/** The case a 409 from the unit endpoint points at; null for any other error. */
export function observationUnitRedirectOf(error: unknown): ObservationUnitRedirect | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const details = error.details
  if (typeof details !== 'object' || details === null) return null
  const { type, unitId } = details as { type?: unknown; unitId?: unknown }
  if (type !== undefined && type !== 'digital-employee') return null
  return typeof unitId === 'string' && unitId !== '' ? { type: 'digital-employee', unitId } : null
}

const get = <T>(request: ObservationRequest, signal?: AbortSignal) =>
  api.get<T>(request.path, request.query, signal)

/** The arguments as they go out: a fixed period becomes the period up to this moment. */
function sent<T extends { readonly window: ObservationWindow }>(args: T): T {
  if (args.window.preset === undefined) return args
  return {
    ...args,
    window: { ...args.window, ...observationRequestWindow(args.window, Date.now()) },
  }
}

export const observationStatsApi = {
  scopes: (args: ObservationScopesArgs, signal?: AbortSignal) =>
    get<ObservationScopes>(observationRequests.scopes(sent(args)), signal),
  summary: async (
    args: ObservationSummaryArgs,
    signal?: AbortSignal,
  ): Promise<ObservationSummaryResult> =>
    observationSummaryResultOf(
      await get<ObservationSummary | ObservationSummaryDeferred>(
        observationRequests.summary(sent(args)),
        signal,
      ),
    ),
  units: (args: ObservationUnitsArgs, signal?: AbortSignal) =>
    get<ObservationUnitPage>(observationRequests.units(sent(args)), signal),
  calls: (args: ObservationCallsArgs, signal?: AbortSignal) =>
    get<ObservationCallPage>(observationRequests.calls(sent(args)), signal),
  unit: async (args: ObservationUnitArgs, signal?: AbortSignal): Promise<ObservationUnitResult> => {
    try {
      const detail = await get<ObservationUnitDetail>(observationRequests.unit(args), signal)
      return { kind: 'detail', unitId: args.unitId, detail }
    } catch (error) {
      const redirect = observationUnitRedirectOf(error)
      if (redirect === null) throw error
      return { kind: 'redirect', unitId: args.unitId, redirect }
    }
  },
  unitCalls: (args: ObservationUnitCallsArgs, signal?: AbortSignal) =>
    get<ObservationCallPage>(observationRequests.unitCalls(args), signal),
  live: (args: ObservationLiveArgs, signal?: AbortSignal) =>
    get<ObservationLive>(observationRequests.live(args), signal),
  actual: (args: ObservationActualArgs, signal?: AbortSignal) =>
    get<ObservationActual>(observationRequests.actual(sent(args)), signal),
  /**
   * RFC-633 §9: start the statistic job of a custom period. The server hands back the job the
   * same scope, window and viewer already have when there is one, so leaving the page and coming
   * back finds the same progress or result by asking again.
   */
  startJob: (
    args: ObservationSummaryArgs,
    signal?: AbortSignal,
    options?: { readonly force?: boolean },
  ) => api.post<ObservationJob>(`${BASE}/jobs`, observationJobBody(args, options), signal),
  job: (id: string, signal?: AbortSignal) =>
    api.get<ObservationJob>(jobPath(id), undefined, signal),
  /** Drops the caller's interest; the job stops only when nobody else watches it. */
  cancelJob: (id: string) => api.delete<ObservationJob>(jobPath(id)),
  /** Text theme analysis of one capability (RFC-616; the routes keep their paths). */
  insight: (
    kind: ProcessSubjectKind,
    capabilityId: string | null,
    value: { readonly from: number; readonly to: number },
    signal?: AbortSignal,
  ) =>
    api.get<ProcessInsightView>(
      `${BASE}/process/subjects/${kind}/${encodeURIComponent(capabilityId ?? PROCESS_NO_SUBJECT)}/insight`,
      { from: value.from, to: value.to },
      signal,
    ),
  requestInsight: (
    kind: ProcessSubjectKind,
    capabilityId: string | null,
    value: { readonly from: number; readonly to: number },
  ) =>
    api.post<ProcessInsightAccepted>(
      `${BASE}/process/subjects/${kind}/${encodeURIComponent(capabilityId ?? PROCESS_NO_SUBJECT)}/insight`,
      { from: value.from, to: value.to },
    ),
}

const scopeKey = (position: ObservationPosition, only: ObservationOnly | null) =>
  [position.type, position.capability, only?.kind ?? null, only?.key ?? null] as const

/** The part of a key that marks a fixed period, in place of its start (`observationKeyPreset`). */
const PRESET_MARK = 'preset:'

/**
 * The window part of a key: a custom period by its two ends and the offset; a fixed period by the
 * preset alone, as every request of it asks for the period up to its own moment (RFC-633).
 */
const windowKey = (value: ObservationWindow) =>
  value.preset === undefined
    ? ([value.from, value.to, value.tzOffset] as const)
    : ([`${PRESET_MARK}${value.preset}`, null, null] as const)

/** Where the window part starts in the key of each windowed endpoint. */
const WINDOW_AT: Readonly<Record<string, number>> = {
  scopes: OBSERVATION_STATS_QUERY.length + 3,
  summary: OBSERVATION_STATS_QUERY.length + 5,
  units: OBSERVATION_STATS_QUERY.length + 5,
  calls: OBSERVATION_STATS_QUERY.length + 5,
  actual: OBSERVATION_STATS_QUERY.length + 5,
  jobStart: OBSERVATION_STATS_QUERY.length + 5,
}

/** The fixed period a statistics key is of; null for a custom period or a windowless key. */
export function observationKeyPreset(queryKey: readonly unknown[]): string | null {
  const at = WINDOW_AT[String(queryKey[OBSERVATION_STATS_QUERY.length])]
  if (at === undefined) return null
  const part = queryKey[at]
  return typeof part === 'string' && part.startsWith(PRESET_MARK)
    ? part.slice(PRESET_MARK.length)
    : null
}

/**
 * Where the window of a statistics key starts at `now`: a custom period's own start, a fixed
 * period's `now` minus its length; null for a windowless key.
 */
export function observationKeyWindowStart(
  queryKey: readonly unknown[],
  now: number,
): number | null {
  const at = WINDOW_AT[String(queryKey[OBSERVATION_STATS_QUERY.length])]
  if (at === undefined) return null
  const preset = observationKeyPreset(queryKey)
  if (preset !== null)
    return Object.hasOwn(OBSERVATION_RANGE_MS, preset)
      ? now - OBSERVATION_RANGE_MS[preset as ObservationRangePreset]
      : null
  const from = queryKey[at]
  return typeof from === 'number' ? from : null
}

/** Query keys of the statistics; a key holds exactly what its request sends. */
export const observationStatsKeys = {
  all: OBSERVATION_STATS_QUERY,
  scopes: (args: ObservationScopesArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'scopes',
      args.position.type,
      args.position.capability,
      ...windowKey(args.window),
    ] as const,
  summary: (args: ObservationSummaryArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'summary',
      ...scopeKey(args.position, args.only),
      ...windowKey(args.window),
      args.compare,
      args.compare === 'version' ? args.split : null,
      observationBreakdownsParam(args.breakdowns) ?? null,
      pageParam(args.resolvedPage) ?? 1,
    ] as const,
  units: (args: ObservationUnitsArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'units',
      ...scopeKey(args.position, args.only),
      ...windowKey(args.window),
      args.status,
      args.q,
      args.sort,
      args.direction,
      args.page,
    ] as const,
  calls: (args: ObservationCallsArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'calls',
      ...scopeKey(args.position, args.only),
      ...windowKey(args.window),
      args.page,
    ] as const,
  /** The unit queries carry no window: one unit is read over its whole course. */
  unit: (args: ObservationUnitArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'unit',
      args.type,
      args.unitId,
      args.only?.kind ?? null,
      args.only?.key ?? null,
    ] as const,
  unitCalls: (args: ObservationUnitCallsArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'unitCalls',
      args.type,
      args.unitId,
      args.only?.kind ?? null,
      args.only?.key ?? null,
      args.page,
    ] as const,
  /** "Right now" carries no window either; its two lists are read by page. */
  live: (args: ObservationLiveArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'live',
      ...scopeKey(args.position, args.only),
      pageParam(args.waitingPage) ?? 1,
      pageParam(args.alertsPage) ?? 1,
    ] as const,
  actual: (args: ObservationActualArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'actual',
      ...scopeKey(args.position, args.only),
      ...windowKey(args.window),
    ] as const,
  /**
   * RFC-633 §9: the start of a custom period's statistic job — what was asked for, so asking for
   * the same again (leaving and coming back) is the same key, and the job the server handed back.
   */
  jobStart: (args: ObservationSummaryArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'jobStart',
      ...scopeKey(args.position, args.only),
      ...windowKey(args.window),
      args.compare,
      args.compare === 'version' ? args.split : null,
    ] as const,
  /**
   * One job, followed by its id. The position comes first, like every other statistics key, so a
   * change frame of the scope reaches it (a finished job then reads whether it is out of date).
   */
  job: (position: Pick<ObservationPosition, 'type' | 'capability'>, id: string) =>
    [...OBSERVATION_STATS_QUERY, 'job', position.type, position.capability, id] as const,
}
