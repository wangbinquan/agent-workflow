// RFC-630 proposal §5.4 (design/RFC-630-observability-scope-aspect-navigation) — the one
// observation view of a task or case (components/observability/UnitView.tsx, UnitTimeline.tsx,
// UnitRecords.tsx, unitViewModel.ts), rendered against a faked server.
//
// Locks:
//   · the seven aspects of a workflow task, a workgroup task, a case and an agent task: the basics
//     with the object's own status label and "打开任务页" / "打开交办页", the tiles, the split
//     charts, the whole course, the "by" table with its picker and type columns, the line of what
//     the tasks it started spent, the gate rounds, the operations, the alerts and recovery records,
//     and the call table (the unit's own calls, at most 2,000);
//   · the whole course: parallel runs, a running run open at its end, hatched waits, failure
//     marks that do not depend on colour, an inherited wait on the call node's row, the
//     "看子任务" link to the child's own scope, and the data table;
//   · inherited rounds are listed and marked "在子任务里" and are not counted;
//   · "去处理" leads where design §9.6 says;
//   · a unit that has not ended is read again every 30 seconds, one that has ended is not;
//   · a 409 replaces the scope with the case, but not while a navigation to another page is
//     pending (the view is still mounted then, and would undo the user's click); a 404 shows a notice with a link one level up;
//   · under an "only" part filter the whole course is the rows the server kept for the part (the
//     page filters nothing again: a review row under a stage, a question under an agent and the
//     unnamed model's runs stay), the calls are the matching ones, and the human aspect says it
//     does not apply to a model, a cause or a kind of system work;
//   · an alert's rule and severity are named as the stability aspect's alert card names them.
//
// Package A's table and chart components are replaced by stand-ins that show what they are
// handed: their own rendering is locked by their own tests.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type AnyRouter,
  type RouterHistory,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  ObservationBreakdownRow,
  ObservationCallPage,
  ObservationMeasures,
  ObservationUnitDetail,
} from '@agent-workflow/shared'
import { UnitAlertsCard } from '../src/components/observability/UnitRecords'
import { UnitView } from '../src/components/observability/UnitView'
import {
  validateObservationSearch,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'
import {
  handleTargetOf,
  unitTimelineNeedsSeconds,
  unitTimelineRows,
} from '../src/components/observability/unitViewModel'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import {
  COVERED,
  HOUR,
  MIN,
  breakdown,
  gateRound,
  lane,
  measures,
  partMeasures,
  run,
  stageRow,
  unitDetail,
  unitRow,
  wait,
} from './rfc630-typed.fixtures'

vi.mock('../src/components/observability/BreakdownTable', () => ({
  BreakdownTable: (props: {
    breakdown: { dimension: string; rows: ObservationBreakdownRow[] }
    aspect: string
    context: { grain: string; totals: ObservationMeasures }
    extraColumns?: { key: string; label: string; cell: (row: ObservationBreakdownRow) => unknown }[]
    linkOf?: (row: ObservationBreakdownRow) => { to: string; search: ObservationSearch } | null
  }) => (
    <table
      data-testid="breakdown-stub"
      data-dimension={props.breakdown.dimension}
      data-aspect={props.aspect}
      data-grain={props.context.grain}
      data-columns={(props.extraColumns ?? []).map((column) => column.key).join(',')}
    >
      <tbody>
        {props.breakdown.rows.map((row) => (
          <tr key={row.key} data-row={row.key} data-only={props.linkOf?.(row)?.search.only ?? ''}>
            <th>{row.key}</th>
            {(props.extraColumns ?? []).map((column) => (
              <td key={column.key}>{String(column.cell(row))}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

vi.mock('../src/components/observability/CallsTable', () => ({
  CallsTable: (props: {
    page: ObservationCallPage | undefined
    showUnit: boolean
    pageNumber: number
  }) => (
    <div
      data-testid="calls-stub"
      data-show-unit={String(props.showUnit)}
      data-page={props.pageNumber}
      data-calls={(props.page?.items ?? []).map((call) => call.id).join(',')}
    />
  ),
}))

// The cause fills stay the real ones: the whole course shares them with the split charts.
vi.mock('../src/components/observability/ObservationSplit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ObservationSplit: (props: {
    aspect: string
    grain: string
    measures: ObservationMeasures
    detail: unknown
  }) => (
    <div
      data-testid="split-stub"
      data-aspect={props.aspect}
      data-grain={props.grain}
      data-auto={props.measures.time?.autoMs ?? ''}
      data-detail={String(props.detail)}
    />
  ),
}))

const BASE = '/api/observability'

interface Call {
  readonly method: string
  readonly url: URL
}
const calls: Call[] = []
type Answer = { status?: number; body: unknown }
/** A handler may hold its answer back (a Promise) to keep a request in flight. */
type Handler = (call: Call) => Answer | Promise<Answer>
const handlers = new Map<string, Handler>()
const get = (path: string, handler: Handler) => handlers.set(`GET ${path}`, handler)
const requestsTo = (path: string) => calls.filter((call) => call.url.pathname === path)

/** A page of the unit's calls; its scope echoes the unit (and the filter) it was asked for. */
function callPage(
  ids: string[],
  only: ObservationCallPage['scope']['only'] = null,
): ObservationCallPage {
  return {
    asOf: 1,
    scope: {
      type: 'workflow',
      capability: null,
      unit: { type: 'workflow', id: 't-1', name: '修复登录', taskId: 't-1' },
      only,
    },
    viewerScope: 'all',
    identities: [],
    coverage: COVERED,
    items: ids.map((id) => ({ id }) as unknown as ObservationCallPage['items'][number]),
    total: ids.length,
    page: 1,
    pageSize: 50,
  }
}

/** `destinationGate` keeps a navigation to another page pending, this view still mounted, until it opens. */
function mount(initial: string, destinationGate?: Promise<void>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw, init) => {
    const url = new URL(String(raw))
    const call: Call = { method: init?.method ?? 'GET', url }
    calls.push(call)
    const handler = handlers.get(`${call.method} ${url.pathname}`)
    if (!handler) throw new Error(`Unexpected request: ${call.method} ${url.pathname}`)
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
        <UnitView
          search={search}
          onSearch={(next, options) =>
            void navigate({ search: next, replace: options?.replace === true })
          }
        />
      )
    },
  })
  const others = ['/tasks/$id', '/tasks/employee-cases/$caseId', '/reviews'].map((path) =>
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
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as AnyRouter} />
    </QueryClientProvider>,
  )
  return router as AnyRouter
}

const searchOf = (router: AnyRouter) => router.state.location.search as Record<string, unknown>

const tile = (label: string) => {
  const element = within(screen.getByTestId('observation-unit-tiles'))
    .getByText(label, { selector: '.metric-tile__label' })
    .closest('.metric-tile')
  if (element === null) throw new Error(`no tile labelled ${label}`)
  return element as HTMLElement
}
const tileValue = (label: string) => tile(label).querySelector('.metric-tile__value')!.textContent

beforeEach(async () => {
  setBaseUrl('http://localhost')
  setToken('test-token')
  await i18n.changeLanguage('zh-CN')
  calls.length = 0
  handlers.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  setToken('')
})

const T0 = 1_700_000_000_000

/** A workflow task: a loop around a coder, a call node, a review; reviews, one in a child task. */
function workflowTask(over: Partial<ObservationUnitDetail> = {}): ObservationUnitDetail {
  return unitDetail({
    unit: unitRow({ outcome: 'done', revision: 3, firstPass: false }),
    totals: measures({
      units: 1,
      gates: [
        {
          kind: 'review',
          rounds: 2,
          waitMs: { n: 2, p50: 20 * MIN, p90: 30 * MIN, mean: null },
          waitTotalMs: 50 * MIN,
          judged: 2,
          rejected: 1,
        },
      ],
      causes: [
        { cause: 'first', tokens: 1000, costNano: 0, runs: 3, activeMs: 0 },
        { cause: 'review-rework', tokens: 500, costNano: 0, runs: 1, activeMs: 0 },
      ],
      runs: { count: 4, ended: 3, failed: 1, retries: 1, interrupted: 0 },
      interventions: { sample: 1, gates: 2, manualRetries: 0, operations: 0 },
      stability: { recoveries: 0, manualRetries: 0, limitCancellations: 0, repairs: 1 },
    }),
    breakdowns: {
      stage: breakdown('stage', [
        stageRow('coder'),
        stageRow('call', {
          stage: { kind: 'call-workflow', parentKey: null, order: 1, removed: false },
          invoked: { tasks: 1, tokens: 800, costNano: 500_000_000, unpriced: false },
        }),
      ]),
      agent: breakdown('agent', [stageRow('agent-1', { stage: undefined })]),
      cause: breakdown('cause', [stageRow('first', { stage: undefined })]),
    },
    stages: [
      {
        key: 'call',
        label: '调用子流程',
        kind: 'call-workflow',
        parentKey: null,
        removed: false,
        runs: 1,
        failedRuns: 0,
        autoRetries: 0,
        durationMs: 0,
        tokens: 0,
        gateRounds: 0,
        gateWaitMs: 0,
        comments: 0,
        questions: 0,
      },
    ],
    invoked: {
      tasks: 1,
      tokens: 800,
      costNano: 500_000_000,
      unpriced: false,
      byStage: [
        { stageKey: 'call', tasks: 1, tokens: 800, costNano: 500_000_000, unpriced: false },
      ],
      units: [
        {
          type: 'workflow',
          id: 't-child',
          name: '子流程',
          capabilityName: '发布检查',
          tokens: 800,
          costNano: 500_000_000,
          unpriced: false,
        },
      ],
    },
    timeline: [
      lane('loop', {
        kind: 'wrapper-loop',
        runs: [
          run({ id: 'w-1', startedAt: T0, endedAt: T0 + 40 * MIN, models: [], agentName: null }),
        ],
      }),
      lane('coder', {
        parentKey: 'loop',
        runs: [
          // Two executions at once: a parallel pair on one row.
          run({ id: 'c-1', startedAt: T0, endedAt: T0 + 10 * MIN }),
          run({
            id: 'c-2',
            startedAt: T0 + 2 * MIN,
            endedAt: T0 + 9 * MIN,
            failed: true,
            failureCode: 'E_TIMEOUT',
            cause: 'auto-retry',
            // Some of its calls have no price.
            costNano: 1_500_000_000,
            unpriced: true,
          }),
          run({ id: 'c-3', startedAt: T0 + 30 * MIN, endedAt: null, cause: 'review-rework' }),
        ],
      }),
      lane('review-1', {
        kind: 'review',
        waits: [wait({ startedAt: T0 + 10 * MIN, endedAt: T0 + 30 * MIN, outcome: 'iterated' })],
      }),
      lane('call', {
        kind: 'call-workflow',
        runs: [run({ id: 'k-1', startedAt: T0 + 40 * MIN, endedAt: T0 + 90 * MIN })],
        waits: [
          wait({
            startedAt: T0 + 50 * MIN,
            endedAt: T0 + 80 * MIN,
            inherited: true,
            outcome: 'approved',
          }),
        ],
        children: [{ type: 'workflow', id: 't-child', name: '子流程' }],
      }),
    ],
    gateRounds: [
      gateRound({ ordinal: 1, outcome: 'iterated', comments: 4 }),
      gateRound({
        stageKey: 'call',
        stageLabel: '调用子流程',
        ordinal: 1,
        inherited: true,
        child: { type: 'workflow', id: 't-child', name: '子流程' },
        outcome: 'approved',
        comments: 1,
      }),
    ],
    operations: [{ action: 'task.retry-node', actorUserId: 'u-1', firstAt: T0, lastAt: T0 + HOUR }],
    alerts: [
      {
        id: 'al-1',
        rule: 'stuck-running',
        severity: 'warning',
        detectedAt: T0 + HOUR,
        resolvedAt: null,
        unit: { type: 'workflow', id: 't-1', name: '修复登录' },
        capabilityName: '需求开发',
      },
    ],
    recovery: [{ kind: 'resume', at: T0 + HOUR }],
    ...over,
  })
}

const at = (aspect: string, extra = '') =>
  `/observability?aspect=${aspect}&type=workflow&cap=wf-1&unit=t-1${extra}`

describe('RFC-630 unit view: a workflow task, aspect by aspect', () => {
  beforeEach(() => {
    get(`${BASE}/units/workflow/t-1`, () => ({ body: workflowTask() }))
    get(`${BASE}/units/workflow/t-1/calls`, () => ({ body: callPage(['call-1', 'call-2']) }))
  })

  test('overview: the basics, six tiles each leading to its aspect, the whole course, by stage', async () => {
    mount(at('overview'))
    const facts = await screen.findByTestId('observation-unit-facts')
    expect(within(facts).getByRole('heading', { name: '基本情况' })).toBeTruthy()
    expect(within(facts).getByText('已完成')).toBeTruthy()
    expect(within(facts).getByText('手动')).toBeTruthy()
    expect(within(facts).getByText('Alice')).toBeTruthy()
    expect(within(facts).getByText('v3')).toBeTruthy()
    expect(within(facts).getByText('否')).toBeTruthy()
    expect(within(facts).getByRole('link', { name: '打开任务页' }).getAttribute('href')).toBe(
      '/tasks/t-1',
    )
    const labels = Array.from(
      screen.getByTestId('observation-unit-tiles').querySelectorAll('.metric-tile__label'),
    ).map((label) => label.textContent)
    expect(labels).toEqual(['总历时', '自动执行', '等人', '成本', '执行次数', '失败与告警'])
    expect(tileValue('总历时')).toBe('2 小时 0 分')
    expect(tileValue('自动执行')).toBe('1 小时 0 分')
    expect(tileValue('等人')).toBe('50 分')
    expect(tileValue('成本')).toBe('¥1.00')
    expect(tileValue('执行次数')).toBe('4')
    expect(tile('执行次数').textContent).toContain('其中返工与重试 1 次')
    expect(tileValue('失败与告警')).toBe('失败 1 · 告警 1')
    expect(
      within(tile('成本'))
        .getByRole('link', { name: /看成本/ })
        .getAttribute('href'),
    ).toContain('aspect=cost')
    expect(screen.getByTestId('observation-unit-timeline')).toBeTruthy()
    const table = screen.getByTestId('breakdown-stub')
    expect(table.getAttribute('data-dimension')).toBe('stage')
    expect(table.getAttribute('data-grain')).toBe('unit')
    // A row narrows to "only this stage" of this unit.
    expect(table.querySelector('[data-row="coder"]')!.getAttribute('data-only')).toBe('stage:coder')
  })

  // Implementation gate, rounds 3 and 4: each started task's cost used the flag of them all, so a
  // fully priced task read "¥x 起" whenever a sibling had calls without a price.
  test('cost: each started task says for itself whether its cost is a lower bound', async () => {
    const base = workflowTask()
    const child = base.invoked!.units[0]!
    get(`${BASE}/units/workflow/t-1`, () => ({
      body: workflowTask({
        invoked: {
          ...base.invoked!,
          tasks: 2,
          unpriced: true,
          units: [
            child,
            {
              ...child,
              id: 't-child-2',
              name: '另一个子流程',
              costNano: 300_000_000,
              unpriced: true,
            },
          ],
        },
      }),
    }))
    mount(at('cost'))
    const invoked = await screen.findByTestId('observation-invoked')
    const line = (name: string) =>
      within(invoked).getByRole('link', { name }).closest('li')!.textContent
    expect(line('子流程')).toContain('¥0.50')
    expect(line('子流程')).not.toContain('起')
    expect(line('另一个子流程')).toContain('¥0.30 起')
  })

  test('cost: its tiles, where the tokens went, and what the tasks it started spent', async () => {
    mount(at('cost'))
    await screen.findByTestId('observation-unit-tiles')
    expect(tileValue('成本')).toBe('¥1.00')
    expect(tileValue('Token')).toBe('1.5K')
    expect(tile('Token').textContent).toContain('输入 1K · 缓存读取 0 · 缓存写入 0 · 输出 500')
    expect(screen.getByTestId('split-stub').getAttribute('data-aspect')).toBe('cost')
    const invoked = screen.getByTestId('observation-invoked')
    expect(within(invoked).getByRole('heading', { name: '它调起的任务另花了 ¥0.50' })).toBeTruthy()
    expect(within(invoked).getByText(/不计入上面的合计/)).toBeTruthy()
    expect(within(invoked).getByRole('link', { name: '子流程' }).getAttribute('href')).toContain(
      'unit=t-child',
    )
    // The call node's own column: what its child spent, not part of the total.
    const table = screen.getByTestId('breakdown-stub')
    expect(table.getAttribute('data-columns')).toBe('invoked')
    expect(table.querySelector('[data-row="call"]')!.textContent).toContain('¥0.50（1 个任务）')
  })

  test('time: the unit’s own time split, whatever its status, and the whole course', async () => {
    mount(at('time'))
    await screen.findByTestId('observation-unit-tiles')
    expect(
      Array.from(
        document.querySelectorAll('[data-testid="observation-unit-tiles"] .metric-tile__label'),
      ).map((label) => label.textContent),
    ).toEqual(['总历时', '自动执行', '等人', '排队与中断'])
    const split = screen.getByTestId('split-stub')
    expect(split.getAttribute('data-aspect')).toBe('time')
    expect(split.getAttribute('data-auto')).toBe(String(HOUR))
    expect(split.getAttribute('data-detail')).toBe('null')
    expect(screen.getByTestId('observation-unit-timeline')).toBeTruthy()
  })

  test('quality: outcome, first pass, rework, reviews and confirmations round by round', async () => {
    mount(at('quality'))
    await screen.findByTestId('observation-unit-tiles')
    expect(within(tile('结局')).getByText('已完成')).toBeTruthy()
    expect(tileValue('一次通过')).toBe('否')
    expect(tileValue('评审与确认的轮次')).toBe('2')
    expect(tile('评审与确认的轮次').textContent).toContain('其中 1 轮没有通过')
    expect(screen.getByRole('heading', { name: '评审、确认与反问的每一轮' })).toBeTruthy()
    expect(screen.queryByTestId('observation-unit-timeline')).toBeNull()
  })

  // Implementation gate, rounds 2 and 3: the three links into a task this unit started carried
  // only the time, so a comparison with the previous period was gone on the way back up.
  test('the links into a started task keep the comparison with the previous period', async () => {
    const compared = (aspect: string) => `${at(aspect)}&compare=period`
    mount(compared('cost'))
    await screen.findByTestId('observation-unit-tiles')
    const invoked = within(screen.getByTestId('observation-invoked')).getByRole('link', {
      name: '子流程',
    })
    expect(invoked.getAttribute('href')).toContain('compare=period')
    cleanup()

    mount(compared('human'))
    await screen.findByTestId('observation-unit-tiles')
    const round = within(screen.getByRole('table', { name: '人工门的每一轮' })).getByRole('link', {
      name: '在子任务里',
    })
    expect(round.getAttribute('href')).toContain('compare=period')
    cleanup()

    mount(compared('overview'))
    await screen.findByTestId('observation-unit-timeline')
    const course = within(screen.getByTestId('observation-unit-timeline')).getAllByRole('link', {
      name: '看子任务',
    })
    expect(course.length).toBeGreaterThan(0)
    for (const link of course) expect(link.getAttribute('href')).toContain('compare=period')
    cleanup()

    // Without a comparison none is invented; a split at a revision belongs to one capability.
    mount(at('cost'))
    await screen.findByTestId('observation-unit-tiles')
    expect(
      within(screen.getByTestId('observation-invoked'))
        .getByRole('link', { name: '子流程' })
        .getAttribute('href'),
    ).not.toContain('compare=')
  })

  test('human: every round, inherited ones marked and not counted, and what people did', async () => {
    mount(at('human'))
    await screen.findByTestId('observation-unit-tiles')
    expect(tileValue('人工介入次数')).toBe('2')
    expect(tileValue('现在等人处理')).toBe('0')
    const rounds = screen.getByRole('table', { name: '人工门的每一轮' })
    const rows = within(rounds).getAllByRole('row').slice(1)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain('迭代（带意见重做）')
    expect(rows[1]!.getAttribute('data-inherited')).toBe('true')
    const child = within(rows[1]!).getByRole('link', { name: '在子任务里' })
    expect(child.getAttribute('href')).toContain('unit=t-child')
    expect(child.getAttribute('href')).toContain('aspect=human')
    const operations = screen.getByRole('table', { name: '人的操作' })
    expect(within(operations).getByText('人工重试')).toBeTruthy()
    expect(within(operations).getByText('Alice')).toBeTruthy()
    // The whole course is in the overview and time aspects.
    expect(screen.queryByTestId('observation-unit-timeline')).toBeNull()
  })

  test('stability: its counts, by stage, the alerts and the recovery records', async () => {
    mount(at('stability'))
    await screen.findByTestId('observation-unit-tiles')
    expect(tileValue('失败的执行')).toBe('1')
    expect(tileValue('失败重试')).toBe('1')
    expect(tileValue('人工重试与续跑')).toBe('1')
    expect(tileValue('告警')).toBe('1')
    expect(tile('告警').textContent).toContain('其中 1 条未解决')
    const alerts = screen.getByRole('table', { name: '告警' })
    expect(within(alerts).getByText('stuck-running')).toBeTruthy()
    expect(within(alerts).getByText('警告')).toBeTruthy()
    expect(within(alerts).getByText('未解决')).toBeTruthy()
    expect(within(screen.getByRole('table', { name: '恢复记录' })).getByText('resume')).toBeTruthy()
    expect(screen.getByTestId('breakdown-stub').getAttribute('data-aspect')).toBe('stability')
  })

  test('records: the call table of its own calls, paginated, without a unit column', async () => {
    mount(at('records'))
    const table = await screen.findByTestId('calls-stub')
    await waitFor(() => expect(table.getAttribute('data-calls')).toBe('call-1,call-2'))
    expect(table.getAttribute('data-show-unit')).toBe('false')
    expect(requestsTo(`${BASE}/units/workflow/t-1/calls`)[0]!.url.searchParams.get('page')).toBe(
      '1',
    )
    expect(screen.queryByTestId('observation-unit-tiles')).toBeNull()
  })

  test('the "by" picker switches among the part dimensions and keeps the choice in the address', async () => {
    const router = mount(at('overview'))
    const picker = await screen.findByRole('combobox', { name: '按…看' })
    fireEvent.click(picker)
    // The chosen option carries a check mark after its label.
    const options = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((option) => option.textContent?.replace('✓', ''))
    expect(options).toEqual(['节点', 'Agent', '执行原因'])
    // The shared Select commits on mouse down (before the trigger's blur closes the list).
    fireEvent.mouseDown(within(screen.getByRole('listbox')).getByRole('option', { name: 'Agent' }))
    await waitFor(() => expect(searchOf(router).by).toBe('agent'))
    expect(screen.getByTestId('breakdown-stub').getAttribute('data-dimension')).toBe('agent')
    // Type columns belong to the stage table only.
    expect(screen.getByTestId('breakdown-stub').getAttribute('data-columns')).toBe('')
  })
})

describe('RFC-630 unit view: the whole course', () => {
  test('parallel runs, a running run, hatched waits, failure marks and the child task', async () => {
    get(`${BASE}/units/workflow/t-1`, () => ({ body: workflowTask() }))
    mount(at('overview'))
    const swimlane = await screen.findByTestId('observation-unit-swimlane')
    const segment = (id: string) =>
      swimlane.querySelector(`.execution-swimlane__seg[data-segment-id="${id}"]`) as HTMLElement
    // Rows in definition order: the wrapper before what runs inside it.
    const rowNames = within(swimlane)
      .getAllByRole('rowheader')
      .slice(0, 4)
      .map((cell) => cell.textContent)
    expect(rowNames[0]).toContain('loop')
    expect(rowNames[1]).toContain('coder')
    // Two executions overlap on the coder's row.
    expect(segment('run:c-1')).toBeTruthy()
    expect(segment('run:c-2')).toBeTruthy()
    expect(segment('run:c-1').closest('tr')).toBe(segment('run:c-2').closest('tr'))
    // A failure is marked without colour and named; a running one is open at its end.
    expect(segment('run:c-2').getAttribute('data-failed')).toBe('true')
    expect(segment('run:c-2').getAttribute('aria-label')).toContain('失败（E_TIMEOUT）')
    // Implementation gate, round 2: a cost that rests on unpriced calls reads as a lower bound in
    // the readout, never as an exact amount; a fully priced one is exact.
    fireEvent.focus(segment('run:c-2'))
    const readout = screen.getByTestId('observation-unit-timeline').querySelector('.viz-readout')!
    expect(readout.textContent).toContain('¥1.50 起')
    fireEvent.focus(segment('run:c-1'))
    expect(readout.textContent).toContain('¥1.00')
    expect(readout.textContent).not.toContain('起')
    expect(segment('run:c-2').className).toContain('viz-fill--cat-4')
    expect(segment('run:c-3').getAttribute('data-open')).toBe('true')
    expect(segment('run:c-3').getAttribute('aria-label')).toContain('还在运行')
    // Waiting is hatched, never an execution colour.
    const review = segment('wait:review-1:0')
    expect(review.getAttribute('data-kind')).toBe('wait')
    expect(review.className).toContain('viz-fill--wait')
    // The wait inside the child task is on the call node's row, and says so.
    const inherited = segment('wait:call:0')
    expect(inherited.getAttribute('aria-label')).toContain('在子任务里')
    const callRow = inherited.closest('tr')!
    const child = within(callRow).getByRole('link', { name: '看子任务' })
    expect(child.getAttribute('href')).toContain('unit=t-child')
    expect(child.getAttribute('href')).toContain('type=workflow')
    // The legend names the cause fills and the wait fill.
    expect(within(screen.getByTestId('observation-unit-timeline')).getByText('等人')).toBeTruthy()
    // Every segment is also in the data table.
    const tableToggle = within(screen.getByTestId('observation-unit-timeline')).getByText(
      '查看数据表',
    )
    expect(tableToggle).toBeTruthy()
    const dataTable = screen.getByRole('table', { name: '全过程（数据表）' })
    expect(within(dataTable).getAllByRole('row')).toHaveLength(1 + 7)
  })

  // B10 (implementation gate): under an "only" filter the server already keeps the rows of the
  // part; the page filtered them again and lost what the server kept — the review node's row under
  // a stage, the questions of the stages an agent worked on, every run of the unnamed model.
  test('under an "only" filter the rows are the ones the server kept, as they come', () => {
    // Only the coder inside the loop: its runs, and the review of its output on the review row.
    const stage = unitTimelineRows([
      lane('coder', { parentKey: 'loop', runs: [run({ id: 'c-1' })] }),
      lane('review-1', { kind: 'review', waits: [wait({ outcome: 'iterated' })] }),
    ])
    expect(stage.map((row) => [row.stage.key, row.depth, row.waits.length])).toEqual([
      ['coder', 0, 0],
      ['review-1', 0, 1],
    ])
    // Only one agent: its runs, and a question raised on the stage it worked on.
    const agent = unitTimelineRows([
      lane('coder', {
        runs: [run({ id: 'c-1', agentName: null })],
        waits: [wait({ kind: 'clarify', outcome: null, endedAt: null })],
      }),
    ])
    expect(agent[0]!.runs.map((item) => item.id)).toEqual(['c-1'])
    expect(agent[0]!.waits.map((item) => item.kind)).toEqual(['clarify'])
    // Only the unnamed model: the runs carry no model name, and every one of them is kept.
    const unnamed = unitTimelineRows([
      lane('coder', { runs: [run({ id: 'c-1', models: [] }), run({ id: 'c-2', models: [] })] }),
    ])
    expect(unnamed[0]!.runs.map((item) => item.id)).toEqual(['c-1', 'c-2'])
    // A wrapper kept with what runs inside it stays the tree it is.
    expect(
      unitTimelineRows(workflowTask().timeline).map((row) => [row.stage.key, row.depth]),
    ).toEqual([
      ['loop', 0],
      ['coder', 1],
      ['review-1', 0],
      ['call', 0],
    ])
  })

  // RFC-630 local check (2026-11-28, real data): a task of a minute and a half read
  // "22:21, 22:22, 22:22, 22:22, 22:23" on its ruler; ticks under a minute apart need seconds.
  test('a task of a minute and a half reads distinct ticks, to the second', async () => {
    const short = workflowTask({
      unit: unitRow({ outcome: 'done', startedAt: T0, endedAt: T0 + 90_000 }),
      timeline: [
        lane('coder', { runs: [run({ id: 'c-1', startedAt: T0, endedAt: T0 + 90_000 })] }),
      ],
    })
    get(`${BASE}/units/workflow/t-1`, () => ({ body: short }))
    mount(at('overview'))
    const swimlane = await screen.findByTestId('observation-unit-swimlane')
    const ticks = (swimlane.querySelector('thead')?.textContent ?? '').match(
      /\d{2}:\d{2}(:\d{2})?/g,
    )
    expect(ticks?.length).toBeGreaterThanOrEqual(2)
    expect(ticks!.every((tick) => /^\d{2}:\d{2}:\d{2}$/.test(tick))).toBe(true)
    expect(new Set(ticks).size).toBe(ticks!.length)
  })

  test('the ruler shows seconds when its ticks are less than a minute apart', () => {
    const at = Date.UTC(2026, 10, 26, 6, 21, 34)
    expect(unitTimelineNeedsSeconds({ from: at, to: at + 90_000 })).toBe(true)
    expect(unitTimelineNeedsSeconds({ from: at, to: at + 4 * 60_000 - 1 })).toBe(true)
    expect(unitTimelineNeedsSeconds({ from: at, to: at + 4 * 60_000 })).toBe(false)
    expect(unitTimelineNeedsSeconds({ from: at, to: at + 15 * 60_000 })).toBe(false)
  })

  test('drawn: the review row the server kept under a stage filter, and the unnamed model’s runs', async () => {
    get(`${BASE}/units/workflow/t-1`, (call) =>
      call.url.searchParams.get('onlyKind') === 'stage'
        ? {
            body: workflowTask({
              grain: 'part',
              totals: partMeasures({ units: 1 }),
              scope: {
                ...workflowTask().scope,
                only: { kind: 'stage', key: 'coder', label: 'coder' },
              },
              timeline: [
                lane('coder', { parentKey: 'loop', runs: [run({ id: 'c-1' })] }),
                lane('review-1', {
                  kind: 'review',
                  waits: [wait({ startedAt: T0 + 10 * MIN, endedAt: T0 + 30 * MIN })],
                }),
              ],
            }),
          }
        : {
            body: workflowTask({
              grain: 'part',
              totals: partMeasures({ units: 1 }),
              scope: {
                ...workflowTask().scope,
                only: { kind: 'model', key: 'rt/', label: null },
              },
              timeline: [
                lane('coder', {
                  runs: [
                    run({ id: 'c-1', models: [], startedAt: T0, endedAt: T0 + MIN }),
                    run({ id: 'c-2', models: [], startedAt: T0 + 2 * MIN, endedAt: T0 + 3 * MIN }),
                  ],
                }),
              ],
            }),
          },
    )
    mount(at('overview', '&only=stage%3Acoder'))
    const swimlane = await screen.findByTestId('observation-unit-swimlane')
    expect(swimlane.querySelector('[data-segment-id="run:c-1"]')).not.toBeNull()
    expect(swimlane.querySelector('[data-segment-id="wait:review-1:0"]')).not.toBeNull()
    cleanup()

    mount(at('overview', '&only=model%3Art%2F'))
    const unnamed = await screen.findByTestId('observation-unit-swimlane')
    expect(unnamed.querySelector('[data-segment-id="run:c-1"]')).not.toBeNull()
    expect(unnamed.querySelector('[data-segment-id="run:c-2"]')).not.toBeNull()
  })
})

describe('RFC-630 unit view: "去处理"', () => {
  const task = unitRow({ type: 'workflow', unitId: 't-1', taskId: 't-1' })
  const caseRow = unitRow({ type: 'digital-employee', unitId: 'case-1', taskId: null })
  const open = { closedAt: null, outcome: null }

  test('each kind of round leads where it is handled', () => {
    // A review opens that very review; one whose node run is not told opens the review list.
    expect(handleTargetOf(gateRound({ ...open, kind: 'review' }), task)).toEqual({
      to: '/reviews/$nodeRunId',
      params: { nodeRunId: 'run-review-1' },
    })
    expect(
      handleTargetOf(gateRound({ ...open, kind: 'review', gateNodeRunId: null }), task),
    ).toEqual({ to: '/reviews' })
    expect(handleTargetOf(gateRound({ ...open, kind: 'clarify' }), task)).toEqual({
      to: '/tasks/$id',
      params: { id: 't-1' },
      search: { tab: 'task-questions' },
    })
    for (const kind of ['completion', 'delivery'] as const)
      expect(handleTargetOf(gateRound({ ...open, kind }), task)).toEqual({
        to: '/tasks/$id',
        params: { id: 't-1' },
        search: { tab: 'chatroom' },
      })
    expect(handleTargetOf(gateRound({ ...open, kind: 'plan-confirm' }), task)).toEqual({
      to: '/tasks/$id',
      params: { id: 't-1' },
      search: { tab: 'dw-orchestration' },
    })
    for (const kind of ['approval', 'blocked'] as const)
      expect(handleTargetOf(gateRound({ ...open, kind }), caseRow)).toEqual({
        to: '/tasks/employee-cases/$caseId',
        params: { caseId: 'case-1' },
      })
  })

  test('a round of a child task leads to that task; a round that ended leads nowhere', () => {
    expect(
      handleTargetOf(
        gateRound({
          ...open,
          kind: 'clarify',
          inherited: true,
          child: { type: 'workflow', id: 't-child', name: '子流程' },
        }),
        caseRow,
      ),
    ).toEqual({ to: '/tasks/$id', params: { id: 't-child' }, search: { tab: 'task-questions' } })
    expect(handleTargetOf(gateRound({ kind: 'review' }), task)).toBeNull()
    expect(handleTargetOf(gateRound({ ...open, void: true }), task)).toBeNull()
  })

  test('a workgroup task waiting for its completion confirmation: "去处理" opens the room', async () => {
    const unit = unitRow({
      unitId: 't-2',
      taskId: 't-2',
      type: 'workgroup',
      status: 'active',
      outcome: 'awaiting_human',
      endedAt: null,
      waiting: true,
      capability: { type: 'workgroup', id: 'wg-1', name: '编码组', deleted: false },
    })
    get(`${BASE}/units/workgroup/t-2`, () => ({
      body: unitDetail({
        unit,
        gateRounds: [
          gateRound({
            stageKey: 'leader',
            stageLabel: 'leader',
            kind: 'completion',
            openedAt: T0 + HOUR,
            closedAt: null,
            outcome: null,
            deciderUserId: null,
          }),
        ],
      }),
    }))
    mount('/observability?aspect=human&type=workgroup&cap=wg-1&unit=t-2')
    const rounds = await screen.findByRole('table', { name: '人工门的每一轮' })
    expect(within(rounds).getByText('还在等')).toBeTruthy()
    expect(within(rounds).getByRole('link', { name: '去处理' }).getAttribute('href')).toBe(
      '/tasks/t-2?tab=chatroom',
    )
    expect(tileValue('现在等人处理')).toBe('1')
  })
})

describe('RFC-630 unit view: a case and an agent task', () => {
  test('a case: its own status label, "打开交办页", a block that waits leads to the case page', async () => {
    const unit = unitRow({
      unitId: 'case-1',
      taskId: null,
      type: 'digital-employee',
      status: 'active',
      outcome: 'blocked',
      endedAt: null,
      revision: 2,
      capability: { type: 'digital-employee', id: 'de-1', name: '修 bug 的员工', deleted: false },
    })
    get(`${BASE}/units/digital-employee/case-1`, () => ({
      body: unitDetail({
        unit,
        gateRounds: [
          gateRound({
            stageKey: 'implement',
            stageLabel: '实现',
            kind: 'blocked',
            closedAt: null,
            outcome: null,
          }),
        ],
      }),
    }))
    mount('/observability?aspect=human&type=digital-employee&cap=de-1&unit=case-1')
    const facts = await screen.findByTestId('observation-unit-facts')
    expect(within(facts).getByText('需要处理')).toBeTruthy()
    expect(within(facts).getByText('r2')).toBeTruthy()
    expect(within(facts).getByRole('link', { name: '打开交办页' }).getAttribute('href')).toBe(
      '/tasks/employee-cases/case-1',
    )
    expect(within(facts).getByText('还没结束；页面可见时每 30 秒刷新。')).toBeTruthy()
    const rounds = screen.getByRole('table', { name: '人工门的每一轮' })
    expect(within(rounds).getByRole('link', { name: '去处理' }).getAttribute('href')).toBe(
      '/tasks/employee-cases/case-1',
    )
  })

  test('an agent task: one stage, no stage table and no type columns', async () => {
    const unit = unitRow({
      unitId: 't-9',
      taskId: 't-9',
      type: 'agent',
      capability: { type: 'agent', id: 'agent-1', name: '审阅 Agent', deleted: false },
    })
    get(`${BASE}/units/agent/t-9`, () => ({
      body: unitDetail({
        unit,
        stages: [],
        breakdowns: {
          agent: breakdown('agent', [stageRow('agent-1', { stage: undefined })]),
          model: breakdown('model', [stageRow('rt/m', { stage: undefined })]),
        },
      }),
    }))
    mount('/observability?aspect=overview&type=agent&cap=agent-1&unit=t-9')
    const table = await screen.findByTestId('breakdown-stub')
    expect(table.getAttribute('data-dimension')).toBe('agent')
    expect(table.getAttribute('data-columns')).toBe('')
    expect(screen.getByRole('link', { name: '打开任务页' }).getAttribute('href')).toBe('/tasks/t-9')
  })
})

describe('RFC-630 unit view: reading it again, redirects and missing units', () => {
  test('read again every 30 seconds while it has not ended, and not once it has', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    get(`${BASE}/units/workflow/t-run`, () => ({
      body: unitDetail({
        unit: unitRow({
          unitId: 't-run',
          taskId: 't-run',
          status: 'active',
          outcome: 'running',
          endedAt: null,
        }),
      }),
    }))
    get(`${BASE}/units/workflow/t-1`, () => ({ body: workflowTask() }))
    const router = mount('/observability?aspect=overview&type=workflow&unit=t-run')
    await screen.findByTestId('observation-unit-facts')
    expect(requestsTo(`${BASE}/units/workflow/t-run`)).toHaveLength(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    await waitFor(() => expect(requestsTo(`${BASE}/units/workflow/t-run`)).toHaveLength(2))

    await act(async () => {
      await router.navigate({
        to: '/observability',
        search: { aspect: 'overview', range: '30d', type: 'workflow', unit: 't-1' } as never,
      })
    })
    await waitFor(() => expect(requestsTo(`${BASE}/units/workflow/t-1`)).toHaveLength(1))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000)
    })
    expect(requestsTo(`${BASE}/units/workflow/t-1`)).toHaveLength(1)
  })

  test('an internal host task of a digital-employee round is replaced by its case', async () => {
    get(`${BASE}/units/workflow/t-host`, () => ({
      status: 409,
      body: {
        ok: false,
        code: 'observation-unit-is-host-task',
        message: 'host task',
        details: { type: 'digital-employee', unitId: 'case-1' },
      },
    }))
    get(`${BASE}/units/digital-employee/case-1`, () => ({
      body: unitDetail({
        unit: unitRow({
          unitId: 'case-1',
          taskId: null,
          type: 'digital-employee',
          outcome: 'merged',
        }),
      }),
    }))
    const router = mount(
      '/observability?aspect=human&type=workflow&unit=t-host&only=stage%3Anode-1',
    )
    await waitFor(() =>
      expect(searchOf(router)).toMatchObject({ type: 'digital-employee', unit: 'case-1' }),
    )
    // A stage of the host task does not carry over to the case.
    expect(searchOf(router).only).toBeUndefined()
    expect(searchOf(router).aspect).toBe('human')
    expect(router.history.length).toBe(1)
    const facts = await screen.findByTestId('observation-unit-facts')
    expect(within(facts).getByText('已合入')).toBeTruthy()
  })

  // The test above is the control: the same answer does replace the address while the user stays.
  test.each([
    ['does not pull the user back', false],
    ['still opens for a user who turns back', true],
  ])('the case arriving while another page loads %s', async (_name, turnsBack) => {
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    let openReviews = () => {}
    const reviewsGate = new Promise<void>((resolve) => {
      openReviews = resolve
    })
    get(`${BASE}/units/workflow/t-host`, async () => {
      await answered
      return {
        status: 409,
        body: {
          ok: false,
          code: 'observation-unit-is-host-task',
          message: 'host task',
          details: { type: 'digital-employee', unitId: 'case-1' },
        },
      }
    })
    const router = mount('/observability?aspect=human&type=workflow&unit=t-host', reviewsGate)
    await waitFor(() => expect(requestsTo(`${BASE}/units/workflow/t-host`)).toHaveLength(1))
    await waitFor(() => expect(router.state.status).toBe('idle'))
    const written: string[] = []
    const history: RouterHistory = router.history
    history.subscribe(({ location }) => written.push(location.href))

    act(() => router.history.push('/reviews'))
    await act(async () => answer())
    // What the view shows once it knows the case.
    await screen.findByText('这个任务是数字员工某一轮的内部执行，已转到它所属的交办。')
    expect(written).toEqual(['/reviews'])
    if (turnsBack) {
      act(() => router.history.back())
      await waitFor(() => expect(written).toHaveLength(3))
      expect(written[2]).toContain('type=digital-employee&unit=case-1')
      return
    }

    await act(async () => openReviews())
    expect(await screen.findByText('/reviews')).toBeTruthy()
    expect(written).toEqual(['/reviews'])
  })

  test('a unit that does not exist: a notice and a link one level up', async () => {
    get(`${BASE}/units/workflow/t-gone`, () => ({
      status: 404,
      body: { ok: false, code: 'observation-not-found', message: 'not found' },
    }))
    mount('/observability?aspect=cost&type=workflow&cap=wf-1&unit=t-gone')
    const notice = await screen.findByTestId('observation-unit-not-found')
    expect(within(notice).getByText('找不到这个任务，或你无权查看。')).toBeTruthy()
    const up = within(notice).getByRole('link', { name: '回到上一层' }).getAttribute('href')!
    expect(up).toContain('cap=wf-1')
    expect(up).toContain('aspect=cost')
    expect(up).not.toContain('unit=')
  })
})

describe('RFC-630 unit view: an "only" part filter', () => {
  test('the part’s numbers for this unit, the matching rows of the course and the matching calls', async () => {
    // The server restricts the course to the part: the coder's row, without the loop around it or
    // the call node's waiting.
    const detail = workflowTask({
      grain: 'part',
      totals: partMeasures({ units: 1 }),
      scope: {
        ...workflowTask().scope,
        only: { kind: 'stage', key: 'coder', label: 'coder' },
      },
      timeline: workflowTask().timeline.filter((stage) => stage.key === 'coder'),
    })
    get(`${BASE}/units/workflow/t-1`, () => ({ body: detail }))
    get(`${BASE}/units/workflow/t-1/calls`, () => ({
      body: callPage(['call-2'], { kind: 'stage', key: 'coder', label: 'coder' }),
    }))
    mount(at('overview', '&only=stage%3Acoder'))
    const swimlane = await screen.findByTestId('observation-unit-swimlane')
    expect(
      within(swimlane)
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent)[0],
    ).toContain('coder')
    expect(swimlane.querySelector('[data-segment-id="wait:call:0"]')).toBeNull()
    expect(swimlane.querySelector('[data-segment-id="run:w-1"]')).toBeNull()
    const labels = Array.from(
      screen.getByTestId('observation-unit-tiles').querySelectorAll('.metric-tile__label'),
    ).map((label) => label.textContent)
    expect(labels).toEqual([
      '执行次数',
      '成本',
      '执行时长合计',
      '执行失败率',
      '返工与重试的次数占比',
    ])
    expect(requestsTo(`${BASE}/units/workflow/t-1`)[0]!.url.searchParams.get('onlyKind')).toBe(
      'stage',
    )
    cleanup()

    mount(at('records', '&only=stage%3Acoder'))
    const calls = await screen.findByTestId('calls-stub')
    await waitFor(() => expect(calls.getAttribute('data-calls')).toBe('call-2'))
    const asked = requestsTo(`${BASE}/units/workflow/t-1/calls`).at(-1)!.url.searchParams
    expect(asked.get('onlyKind')).toBe('stage')
    expect(asked.get('only')).toBe('coder')
  })

  test('the human aspect does not apply to a model, a cause or a kind of system work', async () => {
    get(`${BASE}/units/workflow/t-1`, () => ({
      body: workflowTask({
        grain: 'part',
        totals: partMeasures({ units: 1 }),
        scope: {
          ...workflowTask().scope,
          only: { kind: 'cause', key: 'auto-retry', label: null },
        },
      }),
    }))
    mount(at('human', '&only=cause%3Aauto-retry'))
    expect(await screen.findByText('这个切面没有对应的人工门，这个面不适用。')).toBeTruthy()
    expect(screen.queryByRole('table', { name: '人工门的每一轮' })).toBeNull()
  })
})

// RFC-630 (WP9 consolidation): the alert list of one unit names a rule and its severity exactly as
// the stability aspect's alert card does — the task page's own name for the rule
// (`tasks.diagnose.rule.<rule>`, the raw code only when it has none) and the severity chip.
describe('RFC-630 unit view: alert names', () => {
  test('a known rule reads as the task page names it, with the severity chip of the alert card', () => {
    render(
      <UnitAlertsCard
        alerts={[
          {
            id: 'al-2',
            rule: 'S3',
            severity: 'error',
            detectedAt: Date.UTC(2026, 10, 27, 8, 0),
            resolvedAt: Date.UTC(2026, 10, 27, 9, 0),
            unit: { type: 'workflow', id: 't-1', name: '修复登录' },
            capabilityName: null,
          },
        ]}
      />,
    )
    const table = screen.getByRole('table', { name: '告警' })
    const row = within(table).getAllByRole('row')[1]!
    expect(within(row).getByRole('rowheader').textContent).toBe(i18n.t('tasks.diagnose.rule.S3'))
    expect(within(row).queryByText('S3')).toBeNull()
    const severity = within(row).getByText(i18n.t('observation.alerts.severity.error'))
    expect(severity.closest('.status-chip--danger')).not.toBeNull()
  })
})
