// RFC-630 proposal §5 (design/RFC-630-observability-scope-aspect-navigation/) — the page
// "运行观测与统计" (components/observability/ObservationPage.tsx and AggregateView.tsx), rendered
// against a faked server.
//
// Locks: the seven aspect tabs; switching aspect keeps the scope and asks for no new summary, and
// switching the "按…看" dimension asks for it once (RFC-633; requests are counted); a breakdown row
// narrows the scope; with an "only" filter active a row of a dimension inside the run is not a link
// while a capability row is, and keeps the filter; the filter tag clears it; the custom time range
// (applied, refused with an inline error that keeps the range, back to a preset); comparison
// deltas in percentage points for rates and in percent otherwise; platform calls say "not
// applicable" for quality and human; the notes for failed statistics and for a viewer of their own
// tasks (whose owner filter is dropped); an unknown capability says so and offers the level above;
// "right now" is polled every 30 seconds only on the overview, human and stability aspects and
// never with a part filter (fake timers); and "刷新" moves "数据截至".
//
// RFC-630 WP9 carries over the scenarios of the deleted old-page tests (rfc616-process-metrics-page,
// rfc371-v2-run-observability) that the new page still has: the split of each aspect (the cost
// bar's parts and fills, the notes on other reruns and system work with the settings link, the
// cause table with system kinds indented and unpriced rows, the failure codes, the time split, the
// five outcomes); the line under a tile; the improvement hints (order, severity, filled sentences,
// the link to a gate, the subtitle by level); the trend's metric picker and its gaps; the actual
// spend (a lower-bound cost, failed calls, earlier and detached shares, columns by cost or stacked
// by tokens); the comparison row (period, off, a version split and its revision picker, none for a
// workgroup or a type, "r…" for an employee, disabled with one revision, the basis sentences) and a
// comparison in flight; the data notes; an empty window; the layout of the time row; and the names
// of a capability without a source or a deleted one in the scope bar.
//
// Package B's modules are replaced by stand-ins so that this file tests the page alone.
//
// RFC-633 (design/RFC-633-observability-complete-live-statistics): the page listens on
// `/ws/observation`; here the socket is a stand-in that is open and says nothing, so the page
// behaves as with a quiet channel (rfc633-observation-live.test.tsx drives the frames). A custom
// period is computed by a statistic job (POST /jobs, then GET /jobs/:id); switching to another
// "按…看" dimension asks for it once.
//
// The page corrects its own address once it knows the viewer sees only their own tasks; while a
// navigation to another page is pending it is still mounted and must not (the block "leaving").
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
import {
  OBSERVATION_TREND_METRICS,
  PROCESS_CAUSE_GROUPS,
  isObservationPartKind,
  observationModelKey,
  type ObservationActual,
  type ObservationHint,
  type ObservationOnlyKind,
  type ObservationScopeEcho,
  type ObservationSpend,
  type ObservationTrendMetric,
  type ObservationTrendPoint,
  type ObservationType,
} from '@agent-workflow/shared'
import { createQueryClient } from '../src/lib/query-client'
import { dateTime } from '../src/components/observability/observationFormat'
import { ObservationPage } from '../src/components/observability/ObservationPage'
import {
  validateObservationSearch,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import {
  HOUR,
  MINUTE,
  breakdown,
  callPage,
  callRow,
  coverage,
  echo,
  job,
  live,
  measures,
  note,
  partMeasures,
  row,
  scopes,
  stat,
  summary,
  unitRow,
  YUAN,
} from './rfc630-observation-fixtures'
import { workflowDetail, workflowStage } from './rfc630-typed.fixtures'
import { fullAccessActorResponse } from './unexpectedNetwork'

const actorResponse = () => fullAccessActorResponse()

// A quiet, open channel: no frame, and no reconnect to reconcile.
vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connected: true, connectionEpoch: 0 }),
}))

vi.mock('@/components/observability/StageOverview', () => ({
  StageOverview: () => <div data-testid="stage-overview-stub" />,
}))
vi.mock('@/components/observability/CapabilityCards', () => ({
  CapabilityCards: () => <div data-testid="capability-cards-stub" />,
  ScopeFacts: () => null,
}))
vi.mock('@/components/observability/UnitView', () => ({
  UnitView: (props: { search: ObservationSearch }) => (
    <div data-testid="unit-view-stub">{props.search.unit}</div>
  ),
}))
// The type columns of the tables are not under test here; the texts of a wrapper's own numbers,
// which the wrapper card shares with them, stay the real ones.
vi.mock('@/components/observability/typeColumns', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  stageTypeColumns: () => [],
  capabilityTypeColumns: () => [],
}))

const BASE = '/api/observability'
const SUMMARY = `${BASE}/summary`
const LIVE = `${BASE}/live`

interface Call {
  readonly method: string
  readonly url: URL
  /** The JSON body of a POST. */
  readonly body?: unknown
}
const calls: Call[] = []
type Answer = { status?: number; body: unknown }
/** A handler may hold its answer back (a Promise) to keep a request in flight. */
type Handler = (call: Call) => Answer | Promise<Answer>
const handlers = new Map<string, Handler>()
const get = (path: string, handler: Handler) => handlers.set(`GET ${path}`, handler)
const post = (path: string, handler: Handler) => handlers.set(`POST ${path}`, handler)
const requestsTo = (path: string, method = 'GET') =>
  calls.filter((call) => call.url.pathname === path && call.method === method)

/** The scope a request asked for, echoed the way the server echoes it. */
function echoOf(url: URL, name = '需求开发'): ObservationScopeEcho {
  const query = url.searchParams
  const type = (query.get('type') ?? null) as ObservationType | null
  const capability = query.get('capability')
  const onlyKind = query.get('onlyKind') as ObservationOnlyKind | null
  const only = query.get('only')
  return echo({
    type,
    capability:
      capability === null || type === null ? null : { type, id: capability, name, deleted: false },
    only: onlyKind === null || only === null ? null : { kind: onlyKind, key: only, label: null },
  })
}

/** The window a request asked for, as the server echoes it, and the server's clock. */
function windowOf(url: URL) {
  return {
    asOf: Date.now(),
    from: Number(url.searchParams.get('from')),
    to: Number(url.searchParams.get('to')),
  }
}

/** A summary of the scope asked for; a part filter makes it part grain. */
function summaryFor(url: URL, over: Parameters<typeof summary>[0] = {}) {
  const scope = echoOf(url)
  const part = scope.only !== null && isObservationPartKind(scope.only.kind)
  return summary({
    scope,
    ...windowOf(url),
    grain: part ? 'part' : 'unit',
    runsAre:
      part && scope.only?.kind !== 'stage' && scope.only?.kind !== 'cause' ? 'calls' : 'executions',
    totals: part ? partMeasures() : measures(),
    ...over,
  })
}

function serve(over: { summary?: Handler } = {}) {
  get(`${BASE}/scopes`, () => ({ body: scopes() }))
  get(SUMMARY, over.summary ?? ((call) => ({ body: summaryFor(call.url) })))
  get(LIVE, (call) => ({ body: live({ scope: echoOf(call.url) }) }))
  get(`${BASE}/actual`, (call) => ({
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
  get(`${BASE}/units`, (call) => ({
    body: {
      scope: echoOf(call.url),
      viewerScope: 'all',
      identities: [],
      coverage: coverage(),
      ...windowOf(call.url),
      items: [],
      total: 0,
      page: 1,
      pageSize: 25,
      stageLabels: {},
    },
  }))
  // RFC-633 §9: a custom period's statistic job — done at once with the summary of what was asked.
  post(`${BASE}/jobs`, (call) => ({ body: doneJob(call) }))
  get(`${BASE}/jobs/job-1`, () => ({ body: lastJob ?? job() }))
}

/** The job the server last handed back; GET /jobs/job-1 answers with it. */
let lastJob: ReturnType<typeof job> | null = null

/** A finished job whose result is the summary of the custom period the POST asked for. */
function doneJob(call: Call, over: Parameters<typeof summary>[0] = {}) {
  const asked = call.body as { from: number; to: number; type?: string; capability?: string }
  const url = new URL('http://localhost/api/observability/summary')
  for (const [key, value] of Object.entries(asked))
    if (value !== undefined) url.searchParams.set(key, String(value))
  lastJob = job({
    state: 'done',
    finishedAt: Date.now(),
    progress: { done: 4, total: 4, step: null },
    result: { summary: summaryFor(url, over), actual: null },
  })
  return lastJob
}

function mount(
  initial: string,
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
  /** Keeps a navigation to another page pending, this page still mounted, until it opens. */
  destinationGate?: Promise<void>,
) {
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
    createRoute({
      getParentRoute: () => root,
      path,
      component: () => <p>{path}</p>,
      ...(destinationGate === undefined ? {} : { beforeLoad: () => destinationGate }),
    }),
  )
  const router = createRouter({
    routeTree: root.addChildren([page, ...others]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as AnyRouter} />
    </QueryClientProvider>,
  )
  return router
}

const searchOf = (router: AnyRouter) => router.state.location.search as ObservationSearch
const tab = (name: string) => screen.getByRole('tab', { name })

function pick(comboboxName: string, optionName: string) {
  fireEvent.click(screen.getByRole('combobox', { name: comboboxName }))
  fireEvent.mouseDown(within(screen.getByRole('listbox')).getByRole('option', { name: optionName }))
}

const DAY = 24 * HOUR
const tileOf = (metric: string) => screen.getByTestId(`observation-tile-${metric}`)

/** The parts of the bar named `name`: each part's accessible name and its fill. */
function barParts(name: string): [string | null, string | undefined][] {
  return within(screen.getByRole('group', { name }))
    .getAllByRole('button')
    .map((part): [string | null, string | undefined] => [
      part.getAttribute('aria-label'),
      /viz-fill--(\S+)/.exec(part.className)?.[1],
    ])
}

/** The body rows of a table: the row header, then each cell. */
function bodyRows(table: HTMLElement): (string | null)[][] {
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((line) => [
      within(line).getByRole('rowheader').textContent,
      ...within(line)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ])
}

/** What each column of the chart named `name` says after its label: its value, or no sample. */
const columnValues = (name: string) =>
  within(screen.getByRole('group', { name }))
    .getAllByRole('button')
    .map((column) => column.getAttribute('aria-label')?.split(': ')[1])

/** The query string of a link's href. */
const hrefQuery = (link: HTMLElement) =>
  new URL(link.getAttribute('href') ?? '', 'http://localhost').searchParams

/** The labels of the open listbox's options (without the selected one's check mark). */
const optionLabels = () =>
  within(screen.getByRole('listbox'))
    .getAllByRole('option')
    .map((option) => option.querySelector('.select__option-label')?.textContent)

beforeEach(async () => {
  setBaseUrl('http://localhost')
  setToken('test-token')
  await i18n.changeLanguage('zh-CN')
  calls.length = 0
  handlers.clear()
  lastJob = null
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  setToken('')
})

describe('RFC-630 page: aspects and requests', () => {
  test('seven aspect tabs, the overview first', async () => {
    serve()
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(screen.getAllByRole('tab').map((element) => element.textContent)).toEqual([
      '概况',
      '成本',
      '效率',
      '质量',
      '人工介入',
      '稳定性',
      '明细',
    ])
    expect(tab('概况').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel')).toBeTruthy()
  })

  // RFC-633 §8.4: the summary carries the dimension the "按…看" card shows; picking another one asks
  // for it once — and only then — while switching aspect asks for nothing.
  test('switching aspect keeps the scope and asks for no new summary; another dimension is asked for once', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          breakdowns: {
            stage: breakdown('stage', [
              row('code', {
                label: '编码',
                stage: { kind: 'agent-single', parentKey: null, order: 1, removed: false },
              }),
            ]),
            agent: breakdown('agent', [row('agent-1', { label: 'coder' })]),
            model: breakdown('model', [
              row(observationModelKey('rt-1', 'opus'), { label: 'opus' }),
            ]),
          },
        }),
      }),
    })
    const router = mount('/observability?type=workflow&cap=wf-1')
    await screen.findByTestId('observation-tiles')
    expect(requestsTo(SUMMARY)).toHaveLength(1)

    fireEvent.click(tab('成本'))
    await waitFor(() => expect(searchOf(router).aspect).toBe('cost'))
    expect(searchOf(router)).toMatchObject({ type: 'workflow', cap: 'wf-1' })
    await screen.findByTestId('observation-breakdown')
    expect(requestsTo(SUMMARY)).toHaveLength(1)
    // Stage and cause always come; nothing else was asked for by the first request.
    expect(requestsTo(SUMMARY)[0]!.url.searchParams.get('breakdowns')).toBe(',')

    pick('按…看', 'Agent')
    await waitFor(() => expect(searchOf(router).by).toBe('agent'))
    await waitFor(() =>
      expect(within(screen.getByTestId('observation-breakdown')).getByText('coder')).toBeTruthy(),
    )
    expect(requestsTo(SUMMARY)).toHaveLength(2)
    expect(requestsTo(SUMMARY)[1]!.url.searchParams.get('breakdowns')).toBe('agent')
    // The aspect follows the dimension in the address: nothing more to ask for.
    fireEvent.click(tab('效率'))
    await waitFor(() => expect(searchOf(router).aspect).toBe('time'))
    expect(requestsTo(SUMMARY)).toHaveLength(2)
  })

  test('a breakdown row narrows the scope', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          breakdowns: {
            type: breakdown('type', [
              row('workflow'),
              row('workgroup', { measures: measures({ costNano: YUAN }) }),
            ]),
          },
        }),
      }),
    })
    const router = mount('/observability?aspect=cost')
    const table = await screen.findByTestId('observation-breakdown-table')
    fireEvent.click(within(table).getByRole('link', { name: '工作流' }))
    await waitFor(() => expect(searchOf(router).type).toBe('workflow'))
    expect(searchOf(router).aspect).toBe('cost')
  })
})

describe('RFC-630 page: the "only" filter', () => {
  const filtered = (call: Call) => ({
    body: summaryFor(call.url, {
      breakdowns: {
        capability: breakdown('capability', [
          row('workflow:wf-1', {
            capability: { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false },
            drill: true,
            measures: partMeasures(),
          }),
        ]),
        model: breakdown('model', [
          row(observationModelKey('rt-1', 'opus'), {
            label: 'opus',
            drill: false,
            measures: partMeasures(),
            model: {
              runtimeKey: 'rt-1',
              runtimeName: 'Claude',
              protocol: 'claude-code',
              model: 'opus',
            },
          }),
        ]),
      },
    }),
  })

  test('a capability row is a link that keeps the filter; a row inside the run is not', async () => {
    serve({ summary: filtered })
    const router = mount('/observability?aspect=cost&type=workflow&only=agent:agent-1')
    const table = await screen.findByTestId('observation-breakdown-table')
    // The capability row moves the scope and keeps "only this agent".
    fireEvent.click(within(table).getByRole('link', { name: '需求开发' }))
    await waitFor(() => expect(searchOf(router).cap).toBe('wf-1'))
    expect(searchOf(router).only).toBe('agent:agent-1')
  })

  test('with a filter active the rows of another dimension inside the run are locked', async () => {
    serve({ summary: filtered })
    mount('/observability?aspect=cost&type=workflow&only=agent:agent-1&by=model')
    const table = await screen.findByTestId('observation-breakdown-table')
    expect(within(table).getByText('opus')).toBeTruthy()
    expect(
      within(table)
        .queryAllByRole('link')
        .filter((link) => link.textContent === 'opus'),
    ).toEqual([])
    expect(screen.getByTestId('observation-breakdown-locked').textContent).toContain(
      '先取消当前的“只看”',
    )
  })

  test('the filter tag clears the filter', async () => {
    serve({ summary: filtered })
    const router = mount('/observability?aspect=cost&type=workflow&only=agent:agent-1')
    await screen.findByTestId('observation-breakdown')
    const bar = screen.getByTestId('observation-scope-bar')
    expect(bar.textContent).toContain('只看Agent：agent-1')
    fireEvent.click(within(bar).getByRole('button', { name: /取消只看/ }))
    await waitFor(() => expect(searchOf(router).only).toBeUndefined())
    expect(searchOf(router)).toMatchObject({ aspect: 'cost', type: 'workflow' })
  })
})

describe('RFC-630 page: time and comparison', () => {
  test('a custom range is applied, a wrong one is refused in the row, and a preset brings it back', async () => {
    // RFC-633: the range lies inside the 366-day retention at this moment, whenever this runs.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-02-01T09:00:00'))
    serve()
    const router = mount('/observability')
    await screen.findByTestId('observation-tiles')
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }))
    const from = screen.getByTestId('observation-range-from')
    const to = screen.getByTestId('observation-range-to')

    // The end before the start: said in the row, the range on screen unchanged.
    fireEvent.change(from, { target: { value: '2026-01-10T00:00' } })
    fireEvent.change(to, { target: { value: '2026-01-01T00:00' } })
    fireEvent.click(screen.getByRole('button', { name: '应用' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      '结束时间要晚于开始时间（晚于现在的结束时间按现在算）。',
    )
    expect(searchOf(router).range).toBe('30d')

    fireEvent.change(to, { target: { value: '2026-01-20T12:30' } })
    fireEvent.click(screen.getByRole('button', { name: '应用' }))
    await waitFor(() => expect(searchOf(router).range).toBe('custom'))
    expect(searchOf(router).from).toBe(new Date('2026-01-10T00:00').getTime())
    expect(searchOf(router).to).toBe(new Date('2026-01-20T12:30').getTime())
    // RFC-633 §9: a custom period is computed by a statistic job, asked for with its two ends.
    await waitFor(() =>
      expect(
        requestsTo(`${BASE}/jobs`, 'POST').some(
          (call) =>
            (call.body as { from?: number }).from === new Date('2026-01-10T00:00').getTime(),
        ),
      ).toBe(true),
    )
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: '近 7 天' }))
    await waitFor(() => expect(searchOf(router).range).toBe('7d'))
    expect(searchOf(router).from).toBeUndefined()
    expect(searchOf(router).to).toBeUndefined()
  })

  test('comparison deltas: percentage points for rates, percent otherwise, counts without a verdict', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          compare: { mode: 'period', split: null, baselineUnits: 8 },
          baseline: measures({
            units: 8,
            statuses: { succeeded: 4, failed: 4, canceled: 1, interrupted: 0, active: 0 },
            costNano: 1.6 * YUAN,
          }),
        }),
      }),
    })
    mount('/observability?compare=period')
    await screen.findByTestId('observation-tiles')
    // 6 ÷ 9 against 4 ÷ 9: 22 points better.
    expect(screen.getByTestId('observation-tile-successRate').textContent).toContain(
      '升 22 个百分点 · 较上一期（变好）',
    )
    // ¥2 against ¥1.60: 25% more, worse.
    expect(screen.getByTestId('observation-tile-costNano').textContent).toContain(
      '升 25% · 较上一期（变差）',
    )
    // A count moves without being called better or worse.
    const units = screen.getByTestId('observation-tile-units').textContent ?? ''
    expect(units).toContain('升 25% · 较上一期')
    expect(units).not.toContain('变好')
    expect(units).not.toContain('变差')
    expect(screen.getByTestId('observation-compare-basis').textContent).toContain('8')
  })
})

describe('RFC-630 page: states and notes', () => {
  test('platform calls: quality and human are not applicable', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          grain: 'part',
          runsAre: 'calls',
          totals: partMeasures(),
          notApplicable: { quality: 'platform', human: 'platform' },
        }),
      }),
    })
    const router = mount('/observability?type=platform&aspect=quality')
    expect((await screen.findByTestId('observation-not-applicable')).textContent).toContain(
      '任务之外的平台调用没有运行、评审与人工门，这个面不适用。',
    )
    fireEvent.click(tab('人工介入'))
    await waitFor(() => expect(searchOf(router).aspect).toBe('human'))
    expect(screen.getByTestId('observation-not-applicable')).toBeTruthy()
    fireEvent.click(tab('成本'))
    await screen.findByTestId('observation-tiles')
    expect(screen.queryByTestId('observation-not-applicable')).toBeNull()
  })

  // RFC-633: no note says "only the newest N" — every unit is counted — but the units whose
  // statistics could not be computed are counted in the notes.
  test('failed statistics and a viewer of their own tasks are said once, at the top; the owner filter goes', async () => {
    get(`${BASE}/scopes`, () => ({ body: scopes({ viewerScope: 'own' }) }))
    get(SUMMARY, (call) => ({
      body: summaryFor(call.url, {
        viewerScope: 'own',
        note: note({ unitsWithoutRuntime: 3 }),
        coverage: coverage({ failedUnits: 2 }),
      }),
    }))
    get(LIVE, (call) => ({ body: live({ scope: echoOf(call.url), viewerScope: 'own' }) }))
    const router = mount('/observability?only=owner:u-1')
    await waitFor(() => expect(searchOf(router).only).toBeUndefined())
    const notes = await screen.findByTestId('observation-notes')
    expect(notes.textContent).toContain('你只能看到自己发起或参与的任务与交办。')
    expect(notes.textContent).not.toContain('超出上限')
    expect(notes.textContent).not.toContain('最近的 2,000 个')
    expect(notes.textContent).toContain('有 3 个任务与交办没有运行时长记录，不进时间拆分。')
    // Takeover review (2026-12-02), F-F7: the count is of the whole installation — the sentence
    // used to read as if it were of the scope and time range on screen.
    expect(notes.textContent).toContain(
      '整个系统里有 2 个任务或交办的统计没能算出（不限于这里的范围与时间段）',
    )
    expect(screen.getAllByTestId('observation-notes')).toHaveLength(1)
    // Once the viewer is known, the statistics on screen are asked for without the owner filter.
    expect(requestsTo(SUMMARY).at(-1)!.url.searchParams.get('onlyKind')).toBeNull()
    // Per-person breakdowns are not offered to this viewer.
    fireEvent.click(screen.getByRole('combobox', { name: '按…看' }))
    const options = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((option) => option.textContent)
    expect(options).not.toContain('发起人')
  })

  test('an unknown capability says so and offers the level above', async () => {
    serve({
      summary: () => ({
        status: 404,
        body: { error: { code: 'not-found', message: 'not found' } },
      }),
    })
    // The app's own query defaults, which retry a failure once (B11.3: a 404 is an answer).
    const router = mount('/observability?type=workflow&cap=missing', createQueryClient())
    const notice = await screen.findByTestId('observation-not-found')
    expect(requestsTo(SUMMARY)).toHaveLength(1)
    // A capability that never ran reads the same as one that does not exist: the text covers both.
    expect(notice.textContent).toContain(
      '这个能力没有可以观测的运行：它可能还没有运行过，也可能不存在或你无权查看。',
    )
    // Implementation gate, round 2: nothing names the capability, and the bar must not show its
    // raw id — it says what kind of thing the address points at.
    const bar = screen.getByTestId('observation-scope-bar')
    expect(bar.textContent).toContain('这个工作流')
    expect(bar.textContent).not.toContain('missing')
    fireEvent.click(within(notice).getByRole('link', { name: '回到上一层' }))
    await waitFor(() => expect(searchOf(router).cap).toBeUndefined())
    expect(searchOf(router).type).toBe('workflow')
  })

  test('one unit renders the unit view, with one sentence instead of the time row', async () => {
    serve()
    get(`${BASE}/units/workflow/task-9`, () => ({
      status: 404,
      body: { error: { code: 'not-found', message: 'not found' } },
    }))
    mount('/observability?type=workflow&unit=task-9')
    expect((await screen.findByTestId('unit-view-stub')).textContent).toBe('task-9')
    expect(screen.getByTestId('observation-time-row').textContent).toContain('没有时间范围')
    expect(requestsTo(SUMMARY)).toHaveLength(0)
  })
})

describe('RFC-630 page: leaving it is never undone by the correction of its address', () => {
  function gate() {
    let open = () => {}
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    return { opened, open: () => act(async () => open()) }
  }

  /** Who the viewer is comes with the scopes; the case decides when they arrive. */
  async function openWaitingForTheViewer() {
    const viewer = gate()
    const destination = gate()
    serve()
    get(`${BASE}/scopes`, async () => {
      await viewer.opened
      return { body: scopes({ viewerScope: 'own' }) }
    })
    const router = mount('/observability?only=owner:u-1', undefined, destination.opened)
    await screen.findByTestId('observation-page')
    await waitFor(() => {
      expect(router.state.status).toBe('idle')
      expect(router.state.resolvedLocation?.href).toBe(router.state.location.href)
    })
    // The address as the router spells it, with the defaults of the search filled in.
    const start = router.history.location.href
    expect(start).toContain('only=owner')
    const askedWithoutOwner = () =>
      requestsTo(SUMMARY).some((call) => !call.url.searchParams.has('onlyKind'))
    expect(askedWithoutOwner()).toBe(false)
    // Every URL written from now on, so a bounce shows even if something later repairs it.
    const written: string[] = []
    router.history.subscribe(({ location }) => written.push(location.href))
    return {
      router,
      start,
      written,
      async viewerArrives() {
        await viewer.open()
        // The commit that learns who the viewer is asks for the summary without the owner filter.
        await waitFor(() => expect(askedWithoutOwner()).toBe(true))
      },
      openDestination: destination.open,
    }
  }

  function expectCorrected(href: string | undefined) {
    const url = new URL(href ?? '', 'http://localhost')
    expect(url.pathname).toBe('/observability')
    expect(url.searchParams.has('only')).toBe(false)
  }

  test('the viewer arriving while another page loads writes nothing', async () => {
    const { router, written, viewerArrives, openDestination } = await openWaitingForTheViewer()

    act(() => router.history.push('/settings'))
    await viewerArrives()
    expect(written).toEqual(['/settings'])

    await openDestination()
    expect(await screen.findByText('/settings')).toBeTruthy()
    expect(written).toEqual(['/settings'])
  })

  test('the same viewer does correct the address while the user stays', async () => {
    const { written, viewerArrives } = await openWaitingForTheViewer()

    await viewerArrives()
    await waitFor(() => expect(written).toHaveLength(1))
    expectCorrected(written[0])
  })

  test('a user who turns back before the other page has loaded still gets the correction', async () => {
    const { router, start, written, viewerArrives } = await openWaitingForTheViewer()

    act(() => router.history.push('/settings'))
    await viewerArrives()
    act(() => router.history.back())

    await waitFor(() => expect(written).toHaveLength(3))
    expect(written.slice(0, 2)).toEqual(['/settings', start])
    expectCorrected(written[2])
  })
})

// Implementation gate, round 2: for one unit the header shows when the unit's own answer was
// computed, and while the unit has not ended that answer is polled — the header follows it.
describe('RFC-630 page: the header of one unit', () => {
  test('"数据截至" is the unit answer’s time and follows the answer polled every 30 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-11-20T09:00:00'))
    serve()
    let computedAt = new Date('2026-11-20T08:58:00').getTime()
    get(`${BASE}/units/workflow/task-9`, () => ({
      body: {
        asOf: computedAt,
        scope: echo({
          type: 'workflow',
          capability: { type: 'workflow', id: 'wf-1', name: 'Flow', deleted: false },
          unit: { type: 'workflow', id: 'task-9', name: 'Task nine', taskId: 'task-9' },
        }),
        viewerScope: 'all',
        identities: [],
        // Still running: the answer is asked for again every 30 seconds.
        unit: unitRow({ unitId: 'task-9', status: 'active' }),
        note: note(),
      },
    }))
    mount('/observability?type=workflow&unit=task-9')
    const asOf = (at: number) => `数据截至 ${dateTime(at, 'zh-CN')}`
    await waitFor(() =>
      expect(screen.getByTestId('observation-as-of').textContent).toBe(asOf(computedAt)),
    )
    const asked = requestsTo(`${BASE}/units/workflow/task-9`).length

    computedAt = new Date('2026-11-20T09:07:00').getTime()
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    await waitFor(() =>
      expect(screen.getByTestId('observation-as-of').textContent).toBe(asOf(computedAt)),
    )
    expect(requestsTo(`${BASE}/units/workflow/task-9`).length).toBeGreaterThan(asked)
    // No summary is asked for at the unit level.
    expect(requestsTo(SUMMARY)).toHaveLength(0)
  })
})

describe('RFC-630 page: right now and refresh', () => {
  test('"right now" is polled every 30 s on overview, human and stability only, never under a part filter', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    serve()
    const router = mount('/observability?type=workflow&cap=wf-1')
    await screen.findByTestId('observation-live')
    await waitFor(() => expect(requestsTo(LIVE)).toHaveLength(1))
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(requestsTo(LIVE)).toHaveLength(2)

    fireEvent.click(tab('成本'))
    await waitFor(() => expect(searchOf(router).aspect).toBe('cost'))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(requestsTo(LIVE)).toHaveLength(2)

    fireEvent.click(tab('人工介入'))
    await waitFor(() => expect(requestsTo(LIVE).length).toBeGreaterThan(2))
    const human = requestsTo(LIVE).length
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(requestsTo(LIVE)).toHaveLength(human + 1)

    // A part filter: "right now" is not shown and not asked for.
    await act(() =>
      router.navigate({
        to: '/observability',
        search: { ...searchOf(router), only: 'agent:agent-1' } as never,
      }),
    )
    const before = requestsTo(LIVE).length
    await act(() => vi.advanceTimersByTimeAsync(90_000))
    expect(requestsTo(LIVE)).toHaveLength(before)
    expect(
      requestsTo(LIVE).every((call) => call.url.searchParams.get('onlyKind') !== 'agent'),
    ).toBe(true)
  })

  test('"刷新" moves "数据截至" and asks for the statistics up to the new moment', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-11-20T09:00:00'))
    serve()
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    const before = screen.getByTestId('observation-as-of').textContent
    const firstTo = requestsTo(SUMMARY)[0]!.url.searchParams.get('to')
    vi.setSystemTime(new Date('2026-11-20T11:30:00'))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() =>
      expect(screen.getByTestId('observation-as-of').textContent).not.toBe(before),
    )
    await waitFor(() => expect(requestsTo(SUMMARY).length).toBeGreaterThan(1))
    expect(Number(requestsTo(SUMMARY).at(-1)!.url.searchParams.get('to'))).toBeGreaterThan(
      Number(firstTo),
    )
  })

  // B1 (AC-22): a custom range that already ended keeps its window on refresh, so its keys did not
  // change; what started in it may still be running, so its statistics must be read again — and
  // "数据截至" is when the numbers on screen were computed, the response's `asOf`, not the anchor.
  // RFC-633: its statistics are a job's: "刷新" asks for the job of the same window again.
  test('a custom range that already ended: "刷新" asks for its statistics again; "数据截至" is the result’s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-11-20T09:00:00'))
    const from = new Date('2026-11-01T00:00:00').getTime()
    const to = new Date('2026-11-10T00:00:00').getTime()
    let computedAt = new Date('2026-11-20T08:59:00').getTime()
    serve()
    post(`${BASE}/jobs`, (call) => ({ body: doneJob(call, { asOf: computedAt }) }))
    mount(`/observability?range=custom&from=${from}&to=${to}`)
    await screen.findByTestId('observation-tiles')
    const asOf = (at: number) => `数据截至 ${dateTime(at, 'zh-CN')}`
    // When the summary was computed, not where the window ends.
    expect(screen.getByTestId('observation-as-of').textContent).toBe(asOf(computedAt))
    const jobs = () => requestsTo(`${BASE}/jobs`, 'POST')
    expect(jobs()).toHaveLength(1)
    // A custom period never reads the summary directly.
    expect(requestsTo(SUMMARY)).toHaveLength(0)

    vi.setSystemTime(new Date('2026-11-20T11:30:00'))
    computedAt = new Date('2026-11-20T11:30:00').getTime()
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(jobs()).toHaveLength(2))
    // The same window, asked again.
    for (const call of jobs()) expect(call.body).toMatchObject({ from, to })
    await waitFor(() =>
      expect(screen.getByTestId('observation-as-of').textContent).toBe(asOf(computedAt)),
    )
  })
})

// B8 (implementation gate): the scope echo carries no time, so the old range's numbers stood under
// the new range's label while it loaded.
describe('RFC-630 page: another time range', () => {
  test('while it loads the page shows that it computes, never the previous range’s numbers', async () => {
    let release: () => void = () => {}
    serve({
      summary: (call) => {
        const span =
          Number(call.url.searchParams.get('to')) - Number(call.url.searchParams.get('from'))
        // The last 7 days: 4 units, held back until released.
        return span !== 7 * DAY
          ? { body: summaryFor(call.url) }
          : new Promise<Answer>((resolve) => {
              release = () =>
                resolve({ body: summaryFor(call.url, { totals: measures({ units: 4 }) }) })
            })
      },
    })
    const router = mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(within(tileOf('units')).getByText('10')).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: '近 7 天' }))
    await waitFor(() => expect(searchOf(router).range).toBe('7d'))
    expect(await screen.findByText('正在计算…')).toBeTruthy()
    expect(screen.queryByTestId('observation-tiles')).toBeNull()

    release()
    await waitFor(() => expect(within(tileOf('units')).getByText('4')).toBeTruthy())
  })

  // The other half (implementation gate, round 2): "刷新" on the same range asks for a window that
  // ends a little later. The numbers of a moment ago stay, with the sign that they are being read
  // again — the page does not blank on every refresh.
  test('a refresh of the same range keeps the numbers on screen and says it is refreshing', async () => {
    let held: (() => void) | null = null
    let answers = 0
    serve({
      summary: (call) => {
        answers += 1
        const body = summaryFor(call.url, { totals: measures({ units: answers === 1 ? 10 : 12 }) })
        return answers === 1
          ? { body }
          : new Promise<Answer>((resolve) => {
              held = () => resolve({ body })
            })
      },
    })
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(within(tileOf('units')).getByText('10')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(held).not.toBeNull())
    // Still the reading of a moment ago, and the header says it is being replaced.
    expect(within(tileOf('units')).getByText('10')).toBeTruthy()
    expect(screen.queryByText('正在计算…')).toBeNull()
    expect(screen.getByText('正在刷新…')).toBeTruthy()

    held!()
    await waitFor(() => expect(within(tileOf('units')).getByText('12')).toBeTruthy())
    await waitFor(() => expect(screen.queryByText('正在刷新…')).toBeNull())
  })

  // Implementation gate, rounds 2 and 3: after another filter the records' table kept its previous
  // rows with no sign that they were being replaced.
  test('the records table: another filter says it is refreshing until the new rows arrive', async () => {
    let held: (() => void) | null = null
    serve()
    get(`${BASE}/units`, (call) => {
      const body = {
        scope: echoOf(call.url),
        viewerScope: 'all',
        identities: [],
        ...windowOf(call.url),
        items: [],
        total: 0,
        page: 1,
        pageSize: 25,
        truncated: false,
        stageLabels: {},
      }
      return call.url.searchParams.get('status') !== 'failed'
        ? { body }
        : new Promise<Answer>((resolve) => {
            held = () => resolve({ body })
          })
    })
    const router = mount('/observability?aspect=records')
    await waitFor(() => expect(requestsTo(`${BASE}/units`)).toHaveLength(1))
    await waitFor(() => expect(screen.queryByText('正在刷新…')).toBeNull())

    await act(() =>
      router.navigate({
        to: '/observability',
        search: { ...searchOf(router), status: 'failed' } as never,
      }),
    )
    await waitFor(() => expect(held).not.toBeNull())
    expect(screen.getByText('正在刷新…')).toBeTruthy()
    held!()
    await waitFor(() => expect(screen.queryByText('正在刷新…')).toBeNull())
  })
})

// Implementation gate, rounds 2 and 3: a row of the call table opened its unit without the
// capability, so the way back up from the unit had lost the capability's own comparison.
describe('RFC-630 page: a call row leads to its unit', () => {
  const linkOf = async () => {
    const table = await screen.findByRole('table', { name: '调用' })
    return within(table).getByRole('link', { name: '实现登录' })
  }
  const queryOf = (link: HTMLElement) =>
    Object.fromEntries(new URL(link.getAttribute('href') ?? '', 'http://localhost').searchParams)

  test('inside one capability the address keeps that capability; above it, none', async () => {
    serve()
    get(`${BASE}/calls`, (call) => ({
      body: callPage([callRow()], { scope: echoOf(call.url) }),
    }))
    mount('/observability?aspect=records&type=workflow&cap=wf-1&only=agent:agent-1')
    expect(queryOf(await linkOf())).toMatchObject({ type: 'workflow', cap: 'wf-1', unit: 'task-1' })
    cleanup()

    mount('/observability?aspect=records&type=workflow&only=agent:agent-1')
    const above = queryOf(await linkOf())
    expect(above).toMatchObject({ type: 'workflow', unit: 'task-1' })
    expect(above.cap).toBeUndefined()
  })
})

describe('RFC-630 page: the split of each aspect', () => {
  // Locks the split card beside the trend (ObservationSplit.tsx): the cost bar's parts with their
  // tokens, cost, share and the fill of their cause; the notes on other reruns and system work,
  // with an unknown kind shown raw and the link to Settings › 系统 Agent; the cause table with the
  // system kinds indented under 系统工作 and unpriced rows; nothing to explain when neither other
  // reruns nor system work spent tokens; the failure codes; the time split; the five outcomes.
  // Carries over the split scenarios of the deleted old-page tests (RFC-630 WP9).
  const SPENT = {
    first: 1000,
    'review-rework': 400,
    'clarify-rerun': 200,
    'auto-retry': 100,
    'other-rerun': 100,
    system: 200,
  } as const
  // ¥1 per thousand tokens, so every cost reads off its tokens; 2,000 tokens in all.
  const byCause = measures({
    causes: PROCESS_CAUSE_GROUPS.map((cause) => ({
      cause,
      tokens: SPENT[cause],
      costNano: SPENT[cause] * (YUAN / 1000),
      runs: 1,
      activeMs: HOUR,
    })),
    system: [
      { kind: 'memory-distill', tokens: 160, costNano: 0.16 * YUAN, calls: 2 },
      { kind: 'custom-kind', tokens: 40, costNano: 0.04 * YUAN, calls: 1 },
    ],
  })

  test('cost: each cause is a part with its tokens, cost and share, in the colour of the cause; notes and table follow', async () => {
    serve({ summary: (call) => ({ body: summaryFor(call.url, { totals: byCause }) }) })
    mount('/observability?aspect=cost&type=workflow&cap=wf-1')
    await screen.findByTestId('observation-split-causes')
    expect(barParts('Token 花在哪里')).toEqual([
      ['首次执行: 1K · ¥1.00 · 50%', 'cat-1'],
      ['评审返工: 400 · ¥0.40 · 20%', 'cat-2'],
      ['反问后续跑: 200 · ¥0.20 · 10%', 'cat-3'],
      ['失败重试: 100 · ¥0.10 · 5%', 'cat-4'],
      ['其它重跑: 100 · ¥0.10 · 5%', 'other'],
      ['系统工作: 200 · ¥0.20 · 10%', 'cat-5'],
    ])

    // What other reruns are, what the system work was (an unknown kind by its raw name), and
    // where it is set up.
    const notes = screen.getByTestId('observation-cause-notes')
    const lines = Array.from(notes.querySelectorAll('p')).map((line) => line.textContent)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe(
      '其它重跑：上游环节重跑后，下游的旧结果作废被重新派发；包装器跑完之后又接着跑；以及人工重试、任务中断恢复后的再次执行。',
    )
    expect(lines[1]).toBe(
      '系统工作：平台替任务发起的模型调用，不是环节在执行。这里是：记忆提取 160、custom-kind 40。',
    )
    expect(lines[2]).toContain(
      '这些内置 Agent 用哪个运行时、记忆提取对哪些任务和事件生效，都在“设置 › 系统 Agent”里调整。',
    )
    expect(
      within(notes).getByRole('link', { name: '打开系统 Agent 设置' }).getAttribute('href'),
    ).toBe('/settings?tab=systemAgents')

    // The table: every cause, and the system kinds as indented rows right under 系统工作.
    const table = screen.getByRole('table', { name: 'Token 按执行原因' })
    expect(bodyRows(table)).toEqual([
      ['首次执行', '1K', '¥1.00', '50%'],
      ['评审返工', '400', '¥0.40', '20%'],
      ['反问后续跑', '200', '¥0.20', '10%'],
      ['失败重试', '100', '¥0.10', '5%'],
      ['其它重跑', '100', '¥0.10', '5%'],
      ['系统工作', '200', '¥0.20', '10%'],
      ['记忆提取', '160', '¥0.16', '8%'],
      ['custom-kind', '40', '¥0.04', '2%'],
    ])
    expect(
      within(table)
        .getAllByRole('rowheader')
        .filter((header) => header.classList.contains('observation-agg__indent'))
        .map((header) => header.textContent),
    ).toEqual(['记忆提取', 'custom-kind'])
  })

  test('cost with unpriced calls: a slice with tokens is "未定价" or "¥x 起", one without tokens is ¥0.00', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          totals: measures({
            unpricedCalls: 2,
            costNano: 0.6 * YUAN,
            causes: measures().causes.map((slice) => ({
              ...slice,
              costNano: slice.cause === 'first' ? 0.6 * YUAN : 0,
            })),
          }),
        }),
      }),
    })
    mount('/observability?aspect=cost&type=workflow&cap=wf-1')
    const card = await screen.findByTestId('observation-split-causes')
    expect(
      within(card).getByText('按这次执行的原因拆分，各项相加等于合计 2K Token、¥0.60 起'),
    ).toBeTruthy()
    // Parts without tokens are not drawn.
    expect(barParts('Token 花在哪里')).toEqual([
      ['首次执行: 1.6K · ¥0.60 起 · 80%', 'cat-1'],
      ['评审返工: 400 · 未定价 · 20%', 'cat-2'],
    ])
    expect(bodyRows(screen.getByRole('table', { name: 'Token 按执行原因' }))).toEqual([
      ['首次执行', '1.6K', '¥0.60 起', '80%'],
      ['评审返工', '400', '未定价', '20%'],
      ['反问后续跑', '0', '¥0.00', '0%'],
      ['失败重试', '0', '¥0.00', '0%'],
      ['其它重跑', '0', '¥0.00', '0%'],
      ['系统工作', '0', '¥0.00', '0%'],
    ])
  })

  test('cost: with no tokens on other reruns and system work, nothing is explained and no kind is listed', async () => {
    serve()
    mount('/observability?aspect=cost&type=workflow&cap=wf-1')
    await screen.findByTestId('observation-split-causes')
    expect(screen.queryByTestId('observation-cause-notes')).toBeNull()
    const table = screen.getByRole('table', { name: 'Token 按执行原因' })
    expect(bodyRows(table).map(([name]) => name)).toEqual([
      '首次执行',
      '评审返工',
      '反问后续跑',
      '失败重试',
      '其它重跑',
      '系统工作',
    ])
    expect(table.querySelectorAll('.observation-agg__indent')).toHaveLength(0)
  })

  test('stability: the main failure codes are a table of code and runs', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          totals: measures({
            failureCodes: [
              { code: 'E_TIMEOUT', runs: 1200 },
              { code: 'E_EXIT_1', runs: 3 },
            ],
          }),
        }),
      }),
    })
    mount('/observability?aspect=stability')
    const card = await screen.findByTestId('observation-split-failure-codes')
    expect(within(card).getByText('最多 10 个')).toBeTruthy()
    const table = within(card).getByRole('table', { name: '主要失败码' })
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((header) => header.textContent),
    ).toEqual(['失败码', '次数'])
    expect(bodyRows(table)).toEqual([
      ['E_TIMEOUT', '1,200'],
      ['E_EXIT_1', '3'],
    ])
  })

  test('efficiency: where the time went, each part with its duration and share', async () => {
    serve()
    mount('/observability?aspect=time')
    const card = await screen.findByTestId('observation-split-time')
    expect(within(card).getByText('6 个成功的任务与交办，总历时合计 12 小时 0 分')).toBeTruthy()
    expect(barParts('时间花在哪里')).toEqual([
      ['自动执行: 4 小时 0 分 · 33%', 'cat-1'],
      ['等待评审: 6 小时 0 分 · 50%', 'cat-2'],
      ['排队与中断: 2 小时 0 分 · 17%', 'other'],
    ])
  })

  test('overview: how the units ended, in the five statuses', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          totals: measures({
            statuses: { succeeded: 5, failed: 2, canceled: 1, interrupted: 1, active: 1 },
          }),
        }),
      }),
    })
    mount('/observability')
    const card = await screen.findByTestId('observation-split-outcomes')
    expect(within(card).getByText('这段时间开始的 10 个任务与交办')).toBeTruthy()
    expect(barParts('结局分布')).toEqual([
      ['成功: 5 · 50%', 'good'],
      ['失败: 2 · 20%', 'crit'],
      ['已取消: 1 · 10%', 'other'],
      ['已中断: 1 · 10%', 'warn'],
      ['进行中: 1 · 10%', 'cat-1'],
    ])
  })
})

describe('RFC-630 page: the line under a tile', () => {
  // Locks `tileDetailText` (ObservationTiles.tsx) as the page shows it: the units by status, the
  // lead time's P90, the tokens behind the cost and the failed runs on the overview; the
  // interventions in parts and the review wait's P90 on the human aspect; the four token classes
  // on the cost aspect. Carries over the tile-detail scenarios of the deleted old-page tests
  // (RFC-630 WP9).
  test('overview: the units by status, the lead time with its P90, the tokens behind the cost', async () => {
    serve()
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(
      within(tileOf('units')).getByText('成功 6 · 失败 2 · 已取消 1 · 已中断 0 · 进行中 1'),
    ).toBeTruthy()
    const lead = tileOf('leadP50')
    expect(within(lead).getByText('2 小时 0 分')).toBeTruthy()
    expect(within(lead).getByText('中位数；P90 为 5 小时 0 分')).toBeTruthy()
    expect(within(tileOf('costNano')).getByText('2K Token')).toBeTruthy()
    expect(within(tileOf('runFailureRate')).getByText('失败的执行 3')).toBeTruthy()
  })

  test('human: the interventions in parts and the review wait with its P90', async () => {
    serve()
    mount('/observability?aspect=human')
    await screen.findByTestId('observation-tiles')
    const interventions = tileOf('interventionsPerUnit')
    // (4 gates + 1 manual retry + 2 operations) ÷ 9 ended units.
    expect(within(interventions).getByText('0.8')).toBeTruthy()
    expect(within(interventions).getByText('人工门 4 · 人工重试 1 · 操作 2')).toBeTruthy()
    const review = tileOf('reviewWaitP50')
    expect(within(review).getByText('30 分')).toBeTruthy()
    expect(within(review).getByText('中位数；P90 为 2 小时 0 分')).toBeTruthy()
  })

  test('cost: the tokens tile lists the four classes', async () => {
    serve()
    mount('/observability?aspect=cost')
    await screen.findByTestId('observation-tiles')
    const tokens = tileOf('tokens')
    expect(within(tokens).getByText('2K')).toBeTruthy()
    expect(
      within(tokens).getByText('输入 1K · 缓存读取 500 · 缓存写入 100 · 输出 400'),
    ).toBeTruthy()
  })
})

describe('RFC-630 page: improvement hints', () => {
  // Locks the overview's hints card (HintsCard.tsx): the server's order and `data-hint`, the
  // severity chip, the sentences filled with shares, gates and the stage's own name, the rework
  // cost through `pricedCost` (未定价 when unpriced), the link to the aspect with the gate kind,
  // and the subtitle of one capability against the one across capabilities. Carries over the
  // hint scenarios of the deleted old-page tests (RFC-630 WP9).
  const hint = (over: Partial<ObservationHint> & Pick<ObservationHint, 'id'>): ObservationHint => ({
    severity: 'info',
    params: {},
    capability: null,
    aspect: 'overview',
    gate: null,
    stage: null,
    ...over,
  })

  test('across capabilities: in order, with severity, filled sentences and a link to the gate', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          totals: measures({ unpricedCalls: 3 }),
          hints: [
            hint({
              id: 'wait-dominant',
              severity: 'high',
              params: { share: 0.62, gate: 'review', gateShare: 0.4 },
              capability: { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false },
              aspect: 'human',
              gate: 'review',
            }),
            hint({
              id: 'gate-slow',
              severity: 'mid',
              params: { gate: 'clarify', p50: 30 * MINUTE, p90: 2 * HOUR, rounds: 4 },
              aspect: 'human',
              gate: 'clarify',
            }),
            hint({
              id: 'rework-cost',
              params: { share: 0.2, tokens: 840_000, costNano: 0 },
              aspect: 'cost',
            }),
          ],
        }),
      }),
    })
    mount('/observability')
    const card = await screen.findByTestId('observation-hints')
    expect(
      within(card).getByText('每个能力最多一条、每种提示最多一条，最多 4 条，按严重程度排。'),
    ).toBeTruthy()
    const items = within(card).getAllByRole('listitem')
    expect(items.map((item) => item.getAttribute('data-hint'))).toEqual([
      'wait-dominant',
      'gate-slow',
      'rework-cost',
    ])
    const [wait, slow, rework] = items as [HTMLElement, HTMLElement, HTMLElement]

    // About another capability: named, and its link opens that capability's human aspect on the gate.
    expect(within(wait).getByText('优先处理')).toBeTruthy()
    expect(within(wait).getByText('需求开发')).toBeTruthy()
    expect(within(wait).getByText('等人时间占总历时的 62%')).toBeTruthy()
    expect(within(wait).getByText('其中等待评审占 40%。')).toBeTruthy()
    const toReview = hrefQuery(within(wait).getByRole('link', { name: '看人工介入' }))
    expect(['aspect', 'gate', 'type', 'cap'].map((key) => toReview.get(key))).toEqual([
      'human',
      'review',
      'workflow',
      'wf-1',
    ])

    // A gate hint names the gate itself, not its waiting.
    expect(within(slow).getByText('值得关注')).toBeTruthy()
    expect(within(slow).getByText('反问的等待中位数 30 分')).toBeTruthy()
    expect(within(slow).getByText('P90 为 2 小时 0 分，共 4 轮。')).toBeTruthy()
    const toClarify = hrefQuery(within(slow).getByRole('link', { name: '看人工介入' }))
    expect(['aspect', 'gate', 'type'].map((key) => toClarify.get(key))).toEqual([
      'human',
      'clarify',
      null,
    ])

    // Unpriced calls in the scope: the rework cost is not a bare zero.
    expect(within(rework).getByText('供参考')).toBeTruthy()
    expect(within(rework).getByText('评审返工占全部 Token 的 20%')).toBeTruthy()
    expect(within(rework).getByText('相当于每个任务或交办约 840K Token、未定价。')).toBeTruthy()
    const toCost = hrefQuery(within(rework).getByRole('link', { name: '看成本' }))
    expect([toCost.get('aspect'), toCost.get('gate')]).toEqual(['cost', null])
  })

  test('one capability: its own stage by name, a priced rework cost, its own subtitle', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          breakdowns: {
            stage: breakdown('stage', [
              row('code', {
                label: '编码',
                stage: { kind: 'agent-single', parentKey: null, order: 1, removed: false },
              }),
            ]),
          },
          hints: [
            hint({
              id: 'output-rejected',
              severity: 'mid',
              params: { stageKey: 'code', rate: 0.3, rounds: 10 },
              aspect: 'quality',
              stage: { key: 'code', label: '编码', kind: 'agent-single' },
            }),
            hint({
              id: 'rework-cost',
              params: { share: 0.2, tokens: 1200, costNano: 0.24 * YUAN },
              aspect: 'cost',
            }),
          ],
        }),
      }),
    })
    mount('/observability?type=workflow&cap=wf-1')
    const card = await screen.findByTestId('observation-hints')
    expect(
      within(card).getByText('按固定规则从指标里算出来，不调用模型；样本太少的不提示。'),
    ).toBeTruthy()
    expect(within(card).queryByText(/每个能力最多一条/)).toBeNull()
    const [rejected, rework] = within(card).getAllByRole('listitem') as [HTMLElement, HTMLElement]
    expect(within(rejected).getByText('编码的产出有 30% 被打回')).toBeTruthy()
    expect(within(rejected).getByText('共 10 次评审决定。')).toBeTruthy()
    const toQuality = hrefQuery(within(rejected).getByRole('link', { name: '看质量' }))
    expect(['aspect', 'type', 'cap', 'gate'].map((key) => toQuality.get(key))).toEqual([
      'quality',
      'workflow',
      'wf-1',
      null,
    ])
    expect(within(rework).getByText('相当于每个任务约 1.2K Token、¥0.24。')).toBeTruthy()
    // A hint about the scope's own capability does not name it again.
    expect(card.querySelector('.observation-agg__sub')).toBeNull()
  })

  test('a type is across capabilities too; no hint says so plainly', async () => {
    serve()
    mount('/observability?type=workflow')
    const card = await screen.findByTestId('observation-hints')
    expect(
      within(card).getByText('每个能力最多一条、每种提示最多一条，最多 4 条，按严重程度排。'),
    ).toBeTruthy()
    expect(within(card).getByText('没有触发任何提示')).toBeTruthy()
    expect(
      within(card).getByText('规则在样本太少时不会触发；也可能确实没有明显的问题。'),
    ).toBeTruthy()
  })

  test('a hint about another capability names that capability’s stage, which the hint carries', async () => {
    // Across capabilities the scope has no stage table: the stage's name comes with the hint.
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          hints: [
            hint({
              id: 'output-rejected',
              severity: 'mid',
              params: { stageKey: 'code', rate: 0.3, rounds: 10 },
              capability: { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false },
              aspect: 'quality',
              stage: { key: 'code', label: '编码', kind: 'agent-single' },
            }),
          ],
        }),
      }),
    })
    mount('/observability')
    const card = await screen.findByTestId('observation-hints')
    const [rejected] = within(card).getAllByRole('listitem') as [HTMLElement]
    expect(within(rejected).getByText('需求开发')).toBeTruthy()
    expect(within(rejected).getByText('编码的产出有 30% 被打回')).toBeTruthy()
  })
})

describe('RFC-630 page: the trend', () => {
  // Locks the trend card (ObservationTrend.tsx): the title names the metric; the metric picker
  // switches the title and the columns; a bucket without a sample is said, never drawn as zero;
  // a metric with no sample at all says so instead of a chart. Carries over the trend scenario of
  // the deleted old-page tests (RFC-630 WP9).
  const start = summary().from
  /** A trend point of one day: the metrics given, no sample for the rest. */
  const point = (
    at: number,
    values: Partial<Record<ObservationTrendMetric, number>>,
  ): ObservationTrendPoint => ({
    start: at,
    end: at + DAY,
    values: Object.fromEntries(
      OBSERVATION_TREND_METRICS.map((metric) => [metric, values[metric] ?? null]),
    ) as Record<ObservationTrendMetric, number | null>,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  })

  test('the metric picker switches the title and the columns; no sample is said, never zero', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          trend: {
            bucket: 'day',
            points: [
              point(start, { units: 4, successRate: 0.5 }),
              point(start + DAY, { units: 6, successRate: 0.75 }),
              point(start + 2 * DAY, {}),
            ],
          },
        }),
      }),
    })
    mount('/observability')
    expect(await screen.findByRole('heading', { name: '变化 · 任务与交办数' })).toBeTruthy()
    // Under "everything" the platform calls among the units are bucketed by their own start.
    expect(
      screen.getByText(
        '按任务与交办开始的时间（任务之外的平台调用按调用自己开始的时间），每天一段',
      ),
    ).toBeTruthy()
    const picker = screen.getByRole('radiogroup', { name: '变化图的指标' })
    expect(
      within(picker)
        .getAllByRole('radio')
        .map((option) => option.textContent),
    ).toEqual(['任务与交办数', '成功率', '成本'])
    expect(columnValues('变化 · 任务与交办数')).toEqual(['4', '6', '没有样本'])

    fireEvent.click(within(picker).getByRole('radio', { name: '成功率' }))
    expect(await screen.findByRole('heading', { name: '变化 · 成功率' })).toBeTruthy()
    expect(columnValues('变化 · 成功率')).toEqual(['50%', '75%', '没有样本'])

    // No bucket has a cost: no chart, a sentence instead.
    fireEvent.click(within(picker).getByRole('radio', { name: '成本' }))
    expect(await screen.findByRole('heading', { name: '变化 · 成本' })).toBeTruthy()
    expect(screen.getByText('这个时间范围内没有足够的样本')).toBeTruthy()
    expect(screen.queryByTestId('observation-trend-chart')).toBeNull()
  })
})

describe('RFC-630 page: actual spend', () => {
  // Locks the cost aspect's "期间实际消耗" card (ActualSpendCard.tsx): the cost as a lower bound
  // ("¥x 起") with unpriced calls, the failed-or-interrupted line, the part spent by earlier units,
  // the calls of deleted tasks, and one stacked column per day distinguishing the four token
  // classes with the same fills and legend as `ObservationTrend` (even when calls are priced).
  // Carries over the actual-spend scenario of the deleted old-page tests (RFC-630 WP9).
  const DAY1 = new Date('2026-11-02T00:00:00').getTime()
  /** The day form of a bucket's label, as `bucketLabel` (ObservationTrend.tsx) writes it. */
  const dayLabel = (at: number) =>
    new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(new Date(at))
  const spend = (over: Partial<ObservationSpend> = {}): ObservationSpend => ({
    calls: 0,
    failedCalls: 0,
    incompleteCalls: 0,
    unpricedCalls: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    costNano: 0,
    ...over,
  })
  const actualOf = (url: URL, over: Partial<ObservationActual>): ObservationActual => ({
    scope: echoOf(url),
    viewerScope: 'all',
    identities: [],
    coverage: coverage(),
    ...windowOf(url),
    totals: spend(),
    earlier: { units: 0, tokens: 0, costNano: 0 },
    detached: null,
    bucket: 'day',
    buckets: [],
    ...over,
  })

  // Regression lock (2026-12-06): "期间实际消耗" must stack token classes with distinct fills
  // matching `ObservationTrend` (`cat-1`..`cat-4`) even when calls have non-zero cost, instead of
  // falling back to a single-color cost column chart.
  test('a lower-bound cost, failed calls, earlier and detached shares, and stacked token columns matching the trend chart', async () => {
    serve()
    get(`${BASE}/actual`, (call) => ({
      body: actualOf(call.url, {
        totals: spend({
          calls: 12,
          failedCalls: 2,
          unpricedCalls: 3,
          tokens: { input: 3000, cacheRead: 1000, cacheWrite: 500, output: 500 },
          costNano: 1.5 * YUAN,
        }),
        earlier: { units: 2, tokens: 1200, costNano: 0.3 * YUAN },
        detached: { calls: 1, tokens: 300, costNano: 0.1 * YUAN },
        buckets: [
          {
            start: DAY1,
            end: DAY1 + DAY,
            spend: spend({
              calls: 7,
              failedCalls: 1,
              unpricedCalls: 2,
              tokens: { input: 2000, cacheRead: 600, cacheWrite: 300, output: 100 },
              costNano: YUAN,
            }),
          },
          {
            start: DAY1 + DAY,
            end: DAY1 + 2 * DAY,
            spend: spend({
              calls: 5,
              failedCalls: 1,
              unpricedCalls: 1,
              tokens: { input: 1000, cacheRead: 400, cacheWrite: 200, output: 400 },
              costNano: 0.5 * YUAN,
            }),
          },
        ],
      }),
    }))
    mount('/observability?aspect=cost&type=workflow&cap=wf-1')
    const cost = await screen.findByTestId('observation-actual-cost')
    expect(within(cost).getByText('¥1.50 起')).toBeTruthy()
    expect(within(cost).getByText('5K Token')).toBeTruthy()
    const callsTile = screen.getByTestId('observation-actual-calls')
    expect(within(callsTile).getByText('12')).toBeTruthy()
    expect(within(callsTile).getByText('其中 2 次失败或中断的调用')).toBeTruthy()
    expect(screen.getByTestId('observation-actual-earlier').textContent).toBe(
      '其中 ¥0.30 起（1.2K Token）来自更早开始的 2 个任务',
    )
    expect(screen.getByTestId('observation-actual-detached').textContent).toBe(
      '已删除或已停用类型的任务：¥0.10 起（300 Token），计入合计',
    )
    const first = dayLabel(DAY1)
    const second = dayLabel(DAY1 + DAY)
    const chartBlock = screen.getByTestId('observation-actual-chart')
    const chart = screen.getByRole('group', { name: '按调用开始的时间，每天一段' })
    const columns = within(chart).getAllByRole('button')
    expect(columns.map((column) => column.getAttribute('aria-label'))).toEqual([
      `${first}: 3K · 输入 2K, 缓存读取 600, 缓存写入 300, 输出 100 · ${first}：7 次调用；输入 2K，缓存读取 600，缓存写入 300，输出 100；¥1.00 起`,
      `${second}: 2K · 输入 1K, 缓存读取 400, 缓存写入 200, 输出 400 · ${second}：5 次调用；输入 1K，缓存读取 400，缓存写入 200，输出 400；¥0.50 起`,
    ])
    // Stacked by token class using the exact same four categorical fills and legend as ObservationTrend.
    for (const column of columns) {
      const parts = Array.from(column.querySelectorAll('.column-chart__part'))
      expect(parts.map((part) => part.getAttribute('data-part'))).toEqual([
        'input',
        'cacheRead',
        'cacheWrite',
        'output',
      ])
      expect(parts.map((part) => part.className)).toEqual([
        'column-chart__part viz-fill--cat-1',
        'column-chart__part viz-fill--cat-2',
        'column-chart__part viz-fill--cat-3',
        'column-chart__part viz-fill--cat-4',
      ])
    }
    const legendSwatches = Array.from(chartBlock.querySelectorAll('.viz-legend__swatch'))
    expect(legendSwatches.map((swatch) => swatch.className)).toEqual([
      'viz-legend__swatch viz-fill--cat-1',
      'viz-legend__swatch viz-fill--cat-2',
      'viz-legend__swatch viz-fill--cat-3',
      'viz-legend__swatch viz-fill--cat-4',
    ])
  })

  test('with nothing priced the columns are tokens, stacked by class', async () => {
    const tokensSpent = { input: 2000, cacheRead: 600, cacheWrite: 300, output: 100 }
    serve()
    get(`${BASE}/actual`, (call) => ({
      body: actualOf(call.url, {
        totals: spend({ calls: 4, unpricedCalls: 4, tokens: tokensSpent }),
        buckets: [
          {
            start: DAY1,
            end: DAY1 + DAY,
            spend: spend({ calls: 4, unpricedCalls: 4, tokens: tokensSpent }),
          },
        ],
      }),
    }))
    mount('/observability?aspect=cost&type=workflow&cap=wf-1')
    const cost = await screen.findByTestId('observation-actual-cost')
    expect(within(cost).getByText('未定价')).toBeTruthy()
    expect(within(cost).getByText('3K Token')).toBeTruthy()
    expect(screen.queryByTestId('observation-actual-detached')).toBeNull()
    // Nothing came from units started earlier: said in words, not as "未定价" for an empty share.
    expect(screen.getByTestId('observation-actual-earlier').textContent).toBe(
      '没有来自更早开始的任务的调用。',
    )
    const label = dayLabel(DAY1)
    const chart = screen.getByRole('group', { name: '按调用开始的时间，每天一段' })
    const [column] = within(chart).getAllByRole('button') as [HTMLElement]
    expect(column.getAttribute('aria-label')).toBe(
      `${label}: 3K · 输入 2K, 缓存读取 600, 缓存写入 300, 输出 100 · ${label}：4 次调用；输入 2K，缓存读取 600，缓存写入 300，输出 100；未定价`,
    )
    expect(
      Array.from(column.querySelectorAll('.column-chart__part')).map((part) =>
        part.getAttribute('data-part'),
      ),
    ).toEqual(['input', 'cacheRead', 'cacheWrite', 'output'])
  })
})

describe('RFC-630 page: where actual spend is not offered', () => {
  // Locks the rule of `observationActualOffered` on the page: a stage and a cause are told apart
  // only through executions, and platform calls are counted by call time already, so the card is
  // replaced by one sentence saying why, and no request for it goes out. Every kind of system work
  // has the card (B7, implementation gate).
  const noRequest = () => {
    let asked = 0
    get(`${BASE}/actual`, () => {
      asked += 1
      return { status: 422, body: { ok: false, code: 'observation-unsupported' } }
    })
    return () => asked
  }

  test.each([
    ['a cause', '/observability?aspect=cost&only=cause:first'],
    ['a stage', '/observability?aspect=cost&type=workflow&cap=wf-1&only=stage:code'],
  ])('only %s: the sentence on executions, no card, no request', async (_name, url) => {
    serve()
    const asked = noRequest()
    mount(url)
    const note = await screen.findByTestId('observation-actual-unavailable')
    expect(note.textContent).toBe(
      '这个范围没有“期间实际消耗”：只看环节或执行原因时，调用要靠执行才分得出来，只在按开始时间统计的数字里提供。',
    )
    expect(screen.queryByTestId('observation-actual')).toBeNull()
    expect(asked()).toBe(0)
  })

  test('platform calls: the cost above already is what was spent in the period', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, { grain: 'part', runsAre: 'calls', totals: partMeasures() }),
      }),
    })
    const asked = noRequest()
    mount('/observability?aspect=cost&type=platform')
    const note = await screen.findByTestId('observation-actual-unavailable')
    expect(note.textContent).toBe(
      '任务之外的平台调用不属于任何任务，上面的数字已经按调用自己开始的时间统计，所以上面的成本就是这段时间里实际花的，不另列“期间实际消耗”。',
    )
    expect(screen.queryByTestId('observation-actual')).toBeNull()
    expect(asked()).toBe(0)
    // RFC-630 local check (2026-11-28, real data): the trend said "按任务与交办开始的时间" here,
    // but platform calls belong to no task and the server buckets them by their own start.
    const trend = await screen.findByTestId('observation-trend')
    expect(within(trend).getByText(/^按调用开始的时间，/)).toBeTruthy()
    expect(within(trend).queryByText(/任务与交办开始的时间/)).toBeNull()
  })

  test('system work that runs as a session of its own has the card', async () => {
    serve()
    mount('/observability?aspect=cost&only=system:commit-push')
    expect(await screen.findByTestId('observation-actual')).toBeTruthy()
    expect(screen.queryByTestId('observation-actual-unavailable')).toBeNull()
    await waitFor(() =>
      expect(requestsTo(`${BASE}/actual`).at(-1)!.url.searchParams.get('only')).toBe('commit-push'),
    )
  })
})

describe('RFC-630 page: the comparison row', () => {
  // Locks the comparison control of the time row (ObservationTimeRow.tsx) and a comparison in
  // flight (ObservationPage.tsx, keepPreviousData in observationQueries.ts): 对比上一期 and 不对比
  // write and clear the comparison; 按版本分界 starts at the newest revision and the revision picker
  // moves it (the oldest revision cannot start a group); no version split for a workgroup or at
  // type level; a digital employee's revisions are "r…" counted in cases; one revision disables
  // the split and says why; the basis sentence for a version split and for an empty baseline;
  // while a comparison is computed the previous answer stays and "正在刷新…" shows. Carries over
  // the comparison scenarios of the deleted old-page tests (RFC-630 WP9).
  const revisions = [
    { revision: 57, units: 6 },
    { revision: 56, units: 3 },
    { revision: 55, units: 1 },
  ]
  /** A summary that echoes the comparison asked for: four units before a version, none before a period. */
  const compared = (call: Call) => {
    const mode = call.url.searchParams.get('compare')
    return {
      body: summaryFor(call.url, {
        revisions,
        compare:
          mode === 'version'
            ? {
                mode: 'version',
                split: Number(call.url.searchParams.get('split')),
                baselineUnits: 4,
              }
            : mode === 'period'
              ? { mode: 'period', split: null, baselineUnits: 0 }
              : { mode: 'off', split: null, baselineUnits: 0 },
      }),
    }
  }
  const compareOptions = () =>
    within(screen.getByRole('radiogroup', { name: '对比' }))
      .getAllByRole('radio')
      .map((option) => option.textContent)

  test('period and off write and clear the comparison; a version split starts at the newest revision and can move', async () => {
    serve({ summary: compared })
    const router = mount('/observability?type=workflow&cap=wf-1')
    await screen.findByTestId('observation-tiles')
    expect(compareOptions()).toEqual(['不对比', '对比上一期', '按版本分界'])
    expect(screen.getByRole('radio', { name: '不对比' }).getAttribute('aria-checked')).toBe('true')

    fireEvent.click(screen.getByRole('radio', { name: '对比上一期' }))
    await waitFor(() => expect(searchOf(router).compare).toBe('period'))
    expect(searchOf(router).split).toBeUndefined()
    // The baseline has no unit: no change is shown, and the row says why.
    await waitFor(() =>
      expect(screen.getByTestId('observation-compare-basis').textContent).toBe(
        '对比的那一组里没有样本，不显示变化。',
      ),
    )

    fireEvent.click(screen.getByRole('radio', { name: '不对比' }))
    await waitFor(() => expect(searchOf(router).compare).toBeUndefined())
    await waitFor(() => expect(screen.queryByTestId('observation-compare-basis')).toBeNull())

    fireEvent.click(screen.getByRole('radio', { name: '按版本分界' }))
    await waitFor(() => expect(searchOf(router).compare).toBe('version'))
    expect(searchOf(router).split).toBe(57)
    await waitFor(() =>
      expect(
        requestsTo(SUMMARY).some(
          (call) =>
            call.url.searchParams.get('compare') === 'version' &&
            call.url.searchParams.get('split') === '57',
        ),
      ).toBe(true),
    )
    await waitFor(() =>
      expect(screen.getByTestId('observation-compare-basis').textContent).toBe(
        '早于这个版本的共 4 个任务，作为对比的基线。',
      ),
    )

    // The revision that starts the current group; the oldest one cannot.
    fireEvent.click(screen.getByRole('combobox', { name: '分界的版本' }))
    expect(optionLabels()).toEqual(['v57（6 个任务）', 'v56（3 个任务）'])
    fireEvent.mouseDown(
      within(screen.getByRole('listbox')).getByRole('option', { name: 'v56（3 个任务）' }),
    )
    await waitFor(() => expect(searchOf(router).split).toBe(56))
    expect(searchOf(router).compare).toBe('version')

    fireEvent.click(screen.getByRole('radio', { name: '不对比' }))
    await waitFor(() => expect(searchOf(router).compare).toBeUndefined())
    expect(searchOf(router).split).toBeUndefined()
    expect(screen.queryByTestId('observation-compare-split')).toBeNull()
  })

  test.each([
    ['one workgroup', '/observability?type=workgroup&cap=wg-1'],
    ['a type', '/observability?type=workflow'],
  ])('no version split for %s', async (_, path) => {
    serve({ summary: compared })
    mount(path)
    await screen.findByTestId('observation-tiles')
    expect(compareOptions()).toEqual(['不对比', '对比上一期'])
  })

  test("a digital employee's revisions are r…, counted in cases", async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          revisions: [
            { revision: 5, units: 3 },
            { revision: 4, units: 2 },
            { revision: 3, units: 1 },
          ],
          compare: { mode: 'version', split: 5, baselineUnits: 3 },
        }),
      }),
    })
    mount('/observability?type=digital-employee&cap=emp-1&compare=version&split=5')
    await screen.findByTestId('observation-tiles')
    expect(requestsTo(SUMMARY).at(-1)!.url.searchParams.get('split')).toBe('5')
    expect(screen.getByRole('radio', { name: '按版本分界' }).getAttribute('aria-checked')).toBe(
      'true',
    )
    fireEvent.click(screen.getByRole('combobox', { name: '分界的版本' }))
    expect(optionLabels()).toEqual(['r5（3 次交办）', 'r4（2 次交办）'])
    expect(screen.getByTestId('observation-compare-basis').textContent).toBe(
      '早于这个版本的共 3 个交办，作为对比的基线。',
    )
  })

  test('with fewer than two revisions the version split is disabled and says why', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, { revisions: [{ revision: 57, units: 10 }] }),
      }),
    })
    mount('/observability?type=workflow&cap=wf-1')
    await screen.findByTestId('observation-tiles')
    const version = screen.getByRole('radio', { name: '按版本分界' }) as HTMLButtonElement
    expect(version.disabled).toBe(true)
    expect(version.getAttribute('title')).toBe('时间范围内只有一个版本，不能按版本分界')
  })

  test('while a comparison is computed the previous answer stays and the page says it is refreshing', async () => {
    let release: () => void = () => {}
    serve({
      summary: (call) =>
        call.url.searchParams.get('compare') !== 'period'
          ? { body: summaryFor(call.url) }
          : new Promise<Answer>((resolve) => {
              release = () =>
                resolve({
                  body: summaryFor(call.url, {
                    compare: { mode: 'period', split: null, baselineUnits: 8 },
                    baseline: measures({ units: 8 }),
                  }),
                })
            }),
    })
    const router = mount('/observability')
    await screen.findByTestId('observation-tiles')
    await waitFor(() => expect(screen.queryByText('正在刷新…')).toBeNull())

    fireEvent.click(screen.getByRole('radio', { name: '对比上一期' }))
    await waitFor(() => expect(searchOf(router).compare).toBe('period'))
    const refreshing = await screen.findByText('正在刷新…')
    expect(refreshing.getAttribute('role')).toBe('status')
    expect(screen.getByRole('tabpanel').getAttribute('aria-busy')).toBe('true')
    // The answer on screen is still the one that compared nothing.
    expect(within(tileOf('units')).getByText('10')).toBeTruthy()
    expect(tileOf('units').textContent).not.toContain('较上一期')
    expect(screen.queryByTestId('observation-compare-basis')).toBeNull()

    release()
    expect((await screen.findByTestId('observation-compare-basis')).textContent).toBe(
      '对比的是紧邻的上一个等长时间范围，共 8 个任务与交办。',
    )
    expect(tileOf('units').textContent).toContain('升 25% · 较上一期')
    await waitFor(() => expect(screen.queryByText('正在刷新…')).toBeNull())
  })
})

describe('RFC-630 page: data notes, an empty window and the time row', () => {
  // Locks the data-note lines (ObservationNotes.tsx), the empty window (AggregateView.tsx: nothing
  // started, "right now" still shown) and the layout of the time row (the shared filter bar, each
  // segmented control in its own `.page-filter` box, the refresh button's auto-refresh sentence).
  // Carries over the notes, empty-range and layout scenarios of the deleted old-page tests
  // (RFC-630 WP9).
  test('the data notes list the lower bounds and the left-out samples', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          note: note({
            unitsWithoutUsage: 2,
            runsWithoutCause: 5,
            usageLowerBound: true,
            unpriced: true,
          }),
        }),
      }),
    })
    mount('/observability')
    const data = await screen.findByTestId('observation-note-data')
    expect(within(data).getByText('数据说明')).toBeTruthy()
    expect(
      within(data)
        .getAllByRole('listitem')
        .map((line) => line.textContent),
    ).toEqual([
      '部分调用的用量不完整，Token 是下界。',
      '部分调用没有定价，成本是下界（显示为“¥x 起”，全部未定价时显示“未定价”）。',
      '有 2 个任务与交办开始于最早一条调用记录之前，不进 Token 统计。',
      '有 5 次执行没有记录原因，按首次执行计。',
    ])
    expect(screen.queryByTestId('observation-note-partial')).toBeNull()
    expect(screen.queryByTestId('observation-note-own')).toBeNull()
  })

  test('a window in which nothing started says so, while "right now" still shows', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, { totals: measures({ units: 0, calls: 0 }) }),
      }),
    })
    mount('/observability')
    const empty = await screen.findByTestId('observation-empty')
    expect(within(empty).getByText('这个时间范围内没有数据')).toBeTruthy()
    expect(screen.queryByTestId('observation-tiles')).toBeNull()
    expect(screen.queryByTestId('observation-hints')).toBeNull()
    expect(screen.getByTestId('observation-live')).toBeTruthy()
    expect(
      within(await screen.findByTestId('observation-live-running')).getByText('2'),
    ).toBeTruthy()
  })

  test('the time row is the shared filter bar, each segmented control in its own box; refresh explains itself', async () => {
    serve()
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    const controls = screen.getByRole('group', { name: '范围、时间与对比' })
    expect(controls.className).toContain('filter-bar')
    expect(controls.closest('[data-testid="observation-time-row"]')).not.toBeNull()
    for (const name of ['时间', '对比'])
      expect(within(controls).getByRole('radiogroup', { name }).parentElement!.className).toContain(
        'page-filter',
      )
    // RFC-633: the statistics follow the data; the sentence says so, never "不会自动刷新".
    expect(screen.getByRole('button', { name: '刷新' }).getAttribute('title')).toBe(
      '固定时间范围的统计随数据实时更新；自定义时间段在后台统计，算完后显示。按这里立即重新读取。',
    )
  })
})

// B3 (implementation gate): proposal §5.3 — "只看一个包装器" gives the loop's rounds or the fan-out's
// shards in addition to the wrapper's own runs; they were only columns of a table not offered there.
describe('RFC-630 page: one wrapper of a workflow', () => {
  test('its own rounds, limit and span on every aspect; nothing for a plain stage', async () => {
    const loop = workflowStage('loop', {
      kind: 'wrapper-loop',
      label: '编码循环',
      durationMs: stat(40 * MINUTE, 90 * MINUTE, 6),
      loop: {
        roundsMean: 2.5,
        roundsMax: 6,
        maxIterations: 6,
        capRate: 0.2,
        capIncludesFullRuns: false,
      },
    })
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          capability: workflowDetail({ stages: [loop, workflowStage('code', { label: '编码' })] }),
        }),
      }),
    })
    get(`${BASE}/calls`, (call) => ({ body: callPage([], { scope: echoOf(call.url) }) }))
    const router = mount('/observability?type=workflow&cap=wf-1&only=stage:loop')
    const card = await screen.findByTestId('observation-wrapper-facts')
    expect(within(card).getByRole('heading', { name: '编码循环自己的运行' })).toBeTruthy()
    const value = (metric: string) =>
      screen.getByTestId(`observation-wrapper-${metric}`).querySelector('.metric-tile__value')!
        .textContent
    expect(value('loopRounds')).toBe('2.5（最多 6）')
    expect(value('loopCapRate')).toBe('20%')
    expect(value('wrapperSpan')).toContain('40 分')
    expect(screen.queryByTestId('observation-wrapper-shards')).toBeNull()
    for (const [name, aspect] of [
      ['成本', 'cost'],
      ['人工介入', 'human'],
      ['明细', 'records'],
    ] as const) {
      fireEvent.click(tab(name))
      await waitFor(() => expect(searchOf(router).aspect).toBe(aspect))
      expect(screen.getByTestId('observation-wrapper-facts'), aspect).toBeTruthy()
    }
    // A stage that is not a wrapper has nothing of its own to add.
    await act(() =>
      router.navigate({
        to: '/observability',
        search: { ...searchOf(router), aspect: 'overview', only: 'stage:code' } as never,
      }),
    )
    await screen.findByTestId('observation-tiles')
    expect(screen.queryByTestId('observation-wrapper-facts')).toBeNull()
  })
})

// B11.2 (implementation gate) said when the scope pickers counted the newest units only. RFC-633:
// they count every unit of the window, so there is no such line at all.
describe('RFC-630 page: the counts of the scope pickers', () => {
  test('the counts are of every unit: no "only the newest" line', async () => {
    serve()
    mount('/observability')
    await screen.findByTestId('observation-tiles')
    expect(screen.queryByTestId('observation-scopes-partial')).toBeNull()
    expect(screen.getByTestId('observation-page').textContent).not.toContain('只统计了最近的')
  })
})

describe('RFC-630 page: capability names in the scope bar', () => {
  // Locks how the scope bar names the capability segment (ObservationScopeBar.tsx with
  // `capabilityName` in observationNames.ts): "-" is the tasks without a source, a capability the
  // scopes list as deleted is named as deleted, and neither has the link to an object page that
  // an existing capability has. Carries over the "no source" / deleted-capability scenarios of the
  // deleted old-page tests (RFC-630 WP9).
  test('an existing capability is named and links to its own page', async () => {
    serve()
    mount('/observability?type=workflow&cap=wf-1')
    await screen.findByTestId('observation-tiles')
    const bar = screen.getByTestId('observation-scope-bar')
    expect(within(bar).getByRole('combobox', { name: '需求开发，换一个能力' })).toBeTruthy()
    expect(within(bar).getByRole('link', { name: '打开工作流' }).getAttribute('href')).toBe(
      '/workflows/wf-1',
    )
  })

  test('"-" is the tasks without a source workflow, with no link to open', async () => {
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          scope: echo({
            type: 'workflow',
            capability: { type: 'workflow', id: '-', name: null, deleted: false },
          }),
        }),
      }),
    })
    mount('/observability?type=workflow&cap=-')
    await screen.findByTestId('observation-tiles')
    const bar = screen.getByTestId('observation-scope-bar')
    expect(
      within(bar).getByRole('combobox', { name: '没有来源工作流的任务，换一个能力' }),
    ).toBeTruthy()
    expect(within(bar).queryByRole('link', { name: '打开工作流' })).toBeNull()
  })

  test('a capability the scopes list as deleted is named as deleted, with no link to open', async () => {
    const gone = { type: 'workflow' as const, id: 'wf-old', name: null, deleted: true, units: 4 }
    serve({
      summary: (call) => ({
        body: summaryFor(call.url, {
          scope: echo({
            type: 'workflow',
            capability: { type: 'workflow', id: 'wf-old', name: null, deleted: true },
          }),
        }),
      }),
    })
    get(`${BASE}/scopes`, () => ({
      body: scopes({
        types: scopes().types.map((entry) =>
          entry.type === 'workflow' ? { ...entry, capabilities: [gone] } : entry,
        ),
      }),
    }))
    mount('/observability?type=workflow&cap=wf-old')
    await screen.findByTestId('observation-tiles')
    const bar = screen.getByTestId('observation-scope-bar')
    await waitFor(() =>
      expect(
        within(bar).getByRole('combobox', { name: '已删除的工作流，换一个能力' }),
      ).toBeTruthy(),
    )
    expect(within(bar).queryByRole('link', { name: '打开工作流' })).toBeNull()
  })
})
