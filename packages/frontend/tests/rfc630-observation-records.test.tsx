// RFC-630 proposal §5.4 / §5.7 (design/RFC-630-observability-scope-aspect-navigation/) — the
// records aspect: the unit table (components/observability/UnitsTable.tsx) and the call table
// (components/observability/CallsTable.tsx).
//
// Locks: the three column sets of the unit table (概要 / 用量 / 过程, the last not offered in scope
// "all"; no owner column for a viewer of their own tasks); search by name or id; the seven status
// filters, the unfinished ones saying they ignore the time range; the four sortable columns with
// `aria-sort` on the sorted one only; page numbers; the object's own status label and the origin of
// a run another run started; a row leads to that unit's whole course. The call table: every column
// of proposal §5.4, full numbers (no K or M), the totals row, a row leading to its unit, and one
// unit's table listing only its own calls.
//
// RFC-633 §8.5 / §8.7 (design/RFC-633-observability-complete-live-statistics): search and sort
// cover every unit — no "the newest N" note — and no call list is cut at a limit; an archived unit
// says "已归档" and leads nowhere.
//
// Carried over from the deleted old-page tests (RFC-630 WP9): the cells of the 概要 set (the time
// split as a thin bar read as one image, a run without a running-time record saying so, a legend in
// the filter bar listing every part the bars show, "未定价" / "¥x 起", a "+" on a lower-bound token
// count); the 过程 cells of a workgroup (驳回 / 直接通过 / 触顶) and of a digital employee (rework
// named by `stageLabels`); the name column (a row header with a readable minimum width, the origin
// never wrapping, the table in its scrolling viewport); and the call table's "运行时未报告" usage
// and failed status.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  type ObservationCapabilityDetail,
  type ObservationCapabilityRef,
  type ObservationScopeEcho,
  type ObservationType,
  type ObservationUnitRow,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import { CallsTable } from '../src/components/observability/CallsTable'
import { capabilityPageLink } from '../src/components/observability/CapabilityName'
import {
  pageLink,
  positionSearch,
  unitPosition,
} from '../src/components/observability/observationLinks'
import { observationArgs } from '../src/components/observability/observationQueries'
import {
  validateObservationSearch,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'
import { UnitsTable, unitColumns } from '../src/components/observability/UnitsTable'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import {
  MINUTE,
  YUAN,
  callPage,
  callRow,
  echo,
  unitPage,
  unitRow,
} from './rfc630-observation-fixtures'

const ANCHOR = 1_800_000_000_000
const UNITS = '/api/observability/units'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8')

const calls: URL[] = []
let unitAnswer: (url: URL) => unknown = () => ({})

function echoOf(url: URL): ObservationScopeEcho {
  const type = (url.searchParams.get('type') ?? null) as ObservationType | null
  const capability = url.searchParams.get('capability')
  return echo({
    type,
    capability:
      capability === null || type === null
        ? null
        : { type, id: capability, name: '需求开发', deleted: false },
  })
}

function harness(
  initial: string,
  view: (search: ObservationSearch, go: (next: ObservationSearch) => void) => ReactElement,
) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw) => {
    const url = new URL(String(raw))
    calls.push(url)
    if (url.pathname !== UNITS) throw new Error(`Unexpected request: ${url.pathname}`)
    return new Response(JSON.stringify(unitAnswer(url)), {
      status: 200,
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
      return view(search, (next) => void navigate({ search: next }))
    },
  })
  // The pages a capability name leads to.
  const others = ['/workflows/$id', '/workgroups/$id', '/agents/$id'].map((path) =>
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
  return router
}

function mountUnits(initial: string, viewerScope: ObservationViewerScope = 'all') {
  return harness(initial, (search, go) => (
    <UnitsTable
      search={search}
      onSearch={go}
      viewerScope={viewerScope}
      args={observationArgs(search, ANCHOR).units}
    />
  ))
}

const searchOf = (router: AnyRouter) => router.state.location.search as ObservationSearch
const lastUnits = () => calls.filter((url) => url.pathname === UNITS).at(-1)!
/** Header names without the sort arrows. */
const headers = (table: HTMLElement) =>
  within(table)
    .getAllByRole('columnheader')
    .map((cell) => (cell.textContent ?? '').replace(/[↕▲▼]/g, '').trim())
/** The cell of one body row under the column of that header. */
const cellOf = (table: HTMLElement, line: HTMLElement, header: string): HTMLElement => {
  const index = headers(table).indexOf(header)
  if (index < 0) throw new Error(`no column ${header}`)
  return line.children[index] as HTMLElement
}

beforeEach(async () => {
  setBaseUrl('http://localhost')
  setToken('test-token')
  await i18n.changeLanguage('zh-CN')
  calls.length = 0
  unitAnswer = (url) => ({ ...unitPage([unitRow()]), scope: echoOf(url) })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setToken('')
})

describe('RFC-630 records: the unit table', () => {
  test('three column sets; 过程 only below scope "all"; the owner only for viewers of every task', () => {
    expect(unitColumns('summary', 'workflow', 'type', 'all')).toEqual([
      'capability',
      'status',
      'origin',
      'owner',
      'started',
      'lead',
      'split',
      'tokens',
      'cost',
      'interventions',
      'firstPass',
    ])
    expect(unitColumns('summary', 'workflow', 'capability', 'own')).not.toContain('owner')
    expect(unitColumns('summary', 'workflow', 'capability', 'all')).not.toContain('capability')
    expect(unitColumns('usage', null, 'all', 'all')).toEqual([
      'calls',
      'input',
      'cacheRead',
      'cacheWrite',
      'output',
      'tokens',
      'cost',
    ])
    expect(unitColumns('process', 'workflow', 'type', 'all')).toEqual([
      'reviewRounds',
      'clarifyRounds',
      'retries',
    ])
    expect(unitColumns('process', 'workgroup', 'type', 'all')).toEqual([
      'rounds',
      'assignments',
      'completion',
    ])
    expect(unitColumns('process', 'digital-employee', 'type', 'all')).toEqual(['rework'])
    expect(unitColumns('process', 'agent', 'type', 'all')).toEqual(['clarifyRounds', 'retries'])
  })

  test('the column sets render and switch through the URL', async () => {
    const router = mountUnits('/observability?aspect=records&type=workflow')
    const table = await screen.findByTestId('observation-units-table')
    expect(headers(table)).toEqual([
      '名称',
      '能力',
      '状态',
      '来源',
      '发起人',
      '开始',
      '总历时',
      '时间花在哪',
      'Token',
      '成本',
      '人工介入',
      '一次通过',
    ])
    fireEvent.click(screen.getByRole('radio', { name: '用量' }))
    await waitFor(() => expect(searchOf(router).cols).toBe('usage'))
    expect(headers(screen.getByTestId('observation-units-table'))).toEqual([
      '名称',
      '调用数',
      '输入',
      '缓存读取',
      '缓存写入',
      '输出',
      'Token',
      '成本',
    ])
    fireEvent.click(screen.getByRole('radio', { name: '过程' }))
    await waitFor(() => expect(searchOf(router).cols).toBe('process'))
    expect(headers(screen.getByTestId('observation-units-table'))).toEqual([
      '名称',
      '评审轮次',
      '反问轮次',
      '重试',
    ])
  })

  test('scope "all" has no 过程 set', async () => {
    mountUnits('/observability?aspect=records')
    await screen.findByTestId('observation-units-table')
    expect(screen.getByRole('radio', { name: '概要' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: '用量' })).toBeTruthy()
    expect(screen.queryByRole('radio', { name: '过程' })).toBeNull()
  })

  test('search by name or id goes into the URL and the request', async () => {
    const router = mountUnits('/observability?aspect=records&type=workflow')
    await screen.findByTestId('observation-units-table')
    fireEvent.change(screen.getByTestId('observation-units-search'), {
      target: { value: ' 登录 ' },
    })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    await waitFor(() => expect(searchOf(router).q).toBe('登录'))
    await waitFor(() => expect(lastUnits().searchParams.get('q')).toBe('登录'))
  })

  test('seven status filters; the unfinished ones say they ignore the time range', async () => {
    const router = mountUnits('/observability?aspect=records&type=workflow')
    await screen.findByTestId('observation-units-table')
    const group = screen.getByRole('radiogroup', { name: '状态' })
    expect(
      within(group)
        .getAllByRole('radio')
        .map((radio) => radio.textContent),
    ).toEqual(['全部', '运行中', '等人处理', '已中断', '成功', '失败', '已取消'])
    fireEvent.click(within(group).getByRole('radio', { name: '等人处理' }))
    await waitFor(() => expect(searchOf(router).status).toBe('waiting'))
    await waitFor(() => expect(lastUnits().searchParams.get('status')).toBe('waiting'))
    const text = screen.getByTestId('observation-units').textContent ?? ''
    expect(text).toContain('运行中、等人处理、已中断列出的是还没结束的，不受时间范围影响。')
    // RFC-633: every unfinished one is listed; there is no limit to name.
    expect(text).not.toContain('最多最近的')
    fireEvent.click(within(group).getByRole('radio', { name: '全部' }))
    await waitFor(() => expect(searchOf(router).status).toBeUndefined())
    // Every unit of the window is searched and sorted: no "统计到的最近 N 个" under the table.
    await waitFor(() =>
      expect(screen.getByTestId('observation-units').textContent).not.toContain('不受时间范围影响'),
    )
    expect(screen.getByTestId('observation-units').textContent).not.toContain('统计到的最近')
  })

  // RFC-633 §7.3: an archived task or case keeps only its statistics.
  test('an archived unit says so and leads nowhere; the others still open their course', async () => {
    unitAnswer = (url) => ({
      ...unitPage([
        unitRow(),
        unitRow({ unitId: 'task-old', taskId: 'task-old', name: '旧任务', archived: true }),
      ]),
      scope: echoOf(url),
    })
    mountUnits('/observability?aspect=records&type=workflow')
    const table = await screen.findByTestId('observation-units-table')
    const archived = table.querySelector('[data-unit="task-old"]') as HTMLElement
    const name = within(archived).getByRole('rowheader')
    expect(within(name).getByTestId('observation-unit-archived').textContent).toBe('已归档')
    expect(within(name).queryByRole('link')).toBeNull()
    expect(archived.className).not.toContain('data-table__row')
    expect(within(name).getByTestId('observation-unit-archived').getAttribute('title')).toBe(
      '已归档：只保留统计数字，不能再打开它的全过程。',
    )
    const current = table.querySelector('[data-unit="task-1"]') as HTMLElement
    expect(within(current).getByRole('link', { name: '实现登录' })).toBeTruthy()
    expect(within(current).queryByTestId('observation-unit-archived')).toBeNull()
  })

  test('four sortable columns; aria-sort only on the sorted one', async () => {
    const router = mountUnits('/observability?aspect=records&type=workflow')
    const table = await screen.findByTestId('observation-units-table')
    const sorted = () =>
      within(screen.getByTestId('observation-units-table'))
        .getAllByRole('columnheader')
        .filter((cell) => cell.hasAttribute('aria-sort'))
        .map((cell) => [
          (cell.textContent ?? '').replace(/[↕▲▼]/g, ''),
          cell.getAttribute('aria-sort'),
        ])
    // Newest first is the default and needs no parameter.
    expect(sorted()).toEqual([['开始', 'descending']])
    expect(
      within(table)
        .getAllByRole('button')
        .filter((button) =>
          /总历时|成本|人工介入|开始/.test(button.getAttribute('aria-label') ?? ''),
        ),
    ).toHaveLength(4)

    fireEvent.click(within(table).getByRole('button', { name: '成本' }))
    await waitFor(() => expect(searchOf(router).sort).toBe('cost'))
    await waitFor(() => expect(sorted()).toEqual([['成本', 'descending']]))
    await waitFor(() => expect(lastUnits().searchParams.get('sort')).toBe('cost'))
    fireEvent.click(
      within(screen.getByTestId('observation-units-table')).getByRole('button', { name: /成本/ }),
    )
    await waitFor(() => expect(searchOf(router).sort).toBe('cost:asc'))
    await waitFor(() => expect(sorted()).toEqual([['成本', 'ascending']]))
  })

  test('page numbers: 25 a page, the next page in the URL and the request', async () => {
    unitAnswer = (url) => ({
      ...unitPage([unitRow()], { total: 60, page: Number(url.searchParams.get('page') ?? 1) }),
      scope: echoOf(url),
    })
    const router = mountUnits('/observability?aspect=records&type=workflow')
    await screen.findByTestId('observation-units-table')
    expect(screen.getByTestId('observation-units-pages').textContent).toContain('3')
    fireEvent.click(
      within(screen.getByTestId('observation-units-pages')).getByRole('button', {
        name: /下一页|Next/,
      }),
    )
    await waitFor(() => expect(searchOf(router).page).toBe(2))
    await waitFor(() => expect(lastUnits().searchParams.get('page')).toBe('2'))
  })

  // RFC-633 takeover review (2026-12-02), F-F5: the page number lives in the address and stays
  // there when the time range or a filter changes; page 9 of a list that now has three pages
  // showed "没有…" and no page numbers — as if the list were empty, with no way back.
  test('a page past the end still has its page numbers; an empty list has none', async () => {
    unitAnswer = (url) => ({
      ...unitPage([], { total: 60, page: Number(url.searchParams.get('page') ?? 1) }),
      scope: echoOf(url),
    })
    const router = mountUnits('/observability?aspect=records&type=workflow&page=9')
    const pages = await screen.findByTestId('observation-units-pages')
    expect(screen.queryByTestId('observation-units-table')).toBeNull()
    // It is said as what it is: the list is not empty, this page is past its end.
    const units = screen.getByTestId('observation-units')
    expect(units.textContent).toContain('第 9 页没有内容：这个筛选下共 60 个任务，往前翻。')
    expect(units.textContent).not.toContain('这个筛选下没有任务')
    // "Previous" lands on the last page there is.
    fireEvent.click(within(pages).getByRole('button', { name: /上一页|Prev/ }))
    await waitFor(() => expect(searchOf(router).page).toBe(3))
    cleanup()

    unitAnswer = (url) => ({ ...unitPage([], { total: 0 }), scope: echoOf(url) })
    const asked = calls.length
    mountUnits('/observability?aspect=records&type=workflow')
    await waitFor(() => expect(calls.length).toBeGreaterThan(asked))
    await waitFor(() => expect(screen.queryByTestId('loading-state')).toBeNull())
    expect(screen.getByTestId('observation-units').textContent).toContain('这个筛选下没有任务')
    expect(screen.queryByTestId('observation-units-pages')).toBeNull()
  })

  test("the object's own status, the origin of a started run, and a row that opens the unit", async () => {
    unitAnswer = (url) => ({
      ...unitPage([
        unitRow({ origin: 'subtask' }),
        unitRow({
          unitId: 'case-1',
          taskId: null,
          name: '修复缺陷',
          type: 'digital-employee',
          status: 'succeeded',
          outcome: 'merged',
          origin: 'manual',
          capability: { type: 'digital-employee', id: 'emp-1', name: '小王', deleted: false },
        }),
      ]),
      scope: echoOf(url),
    })
    const router = mountUnits('/observability?aspect=records')
    const table = await screen.findByTestId('observation-units-table')
    const taskRow = table.querySelector('[data-unit="task-1"]') as HTMLElement
    const caseRow = table.querySelector('[data-unit="case-1"]') as HTMLElement
    expect(taskRow.textContent).toContain(i18n.t('tasks.status.done'))
    expect(taskRow.textContent).toContain('子任务')
    expect(caseRow.textContent).toContain('已合入')
    fireEvent.click(within(taskRow).getByRole('link', { name: '实现登录' }))
    await waitFor(() => expect(searchOf(router).unit).toBe('task-1'))
    expect(searchOf(router)).toMatchObject({ type: 'workflow', cap: 'wf-1', aspect: 'overview' })
  })

  test('a viewer of their own tasks sees no owner column', async () => {
    mountUnits('/observability?aspect=records&type=workflow', 'own')
    const table = await screen.findByTestId('observation-units-table')
    expect(headers(table)).not.toContain('发起人')
  })
})

// B6 (implementation gate): proposal §9 — a capability's name in a table leads to its own page, by
// the scope bar's rule (`capabilityPageLink`): a link where it has a page, plain text otherwise.
describe('RFC-630 records: a capability name leads to its own page', () => {
  const t = (key: string, options?: Record<string, unknown>) => String(i18n.t(key, options))
  const ref = (over: Partial<ObservationCapabilityRef> = {}): ObservationCapabilityRef => ({
    type: 'workflow',
    id: 'wf-1',
    name: '需求开发',
    deleted: false,
    ...over,
  })

  test('the page of each type; none for what has no page', () => {
    expect(capabilityPageLink(ref(), null, t)).toEqual({
      label: '打开工作流',
      to: '/workflows/$id',
      params: { id: 'wf-1' },
    })
    expect(capabilityPageLink(ref({ type: 'workgroup', id: 'wg-1' }), null, t)).toMatchObject({
      to: '/workgroups/$id',
      params: { id: 'wg-1' },
    })
    expect(capabilityPageLink(ref({ type: 'agent', id: 'agent-1' }), null, t)).toMatchObject({
      to: '/agents/$id',
      params: { id: 'agent-1' },
    })
    // A digital employee lives on its type's page: only its own summary names the type.
    const employee = ref({ type: 'digital-employee', id: 'emp-1' })
    expect(capabilityPageLink(employee, null, t)).toBeUndefined()
    // RFC-630 local check (2026-11-28, real data): the page is the one of the revision the
    // employee is on now (here 4), not of the revision its newest case ran under (3) — after an
    // upgrade that page lists nobody.
    expect(
      capabilityPageLink(
        employee,
        {
          kind: 'digital-employee',
          typeId: 'type-1',
          typeRevision: 3,
          employeeTypeRef: { typeId: 'type-1', revision: 4 },
        } as unknown as ObservationCapabilityDetail,
        t,
      ),
    ).toMatchObject({ to: '/digital-employees/$typeRef', params: { typeRef: 'type-1@4' } })
    // Deleted or archived: no type page lists it.
    expect(
      capabilityPageLink(
        employee,
        {
          kind: 'digital-employee',
          typeId: 'type-1',
          typeRevision: 3,
          employeeTypeRef: null,
        } as unknown as ObservationCapabilityDetail,
        t,
      ),
    ).toBeUndefined()
    // Deleted, without a source, known only by name, without a name, platform work: no page.
    for (const none of [
      ref({ deleted: true }),
      ref({ id: '-', name: null }),
      ref({ type: 'agent', id: '~coder', name: 'coder' }),
      ref({ name: null }),
      ref({ type: 'platform', id: 'memory-distill', name: null }),
    ])
      expect(capabilityPageLink(none, null, t), none.id).toBeUndefined()
  })

  test('the unit table: an existing workflow is a link to its page, a deleted one is plain text', async () => {
    unitAnswer = (url) => ({
      ...unitPage([
        unitRow(),
        unitRow({
          unitId: 'task-2',
          taskId: 'task-2',
          name: '旧任务',
          capability: { type: 'workflow', id: 'wf-old', name: null, deleted: true },
        }),
      ]),
      scope: echoOf(url),
    })
    mountUnits('/observability?aspect=records&type=workflow')
    const table = await screen.findByTestId('observation-units-table')
    const at = (unitId: string) =>
      cellOf(table, table.querySelector(`[data-unit="${unitId}"]`) as HTMLElement, '能力')
    expect(within(at('task-1')).getByRole('link', { name: '需求开发' }).getAttribute('href')).toBe(
      '/workflows/wf-1',
    )
    expect(at('task-2').textContent).toBe('已删除的工作流')
    expect(within(at('task-2')).queryByRole('link')).toBeNull()
  })

  test('the tables that name a capability all use the one rule', () => {
    for (const file of ['UnitsTable.tsx', 'WaitingList.tsx', 'BreakdownCard.tsx'])
      expect(source(`../src/components/observability/${file}`), file).toContain(
        '<CapabilityName capability={row.capability} />',
      )
    expect(source('../src/components/observability/ObservationScopeBar.tsx')).toContain(
      "import { capabilityPageLink } from './CapabilityName'",
    )
  })
})

// Locks what the cells of each column set of the unit table say. Carries over scenarios of the
// deleted old-page tests (rfc616-process-metrics-page "任务明细", RFC-630 WP9).
describe('RFC-630 records: the cells of the unit table (carried over)', () => {
  const unitRowOf = (table: HTMLElement, unitId: string) =>
    table.querySelector(`[data-unit="${unitId}"]`) as HTMLElement

  test('概要: the time split is one image per row, named; no record says so; one legend in the filter bar', async () => {
    unitAnswer = (url) => ({
      ...unitPage([
        // 40 + 15 + 5 minutes: running, waiting for review, queueing.
        unitRow(),
        unitRow({
          unitId: 'task-2',
          taskId: 'task-2',
          name: '修复缺陷',
          autoMs: 20 * MINUTE,
          waits: [{ kind: 'clarify', ms: 10 * MINUTE }],
          otherMs: 0,
        }),
        // No running-time record: no bar, and nothing of it in the legend.
        unitRow({
          unitId: 'task-3',
          taskId: 'task-3',
          name: '还在运行',
          autoMs: null,
          waits: [{ kind: 'completion', ms: 30 * MINUTE }],
          otherMs: null,
        }),
      ]),
      scope: echoOf(url),
    })
    mountUnits('/observability?aspect=records&type=workflow')
    const table = await screen.findByTestId('observation-units-table')
    const split = (unitId: string) => cellOf(table, unitRowOf(table, unitId), '时间花在哪')
    expect(
      within(split('task-1')).getByRole('img', {
        name: '时间花在哪: 自动执行 67%, 等待评审 25%, 排队与中断 8%',
      }),
    ).toBeTruthy()
    expect(
      within(split('task-2')).getByRole('img', {
        name: '时间花在哪: 自动执行 67%, 等待反问回答 33%',
      }),
    ).toBeTruthy()
    expect(within(split('task-3')).queryByRole('img')).toBeNull()
    expect(split('task-3').textContent).toBe('没有运行时长记录')
    // The legend sits once in the filter bar and names every part any bar shows, in bar order.
    const filters = screen.getByRole('group', { name: '明细' })
    const legend = within(filters).getByRole('list')
    expect(legend.closest('.filter-bar__actions')).not.toBeNull()
    expect(
      within(legend)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['自动执行', '等待评审', '等待反问回答', '排队与中断'])
  })

  // Implementation gate of the local-check fixes (P3): the colours were decided over every row,
  // the legend over the rows that draw a bar. A row without a running-time record could take a
  // colour from a drawn one, which then fell into the hatched part, and the legend named a kind no
  // bar held.
  test('概要: a row that draws no bar takes no colour from one that does', async () => {
    unitAnswer = (url) => ({
      ...unitPage([
        unitRow({
          unitId: 'case-1',
          taskId: 'case-1',
          name: '交办',
          autoMs: 20 * MINUTE,
          waits: [{ kind: 'approval', ms: 10 * MINUTE }],
          otherMs: 0,
        }),
        // Completion shares approval's colour and comes first; this row draws nothing.
        unitRow({
          unitId: 'task-3',
          taskId: 'task-3',
          name: '还在运行',
          autoMs: null,
          waits: [{ kind: 'completion', ms: 30 * MINUTE }],
          otherMs: null,
        }),
      ]),
      scope: echoOf(url),
    })
    mountUnits('/observability?aspect=records')
    const table = await screen.findByTestId('observation-units-table')
    expect(
      within(cellOf(table, unitRowOf(table, 'case-1'), '时间花在哪')).getByRole('img', {
        name: '时间花在哪: 自动执行 67%, 等待外部审批 33%',
      }),
    ).toBeTruthy()
    const legend = within(screen.getByRole('group', { name: '明细' })).getByRole('list')
    expect(
      within(legend)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['自动执行', '等待外部审批'])
  })

  test('概要: unpriced cost reads "未定价" or "¥x 起"; a lower-bound token count carries a "+"', async () => {
    unitAnswer = (url) => ({
      ...unitPage([
        unitRow(),
        unitRow({
          unitId: 'task-2',
          taskId: 'task-2',
          name: '修复缺陷',
          costNano: 0,
          unpriced: true,
          usageLowerBound: true,
        }),
        unitRow({
          unitId: 'task-3',
          taskId: 'task-3',
          name: '补充文档',
          costNano: 0.5 * YUAN,
          unpriced: true,
        }),
      ]),
      scope: echoOf(url),
    })
    mountUnits('/observability?aspect=records&type=workflow')
    const table = await screen.findByTestId('observation-units-table')
    const at = (unitId: string, header: string) => cellOf(table, unitRowOf(table, unitId), header)
    expect(at('task-1', '成本').textContent).toBe('¥1.50')
    expect(at('task-2', '成本').textContent).toBe('未定价')
    expect(at('task-3', '成本').textContent).toBe('¥0.50 起')
    expect(at('task-1', 'Token').textContent).toBe('12.4K')
    expect(at('task-1', 'Token').querySelector('[title]')).toBeNull()
    expect(at('task-2', 'Token').textContent).toBe('12.4K +')
    expect(at('task-2', 'Token').querySelector('[title]')?.getAttribute('title')).toBe(
      '部分调用的用量不完整，Token 是下界。',
    )
  })

  test('过程 of a workgroup: rounds, cards, and how the completion went', async () => {
    const workgroup = (over: Partial<ObservationUnitRow>) =>
      unitRow({
        type: 'workgroup',
        capability: { type: 'workgroup', id: 'wg-1', name: '支付组', deleted: false },
        ...over,
      })
    unitAnswer = (url) => ({
      ...unitPage([
        workgroup({
          unitId: 'g-1',
          taskId: 'g-1',
          rounds: 7,
          assignments: 15,
          completionRejections: 1,
        }),
        workgroup({
          unitId: 'g-2',
          taskId: 'g-2',
          rounds: 6,
          assignments: 12,
          completionRejections: 0,
        }),
        workgroup({
          unitId: 'g-3',
          taskId: 'g-3',
          rounds: 20,
          assignments: 31,
          completionRejections: 0,
          capped: true,
        }),
        workgroup({ unitId: 'g-4', taskId: 'g-4', rounds: null, assignments: null }),
      ]),
      scope: echoOf(url),
    })
    mountUnits('/observability?aspect=records&type=workgroup&cols=process')
    const table = await screen.findByTestId('observation-units-table')
    expect(headers(table)).toEqual(['名称', '轮数', '派单', '完成确认'])
    const cells = (unitId: string) =>
      [...unitRowOf(table, unitId).querySelectorAll('td')].map((cell) => cell.textContent)
    expect(cells('g-1')).toEqual(['7', '15', '1 次驳回'])
    expect(cells('g-2')).toEqual(['6', '12', '直接通过'])
    // Capped wins over how many times the completion was rejected.
    expect(cells('g-3')).toEqual(['20', '31', '触顶'])
    expect(cells('g-4')).toEqual(['—', '—', '—'])
    expect(cellOf(table, unitRowOf(table, 'g-1'), '完成确认').className).toBe('data-table__nowrap')
  })

  test('过程 of a digital employee: the rework, each work item named by `stageLabels`', async () => {
    const employee = (over: Partial<ObservationUnitRow>) =>
      unitRow({
        taskId: null,
        type: 'digital-employee',
        outcome: 'merged',
        capability: { type: 'digital-employee', id: 'emp-1', name: '小王', deleted: false },
        ...over,
      })
    unitAnswer = (url) => ({
      ...unitPage(
        [
          employee({
            unitId: 'case-1',
            rework: [
              { key: 'implement', rounds: 2 },
              { key: 'verify', rounds: 1 },
              { key: 'legacy', rounds: 1 },
            ],
          }),
          employee({ unitId: 'case-2', rework: [] }),
        ],
        { stageLabels: { implement: '实现', verify: { 'zh-CN': '验证', 'en-US': 'Verify' } } },
      ),
      scope: echoOf(url),
    })
    mountUnits('/observability?aspect=records&type=digital-employee&cols=process')
    const table = await screen.findByTestId('observation-units-table')
    expect(headers(table)).toEqual(['名称', '返工'])
    // A work item without a label is named by its key.
    expect(cellOf(table, unitRowOf(table, 'case-1'), '返工').textContent).toBe(
      '实现 2 轮 · 验证 1 轮 · legacy 1 轮',
    )
    expect(cellOf(table, unitRowOf(table, 'case-2'), '返工').textContent).toBe('—')
  })

  test('the name column: a row header with a readable width; the origin never wraps; the table scrolls in its viewport', async () => {
    unitAnswer = (url) => ({ ...unitPage([unitRow({ origin: 'subtask' })]), scope: echoOf(url) })
    mountUnits('/observability?aspect=records&type=workflow')
    const table = await screen.findByTestId('observation-units-table')
    const line = unitRowOf(table, 'task-1')
    const name = within(line).getByRole('rowheader')
    expect(name.className).toBe('observation-records__name')
    expect(name.textContent).toBe('实现登录')
    const origin = cellOf(table, line, '来源')
    expect(origin.textContent).toBe('子任务')
    expect(origin.className).toBe('data-table__nowrap')
    expect(table.parentElement!.className).toBe('table-viewport__scroller')
    expect(table.closest('.table-viewport')!.className).toContain('table-viewport--lg')
    // The minimum width is the shared rule of the observation tables' name columns.
    const css = source('../src/styles.css')
    const start = css.indexOf('\n.data-table .observation-records__name {')
    expect(start).toBeGreaterThan(0)
    expect(css.slice(start, css.indexOf('}', start))).toContain('min-width: 12em;')
    // Visual check, 2026-11-28: eleven columns share the row, and without a width of its own a
    // capability's name was broken every two characters and a person's handle in the middle.
    const capability = cellOf(table, line, '能力')
    expect(capability.className).toBe('observation-records__capability')
    const owner = cellOf(table, line, '发起人')
    expect(owner.className).toBe('data-table__nowrap')
    const capabilityRule = css.indexOf('\n.data-table .observation-records__capability {')
    expect(capabilityRule).toBeGreaterThan(0)
    expect(css.slice(capabilityRule, css.indexOf('}', capabilityRule))).toContain('min-width: 8em;')
  })

  // Visual check and implementation gate (2026-11-28): four paragraph classes of the page reset
  // their margin, and a plain `margin: 0` rule later in the sheet beat `.stack--sm > * + *` — the
  // lines of a card stood flush against each other. The reset must stay at zero specificity.
  test('the page’s paragraph classes reset their margin without specificity (stylesheet)', () => {
    const css = source('../src/styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    // Innermost blocks only: a rule inside `@media` is read with its own selector.
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
      selector: match[1]!.trim(),
      body: match[2]!,
    }))
    expect(rules.length).toBeGreaterThan(1000)
    const setsMargin = (body: string) => /(^|;)\s*margin(-top|-block|-block-start)?\s*:/.test(body)
    for (const name of [
      'observation-agg__note',
      'observation-agg__subhead',
      'observation-page__basis',
      'observation-page__recent',
    ]) {
      const own = rules.filter((rule) => new RegExp(`\\.${name}(?![\\w-])`).test(rule.selector))
      expect([name, own.length > 0]).toEqual([name, true])
      // Its margin is set only inside `:where(…)` …
      const offenders = own
        .filter((rule) => setsMargin(rule.body) && !/^:where\([^)]*\)$/.test(rule.selector))
        .map((rule) => rule.selector)
      expect([name, offenders]).toEqual([name, []])
      // … and it is set there.
      expect([
        name,
        own.some((rule) => /^:where\([^)]*\)$/.test(rule.selector) && setsMargin(rule.body)),
      ]).toEqual([name, true])
    }
    // A link inside one of these sentences is underlined: its colour alone sits too close to the
    // muted text (the accessibility scan of the page, axe link-in-text-block, 2026-11-28).
    const inSentence = rules.find(
      (rule) =>
        rule.selector.includes('.observation-page__recent') &&
        rule.selector.includes('.observation-agg__note') &&
        rule.selector.endsWith('.link'),
    )
    expect(inSentence?.body).toContain('text-decoration: underline')
    // The matcher bites: a plain rule with a margin is an offender, a `:where` one is not.
    expect(setsMargin(' margin: 0; font-size: 1em;')).toBe(true)
    expect(setsMargin(' font-size: 1em; margin-top: 4px')).toBe(true)
    expect(setsMargin(' font-size: 1em; padding: 0;')).toBe(false)
    expect(/^:where\([^)]*\)$/.test(':where(.observation-agg__note)')).toBe(true)
    expect(/^:where\([^)]*\)$/.test('.observation-agg__note')).toBe(false)
  })
})

describe('RFC-630 records: the call table', () => {
  const page = callPage(
    [
      callRow(),
      callRow({
        id: 'call-2',
        purpose: 'system',
        systemKind: 'commit-push',
        stageKey: null,
        stageLabel: null,
        nodeRunId: null,
        nodeId: null,
        attempt: null,
        cause: 'system',
        agentName: 'committer',
        runtimeId: 'builtin:opencode',
        runtimeName: null,
        protocol: 'opencode',
        input: 1_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 2_500,
        costNano: 0.05 * YUAN,
        models: [],
      }),
    ],
    { total: 2 },
  )

  function mountCalls(props: Partial<Parameters<typeof CallsTable>[0]> = {}) {
    return harness('/observability?aspect=records&type=workflow&only=agent:agent-1', (search) => (
      <CallsTable
        page={page}
        loading={false}
        error={null}
        onRetry={() => undefined}
        showUnit
        pageNumber={1}
        onPage={() => undefined}
        unitLink={(unit) => pageLink(positionSearch(search, unitPosition(unit, null), 'all'))}
        {...props}
      />
    ))
  }

  test('every column of proposal §5.4, with the unit column for lists that span units', async () => {
    mountCalls()
    const table = await screen.findByRole('table', { name: '调用' })
    expect(headers(table)).toEqual([
      '开始',
      '任务或交办',
      '环节',
      '第几次执行',
      '执行原因',
      'Agent',
      '运行时',
      '模型',
      '状态',
      '调用时长',
      '用量状态',
      '输入',
      '缓存读取',
      '缓存写入',
      '输出',
      '成本',
    ])
  })

  test('full numbers, the stage, the execution, the cause, system work and the built-in runtime', async () => {
    mountCalls()
    const table = await screen.findByRole('table', { name: '调用' })
    const first = table.querySelector('[data-call="call-1"]') as HTMLElement
    expect(first.textContent).toContain('123,456')
    expect(first.textContent).not.toContain('123.5K')
    expect(first.textContent).toContain('编码')
    expect(first.textContent).toContain('第 2 次')
    expect(first.textContent).toContain('失败重试')
    expect(first.textContent).toContain('Claude 主力')
    expect(first.textContent).toContain('opus')
    expect(first.textContent).toContain('完成')
    expect(first.textContent).toContain('完整')
    const system = table.querySelector('[data-call="call-2"]') as HTMLElement
    expect(system.textContent).toContain('系统工作 · 提交推送')
    expect(system.textContent).toContain('内置 opencode')
  })

  test('the totals row sums the page, and says so when there are more pages', async () => {
    mountCalls({ page: { ...page, total: 80 } })
    const table = await screen.findByRole('table', { name: '调用' })
    const total = table.querySelector('[data-row="total"]') as HTMLElement
    expect(total.textContent).toContain('合计')
    expect(total.textContent).toContain('124,456')
    expect(total.textContent).toContain('6,821')
    expect(total.textContent).toContain('¥0.30')
    expect(screen.getByTestId('observation-calls').textContent).toContain(
      '合计只含这一页的 2 次调用。',
    )
  })

  test('given totals over every page, the totals row shows them', async () => {
    mountCalls({
      page: { ...page, total: 80 },
      totals: {
        calls: 80,
        tokens: { input: 9_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000 },
        costNano: 12 * YUAN,
        unpriced: false,
      },
    })
    const table = await screen.findByRole('table', { name: '调用' })
    const total = table.querySelector('[data-row="total"]') as HTMLElement
    expect(total.textContent).toContain('9,000,000')
    expect(total.textContent).toContain('¥12.00')
    expect(screen.getByTestId('observation-calls').textContent).not.toContain('合计只含这一页')
  })

  // RFC-633 §8.7: every call is listed, page by page — no list is cut at a limit.
  test('a row leads to its unit; however many calls, there is no truncation note', async () => {
    const router = mountCalls({ page: { ...page, total: 12_000 } })
    const table = await screen.findByRole('table', { name: '调用' })
    expect(screen.queryByTestId('observation-calls-truncated')).toBeNull()
    expect(screen.getByTestId('observation-calls').textContent).not.toContain('只列出最近')
    expect(screen.getByTestId('observation-calls-pages').textContent).toContain('240')
    fireEvent.click(within(table).getAllByRole('link', { name: '实现登录' })[0]!)
    await waitFor(() => expect(searchOf(router).unit).toBe('task-1'))
    expect(searchOf(router).only).toBe('agent:agent-1')
  })

  // RFC-633 takeover review (2026-12-02), F-F5: as for the unit table.
  test('a page past the end still has its page numbers; an empty list has none', async () => {
    const onPage = vi.fn()
    mountCalls({ page: { ...page, items: [], total: 120 }, pageNumber: 9, onPage })
    const pages = await screen.findByTestId('observation-calls-pages')
    expect(screen.queryByRole('table', { name: '调用' })).toBeNull()
    expect(screen.getByTestId('observation-calls').textContent).toContain(
      '第 9 页没有内容：共 120 次调用，往前翻。',
    )
    fireEvent.click(within(pages).getByRole('button', { name: /上一页|Prev/ }))
    // 120 calls, 50 a page: the last page is the third.
    expect(onPage).toHaveBeenCalledWith(3)
    cleanup()

    mountCalls({ page: { ...page, items: [], total: 0 } })
    expect((await screen.findByTestId('observation-calls')).textContent).toContain('没有调用')
    expect(screen.queryByTestId('observation-calls-pages')).toBeNull()
  })

  // RFC-633 takeover review (2026-12-02), C-F4 / F-F6: an archived unit keeps its calls in the
  // list (its statistics still count, §7.3) — but its name was a link, and the link led to
  // "找不到这个任务": its whole course is gone with the archive.
  test('a call of an archived unit names it, marks it archived and leads nowhere', async () => {
    const router = mountCalls({
      page: callPage(
        [
          callRow({
            id: 'call-old',
            taskId: 'task-old',
            unit: { type: 'workflow', id: 'task-old', name: '旧任务', archived: true },
          }),
          callRow(),
        ],
        { total: 2 },
      ),
    })
    const table = await screen.findByRole('table', { name: '调用' })
    const [archived, current] = within(table).getAllByRole('row').slice(1) as [
      HTMLElement,
      HTMLElement,
    ]
    expect(archived.textContent).toContain('旧任务')
    expect(within(archived).queryByRole('link', { name: '旧任务' })).toBeNull()
    expect(within(archived).getByTestId('observation-unit-archived').textContent).toBe('已归档')
    // Clicking its row goes nowhere either.
    fireEvent.click(archived.querySelector('td')!)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(searchOf(router).unit).toBeUndefined()
    // The other row is as before.
    expect(within(current).getByRole('link', { name: '实现登录' })).toBeTruthy()
    expect(within(current).queryByTestId('observation-unit-archived')).toBeNull()
  })

  test("one unit's table: no unit column, its own calls only, never cut", async () => {
    mountCalls({ showUnit: false, page: { ...page, total: 4_000 } })
    const table = await screen.findByRole('table', { name: '调用' })
    expect(headers(table)).not.toContain('任务或交办')
    expect(within(table).queryAllByRole('link')).toEqual([])
    const text = screen.getByTestId('observation-calls').textContent ?? ''
    expect(text).toContain('只列它自己的调用；子任务的调用在子任务的范围里。')
    expect(text).not.toContain('调用过多')
  })

  // Locks the usage state of a call whose runtime reported nothing, and a failed call's status.
  // Carries over a scenario of the deleted old-page tests (rfc371-v2-run-observability, RFC-630
  // WP9).
  describe('usage and status of one call (carried over)', () => {
    test('a call the runtime reported no usage for says so; a failed call says it failed', async () => {
      mountCalls({
        page: callPage(
          [
            callRow(),
            callRow({
              id: 'call-3',
              status: 'failed',
              usageState: 'none',
              costState: 'none',
              input: 0,
              cacheRead: 0,
              cacheWrite: 0,
              output: 0,
              costNano: 0,
              models: [],
            }),
          ],
          { total: 2 },
        ),
      })
      const table = await screen.findByRole('table', { name: '调用' })
      const line = (id: string) => table.querySelector(`[data-call="${id}"]`) as HTMLElement
      expect(cellOf(table, line('call-3'), '用量状态').textContent).toBe('运行时未报告')
      expect(cellOf(table, line('call-3'), '状态').textContent).toBe('失败')
      // Nothing reported is no number, not a zero cost.
      expect(cellOf(table, line('call-3'), '成本').textContent).toBe('—')
      expect(cellOf(table, line('call-1'), '用量状态').textContent).toBe('完整')
      expect(cellOf(table, line('call-1'), '状态').textContent).toBe('完成')
    })
  })
})
