// RFC-633 §10 (design/RFC-633-observability-complete-live-statistics/design.md) — the observation
// page follows the data while it is open (components/observability/observationLive.ts), over the
// real `useWebSocket` + `useWsInvalidation` stack with a stand-in socket.
//
// Locks:
//   · which queries a change frame reaches — the scopes it names and every scope above them, every
//     family of the page; a frame the page cannot read reaches all of them — and that it never
//     cancels a refetch in flight;
//   · version catch-up: an answer older than the frame it was asked for is asked for once more,
//     and only once; a viewer of their own tasks gets no catch-up beyond the 10-second rhythm;
//   · frames are merged into one refresh a second, one every 10 seconds for a viewer of their own
//     tasks;
//   · while the channel is down, what does not refresh by itself is read every 30 seconds, and
//     nothing is once it is up; the first open reconciles nothing (unless it came late), a
//     reconnect everything;
//   · a job frame moves the job's progress in the cache and reads an ended job again; backfill and
//     lag frames are what the page's context says; a window refused as not covered is asked for
//     again once the backfill reaches it.
import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ObservationJob, ObservationPosition } from '@agent-workflow/shared'
import { ApiError } from '../src/api/client'
import {
  OBSERVATION_STATS_QUERY,
  observationStatsKeys,
  type ObservationSummaryArgs,
  type ObservationWindow,
} from '../src/components/observability/observationClient'
import {
  OBSERVATION_CHANGED_FAMILIES,
  observationCatchUpTarget,
  observationChangedKeys,
  observationJobWithFrame,
  observationKeyScope,
  observationNewlyCovered,
  observationPolledWhileOffline,
  observationReconcileKeys,
  observationResponseVersion,
  observationScopePosition,
  observationWaitingForBackfill,
  useObservationLiveRefresh,
  type ObservationLiveState,
} from '../src/components/observability/observationLive'
import {
  OBSERVATION_POLL_MS,
  useObservationSummary,
} from '../src/components/observability/observationQueries'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { coverage, echo, job, summary } from './rfc630-observation-fixtures'

class MockSocket {
  static instances: MockSocket[] = []
  url: string
  listeners: Record<string, ((e: unknown) => void)[]> = {
    message: [],
    open: [],
    close: [],
    error: [],
  }
  constructor(url: string) {
    this.url = url
    MockSocket.instances.push(this)
  }
  addEventListener(name: string, fn: (e: unknown) => void): void {
    this.listeners[name] = (this.listeners[name] ?? []).concat(fn)
  }
  removeEventListener(): void {}
  close(): void {
    for (const fn of this.listeners.close ?? []) fn(null)
  }
  open(): void {
    for (const fn of this.listeners.open ?? []) fn(null)
  }
  frame(data: unknown): void {
    for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(data) })
  }
}

const RealWebSocket = globalThis.WebSocket
const socket = () => MockSocket.instances[MockSocket.instances.length - 1]!

const WINDOW: ObservationWindow = { from: 1_000, to: 2_000, tzOffset: 480 }
const PRESET: ObservationWindow = { ...WINDOW, range: '30d', preset: '30d' }
const WF: ObservationPosition = { type: 'workflow', capability: 'wf-1', unit: null }
const ALL: ObservationPosition = { type: null, capability: null, unit: null }

const summaryArgs = (
  position: ObservationPosition = ALL,
  window: ObservationWindow = PRESET,
): ObservationSummaryArgs => ({
  position,
  only: null,
  window,
  compare: 'off',
  split: null,
  breakdowns: [],
})

let client: QueryClient
let states: ObservationLiveState[]

function LiveProbe(props: { viewerScope?: 'all' | 'own' }) {
  states.push(useObservationLiveRefresh({ enabled: true, viewerScope: props.viewerScope ?? 'all' }))
  return null
}

function mount(children: ReactNode) {
  return render(createElement(QueryClientProvider, { client }, children))
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  MockSocket.instances = []
  states = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).WebSocket = MockSocket as unknown as typeof WebSocket
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
})

afterEach(() => {
  cleanup()
  client.clear()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).WebSocket = RealWebSocket
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RFC-633 live: which queries a change frame reaches', () => {
  test('scopes in the words of the frames, read back', () => {
    expect(observationScopePosition('all')).toEqual({ type: null, capability: null })
    expect(observationScopePosition('type:workflow')).toEqual({
      type: 'workflow',
      capability: null,
    })
    // A capability id may hold colons (an agent named "a:b").
    expect(observationScopePosition('capability:agent:~a:b')).toEqual({
      type: 'agent',
      capability: '~a:b',
    })
    for (const bad of ['', 'type:', 'capability:workflow', 'capability::x', 'unit:t-1'])
      expect(observationScopePosition(bad), bad).toBeNull()
  })

  test('the scope of every family of the page, from its key', () => {
    expect(observationKeyScope(observationStatsKeys.summary(summaryArgs()))).toBe('all')
    expect(observationKeyScope(observationStatsKeys.summary(summaryArgs(WF)))).toBe(
      'capability:workflow:wf-1',
    )
    expect(
      observationKeyScope(
        observationStatsKeys.scopes({ position: { ...WF, capability: null }, window: PRESET }),
      ),
    ).toBe('type:workflow')
    expect(observationKeyScope(observationStatsKeys.live({ position: WF, only: null }))).toBe(
      'capability:workflow:wf-1',
    )
    expect(observationKeyScope(observationStatsKeys.job(WF, 'job-1'))).toBe(
      'capability:workflow:wf-1',
    )
    // One unit, the analysis and the job's start are not reached by change frames.
    expect(
      observationKeyScope(observationStatsKeys.unit({ type: 'workflow', unitId: 't', only: null })),
    ).toBeNull()
    expect(observationKeyScope(observationStatsKeys.jobStart(summaryArgs(WF, WINDOW)))).toBeNull()
    expect(observationKeyScope(['observability', 'pricing', 'directory'])).toBeNull()
  })

  test('a capability reaches itself, its type and everything — in every family', () => {
    const keys = observationChangedKeys(['capability:workflow:wf-1']).map((key) =>
      JSON.stringify(key),
    )
    for (const family of OBSERVATION_CHANGED_FAMILIES) {
      expect(keys).toContain(
        JSON.stringify([...OBSERVATION_STATS_QUERY, family, 'workflow', 'wf-1']),
      )
      expect(keys).toContain(JSON.stringify([...OBSERVATION_STATS_QUERY, family, 'workflow', null]))
      expect(keys).toContain(JSON.stringify([...OBSERVATION_STATS_QUERY, family, null, null]))
    }
    expect(new Set(keys).size).toBe(keys.length)
    // The three positions, and the platform calls (below).
    expect(keys).toHaveLength(OBSERVATION_CHANGED_FAMILIES.length * 4)
    // A frame the page cannot read reaches every family.
    expect(observationChangedKeys(['something:else'])).toEqual(observationReconcileKeys())
  })

  // Takeover review (2026-12-02), F-F4: platform calls belong to no unit — the server moves the
  // version of "everything" for them — but their pages are keyed by the type `platform`, which
  // no scope of a frame names. A page on "平台调用" (or on one kind of them) never refreshed
  // while it was open, whatever was recorded.
  test('a change reaches the pages of platform calls, whose scope is everything', async () => {
    const PLATFORM: ObservationPosition = { type: 'platform', capability: null, unit: null }
    const COMMIT: ObservationPosition = { type: 'platform', capability: 'commit', unit: null }
    expect(observationKeyScope(observationStatsKeys.summary(summaryArgs(PLATFORM)))).toBe('all')
    expect(observationKeyScope(observationStatsKeys.summary(summaryArgs(COMMIT)))).toBe('all')

    for (const scopes of [['all'], ['capability:workflow:wf-1']]) {
      const keys = observationChangedKeys(scopes).map((key) => JSON.stringify(key))
      for (const family of OBSERVATION_CHANGED_FAMILIES)
        expect(keys, scopes[0]).toContain(
          JSON.stringify([...OBSERVATION_STATS_QUERY, family, 'platform']),
        )
    }

    const platform = observationStatsKeys.summary(summaryArgs(PLATFORM))
    const commit = observationStatsKeys.summary(summaryArgs(COMMIT))
    const other = observationStatsKeys.summary(summaryArgs({ ...WF, capability: 'wf-2' }))
    for (const key of [platform, commit, other]) client.setQueryData(key, { kind: 'summary' })
    for (const key of observationChangedKeys(['all']))
      await client.invalidateQueries({ queryKey: key })
    const invalid = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    expect([invalid(platform), invalid(commit)]).toEqual([true, true])
    // A change of everything names no capability: another capability's page is not reached.
    expect(invalid(other)).toBe(false)
  })

  test('by TanStack Query’s own matching: another capability is not reached', async () => {
    const wf1 = observationStatsKeys.summary(summaryArgs(WF))
    const wf2 = observationStatsKeys.summary(summaryArgs({ ...WF, capability: 'wf-2' }))
    const type = observationStatsKeys.summary(summaryArgs({ ...WF, capability: null }))
    const all = observationStatsKeys.summary(summaryArgs())
    for (const key of [wf1, wf2, type, all]) client.setQueryData(key, { kind: 'summary' })
    for (const key of observationChangedKeys(['capability:workflow:wf-1']))
      await client.invalidateQueries({ queryKey: key })
    const invalid = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    expect([invalid(wf1), invalid(type), invalid(all)]).toEqual([true, true, true])
    expect(invalid(wf2)).toBe(false)
  })

  test('frames invalidate without cancelling a refetch in flight', () => {
    const spy = vi.spyOn(client, 'invalidateQueries')
    mount(createElement(LiveProbe))
    act(() =>
      socket().frame({
        type: 'observation.changed',
        changed: [{ scope: 'all', version: 2 }],
        at: 1,
      }),
    )
    const reached = spy.mock.calls.filter(
      (call) =>
        JSON.stringify((call[0] as { queryKey?: unknown }).queryKey) ===
        JSON.stringify([...OBSERVATION_STATS_QUERY, 'summary', null, null]),
    )
    expect(reached).toHaveLength(1)
    expect(reached[0]![1]).toEqual({ cancelRefetch: false })
    expect(socket().url).toContain('/ws/observation')
  })
})

describe('RFC-633 live: frames are merged into a rhythm', () => {
  const changed = (version: number) => ({
    type: 'observation.changed',
    changed: [{ scope: 'all', version }],
    at: version,
  })
  const summaryHits = (spy: { readonly mock: { readonly calls: readonly unknown[][] } }) =>
    spy.mock.calls.filter(
      (call) =>
        JSON.stringify((call[0] as { queryKey?: unknown }).queryKey) ===
        JSON.stringify([...OBSERVATION_STATS_QUERY, 'summary', null, null]),
    ).length

  test('one refresh at once and one a second later for a burst', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(client, 'invalidateQueries')
    mount(createElement(LiveProbe))
    act(() => {
      for (let version = 2; version < 10; version += 1) socket().frame(changed(version))
    })
    expect(summaryHits(spy)).toBe(1)
    act(() => {
      vi.advanceTimersByTime(1_100)
    })
    expect(summaryHits(spy)).toBe(2)
  })

  test('a viewer of their own tasks: at most one refresh every 10 seconds', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(client, 'invalidateQueries')
    mount(createElement(LiveProbe, { viewerScope: 'own' }))
    act(() => {
      socket().frame(changed(2))
      socket().frame(changed(3))
    })
    expect(summaryHits(spy)).toBe(1)
    act(() => {
      vi.advanceTimersByTime(5_000)
      socket().frame(changed(4))
    })
    expect(summaryHits(spy)).toBe(1)
    act(() => {
      vi.advanceTimersByTime(5_100)
    })
    expect(summaryHits(spy)).toBe(2)
  })
})

describe('RFC-633 live: version catch-up', () => {
  test('the target: an answer older than the newest frame of its scope', () => {
    const key = observationStatsKeys.summary(summaryArgs())
    const answer = (version: number) => ({
      kind: 'summary',
      summary: summary({ coverage: coverage({ version }) }),
    })
    const seen = new Map([['all', 5]])
    expect(observationResponseVersion(key, answer(3))).toBe(3)
    expect(observationCatchUpTarget(key, answer(3), seen)).toBe(5)
    expect(observationCatchUpTarget(key, answer(5), seen)).toBeNull()
    expect(observationCatchUpTarget(key, answer(3), new Map())).toBeNull()
    // A job to follow carries no version; nor does an answer without coverage.
    expect(observationCatchUpTarget(key, { kind: 'deferred', job: job() }, seen)).toBeNull()
    const units = observationStatsKeys.units({
      position: ALL,
      only: null,
      window: PRESET,
      status: 'all',
      q: null,
      sort: 'start',
      direction: 'desc',
      page: 1,
    })
    expect(observationCatchUpTarget(units, { coverage: coverage({ version: 1 }) }, seen)).toBe(5)
    expect(observationCatchUpTarget(units, { items: [] }, seen)).toBeNull()
  })

  function serveVersions(versions: number[]) {
    const asked: URL[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw) => {
      const url = new URL(String(raw))
      asked.push(url)
      const version = versions.shift() ?? 99
      return new Response(
        JSON.stringify(summary({ scope: echo(), coverage: coverage({ version }) })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    return asked
  }

  function SummaryProbe() {
    useObservationSummary(summaryArgs())
    return null
  }

  test('an answer older than the frame it was asked for retries with bounded backoff until it catches up', async () => {
    // First refetch answers stale v2 (server SWR recomputing); retry 1 also sees stale v2; retry 2 gets v3.
    const asked = serveVersions([1, 2, 2, 3, 3])
    mount([
      createElement(LiveProbe, { key: 'live' }),
      createElement(SummaryProbe, { key: 'summary' }),
    ])
    await waitFor(() => {
      expect(asked).toHaveLength(1)
      expect(client.isFetching()).toBe(0)
    })
    act(() => socket().open())
    act(() =>
      socket().frame({
        type: 'observation.changed',
        changed: [{ scope: 'all', version: 3 }],
        at: 1,
      }),
    )
    await waitFor(() => expect(asked).toHaveLength(4), { timeout: 3_000 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(asked).toHaveLength(4)
  })

  test('a catch-up that keeps coming back old stops after the bounded retry limit', async () => {
    vi.useFakeTimers()
    const asked = serveVersions([1, 2, 2, 2, 2, 2, 2])
    mount([
      createElement(LiveProbe, { key: 'live' }),
      createElement(SummaryProbe, { key: 'summary' }),
    ])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(asked).toHaveLength(1)
    act(() =>
      socket().frame({
        type: 'observation.changed',
        changed: [{ scope: 'all', version: 3 }],
        at: 1,
      }),
    )
    // Initial invalidation + 4 bounded retries (250 + 750 + 1500 + 3000 ms = 5500 ms), then stops!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(asked).toHaveLength(6)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(asked).toHaveLength(6)
  })

  test('a viewer of their own tasks gets no catch-up beyond the frames', async () => {
    const asked = serveVersions([1, 2, 3])
    mount([
      createElement(LiveProbe, { key: 'live', viewerScope: 'own' }),
      createElement(SummaryProbe, { key: 'summary' }),
    ])
    await waitFor(() => {
      expect(asked).toHaveLength(1)
      expect(client.isFetching()).toBe(0)
    })
    act(() =>
      socket().frame({
        type: 'observation.changed',
        changed: [{ scope: 'all', version: 3 }],
        at: 1,
      }),
    )
    await waitFor(() => expect(asked).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(asked).toHaveLength(2)
  })
})

describe('RFC-633 live: the channel down and back', () => {
  test('what is polled while the channel is down', () => {
    const custom = observationStatsKeys.summary(summaryArgs(ALL, WINDOW))
    const preset = observationStatsKeys.summary(summaryArgs(ALL, PRESET))
    expect(observationPolledWhileOffline(custom)).toBe(true)
    expect(observationPolledWhileOffline(observationStatsKeys.job(WF, 'job-1'))).toBe(true)
    // A fixed period and "right now" read themselves again every 30 seconds anyway.
    expect(observationPolledWhileOffline(preset)).toBe(false)
    expect(
      observationPolledWhileOffline(observationStatsKeys.live({ position: ALL, only: null })),
    ).toBe(false)
    expect(
      observationPolledWhileOffline([
        ...OBSERVATION_STATS_QUERY,
        'insight',
        'workflow',
        'wf-1',
        1,
        2,
      ]),
    ).toBe(false)
  })

  test('down: every 30 seconds; up: never', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(client, 'invalidateQueries')
    const offline = () =>
      spy.mock.calls.filter(
        (call) => typeof (call[0] as { predicate?: unknown }).predicate === 'function',
      )
    mount(createElement(LiveProbe))
    act(() => {
      vi.advanceTimersByTime(OBSERVATION_POLL_MS)
    })
    expect(offline()).toHaveLength(1)
    expect(offline()[0]![1]).toEqual({ cancelRefetch: false })
    act(() => {
      vi.advanceTimersByTime(OBSERVATION_POLL_MS)
    })
    expect(offline()).toHaveLength(2)
    act(() => socket().open())
    act(() => {
      vi.advanceTimersByTime(OBSERVATION_POLL_MS * 3)
    })
    expect(offline()).toHaveLength(2)
  })

  test('a first open that comes late reconciles like a reconnect', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(client, 'invalidateQueries')
    mount(createElement(LiveProbe))
    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    act(() => socket().open())
    const reconciled = spy.mock.calls.filter(
      (call) => (call[0] as { queryKey?: readonly unknown[] }).queryKey?.length === 3,
    )
    expect(reconciled.map((call) => (call[0] as { queryKey: unknown[] }).queryKey[2])).toEqual([
      ...OBSERVATION_CHANGED_FAMILIES,
    ])
  })

  test('the first open reconciles nothing; a reconnect reconciles every family', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(client, 'invalidateQueries')
    const reconciled = () =>
      spy.mock.calls.filter(
        (call) => (call[0] as { queryKey?: readonly unknown[] }).queryKey?.length === 3,
      )
    mount(createElement(LiveProbe))
    act(() => socket().open())
    expect(reconciled()).toHaveLength(0)
    const first = socket()
    act(() => first.close())
    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(socket()).not.toBe(first)
    act(() => socket().open())
    expect(reconciled().map((call) => (call[0] as { queryKey: unknown[] }).queryKey[2])).toEqual([
      ...OBSERVATION_CHANGED_FAMILIES,
    ])
    for (const call of reconciled()) expect(call[1]).toEqual({ cancelRefetch: false })
  })
})

describe('RFC-633 live: jobs, the backfill and the lag', () => {
  const running = (over: Partial<ObservationJob> = {}) =>
    job({ state: 'running', progress: { done: 1, total: 4, step: 'units' }, ...over })

  test('a job frame moves the job on screen; an ended job is read again', () => {
    const key = observationStatsKeys.job(WF, 'job-1')
    const other = observationStatsKeys.job(WF, 'job-2')
    client.setQueryData(key, running())
    client.setQueryData(other, running({ id: 'job-2' }))
    const spy = vi.spyOn(client, 'invalidateQueries')
    mount(createElement(LiveProbe))
    act(() =>
      socket().frame({
        type: 'observation.job',
        id: 'job-1',
        state: 'running',
        done: 3,
        total: 4,
        step: 'breakdowns',
      }),
    )
    expect(client.getQueryData<ObservationJob>(key)?.progress).toEqual({
      done: 3,
      total: 4,
      step: 'breakdowns',
    })
    // Another job is untouched, and a running one is not read again.
    expect(client.getQueryData<ObservationJob>(other)?.progress.done).toBe(1)
    expect(spy).not.toHaveBeenCalled()
    act(() =>
      socket().frame({
        type: 'observation.job',
        id: 'job-1',
        state: 'done',
        done: 4,
        total: 4,
        step: null,
      }),
    )
    expect(client.getQueryData<ObservationJob>(key)?.state).toBe('done')
    const reread = spy.mock.calls.at(-1)!
    expect(reread[1]).toEqual({ cancelRefetch: false })
    const predicate = (
      reread[0] as unknown as { predicate: (query: { queryKey: unknown[] }) => boolean }
    ).predicate
    expect(predicate({ queryKey: [...key] })).toBe(true)
    expect(predicate({ queryKey: [...other] })).toBe(false)
  })

  test('the frame keeps what it does not state', () => {
    const before = running({ result: null, stale: false, expiresAt: null })
    const after = observationJobWithFrame(before, {
      type: 'observation.job',
      id: 'job-1',
      state: 'failed',
      done: 2,
      total: 4,
      step: null,
    })
    expect(after).toEqual({
      ...before,
      state: 'failed',
      progress: { done: 2, total: 4, step: null },
    })
  })

  test('backfill and lag frames are what the page is told', () => {
    mount(createElement(LiveProbe))
    act(() => socket().open())
    act(() =>
      socket().frame({ type: 'observation.backfill', done: 37, total: 100, coveredFrom: 5_000 }),
    )
    act(() => socket().frame({ type: 'observation.lag', lagMs: 45_000 }))
    const latest = states.at(-1)!
    expect(latest.connected).toBe(true)
    expect(latest.backfill).toMatchObject({ done: 37, total: 100, coveredFrom: 5_000 })
    expect(latest.lag).toMatchObject({ lagMs: 45_000 })
    // The same whole percent and covered start: nothing new for the page to render.
    const renders = states.length
    act(() =>
      socket().frame({ type: 'observation.backfill', done: 37.4, total: 100, coveredFrom: 5_000 }),
    )
    expect(states.length).toBe(renders)
  })

  test('a window refused as not covered is asked for again once the backfill reaches it', () => {
    const notCovered = new ApiError(409, 'observation-not-covered', 'x', {
      coveredFrom: 9_000,
      backfill: { done: 1, total: 4 },
    })
    const custom = observationStatsKeys.summary(summaryArgs(ALL, WINDOW))
    const errored = (error: unknown) => ({
      queryKey: custom,
      state: { status: 'error', error },
    })
    // The window starts at 1,000: covered once the backfill reaches it.
    expect(observationNewlyCovered(errored(notCovered), 1_000, 0)).toBe(true)
    expect(observationNewlyCovered(errored(notCovered), 500, 0)).toBe(true)
    expect(observationNewlyCovered(errored(notCovered), 2_000, 0)).toBe(false)
    expect(observationNewlyCovered(errored(notCovered), null, 0)).toBe(false)
    // Another error, or an answer, is not this.
    expect(observationNewlyCovered(errored(new ApiError(500, 'x', 'y')), 0, 0)).toBe(false)
    expect(
      observationNewlyCovered(
        { queryKey: custom, state: { status: 'success', error: null } },
        0,
        0,
      ),
    ).toBe(false)
    // A fixed period starts its length before now.
    const preset = observationStatsKeys.summary(summaryArgs(ALL, PRESET))
    const now = 100 * 86_400_000
    expect(
      observationNewlyCovered(
        { queryKey: preset, state: { status: 'error', error: notCovered } },
        now - 30 * 86_400_000,
        now,
      ),
    ).toBe(true)
    expect(
      observationNewlyCovered(
        { queryKey: preset, state: { status: 'error', error: notCovered } },
        now - 29 * 86_400_000,
        now,
      ),
    ).toBe(false)
  })

  test('a backfill frame asks again, without cancelling, for what it now covers', async () => {
    const custom = observationStatsKeys.summary(summaryArgs(ALL, WINDOW))
    let fail = true
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      fail
        ? new Response(
            JSON.stringify({
              ok: false,
              code: 'observation-not-covered',
              message: 'not covered',
              details: { coveredFrom: 9_000, backfill: { done: 1, total: 4 } },
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          )
        : new Response(JSON.stringify(summary()), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
    )
    function CustomProbe() {
      useQuery({
        queryKey: custom,
        queryFn: async () => {
          const response = await fetch('http://daemon.test/api/observability/summary')
          const body = await response.json()
          if (!response.ok)
            throw new ApiError(response.status, body.code, body.message, body.details)
          return body
        },
        retry: false,
      })
      return null
    }
    mount([
      createElement(LiveProbe, { key: 'live' }),
      createElement(CustomProbe, { key: 'custom' }),
    ])
    await waitFor(() => expect(client.getQueryState(custom)?.status).toBe('error'))
    fail = false
    act(() => socket().frame({ type: 'observation.backfill', done: 3, total: 4, coveredFrom: 500 }))
    await waitFor(() => expect(client.getQueryState(custom)?.status).toBe('success'))
  })

  // Regression lock (2026-12-06): while the history backfill runs, `observation.changed` fires
  // every second for newly projected scopes. Refetching queries already refused with 409
  // `observation-not-covered` (backfill) on every change frame caused a 1s flicker loop because
  // TanStack Query clears `error` during refetch. Windowed backfill refusals wait for
  // `observation.backfill` (`observationNewlyCovered`), whereas windowless `unfinished` refusals
  // ("right now") are still invalidated by change frames.
  test('observationWaitingForBackfill distinguishes backfill refusals from unfinished and other states', () => {
    const backfill409 = new ApiError(409, 'observation-not-covered', 'not covered', {
      reason: 'backfill',
      coverage: { coveredFrom: 9_000, backfill: { done: 1, total: 4 } },
    })
    const retention409 = new ApiError(409, 'observation-not-covered', 'retention', {
      reason: 'retention',
      coverage: { coveredFrom: 9_000, backfill: { done: 1, total: 4 } },
    })
    const unfinished409 = new ApiError(409, 'observation-not-covered', 'unfinished', {
      reason: 'unfinished',
      coverage: { coveredFrom: 9_000, backfill: { done: 1, total: 4 } },
    })
    expect(
      observationWaitingForBackfill({
        state: { status: 'error', data: undefined, error: backfill409 },
      }),
    ).toBe(true)
    expect(
      observationWaitingForBackfill({
        state: { status: 'error', data: undefined, error: retention409 },
      }),
    ).toBe(true)
    expect(
      observationWaitingForBackfill({
        state: { status: 'error', data: undefined, error: unfinished409 },
      }),
    ).toBe(false)
    expect(
      observationWaitingForBackfill({
        state: { status: 'error', data: undefined, error: new ApiError(500, 'err', 'boom') },
      }),
    ).toBe(false)
    expect(
      observationWaitingForBackfill({
        state: { status: 'error', data: { kind: 'summary' }, error: backfill409 },
      }),
    ).toBe(false)
    expect(
      observationWaitingForBackfill({
        state: { status: 'success', data: undefined, error: null },
      }),
    ).toBe(false)
  })

  test('change frames skip backfill-refused windows until backfill covers them, while still refreshing unfinished live queries', async () => {
    const customSummaryKey = observationStatsKeys.summary(summaryArgs(ALL, WINDOW))
    const liveKey = observationStatsKeys.live({ position: ALL, only: null })
    let summaryHits = 0
    let liveHits = 0
    let summaryCovered = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw) => {
      const url = new URL(String(raw))
      if (url.pathname.endsWith('/summary')) {
        summaryHits += 1
        return summaryCovered
          ? new Response(JSON.stringify(summary()), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          : new Response(
              JSON.stringify({
                ok: false,
                code: 'observation-not-covered',
                message: 'not covered',
                details: { coveredFrom: 9_000, backfill: { done: 1, total: 4 } },
              }),
              { status: 409, headers: { 'content-type': 'application/json' } },
            )
      }
      liveHits += 1
      return new Response(
        JSON.stringify({
          ok: false,
          code: 'observation-not-covered',
          message: 'unfinished',
          details: {
            reason: 'unfinished',
            coverage: { coveredFrom: 9_000, backfill: { done: 1, total: 4 } },
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      )
    })
    function BackfillAndLiveProbe() {
      useQuery({
        queryKey: customSummaryKey,
        queryFn: async () => {
          const response = await fetch('http://daemon.test/api/observability/summary')
          const body = await response.json()
          if (!response.ok)
            throw new ApiError(response.status, body.code, body.message, body.details)
          return body
        },
        retry: false,
      })
      useQuery({
        queryKey: liveKey,
        queryFn: async () => {
          const response = await fetch('http://daemon.test/api/observability/live')
          const body = await response.json()
          if (!response.ok)
            throw new ApiError(response.status, body.code, body.message, body.details)
          return body
        },
        retry: false,
      })
      return null
    }
    mount([
      createElement(LiveProbe, { key: 'live' }),
      createElement(BackfillAndLiveProbe, { key: 'queries' }),
    ])
    await waitFor(() => {
      expect(client.getQueryState(customSummaryKey)?.status).toBe('error')
      expect(client.getQueryState(liveKey)?.status).toBe('error')
    })
    expect(summaryHits).toBe(1)
    expect(liveHits).toBe(1)

    // `observation.changed` refreshes `unfinished` live, but does NOT hammer the uncovered summary.
    act(() =>
      socket().frame({
        type: 'observation.changed',
        changed: [{ scope: 'all', version: 2 }],
        at: 1,
      }),
    )
    await waitFor(() => expect(liveHits).toBe(2))
    expect(summaryHits).toBe(1)

    // Once `observation.backfill` covers the window start (500 <= 1_000), summary is fetched again.
    summaryCovered = true
    act(() => socket().frame({ type: 'observation.backfill', done: 4, total: 4, coveredFrom: 500 }))
    await waitFor(() => expect(client.getQueryState(customSummaryKey)?.status).toBe('success'))
    expect(summaryHits).toBe(2)
  })
})
