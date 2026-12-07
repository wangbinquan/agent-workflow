// RFC-633 proposal §4 / design §9–§11 (design/RFC-633-observability-complete-live-statistics/) —
// what the observation page shows now that every number covers every unit and follows the data,
// rendered against a faked server and a stand-in channel whose frames the test sends.
//
// Locks:
//   · the line beside the time row: "实时 · 更新于 hh:mm:ss"; "统计延迟（约 x）" while the live
//     statistics lag more than 30 seconds, by the answer or by a newer lag frame;
//   · a change frame refreshes the numbers without "正在刷新…";
//   · a custom period's statistic job: its progress (percent and step) with 取消, moved by job frames;
//     its result with "统计于 hh:mm"; 取消 drops the interest (DELETE) and 重新统计 asks again; an
//     out-of-date result says "统计之后有新变化" and keeps its numbers while a new run computes; a
//     failed job says why; a fixed-period summary the server defers (202) is followed the same way;
//   · a window the history backfill has not reached: "历史统计建立中 x%" with the reason, moved by
//     backfill frames, and the banner at the top while the backfill runs;
//   · the 366-day retention: a window wholly before it has no numbers, one that starts before it says
//     where it is counted from; a period comparison without a baseline says why;
//   · a custom range that is one of the presets is applied as that preset;
//   · the "只看" picker offers the summary's candidates; "按任务与交办看" marks an archived unit and
//     does not lead into it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type AnyRouter,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  ObservationJob,
  ObservationOnlyKind,
  ObservationScopeEcho,
  ObservationType,
} from '@agent-workflow/shared'
import { ObservationPage } from '../src/components/observability/ObservationPage'
import { clockTime, dateTime } from '../src/components/observability/observationFormat'
import {
  OBSERVATION_RETENTION_MS,
  validateObservationSearch,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import {
  breakdown,
  coverage,
  echo,
  job,
  live,
  measures,
  row,
  scopes,
  summary,
  unitPage,
  unitRow,
} from './rfc630-observation-fixtures'
import { fullAccessActorPayload } from './unexpectedNetwork'

// The channel: open, quiet until the test sends a frame through the page's own listener.
const channel = vi.hoisted(() => ({
  listener: null as ((message: unknown) => void) | null,
  state: { connected: true, connectionEpoch: 0 },
}))
vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: (options: { onMessage: (message: unknown) => void }) => {
    channel.listener = options.onMessage
    return channel.state
  },
}))
vi.mock('@/components/observability/StageOverview', () => ({
  StageOverview: () => <div data-testid="stage-overview-stub" />,
}))
vi.mock('@/components/observability/CapabilityCards', () => ({
  CapabilityCards: () => <div data-testid="capability-cards-stub" />,
  ScopeFacts: () => null,
}))
vi.mock('@/components/observability/typeColumns', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  stageTypeColumns: () => [],
  capabilityTypeColumns: () => [],
}))

/** What `/api/auth/me` answers: a full-access account, unless a test names its permissions. */
let actorPermissions: readonly string[] | null = null
const actorResponse = () =>
  new Response(
    JSON.stringify({
      ...fullAccessActorPayload(),
      ...(actorPermissions === null ? {} : { permissions: actorPermissions }),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )

const BASE = '/api/observability'
const SUMMARY = `${BASE}/summary`
const JOBS = `${BASE}/jobs`
const DAY = 86_400_000

interface Call {
  readonly method: string
  readonly url: URL
  readonly body?: unknown
}
type Answer = { status?: number; body: unknown }
type Handler = (call: Call) => Answer | Promise<Answer>
const calls: Call[] = []
const handlers = new Map<string, Handler>()
const on = (method: string, path: string, handler: Handler) =>
  handlers.set(`${method} ${path}`, handler)
const requestsTo = (path: string, method = 'GET') =>
  calls.filter((call) => call.url.pathname === path && call.method === method)

function echoOf(url: URL): ObservationScopeEcho {
  const query = url.searchParams
  const type = (query.get('type') ?? null) as ObservationType | null
  const capability = query.get('capability')
  const onlyKind = query.get('onlyKind') as ObservationOnlyKind | null
  const only = query.get('only')
  return echo({
    type,
    capability:
      capability === null || type === null
        ? null
        : { type, id: capability, name: '需求开发', deleted: false },
    only: onlyKind === null || only === null ? null : { kind: onlyKind, key: only, label: null },
  })
}

const windowOf = (url: URL) => ({
  asOf: Date.now(),
  from: Number(url.searchParams.get('from')),
  to: Number(url.searchParams.get('to')),
})

function summaryFor(url: URL, over: Parameters<typeof summary>[0] = {}) {
  return summary({ scope: echoOf(url), ...windowOf(url), ...over })
}

/** The summary a job of a custom period computed: of the scope and window the POST asked for. */
function jobSummary(call: Call, over: Parameters<typeof summary>[0] = {}) {
  const url = new URL(`http://localhost${SUMMARY}`)
  for (const [key, value] of Object.entries(call.body as Record<string, unknown>))
    if (value !== undefined) url.searchParams.set(key, String(value))
  return summaryFor(url, over)
}

function serve(over: { summary?: Handler } = {}) {
  on('GET', `${BASE}/scopes`, () => ({ body: scopes() }))
  on('GET', SUMMARY, over.summary ?? ((call) => ({ body: summaryFor(call.url) })))
  on('GET', `${BASE}/live`, (call) => ({ body: live({ scope: echoOf(call.url) }) }))
  on('GET', `${BASE}/actual`, (call) => ({
    body: {
      scope: echoOf(call.url),
      viewerScope: 'all',
      identities: [],
      coverage: coverage(),
      ...windowOf(call.url),
      totals: {
        calls: 0,
        failedCalls: 0,
        incompleteCalls: 0,
        unpricedCalls: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        costNano: 0,
      },
      earlier: { units: 0, tokens: 0, costNano: 0 },
      detached: null,
      bucket: 'day',
      buckets: [],
    },
  }))
  on('GET', `${BASE}/units`, (call) => ({
    body: { ...unitPage([]), scope: echoOf(call.url), ...windowOf(call.url) },
  }))
}

function mount(initial: string) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw, init) => {
    const url = new URL(String(raw))
    const method = init?.method ?? 'GET'
    // The account's own authority is read by the page (the viewer it is laid out for, RFC-633).
    if (url.pathname === '/api/auth/me') return actorResponse()
    const call: Call = {
      method,
      url,
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
    }
    calls.push(call)
    const handler = handlers.get(`${method} ${url.pathname}`)
    if (!handler) throw new Error(`Unexpected request: ${method} ${url.pathname}`)
    const { status = 200, body } = await handler(call)
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  })
  const root = createRootRoute({ component: () => <Outlet /> })
  const page = createRoute({
    getParentRoute: () => root,
    path: '/observability',
    validateSearch: (raw: Record<string, unknown>) => validateObservationSearch(raw),
    component: function Page() {
      const search = page.useSearch() as ObservationSearch
      const navigate = page.useNavigate()
      return (
        <ObservationPage
          search={search}
          onSearch={(next, options) =>
            void navigate({ search: next, replace: options?.replace === true })
          }
        />
      )
    },
  })
  const others = ['/tasks/$id', '/workflows/$id', '/settings'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => <p>{path}</p> }),
  )
  const router = createRouter({
    routeTree: root.addChildren([page, ...others]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as AnyRouter} />
    </QueryClientProvider>,
  )
  return router as AnyRouter
}

const searchOf = (router: AnyRouter) => router.state.location.search as ObservationSearch
const frame = (message: unknown) =>
  act(() => {
    channel.listener?.(message)
  })
const freshness = () => screen.getByTestId('observation-freshness')
/** A custom period inside the retention, ended an hour ago. */
const customPath = (fromAgo: number, toAgo: number) => {
  const now = Date.now()
  return `/observability?range=custom&from=${now - fromAgo}&to=${now - toAgo}`
}

beforeEach(async () => {
  setBaseUrl('http://localhost')
  setToken('test-token')
  await i18n.changeLanguage('zh-CN')
  calls.length = 0
  handlers.clear()
  actorPermissions = null
  channel.listener = null
  channel.state = { connected: true, connectionEpoch: 0 }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  setToken('')
})

describe('RFC-633 page: how fresh the numbers are', () => {
  test('"实时 · 更新于 hh:mm:ss" from the answer; a lag beyond 30 s says so instead', async () => {
    const asOf = Date.now()
    serve({ summary: (call) => ({ body: summaryFor(call.url, { asOf }) }) })
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(freshness().textContent).toBe(
      `实时 · 更新于 ${clockTime(asOf, 'zh-CN', { seconds: true })}`,
    )
    expect(freshness().getAttribute('data-state')).toBe('live')
    cleanup()

    serve({
      summary: (call) => ({
        body: summaryFor(call.url, { asOf, coverage: coverage({ lagMs: 45_000 }) }),
      }),
    })
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(freshness().textContent).toBe('统计延迟（约 45 秒）')
    expect(freshness().getAttribute('data-state')).toBe('lag')
  })

  test('a lag frame newer than the answer wins; under 30 s the line is live again', async () => {
    serve({ summary: (call) => ({ body: summaryFor(call.url, { asOf: Date.now() - 5_000 }) }) })
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(freshness().getAttribute('data-state')).toBe('live')
    await frame({ type: 'observation.lag', lagMs: 120_000 })
    expect(freshness().textContent).toBe('统计延迟（约 2 分）')
    await frame({ type: 'observation.lag', lagMs: 10_000 })
    expect(freshness().getAttribute('data-state')).toBe('live')
  })

  test('a change frame refreshes the numbers without "正在刷新…"', async () => {
    let units = 10
    let hold: (() => void) | null = null
    serve({
      summary: (call) => {
        const body = summaryFor(call.url, { totals: measures({ units }) })
        return units === 10
          ? { body }
          : new Promise<Answer>((resolve) => {
              hold = () => resolve({ body })
            })
      },
    })
    mount('/observability')
    const tiles = await screen.findByTestId('observation-tiles')
    expect(within(tiles).getByTestId('observation-tile-units').textContent).toContain('10')
    const before = requestsTo(SUMMARY).length
    units = 11
    await frame({ type: 'observation.changed', changed: [{ scope: 'all', version: 2 }], at: 1 })
    await waitFor(() => expect(requestsTo(SUMMARY).length).toBe(before + 1))
    // In flight: the numbers of a moment ago stay, and the header does not say it is refreshing.
    expect(screen.queryByText('正在刷新…')).toBeNull()
    hold!()
    await waitFor(() =>
      expect(screen.getByTestId('observation-tile-units').textContent).toContain('11'),
    )
    expect(screen.queryByText('正在刷新…')).toBeNull()
  })
})

describe('RFC-633 page: a custom period is a statistic job', () => {
  const running = (over: Partial<ObservationJob> = {}) =>
    job({
      state: 'running',
      startedAt: Date.now(),
      progress: { done: 1, total: 4, step: 'units' },
      ...over,
    })

  test('its progress and step with 取消; a job frame moves it; its result says when it was computed', async () => {
    serve()
    let current: ObservationJob = running()
    on('POST', JOBS, () => ({ body: current }))
    on('GET', `${JOBS}/job-1`, () => ({ body: current }))
    mount(customPath(20 * DAY, DAY))
    const panel = await screen.findByTestId('observation-job')
    const bar = within(panel).getByRole('progressbar', {
      name: '正在统计这段时间里的全部任务与交办',
    })
    expect(bar.getAttribute('value')).toBe('25')
    expect(within(panel).getByText('统计任务与交办')).toBeTruthy()
    expect(within(panel).getByTestId('observation-job-cancel')).toBeTruthy()
    // The job asked for is the custom window, not a summary read.
    expect(requestsTo(JOBS, 'POST')).toHaveLength(1)
    expect(requestsTo(SUMMARY)).toHaveLength(0)

    // The server is further along; its frame says so before the next read of the job does.
    current = running({ progress: { done: 3, total: 4, step: 'breakdowns' } })
    await frame({
      type: 'observation.job',
      id: 'job-1',
      state: 'running',
      done: 3,
      total: 4,
      step: 'breakdowns',
    })
    await waitFor(() => expect(screen.getByRole('progressbar').getAttribute('value')).toBe('75'))
    expect(screen.getByText('分组')).toBeTruthy()

    const finishedAt = Date.now()
    current = job({
      state: 'done',
      finishedAt,
      progress: { done: 4, total: 4, step: null },
      result: { summary: jobSummary(requestsTo(JOBS, 'POST')[0]!), actual: null },
    })
    await frame({
      type: 'observation.job',
      id: 'job-1',
      state: 'done',
      done: 4,
      total: 4,
      step: null,
    })
    await screen.findByTestId('observation-tiles')
    expect(screen.queryByTestId('observation-job')).toBeNull()
    expect(freshness().textContent).toBe(`统计于 ${clockTime(finishedAt, 'zh-CN')}`)
  })

  test('取消 drops the interest; 重新统计 asks again', async () => {
    serve()
    on('POST', JOBS, () => ({ body: running() }))
    on('GET', `${JOBS}/job-1`, () => ({ body: running() }))
    on('DELETE', `${JOBS}/job-1`, () => ({ body: running({ state: 'canceled' }) }))
    mount(customPath(20 * DAY, DAY))
    fireEvent.click(await screen.findByTestId('observation-job-cancel'))
    await waitFor(() => expect(requestsTo(`${JOBS}/job-1`, 'DELETE')).toHaveLength(1))
    const canceled = await screen.findByTestId('observation-job-canceled')
    expect(canceled.textContent).toContain('已取消这次统计。')
    fireEvent.click(within(canceled).getByTestId('observation-job-rerun'))
    await waitFor(() => expect(requestsTo(JOBS, 'POST')).toHaveLength(2))
  })

  test('an out-of-date result says so; its numbers stay while 重新统计 computes', async () => {
    serve()
    let posts = 0
    on('POST', JOBS, (call) => {
      posts += 1
      return posts === 1
        ? {
            body: job({
              state: 'done',
              stale: true,
              finishedAt: Date.now(),
              result: { summary: jobSummary(call), actual: null },
            }),
          }
        : { body: running({ id: 'job-2' }) }
    })
    on('GET', `${JOBS}/job-1`, (call) => ({
      body: job({
        state: 'done',
        stale: true,
        finishedAt: Date.now(),
        result: { summary: jobSummary(requestsTo(JOBS, 'POST')[0] ?? call), actual: null },
      }),
    }))
    on('GET', `${JOBS}/job-2`, () => ({ body: running({ id: 'job-2' }) }))
    mount(customPath(20 * DAY, DAY))
    await screen.findByTestId('observation-tiles')
    const stale = await screen.findByTestId('observation-job-stale')
    expect(stale.textContent).toContain('统计之后，这段时间里又有了新变化。')
    fireEvent.click(within(stale).getByTestId('observation-job-rerun'))
    await waitFor(() => expect(requestsTo(JOBS, 'POST')).toHaveLength(2))
    // The new run computes above the numbers of the previous one.
    const rerunning = await screen.findByTestId('observation-job-rerunning')
    expect(within(rerunning).getByRole('progressbar')).toBeTruthy()
    expect(screen.getByTestId('observation-tiles')).toBeTruthy()
    // Takeover review (2026-12-02), F2-3: the bar is named by what is in progress — it used to
    // be named "下面是 … 的统计结果，新的结果算完后替换", which is not what a progress bar is of.
    // What is on screen meanwhile is said beside it.
    expect(
      within(rerunning).getByRole('progressbar', { name: '正在重新统计这段时间' }),
    ).toBeTruthy()
    expect(within(rerunning).getByTestId('observation-job-rerunning-note').textContent).toMatch(
      /^下面是 .+ 的统计结果，新的结果算完后替换。$/,
    )
  })

  test('a failed job says why, with 重新统计', async () => {
    serve()
    const failed = job({ state: 'failed', error: 'restarted', finishedAt: Date.now() })
    on('POST', JOBS, () => ({ body: failed }))
    on('GET', `${JOBS}/job-1`, () => ({ body: failed }))
    mount(customPath(20 * DAY, DAY))
    const notice = await screen.findByTestId('observation-job-failed')
    expect(notice.textContent).toContain('统计没有完成')
    expect(notice.textContent).toContain('服务重启，统计中断了。')
    fireEvent.click(within(notice).getByTestId('observation-job-rerun'))
    await waitFor(() => expect(requestsTo(JOBS, 'POST')).toHaveLength(2))
  })

  test('a step or a reason the page has no words for reads generically, never as a raw key', async () => {
    serve()
    const odd = running({ progress: { done: 0, total: 0, step: 'some-new-step' } })
    on('POST', JOBS, () => ({ body: odd }))
    on('GET', `${JOBS}/job-1`, () => ({ body: odd }))
    mount(customPath(20 * DAY, DAY))
    const panel = await screen.findByTestId('observation-job')
    expect(panel.textContent).toContain('统计中')
    expect(panel.textContent).not.toContain('some-new-step')
    // No total yet: an indeterminate bar.
    expect(within(panel).getByRole('progressbar').hasAttribute('value')).toBe(false)
  })

  test('a fixed-period summary the server computes in the background (202) is followed as a job', async () => {
    serve({ summary: () => ({ status: 202, body: { job: running({ id: 'job-9' }) } }) })
    let ready = false
    on('GET', `${JOBS}/job-9`, () => ({
      body: ready
        ? job({
            id: 'job-9',
            state: 'done',
            finishedAt: Date.now(),
            result: { summary: summaryFor(new URL(`http://localhost${SUMMARY}`)), actual: null },
          })
        : running({ id: 'job-9' }),
    }))
    mount('/observability')
    expect(await screen.findByTestId('observation-job')).toBeTruthy()
    ready = true
    await frame({
      type: 'observation.job',
      id: 'job-9',
      state: 'done',
      done: 4,
      total: 4,
      step: null,
    })
    await screen.findByTestId('observation-tiles')
  })
})

describe('RFC-633 page: the history backfill and the retention', () => {
  const notCovered = (done: number, coveredFrom: number | null) => ({
    status: 409,
    body: {
      ok: false,
      code: 'observation-not-covered',
      message: 'not covered yet',
      details: { coveredFrom, backfill: { done, total: 100 } },
    },
  })

  test('a window not reached yet: "历史统计建立中 x%" with the reason; a backfill frame moves it', async () => {
    const coveredFrom = Date.now() - 3 * DAY
    serve({ summary: () => notCovered(37, coveredFrom) })
    mount('/observability?range=7d')
    const empty = await screen.findByTestId('observation-not-covered')
    expect(empty.textContent).toContain('历史统计建立中 37%')
    expect(empty.textContent).toContain(`历史统计已补算到 ${dateTime(coveredFrom, 'zh-CN')}`)
    expect(within(empty).getByRole('progressbar').getAttribute('value')).toBe('37')
    // No numbers stand in for the ones not computed yet.
    expect(screen.queryByTestId('observation-tiles')).toBeNull()
    await frame({ type: 'observation.backfill', done: 60, total: 100, coveredFrom })
    expect(screen.getByTestId('observation-not-covered').textContent).toContain(
      '历史统计建立中 60%',
    )
  })

  // Takeover review (2026-12-02), F-F8: "当前" and the lists of unfinished units have no time
  // range. Refused right after an upgrade, they said "历史统计已补算到 …，这段时间更早" — of a
  // read that names no time at all — under a percentage that is of the history, not of them.
  test('"right now" refused until the unfinished units are counted: its own words, no percentage of the history', async () => {
    serve()
    on('GET', `${BASE}/live`, () => ({
      status: 409,
      body: {
        ok: false,
        code: 'observation-not-covered',
        message: 'not counted yet',
        details: {
          reason: 'unfinished',
          coverage: { coveredFrom: Date.now() - 3 * DAY, backfill: { done: 37, total: 100 } },
        },
      },
    }))
    mount('/observability?range=7d')
    // Every place that reads "right now" says the same; the first is the strip.
    const empty = (await screen.findAllByTestId('observation-not-covered'))[0]!
    expect(empty.textContent).toContain('还没结束的任务与交办正在补算')
    expect(empty.textContent).toContain('通常很快完成')
    expect(empty.textContent).not.toContain('历史统计建立中')
    expect(empty.textContent).not.toContain('这段时间更早')
    // How long it takes is not known: the bar says it is in progress, not how far.
    const bar = within(empty).getByRole('progressbar', { name: '还没结束的任务与交办的补算' })
    expect(bar.hasAttribute('value')).toBe(false)
  })

  // Takeover review (2026-12-02), C-F7: whom the page is laid out for is said by the server's
  // first answer — and a window not covered yet is refused before it says so. The page then took
  // every account for one that reads all tasks, and offered a viewer of their own tasks the owner
  // filter (which the server refuses) until the backfill got there.
  test('refused before the server said whom the page is for: an account that reads only its own tasks is not offered the owner filter', async () => {
    const refusal = () => notCovered(37, Date.now() - 3 * DAY)
    serve({ summary: refusal })
    on('GET', `${BASE}/scopes`, refusal)
    actorPermissions = ['tasks:read:own']
    const own = mount('/observability?range=7d&only=owner:u-1')
    await waitFor(() => expect(searchOf(own).only).toBeUndefined())
    cleanup()

    // An account that reads every task keeps its filter: nothing was wrong with it.
    actorPermissions = null
    const all = mount('/observability?range=7d&only=owner:u-1')
    await screen.findAllByTestId('observation-not-covered')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(searchOf(all).only).toBe('owner:u-1')
  })

  test('before the backfill started: said so, without a date', async () => {
    serve({ summary: () => notCovered(0, null) })
    mount('/observability?range=7d')
    const empty = await screen.findByTestId('observation-not-covered')
    expect(empty.textContent).toContain('历史统计建立中 0%')
    expect(empty.textContent).toContain('历史统计的补算还没开始')
  })

  test('while the backfill runs the top of the page says so once', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          coverage: coverage({ complete: false, backfill: { done: 42, total: 100 } }),
        }),
      }),
    })
    mount('/observability')
    const banner = await screen.findByTestId('observation-note-backfill')
    expect(banner.textContent).toContain('历史统计建立中 42%')
    expect(screen.getAllByTestId('observation-note-backfill')).toHaveLength(1)
    // Once the channel says the backfill is done, the banner goes before the next answer.
    await frame({ type: 'observation.backfill', done: 100, total: 100, coveredFrom: 0 })
    expect(screen.queryByTestId('observation-note-backfill')).toBeNull()
  })

  test('a window wholly before the retention has no numbers, and none is asked for', async () => {
    serve()
    mount(customPath(400 * DAY, 380 * DAY))
    const empty = await screen.findByTestId('observation-outside-retention')
    expect(empty.textContent).toContain('这段时间早于统计保留期')
    expect(requestsTo(SUMMARY)).toHaveLength(0)
    expect(requestsTo(JOBS, 'POST')).toHaveLength(0)
  })

  test('a window that starts before the retention says where it is counted from', async () => {
    serve()
    on('POST', JOBS, (call) => ({
      body: job({
        state: 'done',
        finishedAt: Date.now(),
        result: { summary: jobSummary(call), actual: null },
      }),
    }))
    on('GET', `${JOBS}/job-1`, () => ({ body: job({ state: 'done', finishedAt: Date.now() }) }))
    mount(customPath(370 * DAY, 300 * DAY))
    const note = await screen.findByTestId('observation-range-retention')
    expect(note.textContent).toContain('统计数字只保留 366 天：这段时间从')
    expect(OBSERVATION_RETENTION_MS).toBe(366 * DAY)
  })

  test.each([
    ['retention', '上一期超出统计保留期（366 天），不显示对比。'],
    ['not-covered', '上一期的历史统计还在建立中，建立完成前不显示对比。'],
  ] as const)('a period comparison without a baseline (%s) says why', async (unavailable, text) => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          compare: { mode: 'period', split: null, baselineUnits: 0, unavailable },
          baseline: null,
        }),
      }),
    })
    mount('/observability?compare=period')
    await screen.findByTestId('observation-tiles')
    const basis = screen.getByTestId('observation-compare-basis')
    expect(basis.textContent).toBe(text)
    expect(basis.getAttribute('data-unavailable')).toBe(unavailable)
    expect(screen.getByTestId('observation-tile-units').textContent).not.toContain('较上一期')
  })
})

describe('RFC-633 page: ranges, filters and units', () => {
  test('a custom range that is one of the presets is applied as that preset, live', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-11-20T09:00:00'))
    serve()
    const router = mount('/observability')
    await screen.findByTestId('observation-tiles')
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }))
    fireEvent.change(screen.getByTestId('observation-range-from'), {
      target: { value: '2026-11-13T09:00' },
    })
    fireEvent.change(screen.getByTestId('observation-range-to'), {
      target: { value: '2026-11-20T09:00' },
    })
    fireEvent.click(screen.getByRole('button', { name: '应用' }))
    await waitFor(() => expect(searchOf(router).range).toBe('7d'))
    expect(searchOf(router).from).toBeUndefined()
    expect(searchOf(router).to).toBeUndefined()
    expect(requestsTo(JOBS, 'POST')).toHaveLength(0)
  })

  test('the "只看" picker offers the summary’s candidates, not the rows of its breakdowns', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          candidates: {
            agent: [{ key: 'agent-1', label: 'coder', sub: null }],
            origin: [
              { key: 'manual', label: null, sub: null },
              // Not a value one can filter to.
              { key: 'platform', label: null, sub: null },
            ],
          },
          breakdowns: { agent: breakdown('agent', [row('agent-x', { label: 'ghost' })]) },
        }),
      }),
    })
    mount('/observability?type=workflow&cap=wf-1')
    await screen.findByTestId('observation-tiles')
    fireEvent.click(screen.getByRole('combobox', { name: '只看某个环节、Agent、模型、来源…' }))
    const options = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((option) => option.querySelector('.select__option-label')?.textContent)
    expect(options).toContain('coder')
    expect(options).toContain('手动')
    expect(options).not.toContain('ghost')
    expect(options).not.toContain('任务之外的平台调用')
  })

  test('"按任务与交办看" marks an archived unit and does not lead into it', async () => {
    serve()
    on('GET', `${BASE}/units`, (call) => ({
      body: {
        ...unitPage([
          unitRow(),
          unitRow({ unitId: 'task-old', taskId: 'task-old', name: '旧任务', archived: true }),
        ]),
        scope: echoOf(call.url),
        ...windowOf(call.url),
      },
    }))
    mount('/observability?aspect=cost&by=unit')
    const card = await screen.findByTestId('observation-breakdown')
    await waitFor(() => expect(card.querySelector('[data-row="task-old"]')).not.toBeNull())
    const archived = card.querySelector('[data-row="task-old"]') as HTMLElement
    expect(within(archived).getByTestId('observation-unit-archived').textContent).toBe('已归档')
    expect(within(archived.querySelector('th')!).queryByRole('link')).toBeNull()
    const current = card.querySelector('[data-row="task-1"]') as HTMLElement
    expect(within(current).getByRole('link', { name: '实现登录' })).toBeTruthy()
  })
})

// Regression locks (2026-12-06): auto-refresh while progress bars are displayed on `/observability`
// used to strobe between the progress bar and a loading spinner (and flash "正在刷新…" or pop the
// rerunning card above numbers). Every test below holds background refetches in flight and locks
// DOM node stability with a MutationObserver.
describe('Observability auto-refresh progress bar stability (no flicker)', () => {
  const notCovered = (done: number, coveredFrom: number | null) => ({
    status: 409,
    body: {
      ok: false,
      code: 'observation-not-covered',
      message: 'not covered yet',
      details: { coveredFrom, backfill: { done, total: 100 } },
    },
  })

  const unfinishedRefusal = (coveredFrom: number | null) => ({
    status: 409,
    body: {
      ok: false,
      code: 'observation-not-covered',
      message: 'not counted yet',
      details: {
        reason: 'unfinished',
        coverage: { coveredFrom, backfill: { done: 37, total: 100 } },
      },
    },
  })

  const running = (over: Partial<ObservationJob> = {}) =>
    job({
      state: 'running',
      startedAt: Date.now(),
      progress: { done: 1, total: 4, step: 'units' },
      ...over,
    })

  function watchFlicker(root: Node) {
    let sawLoading = false
    let sawPanelLoading = false
    let sawRefreshing = false
    let sawRerunning = false
    let sawStale = false
    const scan = () => {
      if (root instanceof HTMLElement) {
        if (root.querySelector('[data-testid="loading-state"]') !== null) sawLoading = true
        if (root.querySelector('.observation-page__panel > [data-testid="loading-state"]') !== null)
          sawPanelLoading = true
        if (root.textContent?.includes('正在刷新…')) sawRefreshing = true
        if (root.querySelector('[data-testid="observation-job-rerunning"]') !== null)
          sawRerunning = true
        if (root.querySelector('[data-testid="observation-job-stale"]') !== null) sawStale = true
      }
    }
    const observer = new MutationObserver(scan)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return {
      stop: () => observer.disconnect(),
      get sawLoading() {
        return sawLoading
      },
      get sawPanelLoading() {
        return sawPanelLoading
      },
      get sawRefreshing() {
        return sawRefreshing
      },
      get sawRerunning() {
        return sawRerunning
      },
      get sawStale() {
        return sawStale
      },
    }
  }

  test('backfill progress bar stays mounted with zero loading/refreshing flash across change frames and held refetches, and resets on range switch', async () => {
    const coveredFrom = Date.now() - 3 * DAY
    const pendingSummaries: ((answer: Answer) => void)[] = []
    let holdNext = false
    serve({
      summary: () =>
        holdNext
          ? new Promise<Answer>((resolve) => {
              pendingSummaries.push(resolve)
            })
          : notCovered(37, coveredFrom),
    })
    on('GET', `${BASE}/scopes`, () => notCovered(37, coveredFrom))
    actorPermissions = ['tasks:read:own']

    const router = mount('/observability?range=7d&only=owner:u-1')
    const notCoveredEl = await screen.findByTestId('observation-not-covered')
    const progressEl = within(notCoveredEl).getByRole('progressbar')
    await waitFor(() => expect(searchOf(router).only).toBeUndefined())
    expect(progressEl.getAttribute('value')).toBe('37')

    const initialSummaryReqs = requestsTo(SUMMARY).length
    const initialScopesReqs = requestsTo(`${BASE}/scopes`).length
    const watch = watchFlicker(document.body)

    // 1. Change frames while still waiting on history backfill do not refetch uncovered windows.
    await frame({ type: 'observation.changed', changed: [{ scope: 'all', version: 2 }], at: 1 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(requestsTo(SUMMARY)).toHaveLength(initialSummaryReqs)
    expect(requestsTo(`${BASE}/scopes`)).toHaveLength(initialScopesReqs)

    // 2. Backfill progress frame updates the bar in place (exact same DOM nodes).
    await frame({ type: 'observation.backfill', done: 60, total: 100, coveredFrom })
    expect(screen.getByTestId('observation-not-covered')).toBe(notCoveredEl)
    expect(within(notCoveredEl).getByRole('progressbar')).toBe(progressEl)
    expect(progressEl.getAttribute('value')).toBe('60')

    // 3. When backfill reaches the window and triggers a held refetch, the progress bar stays
    // mounted (no spinner, no "正在刷新…") even if the refetch still returns 409, and then swaps
    // directly to the tiles once 200 arrives.
    holdNext = true
    const coveredStart = Date.now() - 8 * DAY
    await frame({ type: 'observation.backfill', done: 80, total: 100, coveredFrom: coveredStart })
    await waitFor(() => expect(requestsTo(SUMMARY)).toHaveLength(initialSummaryReqs + 1))
    expect(screen.getByTestId('observation-not-covered')).toBe(notCoveredEl)
    expect(within(notCoveredEl).getByRole('progressbar')).toBe(progressEl)
    expect(watch.sawLoading).toBe(false)
    expect(watch.sawRefreshing).toBe(false)

    // Refetch still returns 409: still the exact same progress bar node.
    const resolveFirst = pendingSummaries.shift()!
    act(() => resolveFirst(notCovered(80, coveredFrom)))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.getByTestId('observation-not-covered')).toBe(notCoveredEl)
    expect(within(notCoveredEl).getByRole('progressbar')).toBe(progressEl)
    expect(watch.sawLoading).toBe(false)

    // Next backfill-triggered refetch returns 200: direct transition to tiles without main-panel loading flash.
    const coveredNow = Date.now() - 9 * DAY
    await frame({ type: 'observation.backfill', done: 100, total: 100, coveredFrom: coveredNow })
    await waitFor(() => expect(requestsTo(SUMMARY)).toHaveLength(initialSummaryReqs + 2))
    expect(screen.getByTestId('observation-not-covered')).toBe(notCoveredEl)
    expect(watch.sawLoading).toBe(false)
    const lastUrl = requestsTo(SUMMARY).at(-1)!.url
    const resolveSecond = pendingSummaries.shift()!
    act(() => resolveSecond({ body: summaryFor(lastUrl) }))
    await screen.findByTestId('observation-tiles')
    watch.stop()
    expect(watch.sawPanelLoading).toBe(false)
    expect(watch.sawRefreshing).toBe(false)

    // 4. Switching to another range whose first load is held drops any retained 409 and shows loading.
    cleanup()
    holdNext = false
    serve({
      summary: () =>
        holdNext
          ? new Promise<Answer>((resolve) => {
              pendingSummaries.push(resolve)
            })
          : notCovered(37, coveredFrom),
    })
    mount('/observability?range=7d')
    await screen.findByTestId('observation-not-covered')
    holdNext = true
    fireEvent.click(screen.getByRole('radio', { name: '近 30 天' }))
    await screen.findByTestId('loading-state')
    expect(screen.queryByTestId('observation-not-covered')).toBeNull()
    pendingSummaries.shift()?.(notCovered(37, coveredFrom))
  })

  test('unfinished-units progress bar on "当前" stays mounted without spinner flash during change-frame refetches', async () => {
    const coveredFrom = Date.now() - 3 * DAY
    let holdLive: ((answer: Answer) => void) | null = null
    let holdNext = false
    serve()
    on('GET', `${BASE}/live`, () =>
      holdNext
        ? new Promise<Answer>((resolve) => {
            holdLive = resolve
          })
        : unfinishedRefusal(coveredFrom),
    )

    mount('/observability?range=7d')
    const liveCard = await screen.findByTestId('observation-live')
    const notCoveredEl = await within(liveCard).findByTestId('observation-not-covered')
    const progressEl = within(notCoveredEl).getByRole('progressbar')
    const beforeLiveReqs = requestsTo(`${BASE}/live`).length

    const watch = watchFlicker(liveCard)
    holdNext = true
    await frame({ type: 'observation.changed', changed: [{ scope: 'all', version: 2 }], at: 1 })
    await waitFor(() => expect(requestsTo(`${BASE}/live`)).toHaveLength(beforeLiveReqs + 1))

    // In flight: the exact same progress bar stays mounted inside LiveStrip, zero loading flash.
    expect(within(liveCard).getByTestId('observation-not-covered')).toBe(notCoveredEl)
    expect(within(notCoveredEl).getByRole('progressbar')).toBe(progressEl)
    expect(watch.sawLoading).toBe(false)

    const liveUrl = requestsTo(`${BASE}/live`).at(-1)!.url
    act(() => holdLive!({ body: live({ scope: echoOf(liveUrl) }) }))
    await within(liveCard).findByTestId('observation-live-running')
    watch.stop()
    expect(watch.sawLoading).toBe(false)
  })

  test('statistic job panel keeps its 100% progress bar while fetching the final result after a done frame', async () => {
    serve()
    const current: ObservationJob = running({ progress: { done: 2, total: 4, step: 'units' } })
    let holdJob: ((answer: Answer) => void) | null = null
    let holdNext = false
    on('POST', JOBS, () => ({ body: current }))
    on('GET', `${JOBS}/job-1`, () =>
      holdNext
        ? new Promise<Answer>((resolve) => {
            holdJob = resolve
          })
        : { body: current },
    )

    mount(customPath(20 * DAY, DAY))
    const panel = await screen.findByTestId('observation-job')
    const progressEl = within(panel).getByRole('progressbar')
    expect(progressEl.getAttribute('value')).toBe('50')

    const watch = watchFlicker(document.body)
    holdNext = true
    const finishedAt = Date.now()
    const completed = job({
      state: 'done',
      finishedAt,
      progress: { done: 4, total: 4, step: null },
      result: { summary: jobSummary(requestsTo(JOBS, 'POST')[0]!), actual: null },
    })
    await frame({
      type: 'observation.job',
      id: 'job-1',
      state: 'done',
      done: 4,
      total: 4,
      step: null,
    })
    await waitFor(() => expect(holdJob).not.toBeNull())

    // Waiting on GET /jobs/job-1 for the result: same card & progress bar at 100%, no starting spinner.
    expect(screen.getByTestId('observation-job')).toBe(panel)
    expect(within(panel).getByRole('progressbar')).toBe(progressEl)
    expect(progressEl.getAttribute('value')).toBe('100')
    expect(within(panel).queryByTestId('observation-job-cancel')).toBeNull()
    expect(watch.sawLoading).toBe(false)

    act(() => holdJob!({ body: completed }))
    await screen.findByTestId('observation-tiles')
    watch.stop()
    expect(watch.sawPanelLoading).toBe(false)
  })

  test('deferred fixed-period running job progress never regresses when an older 202 summary response lands after a newer job frame', async () => {
    let summaryCalls = 0
    let holdSlowSummary: ((answer: Answer) => void) | null = null
    serve({
      summary: () => {
        summaryCalls += 1
        if (summaryCalls === 1)
          return {
            status: 202,
            body: { job: running({ id: 'job-9', progress: { done: 1, total: 4, step: 'units' } }) },
          }
        return new Promise<Answer>((resolve) => {
          holdSlowSummary = resolve
        })
      },
    })
    on('GET', `${JOBS}/job-9`, () => ({
      body: running({ id: 'job-9', progress: { done: 1, total: 4, step: 'units' } }),
    }))

    mount('/observability')
    const panel = await screen.findByTestId('observation-job')
    const progressEl = within(panel).getByRole('progressbar')
    expect(progressEl.getAttribute('value')).toBe('25')

    // Start a slow summary refetch via observation.changed, then advance job-9 via WS frame to 75%.
    await frame({ type: 'observation.changed', changed: [{ scope: 'all', version: 2 }], at: 1 })
    await waitFor(() => expect(holdSlowSummary).not.toBeNull())
    await frame({
      type: 'observation.job',
      id: 'job-9',
      state: 'running',
      done: 3,
      total: 4,
      step: 'breakdowns',
    })
    await waitFor(() => expect(progressEl.getAttribute('value')).toBe('75'))

    // The slow 202 summary response now lands with an older progress snapshot (done: 2/4):
    // progress must stay at 75%, never jumping backwards to 50%.
    act(() =>
      holdSlowSummary!({
        status: 202,
        body: { job: running({ id: 'job-9', progress: { done: 2, total: 4, step: 'units' } }) },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.getByTestId('observation-job')).toBe(panel)
    expect(progressEl.getAttribute('value')).toBe('75')
  })

  test('custom-period rerun keeps observation-job-rerunning mounted while a done frame fetches its result instead of flashing the stale banner', async () => {
    serve()
    let posts = 0
    let holdJob2: ((answer: Answer) => void) | null = null
    let holdNext = false
    let job1Body: ObservationJob | null = null
    on('POST', JOBS, (call) => {
      posts += 1
      if (posts === 1) {
        job1Body = job({
          state: 'done',
          stale: true,
          finishedAt: Date.now() - 60_000,
          result: { summary: jobSummary(call, { totals: measures({ units: 10 }) }), actual: null },
        })
        return { body: job1Body }
      }
      return { body: running({ id: 'job-2', progress: { done: 2, total: 4, step: 'units' } }) }
    })
    on('GET', `${JOBS}/job-1`, () => ({ body: job1Body! }))
    on('GET', `${JOBS}/job-2`, () =>
      holdNext
        ? new Promise<Answer>((resolve) => {
            holdJob2 = resolve
          })
        : { body: running({ id: 'job-2', progress: { done: 2, total: 4, step: 'units' } }) },
    )

    mount(customPath(20 * DAY, DAY))
    const stale = await screen.findByTestId('observation-job-stale')
    fireEvent.click(within(stale).getByTestId('observation-job-rerun'))
    const rerunning = await screen.findByTestId('observation-job-rerunning')
    const progressEl = within(rerunning).getByRole('progressbar')

    const watch = watchFlicker(document.body)
    holdNext = true
    await frame({
      type: 'observation.job',
      id: 'job-2',
      state: 'done',
      done: 4,
      total: 4,
      step: null,
    })
    await waitFor(() => expect(holdJob2).not.toBeNull())

    expect(screen.getByTestId('observation-job-rerunning')).toBe(rerunning)
    expect(within(rerunning).getByRole('progressbar')).toBe(progressEl)
    expect(progressEl.getAttribute('value')).toBe('100')
    expect(watch.sawStale).toBe(false)

    act(() =>
      holdJob2!({
        body: job({
          id: 'job-2',
          state: 'done',
          stale: false,
          finishedAt: Date.now(),
          progress: { done: 4, total: 4, step: null },
          result: {
            summary: jobSummary(requestsTo(JOBS, 'POST')[0]!, {
              totals: measures({ units: 15 }),
            }),
            actual: null,
          },
        }),
      }),
    )
    await waitFor(() =>
      expect(screen.getByTestId('observation-tile-units').textContent).toContain('15'),
    )
    watch.stop()
    expect(watch.sawStale).toBe(false)
  })

  test('deferred fixed-period auto-refresh updates numbers in place without popping rerunning or stale banners', async () => {
    let summaryCalls = 0
    let job9Done = false
    let job9Stale = false
    let job10Done = false
    serve({
      summary: () => {
        summaryCalls += 1
        return summaryCalls === 1
          ? { status: 202, body: { job: running({ id: 'job-9' }) } }
          : { status: 202, body: { job: running({ id: 'job-10' }) } }
      },
    })
    on('GET', `${JOBS}/job-9`, () => ({
      body: job9Done
        ? job({
            id: 'job-9',
            state: 'done',
            stale: job9Stale,
            finishedAt: Date.now() - 10_000,
            result: {
              summary: summaryFor(new URL(`http://localhost${SUMMARY}`), {
                totals: measures({ units: 10 }),
              }),
              actual: null,
            },
          })
        : running({ id: 'job-9' }),
    }))
    on('GET', `${JOBS}/job-10`, () => ({
      body: job10Done
        ? job({
            id: 'job-10',
            state: 'done',
            stale: false,
            finishedAt: Date.now(),
            result: {
              summary: summaryFor(new URL(`http://localhost${SUMMARY}`), {
                totals: measures({ units: 12 }),
              }),
              actual: null,
            },
          })
        : running({ id: 'job-10', progress: { done: 2, total: 4, step: 'units' } }),
    }))

    mount('/observability')
    await screen.findByTestId('observation-job')
    job9Done = true
    await frame({
      type: 'observation.job',
      id: 'job-9',
      state: 'done',
      done: 4,
      total: 4,
      step: null,
    })
    await waitFor(() =>
      expect(screen.getByTestId('observation-tile-units').textContent).toContain('10'),
    )

    // Now an auto-refresh change frame arrives: job-9 turns stale and GET /summary hands out job-10.
    // Neither observation-job-rerunning nor observation-job-stale may pop above the numbers.
    const watch = watchFlicker(document.body)
    job9Stale = true
    await frame({ type: 'observation.changed', changed: [{ scope: 'all', version: 2 }], at: 1 })
    await waitFor(() => expect(requestsTo(SUMMARY).length).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(requestsTo(`${JOBS}/job-10`).length).toBeGreaterThanOrEqual(1))
    expect(screen.getByTestId('observation-tile-units').textContent).toContain('10')
    expect(watch.sawRerunning).toBe(false)
    expect(watch.sawStale).toBe(false)

    // When background job-10 finishes, numbers update smoothly in place.
    job10Done = true
    await frame({
      type: 'observation.job',
      id: 'job-10',
      state: 'done',
      done: 4,
      total: 4,
      step: null,
    })
    await waitFor(() =>
      expect(screen.getByTestId('observation-tile-units').textContent).toContain('12'),
    )
    watch.stop()
    expect(watch.sawRerunning).toBe(false)
    expect(watch.sawStale).toBe(false)
  })
})
