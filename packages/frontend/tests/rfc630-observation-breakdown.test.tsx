// RFC-630 proposal §4.3 / §5.2 item 4 / §5.3 (design/RFC-630-observability-scope-aspect-navigation/)
// — the "按…看" card and table (components/observability/BreakdownCard.tsx, BreakdownTable.tsx).
//
// RFC-633 §8.4: the server sends every row of a dimension — no "其余" row any more — so the rows
// and the totals row add up by themselves, and the table sorts every row on the client.
//
// Locks: the rows and the totals row add up (tokens and cost; where the rows count
// what the scope counts the totals row is the scope's totals, never a sum of rows, because a wrapper
// stage is the subtotal of the stages inside it); stages are a tree in definition order and causes keep their group order until a header is
// clicked; model rows carry the note that counts do not add up, and an unpriced model row links to
// the pricing section of Settings; the gate-kind and handler tables of the human aspect; a viewer
// of their own tasks has no owner or handler dimension; and where a row leads under proposal §4.3
// (position rows keep the filter, other rows set it only while none is active, platform rows and
// gate kinds lead nowhere). The base of the totals row and of "占全部时长" follows what the rows
// count: rows of calls in a scope of executions total the scope's calls and share the rows' own
// time (no share where a call is under two models); rows of system work total their own sum.
//
// Carried over from the deleted old-page tests (RFC-630 WP9): capability rows without a source or
// whose capability was deleted are named by a sentence, never by an id; a stage removed from the
// workflow says so after its name; a stage tree indents one step per level (`--depth`); and a
// model the runtime did not name has its own name and no "配置价格" link.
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
import type { ReactElement } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  observationModelKey,
  type ObservationBreakdown,
  type ObservationSummary,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import { BreakdownCard, breakdownRowLink } from '../src/components/observability/BreakdownCard'
import {
  BreakdownTable,
  breakdownBase,
  type BreakdownContext,
} from '../src/components/observability/BreakdownTable'
import {
  validateObservationSearch,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import {
  MINUTE,
  YUAN,
  breakdown,
  measures,
  partMeasures,
  row,
  stat,
  summary,
} from './rfc630-observation-fixtures'

vi.mock('@/components/observability/typeColumns', () => ({
  stageTypeColumns: () => [],
  capabilityTypeColumns: () => [],
}))

function harness(
  initial: string,
  view: (search: ObservationSearch, go: (next: ObservationSearch) => void) => ReactElement,
) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw) => {
    throw new Error(`Unexpected request: ${String(raw)}`)
  })
  const root = createRootRoute({ component: () => <Outlet /> })
  const page = createRoute({
    getParentRoute: () => root,
    path: '/observability',
    validateSearch: (raw: Record<string, unknown>) => validateObservationSearch(raw),
    component: function Page() {
      const search = page.useSearch() as ObservationSearch
      const navigate = page.useNavigate()
      return view(search, (next) => void navigate({ search: next }))
    },
  })
  const settings = createRoute({
    getParentRoute: () => root,
    path: '/settings',
    component: () => <p>settings</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([page, settings]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as AnyRouter} />
    </QueryClientProvider>,
  )
  return router
}

/** Tokens split 1000 / 500 / 100 / 400 in proportion to a total. */
const tokensOf = (total: number) => ({
  input: total * 0.5,
  cacheRead: total * 0.25,
  cacheWrite: total * 0.05,
  output: total * 0.2,
})

const totals = partMeasures({ tokens: tokensOf(2000), costNano: 2 * YUAN })
const context: BreakdownContext = {
  grain: 'unit',
  runsAre: 'executions',
  totals,
  identities: [],
  type: 'workflow',
}

function mountTable(
  table: ObservationBreakdown,
  aspect: 'cost' | 'time' | 'overview' = 'cost',
  extra: Partial<BreakdownContext> = {},
) {
  return harness('/observability?aspect=cost', () => (
    <BreakdownTable
      breakdown={table}
      aspect={aspect}
      context={{ ...context, ...extra }}
      testid="breakdown-under-test"
    />
  ))
}

/** The text of one column for every body and footer row, by its header. */
function column(name: string): string[] {
  const table = within(screen.getByTestId('breakdown-under-test')).getByRole('table')
  const names = [...table.querySelectorAll('thead th')].map((cell) =>
    (cell.textContent ?? '').replace(/[↕▲▼]/g, '').trim(),
  )
  const index = names.indexOf(name)
  if (index < 0) throw new Error(`no column ${name}`)
  return [...table.querySelectorAll('tbody tr, tfoot tr')].map(
    (line) => (line.children[index] as HTMLElement).textContent ?? '',
  )
}

const rowNames = () =>
  [
    ...within(screen.getByTestId('breakdown-under-test'))
      .getByRole('table')
      .querySelectorAll('tbody tr, tfoot tr'),
  ].map((line) => line.getAttribute('data-row'))

beforeEach(async () => {
  setBaseUrl('http://localhost')
  setToken('test-token')
  await i18n.changeLanguage('zh-CN')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setToken('')
})

describe('RFC-630 breakdown: rows add up', () => {
  // RFC-633 §8.4: every row comes — none is merged into "其余" — so the rows add up to the totals.
  test('every row and the totals row add up in tokens and cost; there is no "其余" row', async () => {
    mountTable(
      breakdown('agent', [
        row('agent-1', {
          label: 'coder',
          measures: partMeasures({ tokens: tokensOf(1000), costNano: YUAN }),
        }),
        row('agent-2', {
          label: 'reviewer',
          measures: partMeasures({ tokens: tokensOf(600), costNano: 0.6 * YUAN }),
        }),
        row('agent-3', {
          label: 'tester',
          measures: partMeasures({ tokens: tokensOf(400), costNano: 0.4 * YUAN }),
        }),
      ]),
    )
    await screen.findByTestId('breakdown-under-test')
    expect(rowNames()).toEqual(['agent-1', 'agent-2', 'agent-3', 'total'])
    expect(column('名称')).toEqual(['coder', 'reviewer', 'tester', '合计'])
    expect(column('成本')).toEqual(['¥1.00', '¥0.60', '¥0.40', '¥2.00'])
    expect(column('Token')).toEqual(['1K', '600', '400', '2K'])
    expect(column('成本占比')).toEqual(['50%', '30%', '20%', '100%'])
    const text = screen.getByTestId('breakdown-under-test').textContent ?? ''
    expect(text).not.toContain('其余')
    expect(text).not.toContain('最多 200 行')
  })

  // RFC-633: the table lists every row it is given, however many, and sorts all of them.
  test('a dimension of more than 200 values lists every row and sorts them all', async () => {
    const many = Array.from({ length: 230 }, (_, index) =>
      row(`agent-${index}`, {
        label: `agent ${index}`,
        measures: partMeasures({ tokens: tokensOf(10), costNano: (index + 1) * 1_000_000 }),
      }),
    )
    mountTable(breakdown('agent', many))
    await screen.findByTestId('breakdown-under-test')
    const names = rowNames()
    expect(names).toHaveLength(231)
    expect(names.at(-1)).toBe('total')
    // The cost aspect opens on cost, largest first: the last value given is the first row.
    expect(names[0]).toBe('agent-229')
    fireEvent.click(screen.getByRole('button', { name: '成本，降序' }))
    expect(rowNames()[0]).toBe('agent-0')
    expect(rowNames()).toHaveLength(231)
  })

  test("a wrapper is the subtotal of what runs inside it: a tree, and the totals row is the scope's", async () => {
    const stage = (
      order: number,
      parentKey: string | null,
      kind: 'wrapper-loop' | 'agent-single',
    ) => ({ kind, parentKey, order, removed: false })
    const spent = (tokens: number, yuan: number) =>
      partMeasures({ tokens: tokensOf(tokens), costNano: yuan * YUAN })
    mountTable(
      breakdown('stage', [
        // The loop is stored after the node it wraps; it is shown before it, as its subtotal.
        row('plan', {
          label: '方案',
          stage: stage(1, null, 'agent-single'),
          measures: spent(500, 0.5),
        }),
        row('code', {
          label: '编码',
          stage: stage(2, 'loop', 'agent-single'),
          measures: spent(1500, 1.5),
        }),
        row('loop', {
          label: '编码循环',
          stage: stage(3, null, 'wrapper-loop'),
          measures: spent(1500, 1.5),
        }),
      ]),
    )
    await screen.findByTestId('breakdown-under-test')
    expect(rowNames()).toEqual(['plan', 'loop', 'code', 'total'])
    const code = screen.getByTestId('breakdown-under-test').querySelector('[data-row="code"] th')!
    expect(code.className).toContain('observation-agg__indent')
    // 0.5 + 1.5 + 1.5 would be 3.5: the totals row is the scope's own ¥2.
    expect(column('成本')).toEqual(['¥0.50', '¥1.50', '¥1.50', '¥2.00'])
    expect(column('成本占比')).toEqual(['25%', '75%', '75%', '100%'])
  })

  test('causes keep their group order until a header is clicked', async () => {
    mountTable(
      breakdown('cause', [
        row('first', { measures: partMeasures({ tokens: tokensOf(400), costNano: 0.4 * YUAN }) }),
        row('review-rework', {
          measures: partMeasures({ tokens: tokensOf(1600), costNano: 1.6 * YUAN }),
        }),
      ]),
    )
    await screen.findByTestId('breakdown-under-test')
    expect(column('名称').slice(0, 2)).toEqual(['首次执行', '评审返工'])
    fireEvent.click(screen.getByRole('button', { name: '成本' }))
    expect(column('名称').slice(0, 2)).toEqual(['评审返工', '首次执行'])
    expect(
      within(screen.getByTestId('breakdown-under-test'))
        .getAllByRole('columnheader')
        .filter((cell) => cell.getAttribute('aria-sort') === 'descending')
        .map((cell) => (cell.textContent ?? '').replace(/[↕▲▼]/g, '')),
    ).toEqual(['成本'])
  })
})

// B2 (implementation gate): rows of agents, models and system work count calls, while a whole run
// counts executions — the totals row showed the scope's executions under "调用次数", and
// "占全部时长" divided call time by execution time.
describe('RFC-630 breakdown: the base of the totals row and the shares', () => {
  const minutes = (value: number) => ({ ...stat(value * MINUTE), total: value * MINUTE })
  const runs = (count: number) => ({ count, ended: count, failed: 0, retries: 0, interrupted: 0 })
  // A whole run: 30 executions, 20 calls, 4 hours of execution time.
  const wholeRun = partMeasures({
    tokens: tokensOf(2000),
    costNano: 2 * YUAN,
    calls: 20,
    runs: runs(30),
    runMs: minutes(240),
  })
  const agents = breakdown('agent', [
    row('agent-1', {
      label: 'coder',
      measures: partMeasures({ runs: runs(12), runMs: minutes(60), calls: 12 }),
    }),
    row('agent-2', {
      label: 'reviewer',
      measures: partMeasures({ runs: runs(5), runMs: minutes(30), calls: 5 }),
    }),
    row('agent-3', {
      label: 'tester',
      measures: partMeasures({ runs: runs(3), runMs: minutes(10), calls: 3 }),
    }),
  ])

  test('by agent: the totals row counts the scope’s calls, the sum of every row', async () => {
    mountTable(agents, 'cost', { totals: wholeRun })
    await screen.findByTestId('breakdown-under-test')
    expect(rowNames()).toEqual(['agent-1', 'agent-2', 'agent-3', 'total'])
    expect(column('调用次数')).toEqual(['12', '5', '3', '20'])
  })

  test('by system work: the rows are a part of the scope, and the totals row is their own sum', async () => {
    mountTable(
      breakdown('system', [
        row('memory-distill', {
          measures: partMeasures({ tokens: tokensOf(300), costNano: 0.3 * YUAN, runs: runs(4) }),
        }),
        row('custom-kind', {
          measures: partMeasures({ tokens: tokensOf(100), costNano: 0.1 * YUAN, runs: runs(2) }),
        }),
      ]),
      'cost',
      { totals: wholeRun },
    )
    await screen.findByTestId('breakdown-under-test')
    expect(column('名称')).toEqual(['记忆提取', 'custom-kind', '合计'])
    expect(column('调用次数')).toEqual(['4', '2', '6'])
    expect(column('Token')).toEqual(['300', '100', '400'])
    expect(column('成本')).toEqual(['¥0.30', '¥0.10', '¥0.40'])
    // Their share is of the scope: what the system work took of all of it.
    expect(column('成本占比')).toEqual(['15%', '5%', '20%'])
  })

  test('by agent, time: the share is of the rows’ own time, and the shares add up to 100%', async () => {
    mountTable(agents, 'time', { totals: wholeRun })
    await screen.findByTestId('breakdown-under-test')
    const shares = column('占全部时长')
    expect(shares).toEqual(['60%', '30%', '10%'])
    expect(shares.reduce((sum, text) => sum + Number.parseInt(text, 10), 0)).toBe(100)
  })

  test('by model, time: a call under two models overlaps, so no share is shown', async () => {
    mountTable(
      breakdown(
        'model',
        [
          row(observationModelKey('rt-1', 'opus'), {
            label: 'opus',
            measures: partMeasures({ runs: runs(12), runMs: minutes(60) }),
          }),
          row(observationModelKey('rt-1', 'haiku'), {
            label: 'haiku',
            measures: partMeasures({ runs: runs(10), runMs: minutes(50) }),
          }),
        ],
        { countsAdditive: false },
      ),
      'time',
      { totals: wholeRun },
    )
    await screen.findByTestId('breakdown-under-test')
    expect(column('占全部时长')).toEqual(['—', '—'])
  })

  test('rows that count what the scope counts keep the scope as their base', async () => {
    mountTable(
      breakdown('stage', [
        row('plan', {
          label: '方案',
          stage: { kind: 'agent-single', parentKey: null, order: 1, removed: false },
          measures: partMeasures({ runs: runs(10), runMs: minutes(60) }),
        }),
      ]),
      'time',
      { totals: wholeRun },
    )
    await screen.findByTestId('breakdown-under-test')
    expect(column('占全部时长')).toEqual(['25%'])
  })

  test('the base itself', () => {
    const executions = { runsAre: 'executions' as const, totals: wholeRun }
    expect(breakdownBase(agents, executions)).toMatchObject({
      runMs: 100 * MINUTE,
      row: { runs: { count: 20 }, tokens: wholeRun.tokens, costNano: 2 * YUAN },
    })
    // Already counting calls (only one agent, or platform calls): the scope's own totals.
    const calls = { runsAre: 'calls' as const, totals: wholeRun }
    expect(breakdownBase(agents, calls)).toEqual({
      totals: wholeRun,
      runMs: 240 * MINUTE,
      row: wholeRun,
    })
    expect(breakdownBase({ ...agents, countsAdditive: false }, executions).runMs).toBeNull()
  })
})

describe('RFC-630 breakdown: models', () => {
  const opus = observationModelKey('rt-1', 'opus')
  const local = observationModelKey('rt-2', 'qwen')
  const models = breakdown(
    'model',
    [
      row(opus, {
        label: 'opus',
        sub: 'Claude',
        measures: partMeasures({ tokens: tokensOf(1500), costNano: 2 * YUAN }),
        model: {
          runtimeKey: 'rt-1',
          runtimeName: 'Claude',
          protocol: 'claude-code',
          model: 'opus',
        },
      }),
      row(local, {
        label: 'qwen',
        sub: '本地',
        measures: partMeasures({ tokens: tokensOf(500), costNano: 0, unpricedCalls: 4 }),
        model: { runtimeKey: 'rt-2', runtimeName: '本地', protocol: 'opencode', model: 'qwen' },
      }),
    ],
    { countsAdditive: false },
  )

  test('model rows say counts do not add up; an unpriced model links to its price', async () => {
    mountTable(models, 'cost', {
      totals: partMeasures({ tokens: tokensOf(2000), costNano: 2 * YUAN, unpricedCalls: 4 }),
    })
    const table = await screen.findByTestId('breakdown-under-test')
    expect(table.textContent).toContain(
      '一次调用用到不止一个模型时，它在每个模型下各算一次，所以次数、时长、失败不能相加；Token 与成本可以相加。',
    )
    const qwen = table.querySelector(`[data-row="${local}"]`) as HTMLElement
    const price = within(qwen).getByRole('link', { name: '配置价格' })
    expect(price.getAttribute('href')).toContain('/settings')
    expect(price.getAttribute('href')).toContain('tab=runtime')
    expect(price.getAttribute('href')).toContain('#token-cost')
    expect(qwen.textContent).toContain('未定价')
    const priced = table.querySelector(`[data-row="${opus}"]`) as HTMLElement
    expect(within(priced).queryByRole('link', { name: '配置价格' })).toBeNull()
    // With unpriced calls in the scope the share is of tokens, and the table says so.
    expect(table.textContent).toContain('范围里有未定价的调用，成本占比按 Token 算。')
  })
})

describe('RFC-630 breakdown: the human aspect and the viewer', () => {
  const humanSummary = (over: Partial<ObservationSummary> = {}): ObservationSummary =>
    summary({
      scope: {
        type: 'workflow',
        capability: { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false },
        unit: null,
        only: null,
      },
      identities: [{ id: 'u-1', username: 'lin', displayName: '林' }],
      totals: measures({
        gates: [
          {
            kind: 'review',
            rounds: 4,
            waitMs: stat(30 * MINUTE),
            waitTotalMs: 120 * MINUTE,
            judged: 4,
            rejected: 1,
          },
          {
            kind: 'clarify',
            rounds: 2,
            waitMs: stat(10 * MINUTE),
            waitTotalMs: 20 * MINUTE,
            judged: 0,
            rejected: 0,
          },
          {
            kind: 'blocked',
            rounds: 0,
            waitMs: stat(null),
            waitTotalMs: 0,
            judged: 0,
            rejected: 0,
          },
        ],
      }),
      gates: {
        review: null,
        clarify: null,
        mindmap: null,
        completion: null,
        planConfirm: null,
        people: [{ userId: 'u-1', decisions: 3, comments: 5, answers: 2, responseP50: 4 * MINUTE }],
      },
      ...over,
    })

  function mountCard(
    initial: string,
    viewerScope: ObservationViewerScope,
    data: ObservationSummary,
  ) {
    return harness(initial, (search, go) => (
      <BreakdownCard
        summary={data}
        aspect={search.aspect}
        search={search}
        onSearch={go}
        viewerScope={viewerScope}
        units={null}
      />
    ))
  }

  test('the human aspect opens on gate kinds: one row per kind that occurred, never a link', async () => {
    mountCard('/observability?aspect=human&type=workflow&cap=wf-1', 'all', humanSummary())
    const card = await screen.findByTestId('observation-breakdown')
    const table = within(card).getByRole('table')
    const kinds = [...table.querySelectorAll('tbody tr')].map((line) =>
      line.getAttribute('data-row'),
    )
    expect(kinds).toEqual(['review', 'clarify'])
    const review = table.querySelector('[data-row="review"]') as HTMLElement
    expect(review.textContent).toContain('评审')
    expect(review.textContent).toContain('4')
    expect(review.textContent).toContain('25%')
    expect(within(table).queryAllByRole('link')).toEqual([])
  })

  test('by handler: rounds handled, comments, answers, response time per person', async () => {
    mountCard(
      '/observability?aspect=human&type=workflow&cap=wf-1&by=handler',
      'all',
      humanSummary(),
    )
    const card = await screen.findByTestId('observation-breakdown')
    const table = within(card).getByRole('table')
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => (cell.textContent ?? '').replace(/[↕▲▼]/g, '').trim()),
    ).toEqual(['处理人', '处理的轮次', '提出的意见数', '回答的问题数', '响应时长'])
    const person = table.querySelector('[data-row="u-1"]') as HTMLElement
    expect(person.textContent).toContain('林')
    expect(person.textContent).toContain('3')
    expect(person.textContent).toContain('5')
  })

  test('a viewer of their own tasks has no owner and no handler dimension', async () => {
    mountCard(
      '/observability?aspect=human&type=workflow&cap=wf-1',
      'own',
      humanSummary({ viewerScope: 'own' }),
    )
    await screen.findByTestId('observation-breakdown')
    fireEvent.click(screen.getByRole('combobox', { name: '按…看' }))
    // The chosen option carries a check mark after its label.
    const options = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((option) => option.textContent?.replace('✓', ''))
    expect(options).toContain('人工门的种类')
    expect(options).not.toContain('处理人')
    expect(options).not.toContain('发起人')
  })

  test('a viewer of every task has both', async () => {
    mountCard('/observability?aspect=human&type=workflow&cap=wf-1', 'all', humanSummary())
    await screen.findByTestId('observation-breakdown')
    fireEvent.click(screen.getByRole('combobox', { name: '按…看' }))
    // The chosen option carries a check mark after its label.
    const options = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((option) => option.textContent?.replace('✓', ''))
    expect(options).toContain('处理人')
    expect(options).toContain('发起人')
  })
})

describe('RFC-630 breakdown: where a row leads (proposal §4.3)', () => {
  const base = validateObservationSearch({ aspect: 'cost' })
  const filtered = validateObservationSearch({ aspect: 'cost', only: 'agent:agent-1' })

  test('type and capability rows move the scope and keep the filter', () => {
    expect(breakdownRowLink('type', row('workgroup'), filtered, 'all')?.search).toMatchObject({
      type: 'workgroup',
      only: 'agent:agent-1',
      aspect: 'cost',
    })
    const capability = row('workflow:wf-1', {
      capability: { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false },
    })
    expect(breakdownRowLink('capability', capability, filtered, 'all')?.search).toMatchObject({
      type: 'workflow',
      cap: 'wf-1',
      only: 'agent:agent-1',
    })
    // Platform calls under "all" are capabilities of the platform type.
    const platform = row('platform:memory-distill', {
      capability: { type: 'platform', id: 'memory-distill', name: null, deleted: false },
    })
    expect(breakdownRowLink('capability', platform, base, 'all')?.search).toMatchObject({
      type: 'platform',
      cap: 'memory-distill',
    })
  })

  test('other rows set the filter only while none is active', () => {
    expect(breakdownRowLink('model', row('rt%2D1/opus'), base, 'all')?.search.only).toBe(
      'model:rt%2D1/opus',
    )
    expect(
      breakdownRowLink('model', row('rt%2D1/opus', { drill: false }), filtered, 'all'),
    ).toBeNull()
    expect(breakdownRowLink('origin', row('manual'), filtered, 'all')).toBeNull()
  })

  test('platform rows, rows without a value, gate kinds and handlers lead nowhere', () => {
    expect(breakdownRowLink('origin', row('platform'), base, 'all')).toBeNull()
    expect(breakdownRowLink('owner', row('-'), base, 'all')).toBeNull()
    expect(breakdownRowLink('gate', row('review'), base, 'all')).toBeNull()
    expect(breakdownRowLink('handler', row('u-1'), base, 'all')).toBeNull()
  })

  test('the platform row of a breakdown by origin is named, and is not a link', async () => {
    mountTable(breakdown('origin', [row('manual'), row('platform')]), 'cost', { type: null })
    const table = await screen.findByTestId('breakdown-under-test')
    expect(column('名称').slice(0, 2)).toEqual(['手动', '任务之外的平台调用'])
    expect(within(table).queryAllByRole('link')).toEqual([])
  })
})

// Locks how the name cell of a row reads where the row has no plain name of its own. Carries over
// scenarios of the deleted old-page tests (rfc616-process-metrics-page, RFC-630 WP9).
describe('RFC-630 breakdown: names without a plain name (carried over)', () => {
  test('a capability without a source and a deleted one are named by a sentence, not an id', async () => {
    mountTable(
      breakdown('capability', [
        row('workflow:-', {
          capability: { type: 'workflow', id: '-', name: null, deleted: false },
        }),
        row('workflow:wf-gone', {
          capability: { type: 'workflow', id: 'wf-gone', name: null, deleted: true },
        }),
      ]),
    )
    await screen.findByTestId('breakdown-under-test')
    expect(rowNames()).toEqual(['workflow:-', 'workflow:wf-gone', 'total'])
    expect(column('名称')).toEqual(['没有来源工作流的任务', '已删除的工作流', '合计'])
  })

  test('a stage removed from the workflow says so after its name', async () => {
    mountTable(
      breakdown('stage', [
        row('code', {
          label: '编码',
          stage: { kind: 'agent-single', parentKey: null, order: 1, removed: false },
        }),
        row('old-review', {
          label: '旧评审',
          stage: { kind: 'agent-single', parentKey: null, order: 2, removed: true },
        }),
      ]),
    )
    const table = await screen.findByTestId('breakdown-under-test')
    expect(column('名称')).toEqual(['编码', '旧评审 （已从工作流移除）', '合计'])
    const marker = table.querySelector('[data-row="old-review"] th .muted') as HTMLElement
    expect(marker.textContent?.trim()).toBe('（已从工作流移除）')
    expect(table.querySelector('[data-row="code"] th .muted')).toBeNull()
  })

  test('a stage inside a loop inside a Git wrapper sits two steps in', async () => {
    const stage = (
      order: number,
      parentKey: string | null,
      kind: 'wrapper-git' | 'wrapper-loop' | 'agent-single',
    ) => ({ kind, parentKey, order, removed: false })
    mountTable(
      breakdown('stage', [
        // Stored in the order the definition keeps them: what is inside before what wraps it.
        row('code', { label: '编码', stage: stage(1, 'loop', 'agent-single') }),
        row('loop', { label: '实现循环', stage: stage(2, 'git', 'wrapper-loop') }),
        row('git', { label: '改动范围', stage: stage(3, null, 'wrapper-git') }),
      ]),
    )
    const table = await screen.findByTestId('breakdown-under-test')
    expect(rowNames()).toEqual(['git', 'loop', 'code', 'total'])
    expect(column('名称')).toEqual(['改动范围', '实现循环', '编码', '合计'])
    const names = ['git', 'loop', 'code'].map(
      (key) => table.querySelector(`[data-row="${key}"] th`) as HTMLElement,
    )
    expect(names.map((cell) => cell.style.getPropertyValue('--depth'))).toEqual(['', '1', '2'])
    expect(names.map((cell) => cell.classList.contains('observation-agg__indent'))).toEqual([
      false,
      true,
      true,
    ])
    expect(names.every((cell) => cell.classList.contains('observation-agg__name'))).toBe(true)
  })

  test('a model the runtime did not name has its own name and no price link, even unpriced', async () => {
    const unnamed = observationModelKey('rt-3', '')
    const named = observationModelKey('rt-2', 'qwen')
    mountTable(
      breakdown(
        'model',
        [
          row(unnamed, {
            measures: partMeasures({ tokens: tokensOf(500), costNano: 0, unpricedCalls: 2 }),
            model: { runtimeKey: 'rt-3', runtimeName: '本地', protocol: 'opencode', model: '' },
          }),
          row(named, {
            label: 'qwen',
            measures: partMeasures({ tokens: tokensOf(500), costNano: 0, unpricedCalls: 4 }),
            model: { runtimeKey: 'rt-2', runtimeName: '本地', protocol: 'opencode', model: 'qwen' },
          }),
        ],
        { countsAdditive: false },
      ),
      'cost',
      { totals: partMeasures({ tokens: tokensOf(1000), costNano: 0, unpricedCalls: 6 }) },
    )
    const table = await screen.findByTestId('breakdown-under-test')
    const cell = (key: string) => table.querySelector(`[data-row="${key}"] th`) as HTMLElement
    expect(cell(unnamed).textContent).toContain('未标明模型')
    expect(cell(unnamed).querySelector('.observation-agg__sub')?.textContent).toBe('本地')
    expect(within(cell(unnamed)).queryByRole('link', { name: '配置价格' })).toBeNull()
    // The row is unpriced all the same; only a named model can be priced.
    const unnamedRow = table.querySelector(`[data-row="${unnamed}"]`) as HTMLElement
    expect(unnamedRow.textContent).toContain('未定价')
    expect(within(cell(named)).getByRole('link', { name: '配置价格' })).toBeTruthy()
  })
})

// RFC-633 §8.4: the summary carries only the dimension the card shows (and stage and cause);
// another one picked is read then. While it is read the card says so over the numbers of a moment
// ago, and a dimension that came back without rows is "no data", never an endless wait.
describe('RFC-633 breakdown: a dimension asked for when it is picked', () => {
  function mountPending(pending: boolean | undefined, data: ObservationSummary) {
    return harness('/observability?aspect=cost&type=workflow&cap=wf-1&by=agent', (search, go) => (
      <BreakdownCard
        summary={data}
        aspect={search.aspect}
        search={search}
        onSearch={go}
        viewerScope="all"
        units={null}
        {...(pending === undefined ? {} : { pending })}
      />
    ))
  }

  test('while the picked dimension is read the card shows it is loading', async () => {
    mountPending(true, summary({ breakdowns: {} }))
    const card = await screen.findByTestId('observation-breakdown')
    expect(within(card).getByTestId('observation-breakdown-loading')).toBeTruthy()
    expect(within(card).queryByText('这个时间范围内没有数据')).toBeNull()
  })

  test('a dimension the summary does not carry, once read, is no data', async () => {
    mountPending(undefined, summary({ breakdowns: {} }))
    const card = await screen.findByTestId('observation-breakdown')
    expect(within(card).getByText('这个时间范围内没有数据')).toBeTruthy()
    expect(within(card).queryByTestId('observation-breakdown-loading')).toBeNull()
  })

  test('the dimension once it arrives is the table, whatever `pending` says', async () => {
    mountPending(
      true,
      summary({ breakdowns: { agent: breakdown('agent', [row('agent-1', { label: 'coder' })]) } }),
    )
    const card = await screen.findByTestId('observation-breakdown')
    expect(within(card).getByText('coder')).toBeTruthy()
    expect(within(card).queryByTestId('observation-breakdown-loading')).toBeNull()
  })
})
