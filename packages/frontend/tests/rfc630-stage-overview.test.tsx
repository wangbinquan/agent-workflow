// RFC-630 proposal §5.2 item 3 (design/RFC-630-observability-scope-aspect-navigation) — the stage
// overview of one capability (components/observability/StageOverview.tsx).
//
// Locks:
//   · one workflow: the canvas colours every node it draws by the aspect's metric, read from the
//     node's row of the "by stage" breakdown, and prints the value on the node; platform work and
//     removed nodes take no step of the scale; a wrapper is coloured by its own row (the subtotal
//     of what runs inside it) and the legend says so; picking a node narrows to "only this stage";
//   · one digital employee: the duty map colours its work items the same way (a work item
//     without a value stays uncoloured and shows a dash); picking one narrows to it;
//   · one workgroup: the member table prints every metric of the aspect, paints the colour
//     metric's column, and a row narrows to that member;
//   · nothing for one agent, above the capability level, under a part filter, or in an aspect
//     without colour metrics;
//   · under a filter on the runs (来源, 发起人, 版本) it is drawn but nothing can be picked from it
//     (canvas, duty map, member rows), and it says why with the note of the "按…看" table;
//   · switching the colour metric (the scenarios of rfc616-canvas-node-heat and
//     rfc616-employee-panorama-heat, rewritten against the new component: what the canvas and
//     the duty map are handed, and that a metric change repaints them);
//   · the colour-metric picker sits in the shared `.page-filter` box, which scrolls inside itself
//     (carried over from the deleted old-page tests, RFC-630 WP9).
//
// The canvas and the duty map are heavy, separately tested components (their own heat rendering
// is locked by the rfc616 heat tests); here they are stand-ins that show what they are handed.
// The colour metrics of an aspect come from aspectSpec (package A) and are fixed here, so the test
// does not depend on which metrics that table lists.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  ObservationAspect,
  ObservationMetricId,
  ObservationSummary,
  WorkflowDefinition,
} from '@agent-workflow/shared'
import { StageOverview } from '../src/components/observability/StageOverview'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import {
  MIN,
  breakdown,
  capabilitySummary,
  employeeDetail,
  member,
  stageRow,
  stat,
  summary,
  workItem,
  workflowDetail,
  workflowStage,
  workgroupDetail,
} from './rfc630-typed.fixtures'

vi.mock('../src/components/observability/aspectSpec', () => ({
  stageColorMetrics: (aspect: ObservationAspect): readonly ObservationMetricId[] =>
    aspect === 'records' ? [] : aspect === 'cost' ? ['costNano'] : ['runMsP50', 'runFailureRate'],
}))

vi.mock('@/components/canvas/WorkflowCanvas', () => ({
  WorkflowCanvas: (props: {
    definition: { nodes: { id: string }[] }
    readOnly?: boolean
    nodeHeat?: Record<string, { level: number; label: string }>
    onSelect?: (selection: { kind: 'node'; id: string } | null) => void
  }) => (
    <div data-testid="canvas-stub" data-readonly={String(props.readOnly)}>
      {props.definition.nodes.map((node) => {
        const heat = props.nodeHeat?.[node.id]
        return (
          <button
            key={node.id}
            type="button"
            data-node={node.id}
            data-heat={heat?.level ?? ''}
            onClick={() => props.onSelect?.({ kind: 'node', id: node.id })}
          >
            {node.id}:{heat?.label ?? ''}
          </button>
        )
      })}
    </div>
  ),
}))

vi.mock('@/components/digital-employees/EmployeeCapabilityPanorama', () => ({
  EmployeeCapabilityPanorama: (props: {
    type: { workItems: string[] }
    onSelect: (ref: string) => void
    workItemsReadOnly?: boolean
    toolState: (tool: { workItemRef: string }) => { detail: string; heat?: number }
  }) => (
    <div data-testid="duty-map-stub" data-readonly={String(props.workItemsReadOnly === true)}>
      {props.type.workItems.map((ref) => {
        const state = props.toolState({ workItemRef: ref })
        return (
          <button
            key={ref}
            type="button"
            data-item={ref}
            data-heat={state.heat ?? ''}
            onClick={() => props.onSelect(ref)}
          >
            {ref}:{state.detail}
          </button>
        )
      })}
    </div>
  ),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setToken('')
})

beforeEach(async () => {
  setBaseUrl('http://localhost')
  setToken('test-token')
  await i18n.changeLanguage('zh-CN')
})

function mount(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const wrap = (child: ReactElement) => (
    <QueryClientProvider client={client}>{child}</QueryClientProvider>
  )
  const view = render(wrap(element))
  return { ...view, rerenderWith: (child: ReactElement) => view.rerender(wrap(child)) }
}

function overview(
  value: ObservationSummary,
  options: {
    aspect?: ObservationAspect
    colorMetric?: ObservationMetricId
    /** Another "only" filter is active: the caller passes no picker. */
    locked?: boolean
  } = {},
) {
  const onPickStage = vi.fn()
  const onColorMetric = vi.fn()
  const element = (props: { colorMetric?: ObservationMetricId }) => (
    <StageOverview
      summary={value}
      aspect={options.aspect ?? 'time'}
      colorMetric={props.colorMetric}
      onColorMetric={onColorMetric}
      onPickStage={options.locked === true ? null : onPickStage}
    />
  )
  const view = mount(element({ colorMetric: options.colorMetric }))
  return {
    ...view,
    onPickStage,
    onColorMetric,
    recolor: (metric: ObservationMetricId) => view.rerenderWith(element({ colorMetric: metric })),
  }
}

const node = (id: string) => document.querySelector(`[data-node="${id}"]`) as HTMLElement

const definition = {
  $schema_version: 7,
  inputs: [],
  nodes: [{ id: 'a1' }, { id: 'w1' }, { id: 'a2' }],
  edges: [],
} as unknown as WorkflowDefinition

function workflowSummary(over: Partial<ObservationSummary> = {}) {
  return capabilitySummary(
    workflowDetail({
      definition,
      stages: [
        workflowStage('w1', { kind: 'wrapper-loop' }),
        workflowStage('a1', { parentKey: 'w1' }),
        workflowStage('system:commit-push', { kind: 'system' }),
        workflowStage('gone', { removed: true }),
      ],
    }),
    {
      breakdowns: {
        stage: breakdown('stage', [
          stageRow(
            'w1',
            { stage: { kind: 'wrapper-loop', parentKey: null, order: 0, removed: false } },
            {
              runMs: { ...stat(30 * MIN), total: 30 * MIN },
              runs: { count: 4, ended: 4, failed: 0, retries: 0, interrupted: 0 },
            },
          ),
          stageRow(
            'a1',
            { stage: { kind: 'agent-single', parentKey: 'w1', order: 1, removed: false } },
            {
              runMs: { ...stat(10 * MIN), total: 10 * MIN },
              runs: { count: 4, ended: 4, failed: 2, retries: 0, interrupted: 0 },
            },
          ),
          // Not on the canvas: they must not set either end of the scale.
          stageRow(
            'system:commit-push',
            { stage: { kind: 'system', parentKey: null, order: 2, removed: false } },
            {
              runMs: { ...stat(100 * MIN), total: 100 * MIN },
            },
          ),
          stageRow(
            'gone',
            { stage: { kind: 'agent-single', parentKey: null, order: 3, removed: true } },
            {
              runMs: { ...stat(200 * MIN), total: 200 * MIN },
            },
          ),
        ]),
      },
      ...over,
    },
  )
}

describe('RFC-630 stage overview: one workflow', () => {
  test('the canvas is coloured by the aspect main metric, with the value on each node', () => {
    overview(workflowSummary())
    expect(screen.getByRole('heading', { name: '环节一览' })).toBeTruthy()
    expect(screen.getByText('按执行时长中位数着色；点一个环节就只看它。')).toBeTruthy()
    expect(screen.getByTestId('canvas-stub').getAttribute('data-readonly')).toBe('true')
    // Two drawn nodes with a value: the lower is the lightest step, the higher the darkest.
    expect(node('a1').getAttribute('data-heat')).toBe('1')
    expect(node('a1').textContent).toBe('a1:10 分')
    expect(node('w1').getAttribute('data-heat')).toBe('5')
    expect(node('w1').textContent).toBe('w1:30 分')
    // A node without a row has no heat at all.
    expect(node('a2').getAttribute('data-heat')).toBe('')
    // The ends of the legend are the drawn nodes' values, not platform work or a removed node's.
    const scale = screen.getByTestId('observation-stage-heat-scale')
    expect(scale.textContent).toContain('低 10 分')
    expect(scale.textContent).toContain('高 30 分')
    expect(scale.textContent).not.toContain('200 分')
    // A coloured wrapper is the subtotal of what runs inside it, and the legend says so.
    expect(screen.getByText(/包装器的数值含内部各环节/)).toBeTruthy()
  })

  test('picking a node narrows to only that stage; a node the summary does not know does not', () => {
    const view = overview(workflowSummary())
    fireEvent.click(node('a1'))
    expect(view.onPickStage).toHaveBeenCalledWith('a1')
    fireEvent.click(node('a2'))
    expect(view.onPickStage).toHaveBeenCalledTimes(1)
  })

  test('switching the colour metric asks the page, and the canvas repaints with the new one', () => {
    const view = overview(workflowSummary())
    const picker = screen.getByRole('radiogroup', { name: '着色指标' })
    const options = within(picker)
      .getAllByRole('radio')
      .map((radio) => radio.textContent)
    expect(options).toEqual(['执行时长中位数', '执行失败率'])
    fireEvent.click(within(picker).getByRole('radio', { name: '执行失败率' }))
    expect(view.onColorMetric).toHaveBeenCalledWith('runFailureRate')

    view.recolor('runFailureRate')
    // a1 failed 2 of 4, w1 none: the order flips and the labels are rates now.
    expect(node('a1').getAttribute('data-heat')).toBe('5')
    expect(node('a1').textContent).toBe('a1:50%')
    expect(node('w1').getAttribute('data-heat')).toBe('1')
    expect(node('w1').textContent).toBe('w1:0%')
    expect(screen.getByText('按执行失败率着色；点一个环节就只看它。')).toBeTruthy()
  })

  test('a colour metric the aspect does not offer falls back to its main metric', () => {
    overview(workflowSummary(), { colorMetric: 'costNano' })
    expect(node('a1').textContent).toBe('a1:10 分')
  })

  test('nothing spent is no value on a cost scale: such a node stays uncoloured', () => {
    overview(
      capabilitySummary(
        workflowDetail({ definition, stages: [workflowStage('a1'), workflowStage('a2')] }),
        {
          breakdowns: {
            stage: breakdown('stage', [
              stageRow('a1', {}, { costNano: 2_000_000_000 }),
              stageRow('a2', {}, { costNano: 0 }),
            ]),
          },
        },
      ),
      { aspect: 'cost' },
    )
    expect(node('a1').getAttribute('data-heat')).toBe('3')
    expect(node('a1').textContent).toBe('a1:¥2.00')
    expect(node('a2').getAttribute('data-heat')).toBe('')
    // One metric only: no picker.
    expect(screen.queryByRole('radiogroup', { name: '着色指标' })).toBeNull()
  })

  test('a definition that cannot be read says so instead of drawing', () => {
    overview(
      capabilitySummary(workflowDetail({ definition: null, stages: [workflowStage('a1')] }), {
        breakdowns: { stage: breakdown('stage', [stageRow('a1')]) },
      }),
    )
    expect(screen.queryByTestId('canvas-stub')).toBeNull()
    expect(screen.getByText(/最近一个任务的工作流定义读不出来/)).toBeTruthy()
  })
})

describe('RFC-630 stage overview: one digital employee', () => {
  function employeeSummary() {
    return capabilitySummary(
      employeeDetail({
        workItems: [workItem('prepare'), workItem('verify'), workItem('review')],
      }),
      {
        breakdowns: {
          stage: breakdown('stage', [
            stageRow('prepare', {}, { runMs: { ...stat(5 * MIN), total: 5 * MIN } }),
            stageRow('verify', {}, { runMs: { ...stat(20 * MIN), total: 20 * MIN } }),
          ]),
        },
      },
    )
  }

  test('the duty map of the type colours its work items, and picking one narrows to it', async () => {
    const requests: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw) => {
      requests.push(new URL(String(raw)).pathname)
      return new Response(JSON.stringify({ workItems: ['prepare', 'verify', 'review'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const view = overview(employeeSummary())
    const map = await screen.findByTestId('duty-map-stub')
    expect(map.getAttribute('data-readonly')).toBe('false')
    expect(requests).toEqual(['/api/digital-employee-types/type-1%403'])
    const item = (ref: string) => map.querySelector(`[data-item="${ref}"]`) as HTMLElement
    expect(item('prepare').getAttribute('data-heat')).toBe('1')
    expect(item('prepare').textContent).toBe('prepare:5 分')
    expect(item('verify').getAttribute('data-heat')).toBe('5')
    expect(item('verify').textContent).toBe('verify:20 分')
    // No row: uncoloured, and the value is a dash, never a zero.
    expect(item('review').getAttribute('data-heat')).toBe('')
    expect(item('review').textContent).toBe('review:—')
    fireEvent.click(item('verify'))
    expect(view.onPickStage).toHaveBeenCalledWith('verify')
  })

  test('a type that cannot be read leaves a note; the table below still has the numbers', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: false, code: 'forbidden', message: 'no' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    )
    overview(employeeSummary())
    expect(await screen.findByText(/职责图读不出来/)).toBeTruthy()
    expect(screen.queryByTestId('duty-map-stub')).toBeNull()
  })
})

describe('RFC-630 stage overview: one workgroup', () => {
  test('the member table prints every metric, paints the colour metric, and a row narrows', () => {
    const view = overview(
      capabilitySummary(
        workgroupDetail({
          members: [
            member('leader', { role: 'leader', name: null }),
            member('m1', { name: '编码员', roleNote: '写代码' }),
            member('h1', { role: 'member-human', name: '张三' }),
          ],
        }),
        {
          breakdowns: {
            stage: breakdown('stage', [
              stageRow('leader', {}, { runMs: { ...stat(2 * MIN), total: 2 * MIN } }),
              stageRow(
                'm1',
                {},
                {
                  runMs: { ...stat(12 * MIN), total: 12 * MIN },
                  runs: { count: 5, ended: 5, failed: 1, retries: 0, interrupted: 0 },
                },
              ),
            ]),
          },
        },
      ),
    )
    const table = screen.getByRole('table', { name: '环节一览' })
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((cell) => cell.textContent)
    expect(headers).toEqual(['成员', '角色', '执行时长中位数', '执行失败率'])
    const row = (name: string) => within(table).getByRole('rowheader', { name }).closest('tr')!
    const cells = (name: string) =>
      Array.from(row(name).querySelectorAll('td')).map((cell) => cell.textContent)
    expect(cells('Leader')).toEqual(['Leader', '2 分', '10%'])
    expect(cells('编码员')).toEqual(['Agent 成员 · 写代码', '12 分', '20%'])
    // A member without a row has no number: a dash, never a zero.
    expect(cells('张三')).toEqual(['人类成员', '—', '—'])
    // Only the colour metric's column is painted.
    const painted = (name: string) =>
      Array.from(row(name).querySelectorAll('td')).map((cell) => cell.className)
    expect(painted('Leader')[1]).toContain('viz-heat--1')
    expect(painted('编码员')[1]).toContain('viz-heat--5')
    expect(painted('编码员')[2]).not.toContain('viz-heat')
    expect(painted('张三')[1]).not.toContain('viz-heat')
    fireEvent.click(within(table).getByRole('button', { name: '编码员' }))
    expect(view.onPickStage).toHaveBeenCalledWith('m1')
    fireEvent.click(row('Leader').querySelectorAll('td')[1]!)
    expect(view.onPickStage).toHaveBeenLastCalledWith('leader')
  })
})

// B5 (implementation gate): under a filter on the runs (来源, 发起人, 版本) the overview stays, and
// picking a stage replaced that filter silently — while the same rows of "按环节看" are not
// clickable in that state (proposal §4.3, AC-3). It now cannot be picked from and says why.
describe('RFC-630 stage overview: under another "only" filter', () => {
  const origin = { kind: 'origin' as const, key: 'manual', label: null }
  const withOrigin = (value: ObservationSummary): ObservationSummary => ({
    ...value,
    scope: { ...value.scope, only: origin },
  })

  test('a workflow: drawn and coloured, but a node does not narrow; the note of the table says why', () => {
    const view = overview(withOrigin(workflowSummary()), { locked: true })
    expect(node('a1').getAttribute('data-heat')).toBe('1')
    fireEvent.click(node('a1'))
    expect(view.onPickStage).not.toHaveBeenCalled()
    expect(screen.getByText('按执行时长中位数着色。')).toBeTruthy()
    expect(screen.queryByText(/点一个环节就只看它/)).toBeNull()
    expect(screen.getByTestId('observation-stage-locked').textContent).toBe(
      '已经在只看来源：手动，这些行是两个条件同时成立的数字，不能点；先取消当前的“只看”。',
    )
  })

  test('a digital employee: the duty map does not narrow', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ workItems: ['prepare'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const view = overview(
      withOrigin(
        capabilitySummary(employeeDetail({ workItems: [workItem('prepare')] }), {
          breakdowns: { stage: breakdown('stage', [stageRow('prepare')]) },
        }),
      ),
      { locked: true },
    )
    const map = await screen.findByTestId('duty-map-stub')
    // The map is told its work items are context only, so its cards are not controls.
    expect(map.getAttribute('data-readonly')).toBe('true')
    fireEvent.click(map.querySelector('[data-item="prepare"]')!)
    expect(view.onPickStage).not.toHaveBeenCalled()
    expect(screen.getByTestId('observation-stage-locked')).toBeTruthy()
  })

  test('a workgroup: the member rows are plain, neither buttons nor clickable rows', () => {
    const view = overview(
      withOrigin(
        capabilitySummary(workgroupDetail({ members: [member('m1', { name: '编码员' })] }), {
          breakdowns: { stage: breakdown('stage', [stageRow('m1')]) },
        }),
      ),
      { locked: true },
    )
    const table = screen.getByRole('table', { name: '环节一览' })
    expect(within(table).queryByRole('button', { name: '编码员' })).toBeNull()
    const line = within(table).getByRole('rowheader', { name: '编码员' }).closest('tr')!
    expect(line.className).not.toContain('data-table__row')
    fireEvent.click(line.querySelectorAll('td')[1]!)
    expect(view.onPickStage).not.toHaveBeenCalled()
    expect(screen.getByTestId('observation-stage-locked')).toBeTruthy()
  })

  test('without a filter the note is not there', () => {
    overview(workflowSummary())
    expect(screen.queryByTestId('observation-stage-locked')).toBeNull()
  })
})

describe('RFC-630 stage overview: where there is none', () => {
  const rows = { stage: breakdown('stage', [stageRow('a1')]) }

  test.each([
    ['one agent (one stage)', capabilitySummary({ kind: 'agent' }, { breakdowns: rows })],
    [
      'the workflow type, above the capability',
      summary({
        scope: { type: 'workflow', capability: null, unit: null, only: null },
        breakdowns: rows,
      }),
    ],
    [
      'a part filter on one workflow',
      workflowSummary({
        grain: 'part',
        scope: {
          type: 'workflow',
          capability: { type: 'workflow', id: 'cap-1', name: '需求开发', deleted: false },
          unit: null,
          only: { kind: 'stage', key: 'a1', label: 'a1' },
        },
      }),
    ],
  ])('nothing for %s', (_what, value) => {
    const { container } = overview(value)
    expect(container.textContent).toBe('')
  })

  test('nothing in an aspect that colours by no metric', () => {
    const { container } = overview(workflowSummary(), { aspect: 'records' })
    expect(container.textContent).toBe('')
  })
})

// Locks where the colour-metric picker sits: a long list of metrics once pushed the page wider
// than a phone, so the picker is in the shared `.page-filter` box that scrolls inside itself.
// Carries over a scenario of the deleted old-page tests (rfc616-process-metrics-page, RFC-630 WP9).
describe('RFC-630 stage overview: the colour-metric picker (carried over)', () => {
  test('the picker sits in the shared scrolling filter box', () => {
    overview(workflowSummary())
    const picker = screen.getByRole('radiogroup', { name: '着色指标' })
    expect(picker.className).toContain('segmented')
    expect(picker.parentElement!.className).toContain('page-filter')
    expect(picker.parentElement!.className).toContain('observation-stage__picker')
    expect(picker.closest('[data-testid="observation-stage-overview"]')).not.toBeNull()
  })
})
