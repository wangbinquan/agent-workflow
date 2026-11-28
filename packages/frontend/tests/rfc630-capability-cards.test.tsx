// RFC-630 proposal §5.3 (design/RFC-630-observability-scope-aspect-navigation) — the cards an
// aspect has only for some scopes (components/observability/CapabilityCards.tsx and the table in
// capabilityCardsModel.ts).
//
// Locks:
//   · each aspect × scope renders the cards of §5.3 and no others (one workflow, workgroup,
//     digital employee or agent; the type level; platform calls; a part filter);
//   · review *results* are in quality only and review *waiting and handling* in human only;
//   · the "人工门的种类" picker lists only the kinds that occur in the scope, defaults to the first,
//     and writes `search.gate`; the selected kind's details follow it;
//   · the text-theme analysis is offered for one workflow, workgroup or digital employee, never
//     for an agent, and runs only when asked;
//   · the line "它调起的任务另花了 …" says it is not part of the total above;
//   · the counts of the stability aspect, a workgroup's mode above the overview tiles.
//
// Carried over from the deleted old-page tests (rfc616-process-metrics-page, RFC-630 WP9), each
// in a describe block of its own below:
//   · the clarify details (rates, the answer-method bar, void rounds, by clarify node) and the
//     mind-map card, shown only when mind maps were submitted;
//   · review waiting (void rounds, by review node) and review results (decision bar, comments by
//     round); a digital employee's plan review tabled by work item; external approvals;
//   · a workgroup's messages from people, the MR comments of a digital employee (and "不适用"
//     when its type gives none), its merge rate and outcomes, and its own outcome and delivery
//     time splits;
//   · the rounds card without tasks, the leader's cards per round, the free-collaboration budget
//     and the dynamic-workflow notice;
//   · the text-theme analysis polled from queued to running to its result, the result's groups,
//     failure / stale / scope / schedule texts, and "nothing to analyse" cleared by a new range.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  ObservationAspect,
  ObservationSummary,
  ProcessClarifySummary,
  ProcessEmployeeSummary,
  ProcessInsightResult,
  ProcessInsightView,
  ProcessMindmapSummary,
  ProcessReviewSummary,
} from '@agent-workflow/shared'
import { CapabilityCards, ScopeFacts } from '../src/components/observability/CapabilityCards'
import {
  capabilityCardIds,
  filteredWrapper,
} from '../src/components/observability/capabilityCardsModel'
import { WrapperFactsCard } from '../src/components/observability/TypeFactsCards'
import { OBSERVATION_INSIGHT_POLL_MS } from '../src/components/observability/observationInsight'
import type { ObservationSearch } from '../src/components/observability/observationSearch'
import { ObservationSplit } from '../src/components/observability/ObservationSplit'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import {
  HOUR,
  MIN,
  NO_GATE_DETAILS,
  capabilitySummary,
  employeeDetail,
  measures,
  renderRouted,
  stat,
  summary,
  workItem,
  workflowDetail,
  workflowStage,
  workgroupDetail,
} from './rfc630-typed.fixtures'

const review: ProcessReviewSummary = {
  rounds: 6,
  voidRounds: 1,
  durationMs: stat(37 * MIN, 6 * 60 * MIN),
  responseMs: stat(5 * MIN),
  handlingMs: stat(12 * MIN),
  roundsPerUnit: 1.5,
  firstPassRate: 0.5,
  commentsPerRound: 2.5,
  commentsPerCommenter: 1.2,
  commentersPerRound: 2,
  reworkMs: stat(40 * MIN),
  decisions: { approved: 3, iterated: 2, rejected: 1 },
  commentsByRound: [
    { ordinal: 1, rounds: 4, comments: 12 },
    { ordinal: 2, rounds: 2, comments: 2 },
  ],
  documentAcceptRate: 0.75,
  byStage: [
    {
      stageKey: 'review-1',
      relatedStageKey: 'design',
      roundsPerUnit: 1.5,
      durationMs: stat(37 * MIN, 6 * 60 * MIN),
      commentsPerRound: 2.5,
      firstPassRate: 0.5,
    },
  ],
  people: null,
}

const reviewGate = {
  kind: 'review' as const,
  rounds: 6,
  waitMs: stat(37 * MIN),
  waitTotalMs: 6 * 37 * MIN,
  judged: 6,
  rejected: 3,
}

function workflowSummary(over: Partial<ObservationSummary> = {}) {
  return capabilitySummary(workflowDetail(), {
    totals: measures({ gates: [reviewGate] }),
    gates: { ...NO_GATE_DETAILS, review },
    invoked: { tasks: 2, tokens: 9000, costNano: 2_400_000_000, unpriced: false, byStage: [] },
    ...over,
  })
}

const workgroupSummary = (over: Partial<ObservationSummary> = {}) =>
  capabilitySummary(
    workgroupDetail({
      metrics: {
        protocolRetryRate: { value: 0.08, baseline: null },
        coordinationShare: { value: 0.3, baseline: null },
        roundsPerUnit: { value: 3.2, baseline: null },
        roundCapRate: { value: 0.1, baseline: null },
        assignmentsPerUnit: { value: 4, baseline: null },
      },
      actors: [
        { actor: 'leader', tokens: 3000, costNano: 0 },
        { actor: 'member', tokens: 7000, costNano: 0 },
      ],
      rounds: [
        {
          round: 1,
          units: 5,
          assignmentsMean: 3,
          durationMs: 10 * MIN,
          tokens: 4000,
          leaderTokenShare: 0.2,
        },
        {
          round: 2,
          units: 2,
          assignmentsMean: 1,
          durationMs: 4 * MIN,
          tokens: 1000,
          leaderTokenShare: 0.5,
        },
      ],
      completion: {
        rounds: 4,
        waitMs: stat(30 * MIN),
        rejections: 1,
        rejectRate: 0.25,
        extraRoundsAfterReject: 2,
      },
      human: {
        messagesPerUnit: 2,
        directAssignmentsPerUnit: 1,
        configChangesPerUnit: 0.5,
        deliveryMs: stat(2 * 60 * MIN),
      },
    }),
    {
      totals: measures({
        gates: [
          { ...reviewGate, kind: 'completion', rounds: 4, judged: 4, rejected: 1 },
          { ...reviewGate, kind: 'delivery', rounds: 1, judged: 0, rejected: 0 },
        ],
      }),
      ...over,
    },
  )

const employeeSummary = (over: Partial<ObservationSummary> = {}) =>
  capabilitySummary(
    employeeDetail({
      metrics: { mergeRate: { value: 0.67, baseline: null } },
      blocked: {
        units: 2,
        perUnit: 0.4,
        durationMs: stat(3 * 60 * MIN),
        resumes: 2,
        terminations: 1,
        current: [{ reason: '等待权限', units: 1 }],
      },
    }),
    over,
  )

const agentSummary = () => capabilitySummary({ kind: 'agent' })

const SEARCH: ObservationSearch = { aspect: 'human', range: '30d', type: 'workflow', cap: 'cap-1' }

interface Call {
  readonly method: string
  readonly path: string
}
const calls: Call[] = []

function insightView(over: Partial<ProcessInsightView> = {}): ProcessInsightView {
  return {
    asOf: 1,
    scope: 'all',
    schedule: 'manual',
    result: null,
    active: null,
    failure: null,
    stale: false,
    ...over,
  }
}

let insight = insightView()
/** What a POST asking for an analysis is answered: queued, or nothing to analyse. */
let accepted: 'pending' | 'empty' = 'pending'

beforeEach(async () => {
  setBaseUrl('http://localhost')
  setToken('test-token')
  await i18n.changeLanguage('zh-CN')
  calls.length = 0
  insight = insightView()
  accepted = 'pending'
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (raw, init) => {
    const url = new URL(String(raw))
    const method = init?.method ?? 'GET'
    calls.push({ method, path: url.pathname })
    let body: unknown = insight
    if (method === 'POST') {
      if (accepted === 'empty') {
        body = { id: '', status: 'empty' }
      } else {
        insight = insightView({ active: { id: 'an-1', status: 'pending', requestedAt: 1 } })
        body = { id: 'an-1', status: 'pending' }
      }
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  setToken('')
})

function cards(
  value: ObservationSummary,
  aspect: ObservationAspect,
  search: ObservationSearch = { ...SEARCH, aspect },
) {
  const onSearch = vi.fn()
  const view = renderRouted(() => (
    <CapabilityCards
      summary={value}
      aspect={aspect}
      search={search}
      onSearch={onSearch}
      window={{ from: 1, to: 2 }}
    />
  ))
  return { ...view, onSearch }
}

/** The value and the lines under it of the metric tile named `label` inside `scope`. */
function tileOf(scope: HTMLElement, label: string) {
  const name = within(scope).getByText(label, { selector: '.metric-tile__label' })
  const box = name.closest('.metric-tile') as HTMLElement
  return {
    value: box.querySelector('.metric-tile__value')?.textContent ?? null,
    details: [...box.querySelectorAll('.metric-tile__detail')].map((line) => line.textContent),
  }
}

/** The accessible names of the parts of a bar, or of the columns of a column chart. */
function partNames(group: HTMLElement) {
  return within(group)
    .getAllByRole('button')
    .map((part) => part.getAttribute('aria-label'))
}

/** The texts of the header cells, then of the row header and the cells of each body row. */
function tableText(table: HTMLElement) {
  const [head, ...rows] = within(table).getAllByRole('row')
  return {
    head: within(head!)
      .getAllByRole('columnheader')
      .map((cell) => cell.textContent),
    rows: rows.map((row) => [
      within(row).getByRole('rowheader').textContent,
      ...within(row)
        .queryAllByRole('cell')
        .map((cell) => cell.textContent),
    ]),
  }
}

describe('RFC-630 capability cards: which aspect has which card', () => {
  test.each([
    [
      'one workflow',
      workflowSummary(),
      {
        overview: [],
        cost: ['invoked'],
        time: [],
        quality: ['reviewOutcome'],
        human: ['gateDetails', 'themes'],
        stability: ['stability'],
        records: [],
      },
    ],
    [
      'one workgroup',
      workgroupSummary(),
      {
        overview: [],
        cost: ['workgroupCost'],
        time: ['workgroupTime', 'rounds'],
        quality: ['decisionOutcome'],
        human: ['gateDetails', 'workgroupHuman', 'themes'],
        stability: ['stability'],
        records: [],
      },
    ],
    [
      'one digital employee',
      employeeSummary(),
      {
        overview: [],
        cost: [],
        time: [],
        quality: ['employeeQuality'],
        human: ['gateDetails', 'mergeRequest', 'themes'],
        stability: ['stability'],
        records: [],
      },
    ],
    [
      'one agent',
      agentSummary(),
      {
        overview: [],
        cost: [],
        time: [],
        quality: [],
        human: ['gateDetails'],
        stability: ['stability'],
        records: [],
      },
    ],
  ] as const)('%s', (_what, value, expected) => {
    for (const [aspect, ids] of Object.entries(expected))
      expect(capabilityCardIds(value, aspect as ObservationAspect), aspect).toEqual(ids)
  })

  test('above one capability only the cards every scope has', () => {
    const value = summary({
      scope: { type: 'workflow', capability: null, unit: null, only: null },
      gates: { ...NO_GATE_DETAILS, review },
    })
    expect(capabilityCardIds(value, 'cost')).toEqual([])
    expect(capabilityCardIds(value, 'quality')).toEqual(['reviewOutcome'])
    expect(capabilityCardIds(value, 'human')).toEqual(['gateDetails'])
  })

  test('an aspect that does not apply has no card at all', () => {
    const value = summary({
      scope: { type: 'platform', capability: null, unit: null, only: null },
      grain: 'part',
      notApplicable: { quality: 'platform', human: 'platform' },
      totals: measures({ stability: null }),
    })
    for (const aspect of ['quality', 'human', 'stability'] as const)
      expect(capabilityCardIds(value, aspect), aspect).toEqual([])
  })

  test('under a part filter the type’s own whole-run cards are not shown', () => {
    const value = workgroupSummary({
      grain: 'part',
      totals: measures({ stability: null }),
      scope: {
        ...workgroupSummary().scope,
        only: { kind: 'stage', key: 'm1', label: 'm1' },
      },
    })
    expect(capabilityCardIds(value, 'time')).toEqual([])
    expect(capabilityCardIds(value, 'cost')).toEqual([])
    expect(capabilityCardIds(value, 'stability')).toEqual([])
    expect(capabilityCardIds(value, 'human')).toEqual(['gateDetails'])
  })
})

describe('RFC-630 capability cards: one place for each result of a review', () => {
  test('quality has the results of reviews and not their waiting', async () => {
    cards(workflowSummary(), 'quality')
    const card = (await screen.findByRole('heading', { name: '评审的结果' })).closest('.card')!
    expect(within(card as HTMLElement).getByText('决定分布')).toBeTruthy()
    expect(within(card as HTMLElement).getByText('每轮意见数')).toBeTruthy()
    expect(within(card as HTMLElement).getByText('人均意见数')).toBeTruthy()
    expect(within(card as HTMLElement).getByText('意见数随轮次的变化')).toBeTruthy()
    expect(within(card as HTMLElement).getByText('文档采纳率')).toBeTruthy()
    expect(within(card as HTMLElement).getByText('返工耗时')).toBeTruthy()
    expect(screen.queryByText('响应等待')).toBeNull()
    expect(screen.queryByText('评审时长')).toBeNull()
  })

  test('human has the waiting and handling of reviews and not their results', async () => {
    cards(workflowSummary(), 'human')
    const card = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '评审' })).toBeTruthy()
    expect(within(card).getByText('评审时长')).toBeTruthy()
    expect(within(card).getByText('37 分')).toBeTruthy()
    expect(within(card).getByText('响应等待')).toBeTruthy()
    expect(within(card).getByText('处理用时')).toBeTruthy()
    expect(within(card).getByText('每个任务的评审轮次')).toBeTruthy()
    expect(within(card).getByRole('table', { name: '按评审节点' })).toBeTruthy()
    expect(screen.queryByText('决定分布')).toBeNull()
    expect(screen.queryByText('评审的结果')).toBeNull()
  })

  test('the results of completion confirmation are in quality', async () => {
    cards(workgroupSummary(), 'quality')
    const card = (await screen.findByTestId('observation-decision-outcome')) as HTMLElement
    expect(within(card).getByText('驳回率')).toBeTruthy()
    expect(within(card).getByText('25%')).toBeTruthy()
    expect(within(card).getByText('每次驳回后多跑的轮数')).toBeTruthy()
    expect(within(card).getByText('2 轮')).toBeTruthy()
  })
})

describe('RFC-630 capability cards: the kind of human gate', () => {
  test('only the kinds that occur, the first by default, the choice written to the address', async () => {
    const view = cards(workgroupSummary(), 'human', { ...SEARCH, type: 'workgroup' })
    const picker = await screen.findByRole('radiogroup', { name: '人工门的种类' })
    const radios = within(picker).getAllByRole('radio')
    expect(radios.map((radio) => radio.textContent)).toEqual(['完成确认', '人类成员交付'])
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
    expect(
      within(screen.getByTestId('observation-gate-details')).getByText('等待时长'),
    ).toBeTruthy()
    fireEvent.click(within(picker).getByRole('radio', { name: '人类成员交付' }))
    expect(view.onSearch).toHaveBeenCalledTimes(1)
    expect(view.onSearch.mock.calls[0]![0]).toMatchObject({ aspect: 'human', gate: 'delivery' })
  })

  test('the details follow the kind in the address', async () => {
    cards(workgroupSummary(), 'human', { ...SEARCH, type: 'workgroup', gate: 'delivery' })
    const card = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '人类成员交付' })).toBeTruthy()
    expect(within(card).getByText('交付时长')).toBeTruthy()
    expect(within(card).getByText('2 小时 0 分')).toBeTruthy()
  })

  test('a kind in the address that does not occur falls back to the first that does', async () => {
    cards(workflowSummary(), 'human', { ...SEARCH, gate: 'blocked' })
    const picker = await screen.findByRole('radiogroup', { name: '人工门的种类' })
    expect(
      within(picker)
        .getAllByRole('radio')
        .map((radio) => radio.textContent),
    ).toEqual(['评审'])
  })

  test('the blocked details of one digital employee', async () => {
    cards(employeeSummary(), 'human', { ...SEARCH, type: 'digital-employee' })
    const card = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '阻塞' })).toBeTruthy()
    expect(within(card).getByText('2 次交办出现过阻塞')).toBeTruthy()
    expect(within(card).getByRole('table', { name: '当前仍在阻塞的原因分布' })).toBeTruthy()
  })

  test('no human gate at all says so', async () => {
    cards(
      summary({ scope: { type: 'workflow', capability: null, unit: null, only: null } }),
      'human',
    )
    expect(await screen.findByText('这个范围里没有出现过人工门')).toBeTruthy()
    expect(screen.queryByRole('radiogroup')).toBeNull()
  })
})

describe('RFC-630 capability cards: the text-theme analysis', () => {
  test('offered for one workflow and run only when asked', async () => {
    cards(workflowSummary(), 'human')
    expect(await screen.findByRole('heading', { name: '文本主题分析' })).toBeTruthy()
    expect(await screen.findByText('还没有分析过')).toBeTruthy()
    const path = '/api/observability/process/subjects/workflow/cap-1/insight'
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0)
    expect(calls.some((call) => call.method === 'GET' && call.path === path)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '分析' }))
    expect(await screen.findByRole('button', { name: '排队中…' })).toBeTruthy()
    expect(calls.filter((call) => call.method === 'POST' && call.path === path)).toHaveLength(1)
  })

  test('not offered for an agent', async () => {
    cards(agentSummary(), 'human', { ...SEARCH, type: 'agent' })
    expect(await screen.findByText('这个范围里没有出现过人工门')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: '文本主题分析' })).toBeNull()
    expect(calls.some((call) => call.path.endsWith('/insight'))).toBe(false)
  })
})

describe('RFC-630 capability cards: cost, time, stability and the overview', () => {
  test('what the tasks it started spent is a line of its own, outside the total', async () => {
    cards(workflowSummary(), 'cost')
    expect(await screen.findByRole('heading', { name: '它调起的任务另花了 ¥2.40' })).toBeTruthy()
    expect(screen.getByText('2 个任务，9K Token；不计入上面的合计。')).toBeTruthy()
  })

  test('one workgroup: coordination share and tokens by role in cost', async () => {
    cards(workgroupSummary(), 'cost')
    const card = (await screen.findByTestId('observation-type-facts')) as HTMLElement
    expect(within(card).getByText('协调开销')).toBeTruthy()
    // The tile's value; the leader's part of the bar beside it reads 30% too.
    expect(within(card).getByText('30%', { selector: '.metric-tile__value' })).toBeTruthy()
    expect(within(card).getByRole('group', { name: 'Token 按角色' })).toBeTruthy()
  })

  test('one workgroup: rounds and cards, and the rounds card, in time', async () => {
    cards(workgroupSummary(), 'time')
    const facts = (await screen.findByTestId('observation-type-facts')) as HTMLElement
    expect(within(facts).getByText('3.2 轮')).toBeTruthy()
    expect(within(facts).getByText('每个任务的均值；触顶 10%')).toBeTruthy()
    expect(within(facts).getByText('Leader 派 3 · 人直接派 1 · 自领 0')).toBeTruthy()
    const rounds = screen.getByTestId('observation-rounds')
    expect(within(rounds).getByRole('table', { name: '按轮次' })).toBeTruthy()
    expect(within(rounds).getAllByRole('row')).toHaveLength(3)
  })

  test('free collaboration shows the member run budget instead of rounds', async () => {
    cards(
      capabilitySummary(
        workgroupDetail({ mode: 'free_collab', budget: { usedMean: 6, limitMean: 10 } }),
      ),
      'time',
    )
    const rounds = await screen.findByTestId('observation-rounds')
    expect(within(rounds).getByText(/自由协作模式没有 Leader 轮次/)).toBeTruthy()
    expect(within(rounds).getByText('成员执行预算')).toBeTruthy()
    expect(within(rounds).queryByRole('table')).toBeNull()
  })

  test('the counts of stability, with a workgroup’s protocol retry rate', async () => {
    cards(workgroupSummary(), 'stability')
    const card = (await screen.findByTestId('observation-stability-facts')) as HTMLElement
    for (const label of [
      '失败重试',
      '中断的执行',
      '恢复续跑',
      '人工重试',
      '超限取消',
      '续跑与修复',
    ])
      expect(within(card).getByText(label)).toBeTruthy()
    expect(within(card).getByText('协议重试率')).toBeTruthy()
    expect(within(card).getByText('8%')).toBeTruthy()
  })

  test('the mode of one workgroup above the overview tiles; nothing for a workflow', async () => {
    renderRouted(() => <ScopeFacts summary={workgroupSummary()} />)
    expect(await screen.findByText('模式：Leader 派单')).toBeTruthy()
    cleanup()
    const view = renderRouted(() => (
      <div data-testid="facts">
        <ScopeFacts summary={workflowSummary()} />
      </div>
    ))
    expect((await view.findByTestId('facts')).textContent).toBe('')
  })

  test('the overview and the records have none of these cards', async () => {
    for (const aspect of ['overview', 'records'] as const) {
      const view = renderRouted(() => (
        <div data-testid="cards">
          <CapabilityCards
            summary={workflowSummary()}
            aspect={aspect}
            search={{ ...SEARCH, aspect }}
            onSearch={vi.fn()}
            window={{ from: 1, to: 2 }}
          />
        </div>
      ))
      expect((await view.findByTestId('cards')).textContent).toBe('')
      cleanup()
    }
  })
})

// B3 (implementation gate): proposal §5.3 — "只看一个包装器": the page's counts and durations are the
// wrapper's own runs, and the rounds or the shards are given in addition, from the wrapper's own
// stage row, which the summary still carries under a stage filter.
describe('RFC-630 capability cards: one wrapper of a workflow', () => {
  const stages = [
    workflowStage('loop', {
      kind: 'wrapper-loop',
      label: '编码循环',
      durationMs: stat(40 * MIN, 90 * MIN),
      loop: {
        roundsMean: 2.5,
        roundsMax: 6,
        maxIterations: 6,
        capRate: 0.2,
        capIncludesFullRuns: true,
      },
    }),
    workflowStage('fan', {
      kind: 'wrapper-fanout',
      label: '逐模块审查',
      durationMs: stat(15 * MIN),
      fanout: { shardsMean: 4, shardFailureRate: 0.1 },
    }),
    workflowStage('code', { label: '编码', parentKey: 'loop' }),
  ]
  const filtered = (key: string | null) =>
    workflowSummary({
      grain: key === null ? 'unit' : 'part',
      capability: workflowDetail({ stages }),
      scope: {
        ...workflowSummary().scope,
        only: key === null ? null : { kind: 'stage', key, label: key },
      },
    })

  /** The card, and the label and value of each of its tiles in order. */
  const facts = async () => {
    const card = await screen.findByTestId('observation-wrapper-facts')
    return {
      card,
      tiles: [...card.querySelectorAll('.metric-tile')].map((box) => [
        box.querySelector('.metric-tile__label')?.textContent,
        box.querySelector('.metric-tile__value')?.textContent,
      ]),
    }
  }

  test('a loop: rounds per task with the most any took, how often it hit its limit, its own span', async () => {
    renderRouted(() => <WrapperFactsCard summary={filtered('loop')} />)
    const { card, tiles } = await facts()
    expect(within(card).getByRole('heading', { name: '编码循环自己的运行' })).toBeTruthy()
    expect(tiles).toEqual([
      ['循环轮数', '2.5（最多 6）'],
      ['循环触顶率', '触顶或跑满上限 20%'],
      ['包装器的历时', '40 分 / 1 小时 30 分'],
    ])
    expect(card.textContent).toContain('次数与时长说的是包装器自己的每次运行')
  })

  test('a fan-out: shards per task and its own span', async () => {
    renderRouted(() => <WrapperFactsCard summary={filtered('fan')} />)
    const { tiles } = await facts()
    expect(tiles.map(([label]) => label)).toEqual(['分片数', '包装器的历时'])
    expect(tiles[0]![1]).toBe('4')
  })

  test('nothing for a plain stage, without a filter, or above one workflow', async () => {
    expect(filteredWrapper(filtered('code'))).toBeNull()
    expect(filteredWrapper(filtered(null))).toBeNull()
    expect(filteredWrapper(filtered('loop'))?.key).toBe('loop')
    expect(
      filteredWrapper({
        ...filtered('loop'),
        scope: {
          type: 'workflow',
          capability: null,
          unit: null,
          only: filtered('loop').scope.only,
        },
      }),
    ).toBeNull()
    expect(
      filteredWrapper({
        ...filtered('loop'),
        scope: { ...filtered('loop').scope, only: { kind: 'agent', key: 'loop', label: null } },
      }),
    ).toBeNull()
    const view = renderRouted(() => (
      <div data-testid="facts">
        <WrapperFactsCard summary={filtered('code')} />
      </div>
    ))
    expect((await view.findByTestId('facts')).textContent).toBe('')
  })
})

// --- carried over from the deleted old-page tests (rfc616-process-metrics-page, RFC-630 WP9) ---

/** A workflow whose stages have names, so the tables can be read by them. */
const namedWorkflow = workflowDetail({
  stages: [
    workflowStage('review-1', { label: '方案评审', kind: 'review' }),
    workflowStage('clarify-1', { label: '需求澄清', kind: 'clarify' }),
    workflowStage('design', { label: '方案设计' }),
  ],
})

const clarify: ProcessClarifySummary = {
  rounds: 72,
  voidRounds: 2,
  triggerRate: 0.71,
  unitsAsking: 34,
  roundsPerUnit: 1.5,
  questionsPerRound: 3.2,
  answerMs: stat(88 * MIN, 545 * MIN),
  responseMs: stat(40 * MIN),
  handlingMs: stat(null),
  stopRate: 0.12,
  answers: { recommended: 58, other: 21, custom: 17, skipped: 4 },
  answersWithRecommendation: 100,
  recommendedRate: 0.58,
  byStage: [{ stageKey: 'clarify-1', askingStageKey: 'design', roundsPerUnit: 1.5 }],
  people: null,
}

const mindmap: ProcessMindmapSummary = {
  maps: 51,
  depthMean: 1.8,
  depthMax: 4,
  mapsPerNode: 1.5,
  followupsPerMap: 2.3,
  questionsPerMap: 7.4,
  initialQuestionsPerMap: 4.1,
  followupQuestionsPerMap: 3.3,
  durationMs: stat(88 * MIN),
  followupGenerationMs: 38_000,
  followupGenerationTokens: 21_000,
  maturity: { decided: 64, provisional: 22, unmarked: 10, skipped: 4 },
  categoryCoverage: 0.86,
}

// Locks the details of the clarify gate (GateDetails.tsx ClarifyCard). Carries over the clarify
// half of "human steps: reviews and questions" of the deleted old-page tests (RFC-630 WP9).
describe('RFC-630 capability cards: the details of clarify', () => {
  test('rates, questions per round, how people answered, void rounds and the table by clarify node', async () => {
    cards(
      workflowSummary({
        capability: namedWorkflow,
        gates: { ...NO_GATE_DETAILS, review, clarify },
      }),
      'human',
      { ...SEARCH, gate: 'clarify' },
    )
    const picker = await screen.findByRole('radiogroup', { name: '人工门的种类' })
    expect(within(picker).getByRole('radio', { name: '反问' }).getAttribute('aria-checked')).toBe(
      'true',
    )
    const card = screen.getByTestId('observation-gate-details')
    expect(within(card).getByRole('heading', { name: '反问' })).toBeTruthy()
    expect(tileOf(card, '触发率')).toEqual({ value: '71%', details: ['34 个任务触发过反问'] })
    expect(tileOf(card, '每个任务的反问轮次')).toEqual({ value: '1.5', details: ['共 72 轮'] })
    expect(tileOf(card, '每轮问题数')).toEqual({
      value: '3.2',
      details: ['脑图模式含追问生成的问题'],
    })
    expect(tileOf(card, '回答时间')).toEqual({
      value: '1 小时 28 分',
      details: ['中位数；P90 为 9 小时 5 分'],
    })
    expect(tileOf(card, '响应等待').value).toBe('40 分')
    expect(tileOf(card, '处理用时').value).toBe('—')
    expect(tileOf(card, '推荐采纳率')).toEqual({
      value: '58%',
      details: ['带推荐项的问题里，采纳推荐项的占 58%。'],
    })
    expect(tileOf(card, '停止反问的比例')).toEqual({
      value: '12%',
      details: ['提交回答时要求不再追问的轮次占比'],
    })
    expect(partNames(within(card).getByRole('group', { name: '回答方式' }))).toEqual([
      '采纳推荐项: 58 个问题 · 58%',
      '选了其它选项: 21 个问题 · 21%',
      '自己写: 17 个问题 · 17%',
      '跳过（暂不决定或不适用）: 4 个问题 · 4%',
    ])
    expect(within(card).getByText('另有 2 轮被取消或放弃，不进回答时间。')).toBeTruthy()
    expect(tableText(within(card).getByRole('table', { name: '按反问节点' }))).toEqual({
      head: ['反问节点', '提问的节点', '每个任务的轮次'],
      rows: [['需求澄清', '方案设计', '1.5']],
    })
    // No mind map was submitted: it has no card.
    expect(screen.queryByTestId('observation-gate-mindmap')).toBeNull()
  })

  test('in a workgroup the rounds are split by who asked, and there is no table by node', async () => {
    cards(
      capabilitySummary(workgroupDetail({ clarifyByAsker: { leader: 0.4, member: 1.1 } }), {
        gates: { ...NO_GATE_DETAILS, clarify },
      }),
      'human',
      { ...SEARCH, type: 'workgroup', gate: 'clarify' },
    )
    const card = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(tileOf(card, '每个任务的反问轮次')).toEqual({
      value: '1.5',
      details: ['Leader 0.4 · 成员 1.1'],
    })
    expect(within(card).queryByRole('table')).toBeNull()
  })
})

// Locks the mind-map card under the clarify details (GateDetails.tsx MindmapCard and the
// `maps === 0` rule). Carries over "mind maps have their own card when they were used" of the
// deleted old-page tests (RFC-630 WP9).
describe('RFC-630 capability cards: the mind map', () => {
  test('a card of its own next to the clarify details when mind maps were submitted', async () => {
    cards(workflowSummary({ gates: { ...NO_GATE_DETAILS, review, clarify, mindmap } }), 'human', {
      ...SEARCH,
      gate: 'clarify',
    })
    const card = (await screen.findByTestId('observation-gate-mindmap')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '脑图' })).toBeTruthy()
    expect(tileOf(card, '平均深度')).toEqual({ value: '1.8 层', details: ['最大 4 层'] })
    expect(tileOf(card, '脑图轮数')).toEqual({
      value: '1.5',
      details: ['同一提问节点提交脑图的次数；共 51 张'],
    })
    expect(tileOf(card, '追问次数')).toEqual({ value: '2.3', details: ['每张脑图里点了几次追问'] })
    expect(tileOf(card, '问题数')).toEqual({
      value: '7.4',
      details: ['每张；初始 4.1 · 追问生成 3.3'],
    })
    expect(tileOf(card, '用时')).toEqual({
      value: '1 小时 28 分',
      details: ['脑图出现到提交的中位数'],
    })
    expect(tileOf(card, '追问生成的耗时与 Token')).toEqual({
      value: '38 秒',
      details: ['每次生成的平均用时；约 21K Token'],
    })
    expect(tileOf(card, '预设分类覆盖率')).toEqual({
      value: '86%',
      details: ['配置的分类里，有问题落入的占 86%。'],
    })
    expect(partNames(within(card).getByRole('group', { name: '决定的成熟度' }))).toEqual([
      '已决定: 64 个问题 · 64%',
      '暂定: 22 个问题 · 22%',
      '没有标注: 10 个问题 · 10%',
      '跳过: 4 个问题 · 4%',
    ])
    expect(screen.getByTestId('observation-gate-details')).toBeTruthy()
  })

  test('no card when no mind map was submitted', async () => {
    cards(
      workflowSummary({
        gates: { ...NO_GATE_DETAILS, review, clarify, mindmap: { ...mindmap, maps: 0 } },
      }),
      'human',
      { ...SEARCH, gate: 'clarify' },
    )
    expect(await screen.findByRole('heading', { name: '反问' })).toBeTruthy()
    expect(screen.queryByTestId('observation-gate-mindmap')).toBeNull()
  })
})

// Locks the void-rounds note and the table by review node of review waiting (GateDetails.tsx
// ReviewWaitCard), and the values of review results (ReviewOutcomeCard.tsx). Carries over the
// review half of "human steps: reviews and questions" of the deleted old-page tests (RFC-630 WP9).
describe('RFC-630 capability cards: review waiting and review results', () => {
  test('void rounds are a note of their own; without any, no note', async () => {
    cards(workflowSummary(), 'human')
    const card = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(
      within(card).getByText('另有 1 轮被作废（上游刷新或连带退回），只计入等人时间。'),
    ).toBeTruthy()
    cleanup()
    cards(
      workflowSummary({ gates: { ...NO_GATE_DETAILS, review: { ...review, voidRounds: 0 } } }),
      'human',
    )
    const again = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(within(again).getByText('评审时长')).toBeTruthy()
    expect(within(again).queryByText(/轮被作废/)).toBeNull()
  })

  test('the table by review node names the node and the node it reviewed', async () => {
    cards(
      workflowSummary({
        capability: namedWorkflow,
        gates: {
          ...NO_GATE_DETAILS,
          review: {
            ...review,
            byStage: [
              ...review.byStage,
              {
                stageKey: 'review-2',
                relatedStageKey: null,
                roundsPerUnit: null,
                durationMs: stat(null),
                commentsPerRound: null,
                firstPassRate: null,
              },
            ],
          },
        },
      }),
      'human',
    )
    const card = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(tileOf(card, '评审时长')).toEqual({
      value: '37 分',
      details: ['中位数；P90 为 6 小时 0 分'],
    })
    expect(tileOf(card, '每个任务的评审轮次')).toEqual({ value: '1.5', details: ['共 6 轮'] })
    expect(tableText(within(card).getByRole('table', { name: '按评审节点' }))).toEqual({
      head: ['评审节点', '被评审的节点', '每个任务的轮次', '评审时长（中位 / P90）'],
      rows: [
        ['方案评审', '方案设计', '1.5', '37 分 / 6 小时 0 分'],
        ['review-2', '—', '—', '—'],
      ],
    })
  })

  test('quality: the decisions as a bar, comments per round as columns, and their numbers', async () => {
    cards(
      workflowSummary({
        gates: {
          ...NO_GATE_DETAILS,
          review: {
            ...review,
            commentsByRound: [...review.commentsByRound, { ordinal: 3, rounds: 0, comments: 0 }],
          },
        },
      }),
      'quality',
    )
    const card = (await screen.findByTestId('observation-review-outcome')) as HTMLElement
    expect(partNames(within(card).getByRole('group', { name: '决定分布' }))).toEqual([
      '通过: 3 次 · 50%',
      '迭代（带意见重做）: 2 次 · 33%',
      '退回: 1 次 · 17%',
    ])
    // Comments ÷ rounds of each ordinal: 12 over 4, then 2 over 2; an ordinal no review reached
    // is left out.
    expect(partNames(within(card).getByRole('group', { name: '意见数随轮次的变化' }))).toEqual([
      '第 1 轮: 3 · 4 轮评审',
      '第 2 轮: 1 · 2 轮评审',
    ])
    expect(tileOf(card, '每轮意见数')).toEqual({
      value: '2.5',
      details: ['人均 1.2 条（每轮 2 人提意见）'],
    })
    expect(tileOf(card, '人均意见数').value).toBe('1.2')
    expect(tileOf(card, '文档采纳率')).toEqual({
      value: '75%',
      details: ['多文档评审里，被接受的文档占 75%。'],
    })
    expect(tileOf(card, '返工耗时')).toEqual({
      value: '40 分',
      details: ['打回到下一版就绪的中位数'],
    })
  })

  test('quality: no decision and no comment yet are said in words', async () => {
    cards(
      workflowSummary({
        gates: {
          ...NO_GATE_DETAILS,
          review: {
            ...review,
            decisions: { approved: 0, iterated: 0, rejected: 0 },
            commentsByRound: [],
          },
        },
      }),
      'quality',
    )
    const card = (await screen.findByTestId('observation-review-outcome')) as HTMLElement
    expect(within(card).getByText('还没有作出决定的评审')).toBeTruthy()
    expect(within(card).getByText('没有评审意见')).toBeTruthy()
    expect(within(card).queryByRole('group')).toBeNull()
  })
})

// Locks a digital employee's plan review (GateDetails.tsx ReviewWaitCard with `employee`).
// Carries over "a plan review is tabled by work item, in the words of an assignment" of the
// deleted old-page tests (RFC-630 WP9).
describe('RFC-630 capability cards: the plan review of a digital employee', () => {
  test('called 方案审核 and tabled by work item, without a reviewed-node column', async () => {
    cards(
      capabilitySummary(
        employeeDetail({
          workItems: [
            workItem('implement', { label: { 'zh-CN': '分析与实现', 'en-US': 'Implement' } }),
          ],
        }),
        {
          gates: {
            ...NO_GATE_DETAILS,
            review: {
              ...review,
              byStage: [
                { ...review.byStage[0]!, stageKey: 'implement', relatedStageKey: 'implement' },
              ],
            },
          },
        },
      ),
      'human',
      { ...SEARCH, type: 'digital-employee', gate: 'review' },
    )
    const card = (await screen.findByTestId('observation-gate-details')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '方案审核' })).toBeTruthy()
    expect(
      within(card).getByText('启用了人工审核方案的交办；一轮 = 一版方案就绪到作出决定'),
    ).toBeTruthy()
    expect(tileOf(card, '每次交办的评审轮次')).toEqual({ value: '1.5', details: ['共 6 轮'] })
    expect(tableText(within(card).getByRole('table', { name: '按工作项' }))).toEqual({
      head: ['工作项', '每次交办的轮次', '评审时长（中位 / P90）'],
      rows: [['分析与实现', '1.5', '37 分 / 6 小时 0 分']],
    })
    expect(within(card).queryByText('被评审的节点')).toBeNull()
    expect(within(card).queryByRole('table', { name: '按评审节点' })).toBeNull()
  })
})

// Locks the external approvals of a digital employee (GateDetails.tsx ApprovalCard). Carries over
// the approvals of "human steps: feedback, approvals and blocks" of the deleted old-page tests
// (RFC-630 WP9).
describe('RFC-630 capability cards: external approvals of a digital employee', () => {
  test('how many per case and how long they waited', async () => {
    cards(
      capabilitySummary(
        employeeDetail({ approvals: { perUnit: 0.3, waitMs: stat(310 * MIN, 20 * HOUR) } }),
      ),
      'human',
      { ...SEARCH, type: 'digital-employee', gate: 'approval' },
    )
    const picker = await screen.findByRole('radiogroup', { name: '人工门的种类' })
    expect(
      within(picker)
        .getAllByRole('radio')
        .map((radio) => radio.textContent),
    ).toEqual(['外部审批'])
    const card = screen.getByTestId('observation-gate-details')
    expect(within(card).getByRole('heading', { name: '外部审批' })).toBeTruthy()
    expect(tileOf(card, '次数')).toEqual({ value: '0.3 次 / 交办', details: [] })
    expect(tileOf(card, '等待时长')).toEqual({
      value: '5 小时 10 分',
      details: ['中位数；P90 为 20 小时 0 分'],
    })
  })
})

// Locks what people sent one workgroup (TypeFactsCards.tsx WorkgroupHumanCard). Carries over the
// messages of "human steps: messages, deliveries and the completion confirmation" of the deleted
// old-page tests (RFC-630 WP9).
describe('RFC-630 capability cards: what people sent a workgroup', () => {
  test('messages, direct cards and configuration changes per task', async () => {
    cards(workgroupSummary(), 'human', { ...SEARCH, type: 'workgroup' })
    const card = (await screen.findByTestId('observation-workgroup-human')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '人发的消息与派单' })).toBeTruthy()
    expect(within(card).getByText('每个任务的均值')).toBeTruthy()
    expect(tileOf(card, '人发的消息数')).toEqual({
      value: '2',
      details: ['聊天与 @ 派单；不带 @ 的指令进黑板，Leader 下一轮读到'],
    })
    expect(tileOf(card, '人直接派单数')).toEqual({
      value: '1',
      details: ['@ 某个成员即直接派单'],
    })
    expect(tileOf(card, '中途改配置次数')).toEqual({
      value: '0.5',
      details: ['加减成员、改开关'],
    })
  })
})

// Locks the MR comments of one digital employee (TypeFactsCards.tsx MergeRequestCard). Carries
// over the feedback of "human steps: feedback, approvals and blocks" of the deleted old-page
// tests (RFC-630 WP9).
describe('RFC-630 capability cards: the MR comments of a digital employee', () => {
  test('comments per case; a type that gives none says 不适用', async () => {
    cards(employeeSummary(), 'human', { ...SEARCH, type: 'digital-employee' })
    const card = (await screen.findByTestId('observation-merge-request')) as HTMLElement
    expect(within(card).getByRole('heading', { name: 'MR 上人提的检视意见' })).toBeTruthy()
    expect(within(card).getByText('代码托管平台上人提的意见')).toBeTruthy()
    expect(tileOf(card, '每次交办的条数')).toEqual({
      value: '1.5 条 / 交办',
      details: ['只算人写的意见；处理它们的轮数见职责图'],
    })
    cleanup()
    cards(capabilitySummary(employeeDetail({ feedbackPerUnit: null })), 'human', {
      ...SEARCH,
      type: 'digital-employee',
    })
    const none = (await screen.findByTestId('observation-merge-request')) as HTMLElement
    expect(tileOf(none, '每次交办的条数')).toEqual({
      value: '不适用',
      details: ['这名员工所属的分类没有提供人工意见'],
    })
  })
})

function employeeSplit(aspect: ObservationAspect, detail: ProcessEmployeeSummary) {
  return renderRouted(() => (
    <ObservationSplit
      aspect={aspect}
      measures={measures()}
      grain="unit"
      runsAre="executions"
      type="digital-employee"
      detail={detail}
    />
  ))
}

// Locks the quality card of one digital employee (TypeFactsCards.tsx EmployeeQualityCard) and its
// own outcome and delivery-time splits (ObservationSplit.tsx employeeOutcomes / employeeCycle).
// Carries over "the overview: outcomes, the merge rate and where the delivery time goes" and "a
// type that declares no rework has no first-pass rate" of the deleted old-page tests (RFC-630
// WP9).
describe('RFC-630 capability cards: the quality and the splits of a digital employee', () => {
  test('quality: the merge rate with how the cases ended', async () => {
    cards(employeeSummary(), 'quality', { ...SEARCH, aspect: 'quality', type: 'digital-employee' })
    const card = (await screen.findByTestId('observation-type-facts')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '数字员工特有的数字' })).toBeTruthy()
    expect(tileOf(card, '合入率')).toEqual({
      value: '67%',
      details: ['已合入 ÷ 已结束的交办', '已合入 4 · 无需修改 1 · 其他结束 0 · 执行失败 1'],
    })
    expect(within(card).getByText(/没有返工也没有阻塞就合入/)).toBeTruthy()
  })

  test('quality: a type that declares no rework says so instead of what first pass means', async () => {
    cards(capabilitySummary(employeeDetail({ firstPassApplicable: false })), 'quality', {
      ...SEARCH,
      aspect: 'quality',
      type: 'digital-employee',
    })
    const card = (await screen.findByTestId('observation-type-facts')) as HTMLElement
    expect(within(card).getByText('这名员工所属的分类没有声明返工类工作项')).toBeTruthy()
    expect(within(card).queryByText(/没有返工也没有阻塞就合入/)).toBeNull()
  })

  test('the quality split is how its cases ended, not how runs ended', async () => {
    employeeSplit(
      'quality',
      employeeDetail({ outcomes: { merged: 4, noChange: 1, otherFinished: 0, failed: 1 } }),
    )
    const card = (await screen.findByTestId('observation-split-employee-outcomes')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '交办的结局' })).toBeTruthy()
    expect(within(card).getByText('已结束的 6 次交办')).toBeTruthy()
    // A part with nothing in it is not drawn.
    expect(partNames(within(card).getByRole('group', { name: '交办的结局' }))).toEqual([
      '已合入: 4 · 67%',
      '无需修改: 1 · 17%',
      '执行失败: 1 · 17%',
    ])
    expect(screen.queryByTestId('observation-split-ended')).toBeNull()
  })

  test('the time split cuts the delivery time at the boundary work item, then shows where the time went', async () => {
    employeeSplit(
      'time',
      employeeDetail({
        workItems: [workItem('open-mr', { label: { 'zh-CN': '提交 MR', 'en-US': 'Open MR' } })],
        cycle: {
          sampleUnits: 25,
          beforeBoundaryMs: 200 * MIN,
          afterBoundaryMs: 26 * HOUR,
          waitMs: 350 * MIN,
          boundaryKey: 'open-mr',
        },
      }),
    )
    const card = (await screen.findByTestId('observation-split-employee-cycle')) as HTMLElement
    expect(within(card).getByRole('heading', { name: '交付周期花在哪里' })).toBeTruthy()
    expect(
      within(card).getByText('已合入交办的中位数（25 个样本）；其中等人 5 小时 50 分'),
    ).toBeTruthy()
    expect(partNames(within(card).getByRole('group', { name: '交付周期花在哪里' }))).toEqual([
      '交办到“提交 MR”: 3 小时 20 分 · 11%',
      '“提交 MR”到合入: 1 天 2 小时 · 89%',
    ])
    expect(within(card).getByText('8 个成功的交办，总历时合计 8 小时 0 分')).toBeTruthy()
    expect(partNames(within(card).getByRole('group', { name: '时间花在哪里' }))).toEqual([
      '自动执行: 4 小时 0 分 · 80%',
      '排队与中断: 1 小时 0 分 · 20%',
    ])
    expect(screen.queryByTestId('observation-split-time')).toBeNull()
  })

  test.each([
    ['no merged case', null, '没有已合入的交办'],
    [
      'no boundary work item',
      {
        sampleUnits: 3,
        beforeBoundaryMs: null,
        afterBoundaryMs: null,
        waitMs: null,
        boundaryKey: null,
      },
      '这名员工所属的分类没有可用的分界工作项',
    ],
  ] as const)('the time split without a delivery split: %s', async (_what, cycle, text) => {
    employeeSplit('time', employeeDetail({ cycle }))
    const card = (await screen.findByTestId('observation-split-employee-cycle')) as HTMLElement
    expect(within(card).getByText(text)).toBeTruthy()
    expect(within(card).queryByRole('group', { name: '交付周期花在哪里' })).toBeNull()
    expect(within(card).getByRole('group', { name: '时间花在哪里' })).toBeTruthy()
  })
})

// Locks the rounds card of one workgroup (RoundsCard.tsx) and the empty mode line
// (CapabilityCards.tsx ScopeFacts). Carries over "rounds: cards per round as a chart and a
// table", "a mode without leader rounds says what stands in for them" and "a range in which the
// group ran nothing shows no rounds and names no mode" of the deleted old-page tests (RFC-630
// WP9).
describe('RFC-630 capability cards: the rounds of a workgroup', () => {
  test('no task in the range: no rounds, no mode explained and no mode named', async () => {
    const value = capabilitySummary(workgroupDetail({ mode: null, rounds: [], budget: null }))
    cards(value, 'time')
    const rounds = (await screen.findByTestId('observation-rounds')) as HTMLElement
    expect(within(rounds).getByText('这个时间范围内没有 Leader 轮次')).toBeTruthy()
    expect(screen.queryByText(/自由协作模式/)).toBeNull()
    expect(screen.queryByText(/动态工作流模式/)).toBeNull()
    expect(screen.queryByText(/模式：/)).toBeNull()
    cleanup()
    const view = renderRouted(() => (
      <div data-testid="facts">
        <ScopeFacts summary={value} />
      </div>
    ))
    expect((await view.findByTestId('facts')).textContent).toBe('')
  })

  test('leader dispatch: cards per round as columns, and the table by round', async () => {
    cards(workgroupSummary(), 'time')
    const rounds = (await screen.findByTestId('observation-rounds')) as HTMLElement
    expect(within(rounds).getByText('第 k 轮的平均派单张数，只统计跑到这一轮的任务')).toBeTruthy()
    expect(partNames(within(rounds).getByRole('group', { name: '每轮派单数' }))).toEqual([
      '第 1 轮: 3 · 5 个任务跑到这一轮',
      '第 2 轮: 1 · 2 个任务跑到这一轮',
    ])
    expect(tableText(within(rounds).getByRole('table', { name: '按轮次' }))).toEqual({
      head: ['轮次', '跑到这一轮的任务', '该轮派单数', '耗时', 'Token', 'Leader 的占比'],
      rows: [
        ['第 1 轮', '5', '3', '10 分', '4K', '20%'],
        ['第 2 轮', '2', '1', '4 分', '1K', '50%'],
      ],
    })
  })

  test('free collaboration: the member runs used and their limit', async () => {
    cards(
      capabilitySummary(
        workgroupDetail({ mode: 'free_collab', budget: { usedMean: 6, limitMean: 10 } }),
      ),
      'time',
    )
    const rounds = (await screen.findByTestId('observation-rounds')) as HTMLElement
    expect(tileOf(rounds, '已用')).toEqual({
      value: '6',
      details: ['每个任务的成员执行次数的均值'],
    })
    expect(tileOf(rounds, '上限')).toEqual({
      value: '10',
      details: ['任务配置的执行次数上限的均值'],
    })
    expect(within(rounds).queryByRole('group', { name: '每轮派单数' })).toBeNull()
  })

  test('a dynamic workflow says what stands in for rounds', async () => {
    cards(capabilitySummary(workgroupDetail({ mode: 'dynamic_workflow' })), 'time')
    const rounds = (await screen.findByTestId('observation-rounds')) as HTMLElement
    expect(
      within(rounds).getByText(
        '动态工作流模式在人确认方案之后按生成的节点执行，没有轮次；各节点的消耗在按成员看里按执行它的成员汇总。',
      ),
    ).toBeTruthy()
    expect(within(rounds).queryByText('成员执行预算')).toBeNull()
    expect(within(rounds).queryByRole('table')).toBeNull()
  })
})

const INSIGHT_PATH = '/api/observability/process/subjects/workflow/cap-1/insight'
const insightGets = () =>
  calls.filter((call) => call.method === 'GET' && call.path === INSIGHT_PATH).length

const themesResult: ProcessInsightResult = {
  id: 'an-1',
  trigger: 'manual',
  windowFrom: Date.UTC(2026, 9, 28, 12),
  windowTo: Date.UTC(2026, 10, 27, 12),
  finishedAt: Date.UTC(2026, 10, 27, 8, 40),
  groups: [
    {
      source: 'review',
      items: 132,
      truncated: true,
      otherItems: 77,
      themes: [
        {
          name: '异常与边界情况没有覆盖',
          items: 31,
          share: 0.23,
          stages: ['review-1', 'system:commit-push'],
          quotes: [{ text: '回调重复到达时怎么处理没有写。', unitId: 't-1' }],
          advice: '在方案设计的提示词里加一节失败场景模板。',
        },
      ],
    },
    { source: 'clarify', items: 4, truncated: false, otherItems: 4, themes: [] },
  ],
  stageLabels: { 'review-1': '方案评审' },
}

/** A time and a day as the card writes them, with the whitespace the text queries see. */
const shownTime = (at: number) =>
  new Date(at)
    .toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    .replace(/\s+/g, ' ')
const shownDay = (at: number) =>
  new Date(at)
    .toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
    .replace(/\s+/g, ' ')

/** The human cards of one workflow, with a control that picks another time range. */
function ThemesInRange(props: { value: ObservationSummary }) {
  const [range, setRange] = useState({ from: 1, to: 2 })
  return (
    <>
      <button type="button" onClick={() => setRange({ from: 3, to: 4 })}>
        换一个时间范围
      </button>
      <CapabilityCards
        summary={props.value}
        aspect="human"
        search={SEARCH}
        onSearch={() => undefined}
        window={range}
      />
    </>
  )
}

// Locks the text-theme analysis (ThemesCard.tsx, observationInsight.ts): polled only while one is
// in flight, the groups of its result, and what the card says around them. Carries over "every
// hint is listed, then the analysis: asked for by hand, watched until it finishes" and "nothing to
// read is said plainly; a failed attempt keeps the last good result; new text is flagged" of the
// deleted old-page tests (RFC-630 WP9).
describe('RFC-630 capability cards: the text-theme analysis, from asking to its result', () => {
  test('queued, running, then the result; the page stops asking once it is done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    cards(workflowSummary(), 'human')
    const card = (await screen.findByTestId('observation-themes')) as HTMLElement
    expect(
      await within(card).findByText(
        '由模型归纳原文里反复出现的主题，会消耗 Token（计入“系统工作”）。 触发方式：手动；可以在设置里改成每周定时。',
      ),
    ).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: '分析' }))
    const queued = await within(card).findByRole('button', { name: '排队中…' })
    expect((queued as HTMLButtonElement).disabled).toBe(true)

    insight = insightView({ active: { id: 'an-1', status: 'running', requestedAt: 1 } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OBSERVATION_INSIGHT_POLL_MS)
    })
    const running = await within(card).findByRole('button', { name: '分析中…' })
    expect((running as HTMLButtonElement).disabled).toBe(true)

    insight = insightView({ result: themesResult })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OBSERVATION_INSIGHT_POLL_MS)
    })
    const rerun = await within(card).findByRole('button', { name: '重新分析' })
    expect((rerun as HTMLButtonElement).disabled).toBe(false)
    expect(
      within(card).getByText(
        `范围：全部任务，结果对管理者和管理员可见 · 生成于 ${shownTime(themesResult.finishedAt)}（手动） · 分析的是 ${shownDay(themesResult.windowFrom)} 至 ${shownDay(themesResult.windowTo)} 的文本`,
      ),
    ).toBeTruthy()

    const reviews = card.querySelector('[data-source="review"]') as HTMLElement
    expect(within(reviews).getByRole('heading', { name: '评审意见里反复出现的主题' })).toBeTruthy()
    expect(
      within(reviews).getByText('132 条评审意见 文本太多，只分析了最近的一部分。'),
    ).toBeTruthy()
    expect(within(reviews).getByText('异常与边界情况没有覆盖')).toBeTruthy()
    // A stage named by the analysis, and a platform stage that comes with its key only.
    expect(within(reviews).getByText('31 条评审意见 · 涉及：方案评审、提交推送')).toBeTruthy()
    expect(within(reviews).getByText('23%')).toBeTruthy()
    const quote = within(reviews).getByText('回调重复到达时怎么处理没有写。')
    expect(quote.tagName).toBe('BLOCKQUOTE')
    expect(within(quote).getByRole('link', { name: '来自任务' }).getAttribute('href')).toBe(
      '/tasks/t-1',
    )
    expect(within(reviews).getByText('在方案设计的提示词里加一节失败场景模板。').textContent).toBe(
      '模型建议：在方案设计的提示词里加一节失败场景模板。',
    )
    expect(within(reviews).getByText('另有 77 条没有归入主题。')).toBeTruthy()

    const questions = card.querySelector('[data-source="clarify"]') as HTMLElement
    expect(within(questions).getByRole('heading', { name: '反问里反复出现的问题' })).toBeTruthy()
    expect(within(questions).getByText('4 个反问问题')).toBeTruthy()
    expect(within(questions).getByText('模型没有归纳出反复出现的主题。')).toBeTruthy()
    // Items no theme claimed are counted only next to themes.
    expect(within(questions).queryByText(/另有/)).toBeNull()

    // Nothing is in flight any more: the page stops asking.
    const polls = insightGets()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OBSERVATION_INSIGHT_POLL_MS * 3)
    })
    expect(insightGets()).toBe(polls)
  })

  test('a failure keeps the last result; new text, the viewer’s own scope and a weekly schedule are said', async () => {
    insight = insightView({
      scope: 'own',
      schedule: 'weekly',
      result: { ...themesResult, trigger: 'scheduled' },
      stale: true,
      failure: { code: 'invalid-output', message: 'raw', at: 2 },
    })
    cards(workflowSummary(), 'human')
    const card = (await screen.findByTestId('observation-themes')) as HTMLElement
    expect(await within(card).findByText('最近一次分析失败')).toBeTruthy()
    expect(
      within(card).getByText('模型两次都没有按要求的格式回答。 上一次成功的结果继续显示在下面。'),
    ).toBeTruthy()
    expect(within(card).getByText('上次分析之后又有新的文本，可以重新分析。')).toBeTruthy()
    expect(
      within(card).getByText(
        '由模型归纳原文里反复出现的主题，会消耗 Token（计入“系统工作”）。 触发方式：每周定时，也可以手动分析；在设置里修改。',
      ),
    ).toBeTruthy()
    expect(
      within(card).getByText(
        `范围：你可见的任务，结果只对你可见 · 生成于 ${shownTime(themesResult.finishedAt)}（定时） · 分析的是 ${shownDay(themesResult.windowFrom)} 至 ${shownDay(themesResult.windowTo)} 的文本`,
      ),
    ).toBeTruthy()
    expect(card.querySelector('[data-source="review"]')).not.toBeNull()
    expect(within(card).getByRole('button', { name: '重新分析' })).toBeTruthy()
  })

  test('nothing to analyse is said, and only for the range it was asked for', async () => {
    accepted = 'empty'
    renderRouted(() => <ThemesInRange value={workflowSummary()} />)
    const card = (await screen.findByTestId('observation-themes')) as HTMLElement
    fireEvent.click(await within(card).findByRole('button', { name: '分析' }))
    expect(await within(card).findByText('这个时间范围内没有可分析的文本。')).toBeTruthy()
    expect(
      calls.filter((call) => call.method === 'POST' && call.path === INSIGHT_PATH),
    ).toHaveLength(1)
    // Nothing was queued: the card still offers to analyse.
    expect(await within(card).findByRole('button', { name: '分析' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '换一个时间范围' }))
    await waitFor(() =>
      expect(within(card).queryByText('这个时间范围内没有可分析的文本。')).toBeNull(),
    )
    expect(await within(card).findByRole('button', { name: '分析' })).toBeTruthy()
    expect(within(card).getByText('还没有分析过')).toBeTruthy()
  })
})
