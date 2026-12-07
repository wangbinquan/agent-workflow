// RFC-630 §7 / §9.4 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the data
// layer of the observation page (observationClient.ts, observationQueries.ts).
//
// Locks: the query string each of the eight endpoints sends; a 409 from the unit endpoint
// arrives as a typed redirect to the case; the statistics keys never share a prefix with the
// pricing keys, so refreshing statistics never re-reads prices; one address maps to the requests
// its endpoints can answer, and the summary request does not depend on the aspect, the
// breakdown dimension or the gate kind; a response is shown only for the scope it echoes; and the
// refetch rules, checked with fake timers: "right now" every 30 seconds only while enabled and
// visible, one unit and its calls only while the unit has not ended, the window end moving only
// when the range changes or on refresh, and changing aspect asking for no new summary.
//
// Implementation-gate fixes (RFC-630 package B): "刷新" asks again for every statistic but the
// text-theme analysis, also when a custom range that already ended keeps its window (B1); a
// response is shown only for the window it was computed for, so a new time range never shows the
// old range's numbers while it loads (B8); a 4xx is an answer and is not asked for again (B11.3);
// the platform type has no actual spend, while every kind of system work has (B7).
//
// RFC-633 (design/RFC-633-observability-complete-live-statistics): the summary asks for the one
// breakdown the page shows besides stage and cause, so picking another dimension asks once for it;
// a fixed period is keyed by its preset and asks for the period up to the moment of each request
// (see rfc633-observation-queries.test.ts for the rest of RFC-633's data layer).
import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  ObservationOnly,
  ObservationPosition,
  ObservationScopeEcho,
} from '@agent-workflow/shared'
import { ApiError } from '../src/api/client'
import {
  OBSERVATION_STATS_QUERY,
  PRICING_QUERY,
  observationRequests,
  observationStatsApi,
  observationStatsKeys,
  observationStatsWindow,
  observationTzOffset,
  observationUnitRedirectOf,
  type ObservationSummaryArgs,
} from '../src/components/observability/observationClient'
import {
  observationInsightKey,
  useObservationInsight,
} from '../src/components/observability/observationInsight'
import {
  OBSERVATION_POLL_MS,
  observationArgs,
  observationEchoMatches,
  observationLiveEnabled,
  observationRangeKey,
  observationRefreshes,
  observationRetry,
  observationSameRange,
  observationUnitEnded,
  observationWaitedOn,
  observationWindowMatches,
  useObservationAnchor,
  useObservationCalls,
  useObservationFetching,
  useObservationLive,
  useObservationScopes,
  useObservationSummary,
  useObservationUnit,
  useObservationUnitCalls,
} from '../src/components/observability/observationQueries'
import {
  validateObservationSearch as validate,
  withAspect,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'
import { setBaseUrl } from '../src/stores/auth'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WINDOW = { from: 1_000, to: 2_000, tzOffset: 480 }
const ALL: ObservationPosition = { type: null, capability: null, unit: null }
const WF: ObservationPosition = { type: 'workflow', capability: 'wf-1', unit: null }
const AGENT: ObservationOnly = { kind: 'agent', key: '~my agent' }

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** The scope a real server would echo for this request. */
function echoOf(url: URL): ObservationScopeEcho {
  const params = url.searchParams
  const unit = /\/units\/([^/]+)\/([^/]+)/.exec(url.pathname)
  const type = (unit?.[1] ?? params.get('type')) as ObservationScopeEcho['type']
  const capability = params.get('capability')
  const onlyKind = params.get('onlyKind') as ObservationOnly['kind'] | null
  return {
    type,
    capability:
      capability === null || type === null
        ? null
        : { type, id: capability, name: null, deleted: false },
    unit:
      unit === null
        ? null
        : {
            type: unit[1] as 'workflow',
            id: decodeURIComponent(unit[2]!),
            name: 'unit',
            taskId: null,
          },
    only: onlyKind === null ? null : { kind: onlyKind, key: params.get('only') ?? '', label: null },
  }
}

/** A response a real server would send: the scope echo, and the window when one was asked for. */
function bodyOf(url: URL, unitStatus = 'active') {
  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')
  const envelope = {
    asOf: 0,
    scope: echoOf(url),
    viewerScope: 'all',
    identities: [],
    ...(from === null || to === null ? {} : { from: Number(from), to: Number(to) }),
  }
  return /\/units\/[^/]+\/[^/]+$/.test(url.pathname)
    ? { ...envelope, unit: { status: unitStatus } }
    : envelope
}

let requests: URL[]
let reply: (url: URL) => Response | Promise<Response>
let client: QueryClient

const last = () => requests.at(-1)!
const params = (url: URL) => Object.fromEntries(url.searchParams)
const hits = (pathname: string) => requests.filter((url) => url.pathname === pathname).length
const flush = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client }, children)
}

beforeEach(() => {
  setBaseUrl('http://observation.test')
  requests = []
  reply = (url) => response(bodyOf(url))
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input.toString())
    requests.push(url)
    return reply(url)
  })
})

afterEach(() => {
  cleanup()
  client.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
  focusManager.setFocused(undefined)
})

describe('RFC-630 client: the query string of each endpoint', () => {
  test('scopes: position and window, no "only"', async () => {
    await observationStatsApi.scopes({
      position: { type: 'digital-employee', capability: 'de-1', unit: null },
      window: WINDOW,
    })
    expect(last().pathname).toBe('/api/observability/scopes')
    expect(params(last())).toEqual({
      type: 'digital-employee',
      capability: 'de-1',
      from: '1000',
      to: '2000',
      tzOffset: '480',
    })
  })

  test('summary: scope, only, window and comparison; the revision only for a version split', async () => {
    await observationStatsApi.summary({
      position: WF,
      only: AGENT,
      window: WINDOW,
      compare: 'version',
      split: 3,
    })
    expect(last().pathname).toBe('/api/observability/summary')
    expect(params(last())).toEqual({
      type: 'workflow',
      capability: 'wf-1',
      onlyKind: 'agent',
      only: '~my agent',
      from: '1000',
      to: '2000',
      tzOffset: '480',
      compare: 'version',
      split: '3',
    })
    await observationStatsApi.summary({
      position: ALL,
      only: null,
      window: WINDOW,
      compare: 'period',
      split: 3,
    })
    expect(params(last())).toEqual({ from: '1000', to: '2000', tzOffset: '480', compare: 'period' })
  })

  test('units: the table controls', async () => {
    await observationStatsApi.units({
      position: WF,
      only: null,
      window: WINDOW,
      status: 'waiting',
      q: null,
      sort: 'cost',
      direction: 'desc',
      page: 2,
    })
    expect(last().pathname).toBe('/api/observability/units')
    expect(params(last())).toEqual({
      type: 'workflow',
      capability: 'wf-1',
      from: '1000',
      to: '2000',
      tzOffset: '480',
      status: 'waiting',
      sort: 'cost',
      direction: 'desc',
      page: '2',
    })
    await observationStatsApi.units({
      position: ALL,
      only: null,
      window: WINDOW,
      status: 'all',
      q: 'deploy',
      sort: 'start',
      direction: 'asc',
      page: 1,
    })
    expect(params(last())).toMatchObject({ q: 'deploy', status: 'all', direction: 'asc' })
  })

  test('calls: a part of each run or platform calls, by page', async () => {
    await observationStatsApi.calls({
      position: { type: 'platform', capability: 'runtime-probe', unit: null },
      only: { kind: 'model', key: 'opencode/sonnet' },
      window: WINDOW,
      page: 3,
    })
    expect(last().pathname).toBe('/api/observability/calls')
    expect(params(last())).toEqual({
      type: 'platform',
      capability: 'runtime-probe',
      onlyKind: 'model',
      only: 'opencode/sonnet',
      from: '1000',
      to: '2000',
      tzOffset: '480',
      page: '3',
    })
  })

  test('one unit and its calls: the unit is a path segment, without a window', async () => {
    await observationStatsApi.unit({
      type: 'agent',
      unitId: 't 1/x',
      only: { kind: 'stage', key: 'n-1' },
    })
    expect(last().pathname).toBe('/api/observability/units/agent/t%201%2Fx')
    expect(params(last())).toEqual({ onlyKind: 'stage', only: 'n-1' })
    await observationStatsApi.unitCalls({ type: 'workflow', unitId: 't-1', only: null, page: 2 })
    expect(last().pathname).toBe('/api/observability/units/workflow/t-1/calls')
    expect(params(last())).toEqual({ page: '2' })
  })

  test('live: scope and only, never a window; actual: scope, only and window', async () => {
    await observationStatsApi.live({ position: WF, only: { kind: 'origin', key: 'manual' } })
    expect(last().pathname).toBe('/api/observability/live')
    expect(params(last())).toEqual({
      type: 'workflow',
      capability: 'wf-1',
      onlyKind: 'origin',
      only: 'manual',
    })
    await observationStatsApi.actual({ position: ALL, only: null, window: WINDOW })
    expect(last().pathname).toBe('/api/observability/actual')
    expect(params(last())).toEqual({ from: '1000', to: '2000', tzOffset: '480' })
  })

  test('the request builders are what the client sends', () => {
    const args: ObservationSummaryArgs = {
      position: WF,
      only: null,
      window: WINDOW,
      compare: 'off',
      split: null,
    }
    expect(observationRequests.summary(args)).toEqual({
      path: '/api/observability/summary',
      query: {
        type: 'workflow',
        capability: 'wf-1',
        from: 1_000,
        to: 2_000,
        tzOffset: 480,
        compare: 'off',
        split: undefined,
      },
    })
  })

  test('the window carries the browser offset at its end', () => {
    const at = Date.UTC(2026, 10, 27)
    expect(observationTzOffset(at)).toBe(-new Date(at).getTimezoneOffset())
    expect(observationStatsWindow({ from: at - DAY, to: at })).toEqual({
      from: at - DAY,
      to: at,
      tzOffset: -new Date(at).getTimezoneOffset(),
    })
  })
})

describe('RFC-630 client: an internal host task redirects to its case', () => {
  test('a 409 with the case is a typed redirect, not an error', async () => {
    reply = () =>
      response(
        {
          ok: false,
          code: 'observation-unit-redirect',
          message: 'internal host task',
          details: { type: 'digital-employee', unitId: 'case-1' },
        },
        409,
      )
    await expect(
      observationStatsApi.unit({ type: 'workflow', unitId: 't-1', only: null }),
    ).resolves.toEqual({
      kind: 'redirect',
      unitId: 't-1',
      redirect: { type: 'digital-employee', unitId: 'case-1' },
    })
  })

  test('other failures stay errors', async () => {
    reply = () => response({ ok: false, code: 'conflict', message: 'x' }, 409)
    await expect(
      observationStatsApi.unit({ type: 'workflow', unitId: 't-1', only: null }),
    ).rejects.toBeInstanceOf(ApiError)
    reply = () => response({ ok: false, code: 'not-found', message: 'x' }, 404)
    await expect(
      observationStatsApi.unit({ type: 'workflow', unitId: 't-1', only: null }),
    ).rejects.toMatchObject({ status: 404 })
    reply = () =>
      response({ asOf: 0, scope: echoOf(new URL('http://x/api/observability/units/workflow/t-1')) })
    await expect(
      observationStatsApi.unit({ type: 'workflow', unitId: 't-1', only: null }),
    ).resolves.toMatchObject({ kind: 'detail', unitId: 't-1' })
  })

  test('only a 409 that names a case is a redirect', () => {
    expect(observationUnitRedirectOf(new ApiError(409, 'x', 'y', { unitId: 'case-2' }))).toEqual({
      type: 'digital-employee',
      unitId: 'case-2',
    })
    expect(
      observationUnitRedirectOf(new ApiError(409, 'x', 'y', { type: 'workflow', unitId: 'c' })),
    ).toBeNull()
    expect(observationUnitRedirectOf(new ApiError(409, 'x', 'y', { unitId: '' }))).toBeNull()
    expect(observationUnitRedirectOf(new ApiError(404, 'x', 'y', { unitId: 'c' }))).toBeNull()
    expect(observationUnitRedirectOf(new Error('x'))).toBeNull()
  })
})

describe('RFC-630 client: query keys', () => {
  const summary: ObservationSummaryArgs = {
    position: WF,
    only: AGENT,
    window: WINDOW,
    compare: 'off',
    split: null,
  }
  const keys = () => [
    observationStatsKeys.scopes({ position: WF, window: WINDOW }),
    observationStatsKeys.summary(summary),
    observationStatsKeys.units({
      ...summary,
      status: 'all',
      q: null,
      sort: 'start',
      direction: 'desc',
      page: 1,
    }),
    observationStatsKeys.calls({ ...summary, page: 1 }),
    observationStatsKeys.unit({ type: 'workflow', unitId: 't', only: null }),
    observationStatsKeys.unitCalls({ type: 'workflow', unitId: 't', only: null, page: 1 }),
    observationStatsKeys.live({ position: WF, only: null }),
    observationStatsKeys.actual({ position: WF, only: null, window: WINDOW }),
  ]

  test('statistics keys never share a prefix with the pricing keys', async () => {
    for (const key of keys()) {
      expect(key.slice(0, OBSERVATION_STATS_QUERY.length)).toEqual([...OBSERVATION_STATS_QUERY])
      expect(key.slice(0, PRICING_QUERY.length)).not.toEqual([...PRICING_QUERY])
    }
    expect(PRICING_QUERY.slice(0, OBSERVATION_STATS_QUERY.length)).not.toEqual([
      ...OBSERVATION_STATS_QUERY,
    ])
    // By TanStack Query's own matching: invalidating the statistics leaves prices alone.
    client.setQueryData([...PRICING_QUERY, 'directory'], { runtimes: [] })
    client.setQueryData(observationStatsKeys.summary(summary), { asOf: 0 })
    await client.invalidateQueries({ queryKey: OBSERVATION_STATS_QUERY })
    expect(client.getQueryState([...PRICING_QUERY, 'directory'])?.isInvalidated).toBe(false)
    expect(client.getQueryState(observationStatsKeys.summary(summary))?.isInvalidated).toBe(true)
  })

  test('a key holds what its request sends', () => {
    expect(observationStatsKeys.summary({ ...summary, only: null })).not.toEqual(
      observationStatsKeys.summary(summary),
    )
    expect(observationStatsKeys.summary({ ...summary, split: 4 })).toEqual(
      observationStatsKeys.summary(summary),
    )
    expect(observationStatsKeys.summary({ ...summary, compare: 'version', split: 4 })).not.toEqual(
      observationStatsKeys.summary({ ...summary, compare: 'version', split: 5 }),
    )
    expect(
      observationStatsKeys.summary({ ...summary, window: { ...WINDOW, to: 3_000 } }),
    ).not.toEqual(observationStatsKeys.summary(summary))
  })
})

describe('RFC-630 queries: from the address to the requests', () => {
  const anchor = Date.UTC(2026, 10, 27, 8, 0)

  test('everything: summary, the unit table, right now and actual spend; no unit or calls', () => {
    const args = observationArgs(
      validate({
        aspect: 'records',
        range: '7d',
        status: 'failed',
        sort: 'cost:asc',
        page: 2,
        q: 'x',
      }),
      anchor,
    )
    // The window, and with it the range the address states (kept out of keys and requests) and,
    // RFC-633, the fixed period it is (in the keys instead of the two ends).
    const window = {
      ...observationStatsWindow({ from: anchor - 7 * DAY, to: anchor }),
      range: '7d',
      preset: '7d',
    }
    expect(args.window).toEqual(window)
    expect(args.future).toBe(false)
    // The records show no breakdown: the summary asks for what the overview shows (by type), so
    // switching aspect keeps the one summary.
    expect(args.summary).toEqual({
      position: ALL,
      only: null,
      window,
      compare: 'off',
      split: null,
      breakdowns: ['type'],
    })
    expect(args.units).toEqual({
      position: ALL,
      only: null,
      window,
      status: 'failed',
      q: 'x',
      sort: 'cost',
      direction: 'asc',
      page: 2,
    })
    expect(args.live).toEqual({ position: ALL, only: null })
    expect(args.actual).toEqual({ position: ALL, only: null, window })
    expect([args.calls, args.unit, args.unitCalls]).toEqual([null, null, null])
  })

  test('one unit: only the unit endpoints, over its whole course', () => {
    const args = observationArgs(
      validate({
        type: 'workflow',
        cap: 'wf',
        unit: 't-1',
        only: 'stage:n',
        aspect: 'records',
        page: 3,
      }),
      anchor,
    )
    expect(args.unit).toEqual({
      type: 'workflow',
      unitId: 't-1',
      only: { kind: 'stage', key: 'n' },
    })
    expect(args.unitCalls).toEqual({
      type: 'workflow',
      unitId: 't-1',
      only: { kind: 'stage', key: 'n' },
      page: 3,
    })
    expect([args.summary, args.units, args.calls, args.live, args.actual]).toEqual([
      null,
      null,
      null,
      null,
      null,
    ])
  })

  test('a part of each run and platform calls: call tables, no unit table, no right now', () => {
    const agent = observationArgs(validate({ only: 'agent:a', aspect: 'records' }), anchor)
    expect(agent.units).toBeNull()
    expect(agent.calls).toMatchObject({ only: { kind: 'agent', key: 'a' }, page: 1 })
    expect(agent.live).toBeNull()
    expect(agent.actual).not.toBeNull()
    const platform = observationArgs(validate({ type: 'platform' }), anchor)
    expect(platform.units).toBeNull()
    expect(platform.calls).not.toBeNull()
    expect(platform.live).toBeNull()
    // Platform calls are counted by call time already: no actual spend, for the type or one kind.
    expect(platform.actual).toBeNull()
    expect(
      observationArgs(validate({ type: 'platform', cap: 'runtime-probe' }), anchor).actual,
    ).toBeNull()
    // A stage or a cause is counted by start time only: no actual spend.
    expect(
      observationArgs(validate({ type: 'workflow', cap: 'wf', only: 'stage:n' }), anchor).actual,
    ).toBeNull()
    expect(observationArgs(validate({ only: 'cause:first' }), anchor).actual).toBeNull()
    // Every kind of system work has it, those that run as a session of their own included.
    for (const kind of ['commit-push', 'merge-resolve', 'memory-distill'])
      expect(
        observationArgs(validate({ only: `system:${kind}` }), anchor).actual,
        kind,
      ).toMatchObject({ only: { kind: 'system', key: kind } })
    // A filter on the runs keeps every whole-run request.
    const origin = observationArgs(validate({ only: 'origin:api' }), anchor)
    expect([origin.units, origin.live, origin.actual].every((value) => value !== null)).toBe(true)
  })

  // RFC-633 §8.4: the summary depends on the aspect only through the breakdown the "按…看" card
  // shows — stage and cause always come, any other dimension is asked for when it is shown.
  test('the summary request ignores the aspect, the gate kind and the records; another dimension is asked for', () => {
    const key = (raw: Record<string, unknown>) =>
      observationStatsKeys.summary(observationArgs(validate(raw), anchor).summary!)
    const base = key({ type: 'workflow', cap: 'wf' })
    for (const raw of [
      { aspect: 'cost' },
      { aspect: 'human', gate: 'review', by: 'gate' },
      { aspect: 'records', status: 'failed', sort: 'cost', page: 3, q: 'x' },
      { aspect: 'time', by: 'stage' },
      { aspect: 'cost', by: 'cause' },
      { aspect: 'cost', by: 'unit' },
    ])
      expect(key({ type: 'workflow', cap: 'wf', ...raw }), JSON.stringify(raw)).toEqual(base)
    expect(key({ type: 'workflow', cap: 'wf', aspect: 'cost', by: 'model' })).not.toEqual(base)
    expect(key({ type: 'workflow', cap: 'wf', range: '7d' })).not.toEqual(base)
    expect(key({ type: 'workflow', cap: 'wf', only: 'agent:a' })).not.toEqual(base)
    expect(key({ type: 'workflow', cap: 'wf', compare: 'period' })).not.toEqual(base)
  })

  test('a custom range wholly in the future is flagged', () => {
    const args = observationArgs(
      validate({ range: 'custom', from: anchor + DAY, to: anchor + 2 * DAY }),
      anchor,
    )
    expect(args.future).toBe(true)
    expect(args.window.to - args.window.from).toBe(30 * DAY)
  })

  test('right now belongs to the overview, human and stability aspects of whole runs', () => {
    for (const aspect of ['overview', 'human', 'stability'])
      expect(observationLiveEnabled(validate({ aspect }))).toBe(true)
    for (const aspect of ['cost', 'time', 'quality', 'records'])
      expect(observationLiveEnabled(validate({ aspect }))).toBe(false)
    expect(observationLiveEnabled(validate({ only: 'agent:a' }))).toBe(false)
    expect(observationLiveEnabled(validate({ only: 'origin:api' }))).toBe(true)
    expect(observationLiveEnabled(validate({ type: 'workflow', unit: 't' }))).toBe(false)
    expect(observationLiveEnabled(validate({ type: 'platform' }))).toBe(false)
  })

  test('the range key changes with the preset or the custom ends only', () => {
    expect(observationRangeKey({ range: '7d' })).toBe('7d')
    expect(observationRangeKey({ range: 'custom', from: 1, to: 2 })).toBe('custom:1:2')
    expect(observationRangeKey({ range: 'custom', from: 1, to: 3 })).not.toBe('custom:1:2')
  })
})

describe('RFC-630 queries: answers are shown only for the scope they echo', () => {
  const echo = (over: Partial<ObservationScopeEcho>): ObservationScopeEcho => ({
    type: null,
    capability: null,
    unit: null,
    only: null,
    ...over,
  })
  const wf1 = { type: 'workflow' as const, id: 'wf-1', name: 'A', deleted: false }

  test('type, capability, unit and only must all be the ones asked for', () => {
    expect(observationEchoMatches(echo({}), { position: ALL, only: null })).toBe(true)
    expect(observationEchoMatches(echo({}), { position: WF, only: null })).toBe(false)
    expect(
      observationEchoMatches(echo({ type: 'workflow', capability: wf1 }), {
        position: WF,
        only: null,
      }),
    ).toBe(true)
    expect(
      observationEchoMatches(echo({ type: 'workflow', capability: { ...wf1, id: 'wf-2' } }), {
        position: WF,
        only: null,
      }),
    ).toBe(false)
    expect(
      observationEchoMatches(
        echo({ type: 'workflow', capability: wf1, only: { ...AGENT, label: 'my agent' } }),
        { position: WF, only: AGENT },
      ),
    ).toBe(true)
    expect(
      observationEchoMatches(echo({ type: 'workflow', capability: wf1 }), {
        position: WF,
        only: AGENT,
      }),
    ).toBe(false)
    expect(
      observationEchoMatches(
        echo({
          type: 'workflow',
          capability: wf1,
          only: { kind: 'agent', key: 'other', label: null },
        }),
        { position: WF, only: AGENT },
      ),
    ).toBe(false)
    // A unit is asked for by id; its echo names the capability it belongs to.
    const unit = { type: 'workflow' as const, id: 't-1', name: 'T', taskId: 't-1' }
    expect(
      observationEchoMatches(echo({ type: 'workflow', capability: wf1, unit }), {
        position: { type: 'workflow', capability: null, unit: 't-1' },
        only: null,
      }),
    ).toBe(true)
    expect(
      observationEchoMatches(echo({ type: 'workflow', capability: wf1, unit }), {
        position: { type: 'workflow', capability: null, unit: 't-2' },
        only: null,
      }),
    ).toBe(false)
  })

  test('a unit has ended when it succeeded, failed or was canceled', () => {
    for (const status of ['succeeded', 'failed', 'canceled'])
      expect(observationUnitEnded({ status })).toBe(true)
    for (const status of ['active', 'interrupted'])
      expect(observationUnitEnded({ status })).toBe(false)
  })
})

describe('RFC-630 queries: refetch rules (fake timers)', () => {
  test('right now refetches every 30 seconds only while enabled and while the page is visible', async () => {
    vi.useFakeTimers()
    const args = { position: ALL, only: null }
    const live = () => hits('/api/observability/live')
    const hook = renderHook(({ enabled }) => useObservationLive(args, { enabled }), {
      wrapper,
      initialProps: { enabled: false },
    })
    await flush(OBSERVATION_POLL_MS * 2)
    expect(live()).toBe(0)
    expect(hook.result.current.data).toBeUndefined()
    hook.rerender({ enabled: true })
    await flush()
    expect(live()).toBe(1)
    expect(hook.result.current.data).toBeDefined()
    await flush(OBSERVATION_POLL_MS)
    expect(live()).toBe(2)
    // Hidden: the interval does not ask.
    focusManager.setFocused(false)
    await flush(OBSERVATION_POLL_MS * 3)
    expect(live()).toBe(2)
    // Disabled again (another aspect, or a part filter): nothing more, visible or not.
    hook.rerender({ enabled: false })
    focusManager.setFocused(undefined)
    await flush(OBSERVATION_POLL_MS * 3)
    expect(live()).toBe(2)
  })

  test('one unit refetches every 30 seconds until it has ended; interrupted is not an end', async () => {
    vi.useFakeTimers()
    let status = 'interrupted'
    reply = (url) => response(bodyOf(url, status))
    const unit = () => hits('/api/observability/units/workflow/t-1')
    const hook = renderHook(
      () => useObservationUnit({ type: 'workflow', unitId: 't-1', only: null }),
      { wrapper },
    )
    await flush()
    expect(unit()).toBe(1)
    expect(hook.result.current.data?.kind).toBe('detail')
    await flush(OBSERVATION_POLL_MS)
    expect(unit()).toBe(2)
    status = 'succeeded'
    await flush(OBSERVATION_POLL_MS)
    expect(unit()).toBe(3)
    await flush(OBSERVATION_POLL_MS * 3)
    expect(unit()).toBe(3)
  })

  // Implementation gate, round 4: "正在刷新…" counted every read, so it flashed on each 30-second
  // poll of an unfinished unit. It counts the reads the page waits on: a key's first read (another
  // page of the unit's calls) and a read asked for again (刷新); never a poll.
  test('"正在刷新…" waits on a new page and on a refresh, never on the 30-second poll', async () => {
    vi.useFakeTimers()
    let release: (() => void) | null = null
    reply = (url) =>
      url.pathname.endsWith('/calls') && url.searchParams.get('page') === '2'
        ? new Promise<Response>((resolve) => {
            release = () => resolve(response(bodyOf(url)))
          })
        : response(bodyOf(url, 'running'))
    const unitArgs = { type: 'workflow' as const, unitId: 't-1', only: null }
    const hook = renderHook(
      ({ page, refreshedAt }: { page: number; refreshedAt: number | null }) => {
        const unit = useObservationUnit(unitArgs)
        const calls = useObservationUnitCalls({ ...unitArgs, page }, { unfinished: true })
        return { unit, calls, fetching: useObservationFetching(refreshedAt) }
      },
      { wrapper, initialProps: { page: 1, refreshedAt: null as number | null } },
    )
    await flush()
    expect(hook.result.current.fetching).toBe(false)
    const polled = hits('/api/observability/units/workflow/t-1')

    // The poll: both are read again, and the sign never shows.
    const seen: boolean[] = []
    for (let step = 0; step < 6; step++) {
      await flush(OBSERVATION_POLL_MS / 6)
      seen.push(hook.result.current.fetching)
    }
    expect(hits('/api/observability/units/workflow/t-1')).toBeGreaterThan(polled)
    expect(seen.every((value) => !value)).toBe(true)

    // Another page of its calls: the first read of that key is waited on.
    hook.rerender({ page: 2, refreshedAt: null })
    await flush()
    expect(hook.result.current.fetching).toBe(true)
    release!()
    await flush()
    expect(hook.result.current.fetching).toBe(false)

    // RFC-633: an invalidation the page makes by itself (a change frame) is not waited on.
    let answer: (() => void) | null = null
    reply = (url) =>
      new Promise<Response>((resolve) => {
        const previous = answer
        answer = () => {
          previous?.()
          resolve(response(bodyOf(url, 'running')))
        }
      })
    act(() => void client.invalidateQueries({ queryKey: OBSERVATION_STATS_QUERY }))
    await flush()
    expect(hook.result.current.fetching).toBe(false)
    answer!()
    await flush()

    // A refresh asks for the unit again: waited on until it arrives (held back here).
    answer = null
    hook.rerender({ page: 2, refreshedAt: Date.now() + 1 })
    act(() => void client.invalidateQueries({ queryKey: OBSERVATION_STATS_QUERY }))
    await flush()
    expect(hook.result.current.fetching).toBe(true)
    answer!()
    await flush()
    expect(hook.result.current.fetching).toBe(false)
  })

  // RFC-633: a refetch the page makes by itself (a change frame invalidates the query) is not waited
  // on — only a key's first read, and what "刷新" asked for (`refreshedAt`) until it arrives.
  test('what the page waits on, as a rule', () => {
    const query = (endpoint: string, data: unknown, dataUpdatedAt = 1_000) => ({
      queryKey: [...OBSERVATION_STATS_QUERY, endpoint],
      state: { data, dataUpdatedAt },
    })
    expect(observationWaitedOn(query('summary', undefined))).toBe(true)
    expect(observationWaitedOn(query('unitCalls', undefined))).toBe(true)
    expect(observationWaitedOn(query('unit', { kind: 'detail' }))).toBe(false)
    // Asked for again by "刷新" after the reading on screen was taken: waited on until it arrives.
    expect(observationWaitedOn(query('unit', { kind: 'detail' }, 1_000), 2_000)).toBe(true)
    expect(observationWaitedOn(query('summary', { kind: 'summary' }, 3_000), 2_000)).toBe(false)
    expect(observationWaitedOn(query('live', undefined))).toBe(false)
    expect(observationWaitedOn(query('insight', undefined), 2_000)).toBe(false)
    // A statistic job shows its own progress.
    expect(observationWaitedOn(query('job', undefined))).toBe(false)
    expect(observationWaitedOn(query('jobStart', undefined))).toBe(false)
  })

  // Regression lock (2026-12-06): a query already refused with an error (such as 409
  // `observation-not-covered`) has `data === undefined` while refetching, because TanStack Query
  // resets `error` to `null` while keeping `errorUpdateCount` / `errorUpdatedAt`. Background
  // refetches of an already-answered errored query must NOT trigger the header "正在刷新…" flash,
  // while an explicit "刷新" (`refreshedAt` newer than `errorUpdatedAt`) still waits on it.
  test('already-errored queries do not flash "正在刷新…" on background refetches', () => {
    const errored = {
      queryKey: [...OBSERVATION_STATS_QUERY, 'summary'],
      state: { data: undefined, dataUpdatedAt: 0, errorUpdateCount: 1, errorUpdatedAt: 1_000 },
    }
    expect(observationWaitedOn(errored, null)).toBe(false)
    expect(observationWaitedOn(errored, 1_000)).toBe(false)
    expect(observationWaitedOn(errored, 2_000)).toBe(true)
  })

  test('a redirect to the case is not polled', async () => {
    vi.useFakeTimers()
    reply = () =>
      response({ ok: false, code: 'redirect', message: 'x', details: { unitId: 'case-1' } }, 409)
    const hook = renderHook(
      () => useObservationUnit({ type: 'workflow', unitId: 't-1', only: null }),
      { wrapper },
    )
    await flush()
    expect(hook.result.current.data).toEqual({
      kind: 'redirect',
      unitId: 't-1',
      redirect: { type: 'digital-employee', unitId: 'case-1' },
    })
    await flush(OBSERVATION_POLL_MS * 3)
    expect(hits('/api/observability/units/workflow/t-1')).toBe(1)
  })

  test("a unit's calls refetch every 30 seconds only while the unit has not ended", async () => {
    vi.useFakeTimers()
    const args = { type: 'workflow' as const, unitId: 't-1', only: null, page: 1 }
    const calls = () => hits('/api/observability/units/workflow/t-1/calls')
    const hook = renderHook(({ unfinished }) => useObservationUnitCalls(args, { unfinished }), {
      wrapper,
      initialProps: { unfinished: true },
    })
    await flush()
    expect(calls()).toBe(1)
    expect(hook.result.current.data).toBeDefined()
    await flush(OBSERVATION_POLL_MS)
    expect(calls()).toBe(2)
    hook.rerender({ unfinished: false })
    await flush(OBSERVATION_POLL_MS * 3)
    expect(calls()).toBe(2)
  })

  // RFC-633: the anchor still says where a range ends for the sentences and the text-theme
  // analysis; a fixed period's requests ask up to their own moment whatever it is.
  test('the anchor moves only when the range changes or on refresh', async () => {
    vi.useFakeTimers()
    const t0 = Date.UTC(2026, 10, 27, 8, 0)
    vi.setSystemTime(t0)
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const start = validate({})
    const hook = renderHook(({ search }) => useObservationAnchor(search), {
      wrapper,
      initialProps: { search: start },
    })
    expect(hook.result.current.anchor).toBe(t0)
    vi.setSystemTime(t0 + 5_000)
    // Another aspect, another scope, another filter: the same batch of numbers.
    hook.rerender({ search: withAspect(start, 'cost') })
    expect(hook.result.current.anchor).toBe(t0)
    hook.rerender({
      search: validate({ aspect: 'cost', type: 'workflow', cap: 'wf', only: 'agent:a' }),
    })
    expect(hook.result.current.anchor).toBe(t0)
    // Another range: a new end.
    hook.rerender({ search: validate({ aspect: 'cost', range: '7d' }) })
    expect(hook.result.current.anchor).toBe(t0 + 5_000)
    // Refresh: a new end. A custom period's window moved with it, so its windowed requests go out
    // by their new keys; the requests without a window are asked again by their own.
    vi.setSystemTime(t0 + 9_000)
    act(() => hook.result.current.refresh())
    expect(hook.result.current.anchor).toBe(t0 + 9_000)
    const filters = invalidate.mock.calls.at(-1)![0]!
    expect(filters.queryKey).toEqual(['observability', 'stats'])
    const asked = (key: readonly unknown[]) => filters.predicate!({ queryKey: key } as never)
    expect(asked(observationStatsKeys.unit({ type: 'workflow', unitId: 't', only: null }))).toBe(
      true,
    )
    expect(asked(observationStatsKeys.live({ position: ALL, only: null }))).toBe(true)
    expect(
      asked(
        observationStatsKeys.summary({
          position: ALL,
          only: null,
          window: WINDOW,
          compare: 'off',
          split: null,
        }),
      ),
    ).toBe(false)
    // A custom range is a new range when either end changes.
    vi.setSystemTime(t0 + 12_000)
    hook.rerender({ search: validate({ range: 'custom', from: t0 - DAY, to: t0 }) })
    expect(hook.result.current.anchor).toBe(t0 + 12_000)
    vi.setSystemTime(t0 + 13_000)
    hook.rerender({ search: validate({ aspect: 'time', range: 'custom', from: t0 - DAY, to: t0 }) })
    expect(hook.result.current.anchor).toBe(t0 + 12_000)
    hook.rerender({ search: validate({ range: 'custom', from: t0 - 2 * DAY, to: t0 }) })
    expect(hook.result.current.anchor).toBe(t0 + 13_000)
  })

  // RFC-633 §8.4: the summary carries the breakdown the page shows; picking another dimension asks
  // once for it, and a dimension already read is not asked for again.
  test('changing aspect asks for no new summary, another dimension once; a new scope never shows the old answer', async () => {
    vi.useFakeTimers()
    const usePage = (search: ObservationSearch) => {
      const { anchor } = useObservationAnchor(search)
      return useObservationSummary(observationArgs(search, anchor).summary)
    }
    const summaries = () => hits('/api/observability/summary')
    const hook = renderHook(({ search }) => usePage(search), {
      wrapper,
      initialProps: { search: validate({}) },
    })
    await flush()
    expect(summaries()).toBe(1)
    expect(hook.result.current.summary?.scope.type).toBeNull()
    for (const search of [
      validate({ aspect: 'cost' }),
      validate({ aspect: 'human', gate: 'review', by: 'gate' }),
      validate({ aspect: 'records', status: 'failed', page: 2 }),
    ]) {
      hook.rerender({ search })
      await flush()
    }
    expect(summaries()).toBe(1)
    // Another dimension: asked for once, by name; asked for again it is read from the cache.
    hook.rerender({ search: validate({ aspect: 'cost', by: 'model' }) })
    await flush()
    expect(summaries()).toBe(2)
    expect(requests.at(-1)!.searchParams.get('breakdowns')).toBe('model')
    hook.rerender({ search: validate({ aspect: 'overview' }) })
    await flush()
    hook.rerender({ search: validate({ aspect: 'cost', by: 'model' }) })
    await flush()
    expect(summaries()).toBe(2)
    // A new scope: one more request, and until it answers the old answer is kept but not shown.
    let release: () => void = () => {}
    reply = (url) =>
      url.pathname === '/api/observability/summary'
        ? new Promise<Response>((resolve) => {
            release = () => resolve(response(bodyOf(url)))
          })
        : response(bodyOf(url))
    hook.rerender({ search: validate({ type: 'workflow' }) })
    await flush()
    expect(summaries()).toBe(3)
    expect(hook.result.current.query.data).toBeDefined()
    expect(hook.result.current.summary).toBeUndefined()
    release()
    await flush()
    expect(hook.result.current.summary?.scope.type).toBe('workflow')
  })
})

// B1 (AC-22): a unit of a past range that is still running keeps spending, so "刷新" must re-read
// the statistics even when the window — and so every windowed key — did not move.
describe('RFC-630 queries: what "刷新" asks for again', () => {
  const summaryKey = (window = WINDOW) =>
    observationStatsKeys.summary({ position: WF, only: null, window, compare: 'off', split: null })

  test('everything but the analysis; windowed keys only while the window stays', () => {
    const windowed = [
      summaryKey(),
      observationStatsKeys.scopes({ position: WF, window: WINDOW }),
      observationStatsKeys.units({
        position: WF,
        only: null,
        window: WINDOW,
        status: 'all',
        q: null,
        sort: 'start',
        direction: 'desc',
        page: 1,
      }),
      observationStatsKeys.calls({ position: WF, only: AGENT, window: WINDOW, page: 1 }),
      observationStatsKeys.actual({ position: WF, only: null, window: WINDOW }),
    ]
    const windowless = [
      observationStatsKeys.unit({ type: 'workflow', unitId: 't', only: null }),
      observationStatsKeys.unitCalls({ type: 'workflow', unitId: 't', only: null, page: 1 }),
      observationStatsKeys.live({ position: WF, only: null }),
      // RFC-633: a statistic job is followed by its id, and a fixed period by its preset.
      observationStatsKeys.job(WF, 'job-1'),
      observationStatsKeys.summary({
        position: WF,
        only: null,
        window: { ...WINDOW, preset: '7d' },
        compare: 'off',
        split: null,
      }),
      observationStatsKeys.units({
        position: WF,
        only: null,
        window: { ...WINDOW, preset: '30d' },
        status: 'all',
        q: null,
        sort: 'start',
        direction: 'desc',
        page: 1,
      }),
    ]
    const insight = observationInsightKey({
      kind: 'workflow',
      capabilityId: 'wf-1',
      window: WINDOW,
    })
    for (const key of windowed) {
      expect(observationRefreshes(key, false), String(key[2])).toBe(true)
      expect(observationRefreshes(key, true), String(key[2])).toBe(false)
    }
    for (const key of windowless) {
      expect(observationRefreshes(key, false), String(key[2])).toBe(true)
      expect(observationRefreshes(key, true), String(key[2])).toBe(true)
    }
    expect(observationRefreshes(insight, false)).toBe(false)
    expect(observationRefreshes(insight, true)).toBe(false)
    expect(observationRefreshes([...PRICING_QUERY, 'directory'], false)).toBe(false)
  })

  test('a custom range that already ended: the same keys are asked again, the analysis is not', async () => {
    vi.useFakeTimers()
    const t0 = Date.UTC(2026, 10, 27, 8, 0)
    vi.setSystemTime(t0)
    const search = validate({
      type: 'workflow',
      cap: 'wf-1',
      range: 'custom',
      from: t0 - 3 * DAY,
      to: t0 - DAY,
    })
    const hook = renderHook(
      () => {
        const { anchor, refresh } = useObservationAnchor(search)
        const args = observationArgs(search, anchor)
        const summary = useObservationSummary(args.summary)
        useObservationInsight({ kind: 'workflow', capabilityId: 'wf-1', window: args.window })
        return { refresh, summary, window: args.window }
      },
      { wrapper },
    )
    await flush()
    const summaries = () => hits('/api/observability/summary')
    const analyses = () => hits('/api/observability/process/subjects/workflow/wf-1/insight')
    expect([summaries(), analyses()]).toEqual([1, 1])
    vi.setSystemTime(t0 + 6 * HOUR)
    act(() => hook.result.current.refresh())
    await flush()
    // The window ended before either anchor: it is the same, and it is read again.
    expect(hook.result.current.window).toMatchObject({ from: t0 - 3 * DAY, to: t0 - DAY })
    expect([summaries(), analyses()]).toEqual([2, 1])
    expect(hook.result.current.summary.data).toBeDefined()
  })

  // RFC-633: a fixed period is keyed by its preset, so "刷新" asks again by the same key — for the
  // period up to the moment of the new request.
  test('a preset: one request again, by the same key, up to the new moment', async () => {
    vi.useFakeTimers()
    const t0 = Date.UTC(2026, 10, 27, 8, 0)
    vi.setSystemTime(t0)
    const search = validate({})
    const hook = renderHook(
      () => {
        const { anchor, refresh } = useObservationAnchor(search)
        return { refresh, summary: useObservationSummary(observationArgs(search, anchor).summary) }
      },
      { wrapper },
    )
    await flush()
    vi.setSystemTime(t0 + HOUR)
    act(() => hook.result.current.refresh())
    await flush()
    const asked = requests.filter((url) => url.pathname === '/api/observability/summary')
    expect(asked.map((url) => Number(url.searchParams.get('to')))).toEqual([t0, t0 + HOUR])
    expect(hook.result.current.summary.summary).toBeDefined()
  })
})

// B8: the scope echo carries no time, so a response is "of this address" only when it was
// computed for the window asked for; until the new range answers, nothing is shown. The other
// half of the rule: "刷新" on a rolling range asks for a window that ends a little later, and the
// reading taken a moment ago — of the same range — stays on screen until the new one arrives.
describe('RFC-630 queries: a new time range never shows the old range’s numbers', () => {
  test('the window of a response must be the one asked for', () => {
    expect(observationWindowMatches({ from: 1_000, to: 2_000 }, WINDOW)).toBe(true)
    expect(observationWindowMatches({ from: 1_000, to: 2_500 }, WINDOW)).toBe(false)
    expect(observationWindowMatches({ from: 500, to: 2_000 }, WINDOW)).toBe(false)
  })

  test('summary: while another range loads the old answer is not shown', async () => {
    vi.useFakeTimers()
    const usePage = (search: ObservationSearch) => {
      const { anchor } = useObservationAnchor(search)
      return useObservationSummary(observationArgs(search, anchor).summary)
    }
    const hook = renderHook(({ search }) => usePage(search), {
      wrapper,
      initialProps: { search: validate({}) },
    })
    await flush()
    const first = hook.result.current.summary!
    expect(first.to - first.from).toBe(30 * DAY)
    let release: () => void = () => {}
    reply = (url) =>
      url.pathname === '/api/observability/summary'
        ? new Promise<Response>((resolve) => {
            release = () => resolve(response(bodyOf(url)))
          })
        : response(bodyOf(url))
    hook.rerender({ search: validate({ range: '7d' }) })
    await flush()
    expect(hook.result.current.query.data).toBeUndefined()
    expect(hook.result.current.summary).toBeUndefined()
    release()
    await flush()
    const next = hook.result.current.summary!
    expect(next.to - next.from).toBe(7 * DAY)
  })

  test('summary: a refresh of the same range keeps the reading on screen until the new one arrives', async () => {
    vi.useFakeTimers()
    const t0 = Date.UTC(2026, 10, 27, 8, 0)
    vi.setSystemTime(t0)
    const search = validate({})
    const hook = renderHook(
      () => {
        const { anchor, refresh } = useObservationAnchor(search)
        return { refresh, summary: useObservationSummary(observationArgs(search, anchor).summary) }
      },
      { wrapper },
    )
    await flush()
    const first = hook.result.current.summary.summary!
    expect(first.to).toBe(t0)
    let release: () => void = () => {}
    reply = (url) =>
      url.pathname === '/api/observability/summary'
        ? new Promise<Response>((resolve) => {
            release = () => resolve(response(bodyOf(url)))
          })
        : response(bodyOf(url))
    vi.setSystemTime(t0 + HOUR)
    act(() => hook.result.current.refresh())
    await flush()
    // The window moved by an hour; what is on screen is still the reading of a moment ago, and
    // the query says it is being read again.
    expect(hook.result.current.summary.summary).toBe(first)
    expect(hook.result.current.summary.query.isFetching).toBe(true)
    release()
    await flush()
    expect(hook.result.current.summary.summary!.to).toBe(t0 + HOUR)
  })

  // Regression lock (2026-12-06): `refreshedAt` clears once manual refresh finishes or when the
  // user switches to another time range, so a stale timestamp cannot keep matching later refetches.
  test('useObservationAnchor clears refreshedAt after manual refresh settles or range changes', async () => {
    vi.useFakeTimers()
    const t0 = Date.UTC(2026, 10, 27, 8, 0)
    vi.setSystemTime(t0)
    const usePage = (search: ObservationSearch) => {
      const anchor = useObservationAnchor(search)
      return {
        ...anchor,
        summary: useObservationSummary(observationArgs(search, anchor.anchor).summary),
      }
    }
    const hook = renderHook(({ search }) => usePage(search), {
      wrapper,
      initialProps: { search: validate({}) },
    })
    await flush()
    expect(hook.result.current.refreshedAt).toBeNull()

    let release: () => void = () => {}
    reply = (url) =>
      url.pathname === '/api/observability/summary'
        ? new Promise<Response>((resolve) => {
            release = () => resolve(response(bodyOf(url)))
          })
        : response(bodyOf(url))

    vi.setSystemTime(t0 + 5_000)
    act(() => hook.result.current.refresh())
    await flush()
    expect(hook.result.current.refreshedAt).toBe(t0 + 5_000)
    release()
    await flush()
    expect(hook.result.current.refreshedAt).toBeNull()

    // Switching ranges mid-refresh clears `refreshedAt` immediately.
    vi.setSystemTime(t0 + 10_000)
    act(() => hook.result.current.refresh())
    await flush()
    expect(hook.result.current.refreshedAt).toBe(t0 + 10_000)
    hook.rerender({ search: validate({ range: '7d' }) })
    expect(hook.result.current.refreshedAt).toBeNull()
    release()
    await flush()
  })

  // The pickers of the scope bar (counts, the newest units, the "partial" line) are of a window
  // too: another range must not show the previous range's.
  test('scopes: kept for a refresh of the same range, not shown for another range', async () => {
    vi.useFakeTimers()
    const t0 = Date.UTC(2026, 10, 27, 8, 0)
    vi.setSystemTime(t0)
    const usePage = (search: ObservationSearch) => {
      const { anchor, refresh } = useObservationAnchor(search)
      return { refresh, scopes: useObservationScopes(observationArgs(search, anchor).scopes) }
    }
    const hook = renderHook(({ search }) => usePage(search), {
      wrapper,
      initialProps: { search: validate({}) },
    })
    await flush()
    const first = hook.result.current.scopes.data!
    expect(first.to - first.from).toBe(30 * DAY)
    let release: () => void = () => {}
    reply = (url) =>
      url.pathname === '/api/observability/scopes'
        ? new Promise<Response>((resolve) => {
            release = () => resolve(response(bodyOf(url)))
          })
        : response(bodyOf(url))

    // The same range, a later anchor: the reading of a moment ago stays while the new one loads.
    vi.setSystemTime(t0 + HOUR)
    act(() => hook.result.current.refresh())
    await flush()
    expect(hook.result.current.scopes.data).toBe(first)
    release()
    await flush()
    const refreshed = hook.result.current.scopes.data!
    expect(refreshed.to).toBe(t0 + HOUR)

    // Another range: nothing of the previous one is shown.
    hook.rerender({ search: validate({ range: '7d' }) })
    await flush()
    expect(hook.result.current.scopes.data).toBeUndefined()
    release()
    await flush()
    const next = hook.result.current.scopes.data!
    expect(next.to - next.from).toBe(7 * DAY)
  })

  test('the range of the address rides on the window, outside the key and the request', () => {
    const args = observationArgs(validate({ range: '7d' }), Date.UTC(2026, 10, 27, 8, 0))
    expect(args.window.range).toBe('7d')
    expect(args.summary!.window.range).toBe('7d')
    expect(observationStatsKeys.summary(args.summary!)).not.toContain('7d')
    expect(Object.keys(observationRequests.summary(args.summary!).query ?? {})).not.toContain(
      'range',
    )
    expect(observationSameRange({ meta: { observationRange: '7d' } }, args.window)).toBe(true)
    expect(observationSameRange({ meta: { observationRange: '30d' } }, args.window)).toBe(false)
    expect(observationSameRange({ meta: {} }, args.window)).toBe(false)
    expect(observationSameRange(undefined, args.window)).toBe(false)
    // A window built by hand carries no range: nothing is ever "the same range" as it.
    expect(observationSameRange({ meta: { observationRange: undefined } }, WINDOW)).toBe(false)
  })

  test('calls carry no window: the previous page stays for the next page, never for a new window', async () => {
    vi.useFakeTimers()
    const base = { position: ALL, only: AGENT, window: WINDOW, page: 1 }
    const hook = renderHook(({ args }) => useObservationCalls(args), {
      wrapper,
      initialProps: { args: base },
    })
    await flush()
    const first = hook.result.current.data
    expect(first).toBeDefined()
    let release: () => void = () => {}
    reply = (url) =>
      url.pathname === '/api/observability/calls'
        ? new Promise<Response>((resolve) => {
            release = () => resolve(response(bodyOf(url)))
          })
        : response(bodyOf(url))
    hook.rerender({ args: { ...base, page: 2 } })
    await flush()
    expect(hook.result.current.data).toBe(first)
    release()
    await flush()
    hook.rerender({ args: { ...base, page: 2, window: { ...WINDOW, from: 500 } } })
    await flush()
    expect(hook.result.current.data).toBeUndefined()
    release()
    await flush()
    expect(hook.result.current.data).toBeDefined()
  })
})

// B11.3: an unknown capability's summary was asked for twice (the app retries once by default).
describe('RFC-630 queries: a 4xx is an answer, not a failure to retry', () => {
  test('404, 409 and 422 are not retried; a server or network failure is, once', () => {
    for (const status of [404, 409, 422])
      expect(observationRetry(0, new ApiError(status, 'x', 'y')), String(status)).toBe(false)
    expect(observationRetry(0, new ApiError(500, 'x', 'y'))).toBe(true)
    expect(observationRetry(1, new ApiError(500, 'x', 'y'))).toBe(false)
    expect(observationRetry(0, new ApiError(0, 'network-unreachable', 'y'))).toBe(true)
    expect(observationRetry(0, new Error('x'))).toBe(true)
  })

  test('an unknown capability is asked for once', async () => {
    // The app's own default: one retry. A retried failure would surface only after its second
    // request; a 404 surfaces at once, after one.
    client = new QueryClient({ defaultOptions: { queries: { retry: 1, gcTime: Infinity } } })
    reply = () => response({ ok: false, code: 'observation-not-found', message: 'x' }, 404)
    const hook = renderHook(
      () =>
        useObservationSummary({
          position: { type: 'workflow', capability: 'missing', unit: null },
          only: null,
          window: WINDOW,
          compare: 'off',
          split: null,
        }),
      { wrapper },
    )
    await waitFor(() => expect(hook.result.current.query.error).toMatchObject({ status: 404 }))
    expect(hits('/api/observability/summary')).toBe(1)
    expect(hook.result.current.query.failureCount).toBe(1)
  })
})
