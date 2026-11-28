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
import {
  PROCESS_NO_SUBJECT,
  type ObservationActual,
  type ObservationCallPage,
  type ObservationLive,
  type ObservationOnly,
  type ObservationPosition,
  type ObservationPrice,
  type ObservationPriceHistory,
  type ObservationPricingDirectory,
  type ObservationScopes,
  type ObservationSummary,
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

export type ObservationLiveArgs = ObservationScopeArgs

export interface ObservationActualArgs extends ObservationScopeArgs {
  readonly window: ObservationWindow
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
    query: { ...scopeQuery(args.position), ...onlyQuery(args.only) },
  }),
  actual: (args: ObservationActualArgs): ObservationRequest => ({
    path: `${BASE}/actual`,
    query: { ...scopeQuery(args.position), ...onlyQuery(args.only), ...windowQuery(args.window) },
  }),
}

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

export const observationStatsApi = {
  scopes: (args: ObservationScopesArgs, signal?: AbortSignal) =>
    get<ObservationScopes>(observationRequests.scopes(args), signal),
  summary: (args: ObservationSummaryArgs, signal?: AbortSignal) =>
    get<ObservationSummary>(observationRequests.summary(args), signal),
  units: (args: ObservationUnitsArgs, signal?: AbortSignal) =>
    get<ObservationUnitPage>(observationRequests.units(args), signal),
  calls: (args: ObservationCallsArgs, signal?: AbortSignal) =>
    get<ObservationCallPage>(observationRequests.calls(args), signal),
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
    get<ObservationActual>(observationRequests.actual(args), signal),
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

const windowKey = (value: ObservationWindow) => [value.from, value.to, value.tzOffset] as const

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
  /** "Right now" carries no window either. */
  live: (args: ObservationLiveArgs) =>
    [...OBSERVATION_STATS_QUERY, 'live', ...scopeKey(args.position, args.only)] as const,
  actual: (args: ObservationActualArgs) =>
    [
      ...OBSERVATION_STATS_QUERY,
      'actual',
      ...scopeKey(args.position, args.only),
      ...windowKey(args.window),
    ] as const,
}
