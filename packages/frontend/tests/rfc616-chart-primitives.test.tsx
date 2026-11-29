// RFC-616 §11.2 (design/RFC-616-process-metrics/design.md) — the six shared
// chart primitives: MetricTile / MetricGrid, SegmentedBar (+ legend), MeterBar,
// ColumnChart, TrendChart, HeatScale.
//
// What is locked: a number is never shown by colour alone (every mark has its
// value in text, a legend or a table twin; hover and keyboard focus show the
// same readout); "no sample" is a dash and never a zero; a share label is
// printed inside a bar part only when it fits; colours come from the chart
// tokens only; and the run observation overview uses the shared tile.
//
// RFC-630 design §9.3 / §13.2 adds: a stacked column whose parts add up to the
// column and come with a legend; a column without a sample drawn as a gap and
// announced as such, never as a zero; a tile's link is a real router link at its
// bottom; and the hatched `wait` fill, built from existing tokens. It also carries over the inset
// focus ring of the old daily chart's columns, now a column of ColumnChart (RFC-630 WP9).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import {
  COLUMN_CHART_DENSE_FROM,
  ColumnChart,
  columnChartLabelEdges,
  columnChartLabelWidth,
  columnChartPeak,
  columnChartTicks,
  columnChartValueEdge,
  columnChartLegendParts,
  columnChartPartShares,
  type ColumnChartItem,
} from '../src/components/ColumnChart'
import { HEAT_LEVELS, HeatScale, heatClassName } from '../src/components/HeatScale'
import { MeterBar } from '../src/components/MeterBar'
import { MetricGrid, MetricTile } from '../src/components/MetricTile'
import {
  SegmentedBar,
  SegmentedBarLegend,
  segmentLabelFits,
  segmentValueText,
  segmentedBarShares,
  type SegmentedBarPart,
} from '../src/components/SegmentedBar'
import {
  TrendChart,
  trendFrame,
  trendLabelPx,
  trendRuns,
  trendTickIndexes,
} from '../src/components/TrendChart'
import { niceAxis } from '../src/components/chartAxis'
import { useMeasuredWidth } from '../src/hooks/useMeasuredWidth'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8')

afterEach(cleanup)

const parts: SegmentedBarPart[] = [
  { key: 'auto', label: '自动执行', amount: 280, valueText: '4 小时 40 分', fill: 'cat-1' },
  { key: 'review', label: '等待评审', amount: 410, valueText: '6 小时 50 分', fill: 'cat-2' },
  { key: 'clarify', label: '等待反问回答', amount: 230, valueText: '3 小时 50 分', fill: 'cat-3' },
  { key: 'other', label: '排队与中断', amount: 80, valueText: '1 小时 20 分', fill: 'other' },
]

describe('MetricTile', () => {
  test('shows the label, the value and every explanation line', () => {
    render(
      <MetricGrid testid="grid">
        <MetricTile
          label="每任务 Token"
          value="2.9M"
          detail={['均值；成本 ¥41.20', null, false, '', '另有一行']}
        />
      </MetricGrid>,
    )
    const grid = screen.getByTestId('grid')
    expect(grid.className).toBe('metric-grid')
    expect(within(grid).getByText('每任务 Token').className).toBe('metric-tile__label')
    expect(within(grid).getByText('2.9M').className).toBe('metric-tile__value')
    expect(
      [...grid.querySelectorAll('.metric-tile__detail')].map((line) => line.textContent),
    ).toEqual(['均值；成本 ¥41.20', '另有一行'])
    expect(grid.querySelector('.metric-tile__delta')).toBeNull()
  })

  test('a change says its direction with an arrow and its judgement in words, not only in colour', () => {
    render(
      <MetricGrid compact testid="grid">
        <MetricTile
          label="总历时"
          value="9 小时 40 分"
          delta={{ direction: 'down', tone: 'good', text: '降 14% · 较上一时段（变好）' }}
        />
        <MetricTile
          label="任务"
          value="48"
          delta={{ direction: 'up', tone: 'neutral', text: '升 9% · 较上一时段' }}
        />
      </MetricGrid>,
    )
    expect(screen.getByTestId('grid').className).toBe('metric-grid metric-grid--compact')
    const [good, neutral] = [...document.querySelectorAll('.metric-tile__delta')]
    expect(good!.className).toContain('metric-tile__delta--good')
    expect(good!.textContent).toBe('▼ 降 14% · 较上一时段（变好）')
    expect(neutral!.className).toContain('metric-tile__delta--neutral')
    expect(neutral!.textContent).toBe('▲ 升 9% · 较上一时段')
  })

  test('a tile may lead somewhere: a real router link at its bottom', async () => {
    const rootRoute = createRootRoute({ component: () => <Outlet /> })
    const page = createRoute({
      getParentRoute: () => rootRoute,
      path: '/observability',
      component: () => (
        <MetricGrid testid="grid">
          <MetricTile
            label="成本"
            value="¥41.20"
            detail="2.9M Token"
            link={{ label: '看成本', to: '/observability', search: { aspect: 'cost' } }}
            testid="cost"
          />
          <MetricTile label="任务" value="48" testid="plain" />
        </MetricGrid>
      ),
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([page]),
      history: createMemoryHistory({ initialEntries: ['/observability'] }),
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    render(<RouterProvider router={router as any} />)
    const link = await screen.findByRole('link', { name: '看成本' })
    expect(link.tagName).toBe('A')
    expect(link.classList.contains('metric-tile__go')).toBe(true)
    expect(link.getAttribute('href')).toBe('/observability?aspect=cost')
    // The arrow is decoration; the link is the last thing in the tile.
    expect(link.querySelector('[aria-hidden="true"]')!.textContent).toBe(' →')
    expect(screen.getByTestId('cost').lastElementChild).toBe(link)
    expect(screen.getByTestId('plain').querySelector('.metric-tile__go')).toBeNull()
    // Tiles in a row stretch to the tallest, so the link sits on the bottom edge of each.
    const css = source('../src/styles.css')
    const start = css.indexOf('\n.metric-tile__go {')
    expect(start).toBeGreaterThan(0)
    expect(css.slice(start, css.indexOf('}', start))).toContain('margin-top: auto;')
  })

  // RFC-630: the tiles of every scope and of one task or case (the old overview and task pages
  // are gone with the old observation page).
  test('the observation page’s tiles of a scope and of one unit use the shared tile', () => {
    for (const file of [
      '../src/components/observability/ObservationTiles.tsx',
      '../src/components/observability/UnitView.tsx',
    ]) {
      expect(source(file)).toContain('<MetricTile')
      expect(source(file)).not.toContain('observability__metric')
    }
  })
})

describe('SegmentedBar', () => {
  test('shares are fractions of the whole; a whole of zero has none', () => {
    expect(segmentedBarShares(parts).map((part) => [part.key, part.shareText])).toEqual([
      ['auto', '28%'],
      ['review', '41%'],
      ['clarify', '23%'],
      ['other', '8%'],
    ])
    expect(
      segmentedBarShares(parts.map((part) => ({ ...part, amount: 0 }))).map((part) => part.share),
    ).toEqual([0, 0, 0, 0])
    expect(segmentValueText(segmentedBarShares(parts)[0]!)).toBe('4 小时 40 分 · 28%')
    // A part whose value already is its share is not printed twice.
    expect(
      segmentValueText(
        segmentedBarShares([
          { ...parts[0]!, valueText: '100%' },
          { ...parts[1]!, amount: 0 },
        ])[0]!,
      ),
    ).toBe('100%')
  })

  test('a share label is printed only where it fits', () => {
    // 600px bar: a 28% part is 168px wide, an 8% part 48px, a 3% part 18px.
    expect(segmentLabelFits(0.28, 600, '28%')).toBe(true)
    expect(segmentLabelFits(0.08, 600, '8%')).toBe(true)
    expect(segmentLabelFits(0.03, 600, '3%')).toBe(false)
    // The same 8% part on a phone-width bar no longer fits.
    expect(segmentLabelFits(0.08, 300, '8%')).toBe(false)
  })

  test('every part is focusable and names its value; hover and focus show the same readout', () => {
    render(<SegmentedBar parts={parts} label="时间花在哪里" testid="bar" />)
    const group = screen.getByRole('group', { name: '时间花在哪里' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      '自动执行: 4 小时 40 分 · 28%',
      '等待评审: 6 小时 50 分 · 41%',
      '等待反问回答: 3 小时 50 分 · 23%',
      '排队与中断: 1 小时 20 分 · 8%',
    ])
    expect(buttons.map((button) => button.className)).toEqual([
      'segbar__seg viz-fill--cat-1',
      'segbar__seg viz-fill--cat-2',
      'segbar__seg viz-fill--cat-3',
      'segbar__seg viz-fill--other',
    ])
    const readout = screen.getByTestId('bar').querySelector('.viz-readout')!
    expect(readout.getAttribute('aria-live')).toBe('polite')
    expect(readout.textContent).toBe('')
    fireEvent.mouseEnter(buttons[1]!)
    expect(readout.textContent).toBe('等待评审: 6 小时 50 分 · 41%')
    fireEvent.mouseLeave(buttons[1]!)
    expect(readout.textContent).toBe('')
    fireEvent.focus(buttons[3]!)
    expect(readout.textContent).toBe('排队与中断: 1 小时 20 分 · 8%')
    fireEvent.blur(buttons[3]!)
    expect(readout.textContent).toBe('')
  })

  test('where layout cannot be measured only clearly wide parts are labelled', () => {
    render(<SegmentedBar parts={parts} label="时间" />)
    const buttons = screen.getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(['28%', '41%', '23%', ''])
    expect(buttons[3]!.getAttribute('data-tight')).toBe('true')
    expect(buttons[0]!.hasAttribute('data-tight')).toBe(false)
  })

  test('parts without an amount are not drawn; a bar with nothing to show is not rendered', () => {
    render(<SegmentedBar parts={[parts[0]!, { ...parts[1]!, amount: 0 }]} label="时间" />)
    expect(screen.getAllByRole('button')).toHaveLength(1)
    cleanup()
    const { container } = render(
      <SegmentedBar parts={parts.map((part) => ({ ...part, amount: 0 }))} label="时间" />,
    )
    expect(container.firstChild).toBeNull()
  })

  test('the thin form is one image with every share in its name', () => {
    render(<SegmentedBar variant="thin" parts={parts} label="时间构成" />)
    const image = screen.getByRole('img')
    expect(image.getAttribute('aria-label')).toBe(
      '时间构成: 自动执行 28%, 等待评审 41%, 等待反问回答 23%, 排队与中断 8%',
    )
    expect(image.className).toBe('segbar segbar--thin')
    expect(screen.queryAllByRole('button')).toEqual([])
  })

  test('the legend lists every part with its value and share; the row form only names the fills', () => {
    render(<SegmentedBarLegend parts={parts} testid="stack" />)
    const stack = screen.getByTestId('stack')
    expect(stack.className).toBe('viz-legend viz-legend--stack')
    expect([...stack.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      '自动执行4 小时 40 分 · 28%',
      '等待评审6 小时 50 分 · 41%',
      '等待反问回答3 小时 50 分 · 23%',
      '排队与中断1 小时 20 分 · 8%',
    ])
    expect(stack.querySelector('.viz-legend__swatch')!.getAttribute('aria-hidden')).toBe('true')
    cleanup()
    render(<SegmentedBarLegend parts={parts} layout="row" testid="row" />)
    expect(screen.getByTestId('row').className).toBe('viz-legend')
    expect(screen.getByTestId('row').querySelector('.viz-legend__value')).toBeNull()
  })

  test('waiting is the hatched `wait` fill, in the bar and in its legend', () => {
    const withWait: SegmentedBarPart[] = [
      parts[0]!,
      { key: 'wait', label: '等人', amount: 640, valueText: '10 小时 40 分', fill: 'wait' },
    ]
    render(<SegmentedBar parts={withWait} label="时间" />)
    expect(screen.getByRole('button', { name: '等人: 10 小时 40 分 · 70%' }).className).toBe(
      'segbar__seg viz-fill--wait',
    )
    cleanup()
    render(<SegmentedBarLegend parts={withWait} testid="legend" />)
    expect(
      [...screen.getByTestId('legend').querySelectorAll('.viz-legend__swatch')].map(
        (swatch) => swatch.className,
      ),
    ).toEqual(['viz-legend__swatch viz-fill--cat-1', 'viz-legend__swatch viz-fill--wait'])
  })
})

describe('MeterBar', () => {
  test('the number is text and the bar is decoration', () => {
    render(<MeterBar share={0.22} testid="meter" />)
    const meter = screen.getByTestId('meter')
    expect(meter.querySelector('.meter__value')!.textContent).toBe('22%')
    expect(meter.querySelector('.meter__track')!.getAttribute('aria-hidden')).toBe('true')
    expect((meter.querySelector('.meter__bar') as HTMLElement).style.width).toBe('22%')
  })

  test('no sample is a dash, never an empty bar; out-of-range shares are clamped', () => {
    render(<MeterBar share={null} testid="none" />)
    expect(screen.getByTestId('none').textContent).toBe('—')
    expect(screen.getByTestId('none').querySelector('.meter__bar')).toBeNull()
    cleanup()
    render(<MeterBar share={1.4} valueText="14 张" testid="over" />)
    const over = screen.getByTestId('over')
    expect((over.querySelector('.meter__bar') as HTMLElement).style.width).toBe('100%')
    expect(over.querySelector('.meter__value')!.textContent).toBe('14 张')
    cleanup()
    render(<MeterBar share={0} testid="zero" />)
    // A real zero still shows its number, with a sliver so the row is not mistaken for missing.
    expect(screen.getByTestId('zero').querySelector('.meter__value')!.textContent).toBe('0%')
  })
})

describe('ColumnChart', () => {
  const items = [
    { key: '1', label: '第 1 轮', value: 6.4, valueText: '6.4 条', note: '48 轮评审' },
    { key: '2', label: '第 2 轮', value: 2.7, valueText: '2.7 条' },
    { key: '3', label: '第 3 轮', value: 0, valueText: '0 条' },
  ]

  test('every column prints its value and names it; the readout adds the note', () => {
    render(<ColumnChart items={items} label="各轮平均意见数" testid="chart" />)
    const columns = within(screen.getByRole('group', { name: '各轮平均意见数' })).getAllByRole(
      'button',
    )
    expect(columns.map((column) => column.getAttribute('aria-label'))).toEqual([
      '第 1 轮: 6.4 条 · 48 轮评审',
      '第 2 轮: 2.7 条',
      '第 3 轮: 0 条',
    ])
    expect(
      [...document.querySelectorAll('.column-chart__value')].map((value) => value.textContent),
    ).toEqual(['6.4 条', '2.7 条', '0 条'])
    const readout = screen.getByTestId('chart').querySelector('.viz-readout')!
    fireEvent.focus(columns[0]!)
    expect(readout.textContent).toBe('第 1 轮: 6.4 条 · 48 轮评审')
    fireEvent.blur(columns[0]!)
    fireEvent.mouseEnter(columns[1]!)
    expect(readout.textContent).toBe('第 2 轮: 2.7 条')
  })

  test('bars are scaled against a readable axis top, not against the largest value', () => {
    render(<ColumnChart items={items} label="意见" />)
    const ratios = [...document.querySelectorAll<HTMLElement>('.column-chart__bar')].map((bar) =>
      Number(bar.style.getPropertyValue('--ratio')),
    )
    // The axis of 6.4 ends at 8.
    expect(ratios[0]).toBeCloseTo(0.8)
    expect(ratios[1]).toBeCloseTo(2.7 / 8)
    expect(ratios[2]).toBe(0)
  })

  test('nothing to show renders nothing', () => {
    const { container } = render(<ColumnChart items={[]} label="意见" />)
    expect(container.firstChild).toBeNull()
    cleanup()
    // Columns that all lack a sample are nothing to show either.
    const none = render(
      <ColumnChart items={items.map((item) => ({ ...item, value: null }))} label="意见" />,
    )
    expect(none.container.firstChild).toBeNull()
  })

  test('a column without a sample is a gap announced as such, never a zero', () => {
    const noSample = i18n.t('columnChart.noSample')
    render(
      <ColumnChart
        items={[
          items[0]!,
          { key: '2', label: '第 2 轮', value: null, valueText: '—', note: '没有跑到这一轮' },
          items[2]!,
        ]}
        label="意见"
        testid="chart"
      />,
    )
    const columns = within(screen.getByRole('group', { name: '意见' })).getAllByRole('button')
    expect(columns.map((column) => column.getAttribute('aria-label'))).toEqual([
      '第 1 轮: 6.4 条 · 48 轮评审',
      `第 2 轮: ${noSample} · 没有跑到这一轮`,
      '第 3 轮: 0 条',
    ])
    const gap = columns[1]!
    expect(gap.getAttribute('data-empty')).toBe('true')
    expect(gap.querySelector('.column-chart__bar')).toBeNull()
    expect(gap.querySelector('.column-chart__gap')).not.toBeNull()
    expect(gap.querySelector('.column-chart__value')!.textContent).toBe('—')
    // A real zero is still a column; the gap is not counted in the axis.
    expect(columns[2]!.querySelector('.column-chart__bar')).not.toBeNull()
    expect(columns[2]!.querySelector('.column-chart__gap')).toBeNull()
    expect(
      Number(
        columns[0]!
          .querySelector<HTMLElement>('.column-chart__bar')!
          .style.getPropertyValue('--ratio'),
      ),
    ).toBeCloseTo(0.8)
    fireEvent.focus(gap)
    expect(screen.getByTestId('chart').querySelector('.viz-readout')!.textContent).toBe(
      `第 2 轮: ${noSample} · 没有跑到这一轮`,
    )
  })

  test('a stacked column is split by parts that add up to it, and a legend names the fills', () => {
    const stacked: ColumnChartItem[] = [
      {
        key: 'd1',
        label: '11-25',
        value: 4,
        valueText: '4.0M',
        parts: [
          { key: 'input', label: '输入', amount: 1, fill: 'cat-1', valueText: '1.0M' },
          { key: 'cacheRead', label: '缓存读取', amount: 2, fill: 'cat-2', valueText: '2.0M' },
          { key: 'output', label: '输出', amount: 1, fill: 'cat-4', valueText: '1.0M' },
        ],
      },
      {
        key: 'd2',
        label: '11-26',
        value: 2,
        valueText: '2.0M',
        parts: [
          { key: 'input', label: '输入', amount: 0.5, fill: 'cat-1' },
          { key: 'cacheRead', label: '缓存读取', amount: 0, fill: 'cat-2' },
          { key: 'cacheWrite', label: '缓存写入', amount: 0.5, fill: 'cat-3' },
          { key: 'output', label: '输出', amount: 1, fill: 'cat-4' },
        ],
      },
      { key: 'd3', label: '11-27', value: null, valueText: '—' },
    ]
    render(<ColumnChart items={stacked} label="每天的 Token" testid="chart" />)
    const block = screen.getByTestId('chart')
    const [first, second, third] = within(
      screen.getByRole('group', { name: '每天的 Token' }),
    ).getAllByRole('button')
    // The column is as tall as its value; its parts fill it and add up to all of it.
    const bar = first!.querySelector<HTMLElement>('.column-chart__bar--stack')!
    const top = niceAxis(4).top
    expect(Number(bar.style.getPropertyValue('--ratio'))).toBeCloseTo(4 / top)
    expect(
      Number(
        second!
          .querySelector<HTMLElement>('.column-chart__bar--stack')!
          .style.getPropertyValue('--ratio'),
      ),
    ).toBeCloseTo(2 / top)
    const heights = [...bar.querySelectorAll<HTMLElement>('.column-chart__part')].map((part) =>
      parseFloat(part.style.height),
    )
    expect(heights).toEqual([25, 50, 25])
    expect(heights.reduce((sum, height) => sum + height, 0)).toBeCloseTo(100)
    expect([...bar.querySelectorAll('.column-chart__part')].map((part) => part.className)).toEqual([
      'column-chart__part viz-fill--cat-1',
      'column-chart__part viz-fill--cat-2',
      'column-chart__part viz-fill--cat-4',
    ])
    // A part without an amount is not drawn; the drawn ones still add up to the column.
    const secondParts = [...second!.querySelectorAll<HTMLElement>('.column-chart__part')]
    expect(secondParts.map((part) => part.getAttribute('data-part'))).toEqual([
      'input',
      'cacheWrite',
      'output',
    ])
    expect(secondParts.reduce((sum, part) => sum + parseFloat(part.style.height), 0)).toBeCloseTo(
      100,
    )
    // Every part's value is in the column's name; a part without its own text gives its share.
    expect(first!.getAttribute('aria-label')).toBe(
      '11-25: 4.0M · 输入 1.0M, 缓存读取 2.0M, 输出 1.0M',
    )
    expect(second!.getAttribute('aria-label')).toBe(
      '11-26: 2.0M · 输入 25%, 缓存写入 25%, 输出 50%',
    )
    expect(third!.querySelector('.column-chart__gap')).not.toBeNull()
    fireEvent.mouseEnter(first!)
    expect(block.querySelector('.viz-readout')!.textContent).toBe(
      '11-25: 4.0M · 输入 1.0M, 缓存读取 2.0M, 输出 1.0M',
    )
    // The legend names every part once, in the order first met.
    const legend = block.querySelector('.viz-legend')!
    expect(legend.className).toBe('viz-legend')
    expect([...legend.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      '输入',
      '缓存读取',
      '输出',
      '缓存写入',
    ])
    expect(
      [...legend.querySelectorAll('.viz-legend__swatch')].map((swatch) => swatch.className),
    ).toEqual([
      'viz-legend__swatch viz-fill--cat-1',
      'viz-legend__swatch viz-fill--cat-2',
      'viz-legend__swatch viz-fill--cat-4',
      'viz-legend__swatch viz-fill--cat-3',
    ])
  })

  test('the part shares and the legend are pure', () => {
    expect(
      columnChartPartShares([
        { key: 'a', label: 'A', amount: 3, fill: 'cat-1' },
        { key: 'b', label: 'B', amount: 0, fill: 'cat-2' },
        { key: 'c', label: 'C', amount: 1, fill: 'wait' },
      ]).map((part) => [part.key, part.share]),
    ).toEqual([
      ['a', 0.75],
      ['c', 0.25],
    ])
    expect(columnChartPartShares([{ key: 'a', label: 'A', amount: 0, fill: 'cat-1' }])).toEqual([])
    const part = (amount: number) => ({ key: 'a', label: 'A', amount, fill: 'cat-1' as const })
    expect(
      columnChartLegendParts([
        { key: '1', label: '1', value: 1, valueText: '1', parts: [part(1)] },
        { key: '2', label: '2', value: 2, valueText: '2', parts: [part(2)] },
        { key: '3', label: '3', value: 3, valueText: '3' },
      ]).map((legend) => [legend.key, legend.amount, legend.fill]),
    ).toEqual([['a', 3, 'cat-1']])
    // A chart without parts has no legend.
    render(<ColumnChart items={items} label="意见" testid="plain" />)
    expect(screen.getByTestId('plain').querySelector('.viz-legend')).toBeNull()
  })
})

// RFC-630 visual check (2026-11-28): the actual-spend card draws a column a day. Thirty-one columns
// of the plain form scrolled sideways inside the card, starting at the oldest day, and the values
// printed above neighbouring columns ran into each other.
describe('ColumnChart, dense form', () => {
  const days = (count: number): ColumnChartItem[] =>
    Array.from({ length: count }, (_, index) => ({
      key: `d${index}`,
      label: `11/${String(index + 1).padStart(2, '0')}`,
      value: index === 4 ? 90 : index === 9 ? 90 : index,
      valueText: `¥${index === 4 || index === 9 ? 90 : index}.00`,
    }))

  test('below the threshold every column prints its value and its label', () => {
    render(<ColumnChart items={days(COLUMN_CHART_DENSE_FROM - 1)} label="每天" testid="chart" />)
    const chart = screen.getByRole('group', { name: '每天' })
    expect(chart.className).toBe('column-chart')
    expect(chart.querySelectorAll('.column-chart__value')).toHaveLength(COLUMN_CHART_DENSE_FROM - 1)
    expect(chart.querySelectorAll('.column-chart__label[data-tick]')).toHaveLength(0)
    expect(chart.querySelectorAll('[data-peak]')).toHaveLength(0)
  })

  test('from the threshold on only the tallest column prints its value; every column keeps its name', () => {
    render(<ColumnChart items={days(31)} label="每天" testid="chart" />)
    const chart = screen.getByRole('group', { name: '每天' })
    expect(chart.className).toBe('column-chart column-chart--dense')
    // Two columns hold the largest value: the first of them is the peak.
    expect(
      [...chart.querySelectorAll('.column-chart__value')].map((value) => value.textContent),
    ).toEqual(['¥90.00'])
    const peaks = chart.querySelectorAll('[data-peak]')
    expect(peaks).toHaveLength(1)
    expect(peaks[0]!.getAttribute('aria-label')).toBe('11/05: ¥90.00')
    const columns = within(chart).getAllByRole('button')
    expect(columns).toHaveLength(31)
    expect(columns[30]!.getAttribute('aria-label')).toBe('11/31: ¥30.00')
    // The readout still says any column's value.
    fireEvent.focus(columns[30]!)
    expect(screen.getByTestId('chart').querySelector('.viz-readout')!.textContent).toBe(
      '11/31: ¥30.00',
    )
  })

  test('the axis names every n-th column counted from the newest, which is always named', () => {
    render(<ColumnChart items={days(31)} label="每天" />)
    const named = [...document.querySelectorAll<HTMLElement>('.column-chart__label')]
      .filter((label) => label.dataset.tick !== 'false')
      .map((label) => label.textContent)
    expect(named).toEqual(['11/01', '11/06', '11/11', '11/16', '11/21', '11/26', '11/31'])
    // Pure: a plain chart names every column; a dense one about seven, the last among them.
    expect(columnChartTicks(3)).toEqual([true, true, true])
    for (const count of [16, 17, 31, 53, 63]) {
      const ticks = columnChartTicks(count)
      expect(ticks).toHaveLength(count)
      expect(ticks[count - 1]).toBe(true)
      const shown = ticks.filter(Boolean).length
      expect(shown).toBeGreaterThanOrEqual(5)
      expect(shown).toBeLessThanOrEqual(8)
    }
  })

  // RFC-630 local check (2026-11-28, real data): once nineteen 3-hour columns shrank to fit a
  // half-width card, seven labels like "11/28 15:00" no longer fitted between them and the edge
  // labels ran into their neighbours. With a measured width the named columns keep one and a
  // half labels apart, and the newest column is still named.
  test('with a measured width the named columns keep one and a half labels apart', () => {
    const label = columnChartLabelWidth('11/28 15:00')
    expect(label).toBeCloseTo(11 * 7.2)
    expect(columnChartLabelWidth('11月28日')).toBeCloseTo(4 * 7.2 + 2 * 12)
    for (const [count, width] of [
      [19, 538],
      [24, 538],
      [31, 1100],
      [56, 538],
    ] as const) {
      const ticks = columnChartTicks(count, { width, labelWidth: label })
      expect(ticks[count - 1], `${count} in ${width}px`).toBe(true)
      const column = Math.min(40, width / count)
      const named = ticks.flatMap((tick, index) => (tick ? [index] : []))
      expect(named.length, `${count} in ${width}px`).toBeGreaterThanOrEqual(2)
      for (let index = 1; index < named.length; index++)
        expect((named[index]! - named[index - 1]!) * column).toBeGreaterThanOrEqual(1.5 * label)
    }
    // Short labels in a wide chart keep about seven.
    const short = columnChartTicks(31, { width: 1100, labelWidth: columnChartLabelWidth('11/28') })
    expect(short).toEqual(columnChartTicks(31))
    // Without a measurement: about seven, as before.
    expect(columnChartTicks(19, { width: 0, labelWidth: label })).toEqual(columnChartTicks(19))
  })

  test('the peak is the first column of the largest value; a chart of gaps has none', () => {
    expect(columnChartPeak(days(31))).toBe('d4')
    expect(
      columnChartPeak([
        { key: 'a', label: 'a', value: null, valueText: '—' },
        { key: 'b', label: 'b', value: 0, valueText: '0' },
      ]),
    ).toBe('b')
    expect(columnChartPeak([{ key: 'a', label: 'a', value: null, valueText: '—' }])).toBeNull()
  })

  test('the dense form has its own rules in the stylesheet', () => {
    const css = source('../src/styles.css')
    expect(css).toContain('.column-chart--dense .column-chart__col {')
    expect(css).toContain(".column-chart--dense .column-chart__label[data-tick='false'] {")
  })

  // RFC-630 local check (2026-11-28, real data): nineteen 3-hour columns of a custom range did
  // not fit a half-width card. Each column kept its label's width (the content-based minimum of a
  // flex item, hidden labels included), the chart overflowed and the newest columns sat behind a
  // scroll, their label cut at the edge. Columns may shrink below their label and their track
  // with them; a hidden label is clipped to its column; the edge labels and the tallest column's
  // value on an edge column line up with the edge instead of running past it.
  test('a dense chart fits its card: thin columns shrink, nothing runs past the edges', () => {
    const css = source('../src/styles.css')
    const rule = (selector: string) =>
      css.match(
        new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`, 'm'),
      )?.[1] ?? ''
    const column = rule('.column-chart--dense .column-chart__col')
    expect(column).toMatch(/min-width:\s*0;/)
    expect(column).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/)
    expect(rule(".column-chart--dense .column-chart__label[data-tick='false']")).toMatch(
      /overflow:\s*hidden;/,
    )
    expect(rule(".column-chart--dense .column-chart__label[data-edge='start']")).toMatch(
      /justify-content:\s*flex-start/,
    )
    expect(rule(".column-chart--dense .column-chart__label[data-edge='end']")).toMatch(
      /justify-content:\s*flex-end/,
    )
    expect(rule(".column-chart--dense .column-chart__value[data-edge='start']")).toMatch(
      /align-self:\s*flex-start/,
    )
    expect(rule(".column-chart--dense .column-chart__value[data-edge='end']")).toMatch(
      /align-self:\s*flex-end/,
    )
  })

  test('the newest label lines up with the right edge, the leftmost with the left where it must', () => {
    const named = (count: number, at: readonly number[]) =>
      Array.from({ length: count }, (_, index) => at.includes(index))
    // A plain chart aligns nothing.
    expect(columnChartLabelEdges([true, true, true])).toEqual([null, null, null])
    // The first column named: it starts at the edge; the last always ends at it.
    const first = columnChartLabelEdges(named(19, [0, 6, 12, 18]))
    expect(first[0]).toBe('start')
    expect(first[18]).toBe('end')
    expect(first.filter((edge) => edge !== null)).toHaveLength(2)
    // The leftmost named column is the second one: centred, a 88px label on 25px columns would
    // start 6.5px before the edge, so it starts at its column instead. Unmeasured, it is centred.
    const room = { width: 23 * 25, labelWidth: 88 }
    const second = named(23, [1, 12, 22])
    expect(columnChartLabelEdges(second, room)[1]).toBe('start')
    expect(columnChartLabelEdges(second)[1]).toBeNull()
    // Further in it has room to be centred.
    expect(columnChartLabelEdges(named(23, [4, 13, 22]), room)[4]).toBeNull()
  })

  // Implementation gate of the local-check fixes, round 2 (P3): the tallest column is often the
  // one before the last (the newest bucket is partial), and its value, centred, ran past the edge;
  // and in a narrow chart a leftmost label lined up with the left edge ran into the last one.
  test('the tallest column’s value lines up with an edge it would run past', () => {
    // Unmeasured: only the first and the last column are known to be at an edge.
    expect(columnChartValueEdge(30, 0, 40)).toBe('start')
    expect(columnChartValueEdge(30, 29, 40)).toBe('end')
    expect(columnChartValueEdge(30, 28, 40)).toBeNull()
    // 62 daily columns in a 538px card: about 8.7px each.
    const room = { width: 538 }
    expect(columnChartValueEdge(62, 60, 40, room)).toBe('end')
    expect(columnChartValueEdge(62, 1, 40, room)).toBe('start')
    expect(columnChartValueEdge(62, 30, 40, room)).toBeNull()
    expect(columnChartValueEdge(62, -1, 40, room)).toBeNull()
  })

  test('in a narrow chart the leftmost label gives way rather than meet the last', () => {
    const named = (ticks: readonly boolean[]) =>
      ticks.flatMap((tick, index) => (tick ? [index] : []))
    // 16 columns of 18.75px, 150px labels: columns 3 and 15 would be named, the first lined up
    // with the left edge, and the two would overlap by 56px.
    expect(named(columnChartTicks(16, { width: 300, labelWidth: 150 }))).toEqual([15])
    // With room, the leftmost is centred and stays.
    expect(named(columnChartTicks(16, { width: 640, labelWidth: 150 }))).toEqual([3, 9, 15])
  })

  test('with a measured width the chart names only the columns it has room for', () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 538 } as DOMRect)
    const hours = Array.from({ length: 19 }, (_, index) => ({
      key: `h${index}`,
      label: `11/${String(26 + Math.floor((9 + 3 * index) / 24)).padStart(2, '0')} ${String((9 + 3 * index) % 24).padStart(2, '0')}:00`,
      value: index === 3 ? 10 : 0,
      valueText: String(index === 3 ? 10 : 0),
    }))
    render(<ColumnChart items={hours} label="每 3 小时" />)
    const labels = [...document.querySelectorAll<HTMLElement>('.column-chart__label')]
    const shown = labels.filter((label) => label.dataset.tick !== 'false')
    // Unmeasured it would name seven; at 538px four fit one and a half labels apart.
    expect(columnChartTicks(19).filter(Boolean)).toHaveLength(7)
    expect(shown.length).toBeLessThan(7)
    expect(shown.at(-1)!.textContent).toBe(hours.at(-1)!.label)
    expect(shown.at(-1)!.dataset.edge).toBe('end')
    rect.mockRestore()
  })
})

describe('niceAxis', () => {
  test('about four steps of 1, 2 or 5 times a power of ten, ending at or above the maximum', () => {
    expect(niceAxis(6.4)).toEqual({ top: 8, ticks: [0, 2, 4, 6, 8] })
    expect(niceAxis(12.9)).toEqual({ top: 15, ticks: [0, 5, 10, 15] })
    expect(niceAxis(100)).toEqual({ top: 100, ticks: [0, 50, 100] })
    expect(niceAxis(0.31).ticks).toEqual([0, 0.1, 0.2, 0.3, 0.4])
    expect(niceAxis(3_100_000).top).toBe(4_000_000)
  })

  test('zero, negative and non-finite maxima still give an axis', () => {
    for (const max of [0, -5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(niceAxis(max)).toEqual({ top: 1, ticks: [0, 1] })
  })
})

describe('TrendChart', () => {
  const points = [
    { key: 'w1', label: '10-05', value: 12.4, valueText: '12 小时 24 分' },
    { key: 'w2', label: '10-12', value: 11.8, valueText: '11 小时 48 分' },
    { key: 'w3', label: '10-19', value: null, valueText: '—' },
    { key: 'w4', label: '10-26', value: 9.7, valueText: '9 小时 42 分' },
  ]
  const chart = (
    <TrendChart
      points={points}
      label="总历时中位数的周趋势"
      formatTick={(value) => `${value} 小时`}
      table={{ summary: '查看数据表', period: '周（起始日）', value: '总历时中位数' }}
      testid="trend"
    />
  )

  test('a period without a sample is a gap in the line, never a zero', () => {
    expect(trendRuns([1, 2, null, 4])).toEqual([[0, 1], [3]])
    expect(trendRuns([null, null])).toEqual([])
    expect(trendRuns([null, 5, 6, 7, null])).toEqual([[1, 2, 3]])
    render(chart)
    const svg = screen.getByRole('group', { name: '总历时中位数的周趋势' })
    // One line for the first two weeks; the lone last week is a dot of its own.
    expect(svg.querySelectorAll('.trend-chart__line')).toHaveLength(1)
    expect(svg.querySelectorAll('.trend-chart__area')).toHaveLength(1)
  })

  test('every period is focusable with its value; hover and focus show the same readout and a crosshair', () => {
    render(chart)
    const hits = screen.getAllByRole('img')
    expect(hits.map((hit) => hit.getAttribute('aria-label'))).toEqual([
      '10-05: 12 小时 24 分',
      '10-12: 11 小时 48 分',
      '10-19: —',
      '10-26: 9 小时 42 分',
    ])
    expect(hits.every((hit) => hit.getAttribute('tabindex') === '0')).toBe(true)
    const block = screen.getByTestId('trend')
    const readout = block.querySelector('.viz-readout')!
    expect(block.querySelector('.trend-chart__cross')).toBeNull()
    fireEvent.focus(hits[1]!)
    expect(readout.textContent).toBe('10-12: 11 小时 48 分')
    expect(block.querySelector('.trend-chart__cross')).not.toBeNull()
    fireEvent.blur(hits[1]!)
    expect(readout.textContent).toBe('')
    fireEvent.mouseEnter(hits[3]!)
    expect(readout.textContent).toBe('10-26: 9 小时 42 分')
  })

  test('the last measured point is labelled directly and the axis starts at zero', () => {
    render(chart)
    const svg = screen.getByRole('group', { name: '总历时中位数的周趋势' })
    expect(svg.querySelector('.trend-chart__end')!.textContent).toBe('9 小时 42 分')
    const ticks = [...svg.querySelectorAll('text')].map((text) => text.textContent)
    expect(ticks).toContain('0 小时')
    expect(ticks).toContain('15 小时')
  })

  test('the label of the last point stays inside the drawing', () => {
    // Regression: "9 小时 42 分" beside the last point ran about 22 px past the right edge and
    // was cut off. A label that does not fit the margin goes above the point, right-aligned.
    render(chart)
    const long = screen
      .getByRole('group', { name: '总历时中位数的周趋势' })
      .querySelector('.trend-chart__end')!
    expect(long.getAttribute('text-anchor')).toBe('end')
    const width = Number(long.closest('svg')!.getAttribute('width'))
    expect(Number(long.getAttribute('x'))).toBeLessThanOrEqual(width)
    expect(Number(long.getAttribute('x')) - trendLabelPx('9 小时 42 分')).toBeGreaterThan(0)
    cleanup()
    // A short label fits the margin and stays beside the point.
    render(
      <TrendChart
        points={points.map((point) => ({
          ...point,
          valueText: point.value === null ? '—' : '31%',
        }))}
        label="一次通过率的周趋势"
        formatTick={(value) => `${value}%`}
        table={{ summary: '查看数据表', period: '周', value: '一次通过率' }}
      />,
    )
    const short = screen
      .getByRole('group', { name: '一次通过率的周趋势' })
      .querySelector('.trend-chart__end')!
    expect(short.getAttribute('text-anchor')).toBe('start')
    expect(Number(short.getAttribute('x')) + trendLabelPx('31%')).toBeLessThanOrEqual(
      Number(short.closest('svg')!.getAttribute('width')),
    )
    // Square glyphs count double.
    expect(trendLabelPx('小时')).toBe(24)
    expect(trendLabelPx('42')).toBeCloseTo(13.2)
  })

  test('on a phone the drawing fits its card instead of scrolling the last point out of view', () => {
    // Regression: the drawing was never narrower than 440 px. In the 332 px a card leaves on a
    // 390 px screen, the last point, its value and its period label sat outside the visible part.
    expect(trendFrame(332)).toEqual({ width: 332, right: 24 })
    expect(trendFrame(479)).toEqual({ width: 479, right: 24 })
    expect(trendFrame(480)).toEqual({ width: 480, right: 64 })
    expect(trendFrame(200)).toEqual({ width: 280, right: 24 })
    expect(trendFrame(4000)).toEqual({ width: 1100, right: 64 })
    expect(trendFrame(null)).toEqual({ width: 640, right: 64 })
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 332 } as DOMRect)
    render(chart)
    const svg = screen.getByRole('group', { name: '总历时中位数的周趋势' })
    expect(svg.getAttribute('width')).toBe('332')
    // The last point sits inside the drawing, with room for half of its period label.
    const dots = [...svg.querySelectorAll('circle.trend-chart__dot')]
    const last = Number(dots[dots.length - 1]!.getAttribute('cx'))
    expect(last).toBe(332 - 24)
    expect(last + trendLabelPx('10-26') / 2).toBeLessThanOrEqual(332)
    // Its value is above it, ending at the point: all of it is inside the drawing.
    const end = svg.querySelector('.trend-chart__end')!
    expect(end.getAttribute('text-anchor')).toBe('end')
    expect(Number(end.getAttribute('x'))).toBe(last)
    expect(last - trendLabelPx('9 小时 42 分')).toBeGreaterThan(0)
    // The grid stops at the plot edge, not at the wide margin.
    expect(svg.querySelector('.trend-chart__axis')!.getAttribute('x2')).toBe(String(332 - 24))
    rect.mockRestore()
  })

  test('the last period is always named under the axis, and the tick before it gives way', () => {
    // Regression: with a label every third period, periods 21 and 22 of 23 were both labelled,
    // one on top of the other.
    expect(trendTickIndexes(23, 3)).toEqual([0, 3, 6, 9, 12, 15, 18, 22])
    expect(trendTickIndexes(22, 3)).toEqual([0, 3, 6, 9, 12, 15, 18, 21])
    expect(trendTickIndexes(4, 1)).toEqual([0, 1, 2, 3])
    expect(trendTickIndexes(1, 1)).toEqual([0])
    expect(trendTickIndexes(0, 1)).toEqual([])
    const many = Array.from({ length: 23 }, (_, index) => ({
      key: `w${index}`,
      label: `w${index}`,
      value: index + 1,
      valueText: String(index + 1),
    }))
    render(
      <TrendChart
        points={many}
        label="很多周"
        formatTick={String}
        table={{ summary: '查看数据表', period: '周', value: '值' }}
      />,
    )
    const labels = [...screen.getByRole('group', { name: '很多周' }).querySelectorAll('text')]
      .map((text) => text.textContent)
      .filter((text) => text!.startsWith('w'))
    expect(labels).toEqual(['w0', 'w3', 'w6', 'w9', 'w12', 'w15', 'w18', 'w22'])
  })

  test('the same numbers are in a data table, including the period without a sample', () => {
    render(chart)
    const table = screen.getByRole('table', { name: '总历时中位数的周趋势' })
    expect(
      within(table)
        .getAllByRole('row')
        .map((row) => row.textContent),
    ).toEqual([
      '周（起始日）总历时中位数',
      '10-0512 小时 24 分',
      '10-1211 小时 48 分',
      '10-19—',
      '10-269 小时 42 分',
    ])
    expect(screen.getByText('查看数据表').tagName).toBe('SUMMARY')
  })

  test('no measured period at all renders nothing; one period is drawn as a single point', () => {
    const { container } = render(
      <TrendChart
        points={points.map((point) => ({ ...point, value: null }))}
        label="趋势"
        formatTick={String}
        table={{ summary: '表', period: '周', value: '值' }}
      />,
    )
    expect(container.firstChild).toBeNull()
    cleanup()
    render(
      <TrendChart
        points={[points[0]!]}
        label="趋势"
        formatTick={String}
        table={{ summary: '表', period: '周', value: '值' }}
      />,
    )
    const svg = screen.getByRole('group', { name: '趋势' })
    expect(svg.querySelectorAll('.trend-chart__line')).toHaveLength(0)
    expect(svg.querySelectorAll('.trend-chart__dot').length).toBeGreaterThanOrEqual(1)
  })
})

describe('useMeasuredWidth', () => {
  test('an element that appears on a later render is still measured', () => {
    // Regression (latent): the element was looked up once, when the component mounted. A chart
    // that first rendered with nothing to draw never learned its width afterwards.
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 512 } as DOMRect)
    function Probe({ show }: { show: boolean }) {
      const [ref, width] = useMeasuredWidth<HTMLDivElement>()
      return show ? <div ref={ref} data-testid="probe" data-width={String(width)} /> : null
    }
    const view = render(<Probe show={false} />)
    expect(screen.queryByTestId('probe')).toBeNull()
    view.rerender(<Probe show />)
    expect(screen.getByTestId('probe').getAttribute('data-width')).toBe('512')
    rect.mockRestore()
  })
})

describe('HeatScale', () => {
  test('five steps with the lowest and highest value named in text', () => {
    render(<HeatScale lowLabel="低 3 分" highLabel="高 46 分" note="按数值分五档" testid="scale" />)
    const scale = screen.getByTestId('scale')
    expect(scale.textContent).toBe('低 3 分高 46 分按数值分五档')
    const steps = scale.querySelector('.heat-scale__steps')!
    expect(steps.getAttribute('aria-hidden')).toBe('true')
    expect([...steps.children].map((step) => step.className)).toEqual(
      HEAT_LEVELS.map((level) => `viz-heat--${level}`),
    )
  })

  test('a level outside one to five has no fill', () => {
    expect(HEAT_LEVELS.map(heatClassName)).toEqual([
      'viz-heat--1',
      'viz-heat--2',
      'viz-heat--3',
      'viz-heat--4',
      'viz-heat--5',
    ])
    for (const level of [0, 6, null, undefined, 2.5]) expect(heatClassName(level)).toBe('')
  })
})

describe('chart styles', () => {
  const css = source('../src/styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const section = css.slice(css.indexOf('.viz-fill--cat-1 {'))
  // RFC-630: the chart section runs from the first fill through the observation page's own
  // layout (the `.observation-stage/-cap/-unit` block and the `.observation-page/-agg/-records`
  // block) and ends after its last rule, `.observation-records__search`. (It used to end at the
  // old page's `.process-metrics__row`, which is gone with that page.)
  const lastRule = section.indexOf('\n.observation-records__search {')
  const end = lastRule < 0 ? -1 : section.indexOf('}', lastRule) + 1

  test('chart tokens exist for the light theme, the dark theme and the system-dark fallback', () => {
    const tokens = [
      ...[1, 2, 3, 4, 5].flatMap((step) => [`--viz-cat-${step}`, `--viz-cat-${step}-ink`]),
      '--viz-other',
      '--viz-other-ink',
      ...[1, 2, 3].flatMap((step) => [`--viz-ord-${step}`, `--viz-ord-${step}-ink`]),
      ...[1, 2, 3, 4, 5].flatMap((step) => [`--viz-heat-${step}`, `--viz-heat-${step}-ink`]),
      '--viz-grid',
      '--viz-axis',
    ]
    for (const token of tokens) {
      const declarations = css.match(new RegExp(`${token}:\\s*#[0-9a-f]{6};`, 'g')) ?? []
      expect([token, declarations.length]).toEqual([token, 3])
    }
  })

  test('every fill is paired with an ink that reads on it at 4.5:1, in all three themes', () => {
    // Regression: the share printed inside a blue, orange or green part of a bar was white on
    // the fill — 2.5:1 to 4.1:1 — and the dark-theme heat ramp kept its ink right only by luck.
    const channel = (value: number) =>
      value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    const luminance = (hex: string) => {
      const [red, green, blue] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
      return 0.2126 * channel(red!) + 0.7152 * channel(green!) + 0.0722 * channel(blue!)
    }
    const contrast = (a: string, b: string) => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return (high! + 0.05) / (low! + 0.05)
    }
    const declared = (token: string) =>
      [...css.matchAll(new RegExp(`${token}:\\s*(#[0-9a-f]{6});`, 'g'))].map((match) => match[1]!)
    const fills = [
      ...[1, 2, 3, 4, 5].map((step) => `--viz-cat-${step}`),
      '--viz-other',
      ...[1, 2, 3].map((step) => `--viz-ord-${step}`),
      ...[1, 2, 3, 4, 5].map((step) => `--viz-heat-${step}`),
    ]
    const failing: string[] = []
    for (const fill of fills) {
      const colours = declared(fill)
      const inks = declared(`${fill}-ink`)
      expect([fill, colours.length, inks.length]).toEqual([fill, 3, 3])
      colours.forEach((colour, theme) => {
        const ratio = contrast(colour, inks[theme]!)
        if (ratio < 4.5)
          failing.push(`${fill} #${theme}: ${colour} / ${inks[theme]} = ${ratio.toFixed(2)}`)
      })
    }
    expect(failing).toEqual([])
  })

  test('the chart primitives carry no colour literal of their own', () => {
    expect(end).toBeGreaterThan(0)
    const chartRules = section.slice(0, end)
    expect(chartRules.length).toBeGreaterThan(2_000)
    // The scan covers both blocks of the observation page.
    for (const rule of ['.observation-stage__note,', '.observation-page__controls,'])
      expect([rule, chartRules.indexOf(`\n${rule}`) > 0]).toEqual([rule, true])
    expect(css).not.toContain('.process-metrics')
    expect(chartRules.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) ?? []).toEqual([])
    for (const component of [
      'MetricTile',
      'SegmentedBar',
      'MeterBar',
      'ColumnChart',
      'TrendChart',
      'HeatScale',
      'ExecutionSwimlane',
    ]) {
      const text = source(`../src/components/${component}.tsx`)
      expect([component, /#[0-9a-fA-F]{6}\b|rgba?\(/.test(text)]).toEqual([component, false])
    }
  })

  test('the `wait` fill is a hatch built from existing tokens, among the chart primitives', () => {
    // RFC-630: it adds no token of its own, so the token and contrast checks above stay the
    // whole palette; the text on it wears the text token, which reads on both stripes.
    const start = section.indexOf('\n.viz-fill--wait {')
    expect(start).toBeGreaterThan(0)
    expect(start).toBeLessThan(end)
    const wait = section.slice(start, section.indexOf('}', start))
    expect(wait).toContain('repeating-linear-gradient(')
    expect(wait).toContain('var(--viz-other)')
    expect(wait).toContain('color: var(--text);')
    expect(
      wait
        .match(/var\(--[a-z0-9-]+\)/g)!
        .every((token) => /--(viz-other|panel|text)\)/.test(token)),
    ).toBe(true)
    expect(css).not.toMatch(/--viz-wait/)
    // The shared column additions live in the same token-only section.
    for (const rule of [
      '.column-chart__gap {',
      '.column-chart__bar--stack {',
      '.metric-tile__go {',
    ])
      expect([rule, section.indexOf(`\n${rule}`) > 0]).toEqual([rule, true])
  })

  // Locks the inset focus ring of a column: the columns sit flush inside the scrolling chart, so
  // an outset ring would be cut on every side. Carries over the daily chart's scenario of the
  // deleted rfc371-v2-observation-layout test (RFC-630 WP9); ColumnChart is its successor.
  test('a column draws its focus ring inside itself, from the shared focus tokens', () => {
    const start = section.indexOf('\n.column-chart__col:focus-visible {')
    expect(start).toBeGreaterThan(0)
    expect(start).toBeLessThan(end)
    const ring = section.slice(start, section.indexOf('}', start))
    expect(ring).toContain('outline: var(--focus-ring-width) solid var(--focus-ring-color);')
    expect(ring).toContain('outline-offset: var(--focus-ring-offset-inset);')
    expect(css).toMatch(/--focus-ring-offset-inset:\s*calc\(-1 \* var\(--focus-ring-width\)\);/)
  })
})
