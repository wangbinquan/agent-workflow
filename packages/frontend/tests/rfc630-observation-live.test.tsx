// RFC-630 proposal §5.5 / AC-9 (design/RFC-630-observability-scope-aspect-navigation) — the three
// places that say what is happening right now, rendered with data: the "当前" strip of the
// overview (components/observability/LiveStrip.tsx), "现在在等谁" of the human aspect
// (WaitingList.tsx) and the alerts card of the stability aspect (AlertsCard.tsx), with the
// stability aspect's open-alert tile (ObservationTiles.tsx).
//
// Locks (plan §5, AC-9; implementation-gate items B11.1 and B12):
//   · the strip's four numbers, the longest wait, and where each leads: running and interrupted
//     to the records filtered to them, waiting to the human aspect, alerts to the stability aspect;
//   · the waiting list's rows in the order the server sends them (longest wait first), how long
//     each has waited, the handler by name for a viewer of every task and "任务成员" for a viewer
//     of their own tasks, the capability leading to its own page, and a row leading to that
//     unit's human aspect;
//   · the alerts card: the total of open alerts with the newest rows, the resolved alerts of the
//     window, a row leading to that unit's stability aspect.
//
// RFC-633 §8.6 (design/RFC-633-observability-complete-live-statistics): the numbers are exact —
// no lower bound and no "only the newest N" any more — and the waiting list, the open alerts and
// the resolved alerts are read a page at a time, with page numbers when there is more than one.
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
import type {
  ObservationAlert,
  ObservationAlertPage,
  ObservationLive,
  ObservationWaitingRow,
} from '@agent-workflow/shared'
import { AlertsCard } from '../src/components/observability/AlertsCard'
import { LiveStrip } from '../src/components/observability/LiveStrip'
import { ObservationTiles } from '../src/components/observability/ObservationTiles'
import {
  validateObservationSearch,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'
import { WaitingList } from '../src/components/observability/WaitingList'
import i18n from '../src/i18n'
import {
  HOUR,
  MINUTE,
  alertPage,
  echo,
  live,
  summary,
  waitingPage,
} from './rfc630-observation-fixtures'

const NOW = 1_800_000_000_000
const SCOPE = '/observability?type=workflow&cap=wf-1'

function harness(view: (search: ObservationSearch) => ReactElement, initial = SCOPE) {
  const root = createRootRoute({ component: () => <Outlet /> })
  const page = createRoute({
    getParentRoute: () => root,
    path: '/observability',
    validateSearch: (raw: Record<string, unknown>) => validateObservationSearch(raw),
    component: function Page() {
      return view(page.useSearch() as ObservationSearch)
    },
  })
  const others = ['/workflows/$id', '/workgroups/$id', '/agents/$id'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => <p>{path}</p> }),
  )
  const router = createRouter({
    routeTree: root.addChildren([page, ...others]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as AnyRouter} />
    </QueryClientProvider>,
  )
  return router as AnyRouter
}

const searchOf = (router: AnyRouter) => router.state.location.search as Record<string, unknown>

/** The query of a link's href, as a plain record. */
const hrefOf = (link: HTMLElement) =>
  Object.fromEntries(new URL(link.getAttribute('href') ?? '', 'http://localhost').searchParams)

const tile = (testid: string) => {
  const box = screen.getByTestId(testid)
  return {
    box,
    value: box.querySelector('.metric-tile__value')?.textContent ?? null,
    details: [...box.querySelectorAll('.metric-tile__detail')].map((line) => line.textContent),
  }
}

const noop = () => undefined

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

afterEach(() => {
  cleanup()
})

describe('RFC-630 right now: the strip', () => {
  const now = live({
    asOf: NOW,
    scope: echo({ type: 'workflow' }),
    counts: { running: 3, waiting: 2, interrupted: 1, openAlerts: 4 },
    longestWaitMs: 3 * HOUR,
  })

  function mountStrip(value: ObservationLive) {
    return harness((search) => (
      <LiveStrip live={value} error={null} onRetry={noop} search={search} viewerScope="all" />
    ))
  }

  test('its four numbers, the longest wait, and where each leads', async () => {
    mountStrip(now)
    await screen.findByTestId('observation-live')
    expect(tile('observation-live-running').value).toBe('3')
    expect(tile('observation-live-waiting').value).toBe('2')
    expect(tile('observation-live-waiting').details).toEqual(['最久等了 3 小时 0 分'])
    expect(tile('observation-live-interrupted').value).toBe('1')
    expect(tile('observation-live-alerts').value).toBe('4')
    expect(tile('observation-live-alerts').details).toEqual([])
    const lead = (testid: string, name: string) =>
      hrefOf(within(tile(testid).box).getByRole('link', { name }))
    // The scope travels with every link.
    expect(lead('observation-live-running', '看明细')).toMatchObject({
      aspect: 'records',
      status: 'running',
      type: 'workflow',
      cap: 'wf-1',
    })
    expect(lead('observation-live-waiting', '看人工介入')).toMatchObject({
      aspect: 'human',
      type: 'workflow',
      cap: 'wf-1',
    })
    expect(lead('observation-live-waiting', '看人工介入').status).toBeUndefined()
    expect(lead('observation-live-interrupted', '看明细')).toMatchObject({
      aspect: 'records',
      status: 'interrupted',
    })
    expect(lead('observation-live-alerts', '看稳定性')).toMatchObject({ aspect: 'stability' })
    expect(screen.getByTestId('observation-live').textContent).not.toContain('只统计最近的')
  })

  // RFC-633: no phase and no alert list is cut at a limit, so no number is a lower bound.
  test('every number is exact: no "at least", no limit note', async () => {
    mountStrip(
      live({
        ...now,
        counts: { running: 1_200, waiting: 640, interrupted: 730, openAlerts: 2_400 },
      }),
    )
    await screen.findByTestId('observation-live')
    expect(tile('observation-live-running').value).toBe('1,200')
    expect(tile('observation-live-interrupted').value).toBe('730')
    expect(tile('observation-live-alerts').value).toBe('2,400')
    expect(tile('observation-live-alerts').details).toEqual([])
    const text = screen.getByTestId('observation-live').textContent ?? ''
    expect(text).not.toContain('至少')
    expect(text).not.toContain('上限')
    expect(text).not.toContain('只统计最近的')
  })

  test('the stability tile shows the same exact number', async () => {
    harness(
      (search) => (
        <ObservationTiles
          summary={summary({ scope: echo({ type: 'workflow' }) })}
          aspect="stability"
          search={search}
          viewerScope="all"
          live={live({ ...now, counts: { ...now.counts, openAlerts: 2_400 } })}
        />
      ),
      '/observability?aspect=stability&type=workflow',
    )
    await screen.findByTestId('observation-tiles')
    expect(tile('observation-tile-live-alerts').value).toBe('2,400')
    expect(tile('observation-tile-live-alerts').details).toEqual(['此刻的数字，不受时间范围影响'])
  })
})

describe('RFC-630 right now: who is being waited for', () => {
  const row = (over: Partial<ObservationWaitingRow>): ObservationWaitingRow => ({
    unit: { type: 'workflow', id: 't-1', name: '实现登录' },
    capability: { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false },
    stageKey: 'review-1',
    stageLabel: '方案评审',
    kind: 'review',
    ordinal: 2,
    since: NOW - 5 * HOUR,
    handlerUserId: 'u-1',
    ...over,
  })
  const rows = [
    row({}),
    row({
      unit: { type: 'workflow', id: 't-2', name: '修复缺陷' },
      stageKey: 'ask',
      stageLabel: '确认需求',
      kind: 'clarify',
      ordinal: 1,
      since: NOW - 40 * MINUTE,
      handlerUserId: 'u-2',
    }),
  ]
  const waiting = (viewerScope: 'all' | 'own') =>
    live({
      asOf: NOW,
      scope: echo({ type: 'workflow' }),
      viewerScope,
      identities: [
        { id: 'u-1', username: 'lin', displayName: '林' },
        { id: 'u-2', username: 'wang', displayName: '王' },
      ],
      waiting: waitingPage(rows),
    })

  function mountList(value: ObservationLive, onPage?: (page: number) => void) {
    return harness((search) => (
      <WaitingList
        live={value}
        error={null}
        onRetry={noop}
        {...(onPage === undefined ? {} : { onPage })}
        search={search}
        viewerScope={value.viewerScope}
      />
    ))
  }

  test('its rows in the order sent, the longest wait first, with the handler by name', async () => {
    mountList(waiting('all'))
    const table = await screen.findByRole('table', { name: '现在在等谁' })
    const lines = within(table).getAllByRole('row').slice(1)
    expect(lines.map((line) => within(line).getByRole('rowheader').textContent)).toEqual([
      '实现登录',
      '修复缺陷',
    ])
    const cells = (line: HTMLElement) =>
      within(line)
        .getAllByRole('cell')
        .map((cell) => cell.textContent)
    expect(cells(lines[0]!)).toEqual([
      '需求开发',
      '方案评审',
      '评审第 2 轮',
      '5 小时 0 分',
      '林@lin',
    ])
    expect(cells(lines[1]!)).toEqual(['需求开发', '确认需求', '反问第 1 轮', '40 分', '王@wang'])
    // The capability leads to its own page.
    expect(within(lines[0]!).getByRole('link', { name: '需求开发' }).getAttribute('href')).toBe(
      '/workflows/wf-1',
    )
  })

  test('a viewer of their own tasks reads "任务成员", never a name', async () => {
    mountList(waiting('own'))
    const table = await screen.findByRole('table', { name: '现在在等谁' })
    const handlers = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((line) => within(line).getAllByRole('cell').at(-1)!.textContent)
    expect(handlers).toEqual(['任务成员', '任务成员'])
    expect(table.textContent).not.toContain('林')
  })

  test("a row leads to that unit's human aspect", async () => {
    const router = mountList(waiting('all'))
    const table = await screen.findByRole('table', { name: '现在在等谁' })
    const link = within(table).getByRole('link', { name: '修复缺陷' })
    expect(hrefOf(link)).toMatchObject({
      aspect: 'human',
      type: 'workflow',
      cap: 'wf-1',
      unit: 't-2',
    })
    fireEvent.click(link.closest('tr')!.querySelectorAll('td')[1]!)
    await waitFor(() => expect(searchOf(router)).toMatchObject({ unit: 't-2', aspect: 'human' }))
  })

  test('nothing waits: said in words', async () => {
    mountList({ ...waiting('all'), waiting: waitingPage([]) })
    expect(await screen.findByText('现在没有等人处理的人工门。')).toBeTruthy()
  })

  // RFC-633 §8.6: every open gate is listed, a page at a time — no "the longest 50" any more.
  test('the total of every open gate, and page numbers when there is more than one page', async () => {
    const onPage = vi.fn()
    mountList(
      { ...waiting('all'), waiting: waitingPage(rows, { total: 120, pageSize: 50 }) },
      onPage,
    )
    await screen.findByRole('table', { name: '现在在等谁' })
    expect(screen.getByTestId('observation-waiting-count').textContent).toBe('共 120 轮在等人处理')
    const pages = screen.getByTestId('observation-waiting-pages')
    expect(pages.textContent).toContain('3')
    fireEvent.click(within(pages).getByRole('button', { name: /下一页|Next/ }))
    expect(onPage).toHaveBeenCalledWith(2)
  })

  test('one page: no page numbers', async () => {
    mountList(waiting('all'), vi.fn())
    await screen.findByRole('table', { name: '现在在等谁' })
    expect(screen.queryByTestId('observation-waiting-pages')).toBeNull()
  })

  // RFC-633 takeover review (2026-12-02), F-F5: the list is read live, so it can shrink under
  // the page on screen. Page 3 of what is now one page showed an empty table and no page numbers
  // — no way back but editing the address.
  test('a page past the end of a list that shrank keeps its page numbers: the way back', async () => {
    const onPage = vi.fn()
    mountList(
      { ...waiting('all'), waiting: waitingPage([], { total: 12, page: 3, pageSize: 50 }) },
      onPage,
    )
    await screen.findByRole('table', { name: '现在在等谁' })
    const pages = screen.getByTestId('observation-waiting-pages')
    fireEvent.click(within(pages).getByRole('button', { name: /上一页|Prev/ }))
    expect(onPage).toHaveBeenCalledWith(1)
  })

  // F2-2: a count is written the way every other number of the page is.
  test('the total is written with digit grouping', async () => {
    mountList({ ...waiting('all'), waiting: waitingPage(rows, { total: 12_345, pageSize: 50 }) })
    await screen.findByRole('table', { name: '现在在等谁' })
    expect(screen.getByTestId('observation-waiting-count').textContent).toBe(
      '共 12,345 轮在等人处理',
    )
  })
})

describe('RFC-630 right now: the alerts card', () => {
  const alert = (over: Partial<ObservationAlert>): ObservationAlert => ({
    id: 'al-1',
    rule: 'S3',
    severity: 'error',
    detectedAt: NOW - HOUR,
    resolvedAt: null,
    unit: { type: 'workflow', id: 't-1', name: '实现登录' },
    capabilityName: '需求开发',
    ...over,
  })
  const open = [
    alert({}),
    alert({
      id: 'al-2',
      severity: 'warning',
      detectedAt: NOW - 3 * HOUR,
      unit: { type: 'workflow', id: 't-2', name: '修复缺陷' },
    }),
  ]
  const resolved = [
    alert({
      id: 'al-9',
      detectedAt: NOW - 30 * HOUR,
      resolvedAt: NOW - 29 * HOUR,
      unit: { type: 'workflow', id: 't-3', name: '补充文档' },
    }),
  ]
  const now = (over: Partial<ObservationLive> = {}) =>
    live({
      asOf: NOW,
      scope: echo({ type: 'workflow' }),
      counts: { running: 0, waiting: 0, interrupted: 0, openAlerts: 60 },
      alerts: alertPage(open, { total: 60 }),
      ...over,
    })

  function mountCard(
    value: ObservationLive,
    initial?: string,
    extra: {
      resolvedPage?: ObservationAlertPage | undefined
      onOpenPage?: (page: number) => void
      onResolvedPage?: (page: number) => void
    } = {},
  ) {
    return harness(
      (search) => (
        <AlertsCard
          showOpen
          live={value}
          error={null}
          onRetry={noop}
          resolved={'resolvedPage' in extra ? extra.resolvedPage : alertPage(resolved)}
          {...(extra.onOpenPage === undefined ? {} : { onOpenPage: extra.onOpenPage })}
          {...(extra.onResolvedPage === undefined ? {} : { onResolvedPage: extra.onResolvedPage })}
          search={search}
          viewerScope="all"
        />
      ),
      initial,
    )
  }

  const bodyRows = (testid: string) =>
    within(screen.getByTestId(testid))
      .getAllByRole('row')
      .slice(1)
      .map((line) => [
        within(line).getByRole('rowheader').textContent,
        ...within(line)
          .getAllByRole('cell')
          .map((cell) => cell.querySelector('a')?.textContent ?? cell.textContent),
      ])

  test('the total of the open alerts with the newest rows, then the resolved ones', async () => {
    mountCard(now())
    await screen.findByTestId('observation-alerts')
    expect(screen.getByTestId('observation-alerts-count').textContent).toBe(
      '共 60 条未解决，最近的在前',
    )
    const rule = i18n.t('tasks.diagnose.rule.S3')
    expect(bodyRows('observation-alerts-open').map((line) => [line[0], line[1], line[2]])).toEqual([
      [rule, '错误', '实现登录'],
      [rule, '警告', '修复缺陷'],
    ])
    expect(bodyRows('observation-alerts-open').map((line) => line.at(-1))).toEqual([
      '未解决',
      '未解决',
    ])
    expect(bodyRows('observation-alerts-resolved').map((line) => [line[2], line.at(-1)])).toEqual([
      ['补充文档', '已解决'],
    ])
  })

  // RFC-633 §8.6: the open alerts are counted and listed in full, a page at a time.
  test('the open alerts: an exact total, never a lower bound, and their pages', async () => {
    const onOpenPage = vi.fn()
    mountCard(now({ alerts: alertPage(open, { total: 60, pageSize: 50 }) }), undefined, {
      onOpenPage,
    })
    await screen.findByTestId('observation-alerts')
    const count = screen.getByTestId('observation-alerts-count').textContent ?? ''
    expect(count).not.toContain('至少')
    expect(count).not.toContain('上限')
    const pages = screen.getByTestId('observation-alerts-open-pages')
    expect(pages.textContent).toContain('2')
    fireEvent.click(within(pages).getByRole('button', { name: /下一页|Next/ }))
    expect(onOpenPage).toHaveBeenCalledWith(2)
    // The resolved ones fit on one page: no page numbers under them.
    expect(screen.queryByTestId('observation-alerts-resolved-pages')).toBeNull()
  })

  // RFC-633 §8.4: the resolved alerts of the window are a page of them too.
  test('the resolved alerts: their pages, and loading while another page is read', async () => {
    const onResolvedPage = vi.fn()
    mountCard(now(), undefined, {
      resolvedPage: alertPage(resolved, { total: 130, page: 2, pageSize: 50 }),
      onResolvedPage,
    })
    const pages = await screen.findByTestId('observation-alerts-resolved-pages')
    expect(pages.textContent).toContain('3')
    fireEvent.click(within(pages).getByRole('button', { name: /上一页|Prev/ }))
    expect(onResolvedPage).toHaveBeenCalledWith(1)
    cleanup()

    mountCard(now(), undefined, { resolvedPage: undefined })
    const card = await screen.findByTestId('observation-alerts')
    const section = within(card).getByRole('region', { name: /已解决的告警/ })
    expect(within(section).getByTestId('loading-state')).toBeTruthy()
  })

  // RFC-633 takeover review (2026-12-02), F-F5 / F2-2: alerts get resolved while the page is
  // open — the open ones shrink under the page on screen, and so can the resolved ones of
  // another time range.
  test('a page past the end keeps its page numbers, for the open and the resolved alerts; totals are grouped', async () => {
    const onOpenPage = vi.fn()
    const onResolvedPage = vi.fn()
    mountCard(
      now({
        counts: { running: 0, waiting: 0, interrupted: 0, openAlerts: 4_321 },
        alerts: alertPage([], { total: 20, page: 4, pageSize: 50 }),
      }),
      undefined,
      {
        resolvedPage: alertPage([], { total: 7, page: 2, pageSize: 50 }),
        onOpenPage,
        onResolvedPage,
      },
    )
    await screen.findByTestId('observation-alerts')
    expect(screen.getByTestId('observation-alerts-count').textContent).toBe(
      '共 4,321 条未解决，最近的在前',
    )
    fireEvent.click(
      within(screen.getByTestId('observation-alerts-open-pages')).getByRole('button', {
        name: /上一页|Prev/,
      }),
    )
    expect(onOpenPage).toHaveBeenCalledWith(1)
    fireEvent.click(
      within(screen.getByTestId('observation-alerts-resolved-pages')).getByRole('button', {
        name: /上一页|Prev/,
      }),
    )
    expect(onResolvedPage).toHaveBeenCalledWith(1)
  })

  test("an alert row leads to that unit's stability aspect", async () => {
    const router = mountCard(now())
    const table = await screen.findByTestId('observation-alerts-open')
    const link = within(table).getByRole('link', { name: '修复缺陷' })
    // Inside one capability's scope the address keeps that capability.
    expect(hrefOf(link)).toMatchObject({
      aspect: 'stability',
      type: 'workflow',
      cap: 'wf-1',
      unit: 't-2',
    })
    fireEvent.click(link.closest('tr')!.querySelector('th')!)
    await waitFor(() =>
      expect(searchOf(router)).toMatchObject({ unit: 't-2', aspect: 'stability' }),
    )
  })

  // RFC-633 §7.3: a resolved alert of an archived unit stays listed, marked, and leads nowhere:
  // only the unit's statistics are kept, there is no whole course to open.
  test('an alert of an archived unit is marked and is no link', async () => {
    const router = mountCard(now(), undefined, {
      resolvedPage: alertPage([
        alert({
          id: 'al-8',
          detectedAt: NOW - 40 * HOUR,
          resolvedAt: NOW - 39 * HOUR,
          unit: { type: 'workflow', id: 't-old', name: '旧任务' },
          archived: true,
        }),
      ]),
    })
    const table = await screen.findByTestId('observation-alerts-resolved')
    expect(within(table).queryByRole('link', { name: '旧任务' })).toBeNull()
    expect(within(table).getByTestId('observation-unit-archived')).toBeTruthy()
    const before = searchOf(router)
    fireEvent.click(within(table).getByText('旧任务').closest('tr')!.querySelector('th')!)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(searchOf(router)).toEqual(before)
  })

  // Implementation gate, rounds 2 and 3: a row opened the unit without the capability, so a
  // split at a revision could not come back when leaving the unit upwards.
  test('an alert row keeps the capability and its version split; above a capability it names none', async () => {
    mountCard(now(), '/observability?type=workflow&cap=wf-1&compare=version&split=3')
    const split = within(await screen.findByTestId('observation-alerts-open')).getByRole('link', {
      name: '修复缺陷',
    })
    expect(hrefOf(split)).toMatchObject({
      type: 'workflow',
      cap: 'wf-1',
      unit: 't-2',
      compare: 'version',
      split: '3',
    })
    cleanup()

    mountCard(now(), '/observability?type=workflow')
    const above = within(await screen.findByTestId('observation-alerts-open')).getByRole('link', {
      name: '修复缺陷',
    })
    expect(hrefOf(above)).toMatchObject({ type: 'workflow', unit: 't-2' })
    expect(hrefOf(above).cap).toBeUndefined()
  })
})
