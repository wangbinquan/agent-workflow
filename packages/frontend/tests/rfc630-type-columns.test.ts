// RFC-630 proposal §5.3 "类型特有的内容" (design/RFC-630-observability-scope-aspect-navigation) —
// the columns only one capability type has (components/observability/typeColumns.ts).
//
// Locks, for each aspect and type, the extra columns of the "by stage" table (workflow: loop
// rounds mean and max, shards, a wrapper's own span, loop cap rate, shard failure rate, clarify
// trigger rate, and "它调起的任务" on a call node; workgroup members: cards taken, card failure
// rate, protocol retry rate, questions, a human's delivery time; digital-employee work items:
// rounds per case, time per round, attempts per round, and "它调起的任务" on a work item that used
// a workflow as a tool; one unit: its comments and questions) and of the "by capability" table
// (workgroup type: mode, rounds, cards per task, coordination share; digital-employee type: merge
// rate, blocked rate); that values are matched to rows by stage key; that a row without a value
// is a dash; and that "它调起的任务" is never part of the table's totals row, which its header says.
// Carried over from the deleted old-page tests (RFC-630 WP9): loop rounds are said once when the
// mean is the most any task took.
//
// No type column repeats a generic column of the stage table: the share of outputs rejected
// (workflow, quality: the generic "产出被打回的比例"), a member's execution time (workgroup,
// time: the generic duration columns) and a work item's failure rate (digital employee,
// stability: the generic failure-rate column) are not type columns.
import { createElement } from 'react'
import { cleanup, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ObservationAspect, ObservationBreakdownRow } from '@agent-workflow/shared'
import { BreakdownTable } from '../src/components/observability/BreakdownTable'
import {
  capabilityTypeColumns,
  stageTypeColumns,
} from '../src/components/observability/typeColumns'
import i18n from '../src/i18n'
import {
  MIN,
  breakdown,
  employeeDetail,
  measures,
  member,
  stageRow,
  stat,
  workItem,
  workflowDetail,
  workflowStage,
  renderRouted,
  workgroupDetail,
} from './rfc630-typed.fixtures'

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})
afterEach(cleanup)

const t = i18n.getFixedT('zh-CN')

const columnsOf = (input: Omit<Parameters<typeof stageTypeColumns>[0], 't' | 'language'>) =>
  stageTypeColumns({ ...input, t, language: 'zh-CN' })

const labels = (columns: ReturnType<typeof stageTypeColumns>) =>
  columns.map((column) => column.label)

const cell = (
  columns: ReturnType<typeof stageTypeColumns>,
  key: string,
  row: ObservationBreakdownRow,
) => {
  const column = columns.find((candidate) => candidate.key === key)
  if (column === undefined) throw new Error(`no column ${key}`)
  return column.cell(row)
}

const workflow = workflowDetail({
  stages: [
    workflowStage('loop', {
      kind: 'wrapper-loop',
      durationMs: stat(10 * MIN, 20 * MIN),
      loop: {
        roundsMean: 2.5,
        roundsMax: 5,
        maxIterations: 5,
        capRate: 0.25,
        capIncludesFullRuns: true,
      },
    }),
    workflowStage('fan', {
      kind: 'wrapper-fanout',
      durationMs: stat(4 * MIN, 4 * MIN, 1),
      fanout: { shardsMean: 4, shardFailureRate: 0.1 },
    }),
    workflowStage('coder', { clarifyRate: 0.3, rejectRate: 0.4 }),
    workflowStage('call', { kind: 'call-workflow' }),
  ],
})

describe('RFC-630 type columns: the stage table of one workflow', () => {
  test('time: loop rounds (mean and max), shards, and a wrapper’s own span', () => {
    const columns = columnsOf({
      aspect: 'time',
      type: 'workflow',
      detail: workflow,
      unitStages: null,
    })
    expect(labels(columns)).toEqual(['循环轮数', '分片数', '包装器的历时'])
    expect(cell(columns, 'loopRounds', stageRow('loop'))).toBe('2.5（最多 5）')
    expect(cell(columns, 'shards', stageRow('fan'))).toBe('4')
    expect(cell(columns, 'wrapperSpan', stageRow('loop'))).toBe('10 分 / 20 分')
    // One sample: the median alone.
    expect(cell(columns, 'wrapperSpan', stageRow('fan'))).toBe('4 分')
    // Not a wrapper, no loop, or no such stage: a dash, never a zero.
    expect(cell(columns, 'wrapperSpan', stageRow('coder'))).toBe('—')
    expect(cell(columns, 'loopRounds', stageRow('coder'))).toBe('—')
    expect(cell(columns, 'shards', stageRow('unknown'))).toBe('—')
  })

  test('stability: loop cap rate (saying when full runs count) and shard failure rate', () => {
    const columns = columnsOf({
      aspect: 'stability',
      type: 'workflow',
      detail: workflow,
      unitStages: null,
    })
    expect(labels(columns)).toEqual(['循环触顶率', '分片失败率'])
    expect(cell(columns, 'loopCapRate', stageRow('loop'))).toBe('触顶或跑满上限 25%')
    expect(cell(columns, 'shardFailureRate', stageRow('fan'))).toBe('10%')
  })

  test('human: clarify trigger rate; quality: nothing beyond the generic columns', () => {
    const human = columnsOf({
      aspect: 'human',
      type: 'workflow',
      detail: workflow,
      unitStages: null,
    })
    expect(labels(human)).toEqual(['反问触发率'])
    expect(cell(human, 'clarifyRate', stageRow('coder'))).toBe('30%')
    // The share of outputs rejected is the generic "产出被打回的比例" column of the stage table.
    expect(
      columnsOf({ aspect: 'quality', type: 'workflow', detail: workflow, unitStages: null }),
    ).toEqual([])
  })

  test('cost: "它调起的任务" on a call node only, from the row itself', () => {
    const columns = columnsOf({
      aspect: 'cost',
      type: 'workflow',
      detail: workflow,
      unitStages: null,
    })
    expect(labels(columns)).toEqual(['它调起的任务'])
    expect(
      cell(
        columns,
        'invoked',
        stageRow('call', {
          invoked: { tasks: 2, tokens: 9000, costNano: 2_400_000_000, unpriced: false },
        }),
      ),
    ).toBe('¥2.40（2 个任务）')
    // Implementation gate, round 2: what the started tasks spent may rest on calls without a
    // price — then it is a lower bound, and "unpriced" when nothing of it has a price.
    expect(
      cell(
        columns,
        'invoked',
        stageRow('call', {
          invoked: { tasks: 2, tokens: 9000, costNano: 2_400_000_000, unpriced: true },
        }),
      ),
    ).toBe('¥2.40 起（2 个任务）')
    expect(
      cell(
        columns,
        'invoked',
        stageRow('call', { invoked: { tasks: 1, tokens: 500, costNano: 0, unpriced: true } }),
      ),
    ).toBe('未定价（1 个任务）')
    expect(cell(columns, 'invoked', stageRow('coder'))).toBe('—')
    // A workflow without a call node has no such column.
    expect(
      columnsOf({
        aspect: 'cost',
        type: 'workflow',
        detail: workflowDetail({ stages: [workflowStage('coder')] }),
        unitStages: null,
      }),
    ).toEqual([])
  })

  test('the overview and the records have no type-specific stage columns', () => {
    for (const aspect of ['overview', 'records'] as const)
      expect(columnsOf({ aspect, type: 'workflow', detail: workflow, unitStages: null })).toEqual(
        [],
      )
  })
})

describe('RFC-630 type columns: the members of one workgroup', () => {
  const detail = workgroupDetail({
    members: [
      member('m1', { assignmentsPerUnit: 2.5, durationMs: stat(5 * MIN, 9 * MIN) }),
      member('h1', { role: 'member-human', deliveryMs: stat(2 * 60 * MIN, 3 * 60 * MIN) }),
    ],
  })
  const of = (aspect: ObservationAspect) =>
    columnsOf({ aspect, type: 'workgroup', detail, unitStages: null })

  test('time: cards taken per task; the execution time is the generic duration columns', () => {
    expect(labels(of('time'))).toEqual(['每个任务的接单数'])
    expect(cell(of('time'), 'cardsTaken', stageRow('m1'))).toBe('2.5')
  })

  test('stability: card failure rate and protocol retry rate', () => {
    expect(labels(of('stability'))).toEqual(['派单失败率', '协议重试率'])
    expect(cell(of('stability'), 'cardFailureRate', stageRow('m1'))).toBe('10%')
    expect(cell(of('stability'), 'protocolRetryRate', stageRow('m1'))).toBe('5%')
  })

  test('human: questions asked, and a human member’s delivery time only', () => {
    expect(labels(of('human'))).toEqual(['反问次数', '交付时长'])
    expect(cell(of('human'), 'memberClarify', stageRow('m1'))).toBe('0.5')
    expect(cell(of('human'), 'deliveryTime', stageRow('h1'))).toBe('2 小时 0 分 / 3 小时 0 分')
    expect(cell(of('human'), 'deliveryTime', stageRow('m1'))).toBe('—')
  })

  test('cost and quality: none', () => {
    expect(of('cost')).toEqual([])
    expect(of('quality')).toEqual([])
  })
})

describe('RFC-630 type columns: the work items of one digital employee', () => {
  const detail = employeeDetail({
    workItems: [
      workItem('implement', { kind: 'work-item-tool' }),
      workItem('notify', { kind: 'work-item-system', roundsPerUnit: null }),
    ],
  })
  const of = (aspect: ObservationAspect) =>
    columnsOf({ aspect, type: 'digital-employee', detail, unitStages: null })

  test('time: rounds per case and time per round', () => {
    expect(labels(of('time'))).toEqual(['每次交办的轮数', '每轮时长'])
    expect(cell(of('time'), 'workItemRounds', stageRow('implement'))).toBe('1.5')
    expect(cell(of('time'), 'workItemRounds', stageRow('notify'))).toBe('—')
    expect(cell(of('time'), 'roundTime', stageRow('implement'))).toBe('20 分 / 40 分')
  })

  test('stability: attempts per round; the failure rate is the generic column', () => {
    expect(labels(of('stability'))).toEqual(['每轮尝试次数'])
    expect(cell(of('stability'), 'attemptsPerRound', stageRow('implement'))).toBe('1.2')
  })

  test('cost: "它调起的任务" on the work item that used a workflow as a tool', () => {
    const columns = of('cost')
    expect(labels(columns)).toEqual(['它调起的任务'])
    expect(
      cell(
        columns,
        'invoked',
        stageRow('implement', {
          invoked: { tasks: 1, tokens: 500, costNano: 1_000_000_000, unpriced: false },
        }),
      ),
    ).toBe('¥1.00（1 个任务）')
    expect(cell(columns, 'invoked', stageRow('notify'))).toBe('—')
  })
})

describe('RFC-630 type columns: one task or case', () => {
  const unitStages = [
    {
      key: 'review',
      label: '方案评审',
      kind: 'review' as const,
      parentKey: null,
      removed: false,
      runs: 2,
      failedRuns: 0,
      autoRetries: 0,
      durationMs: 0,
      tokens: 0,
      gateRounds: 2,
      gateWaitMs: 60 * MIN,
      comments: 5,
      questions: 0,
    },
    {
      key: 'call',
      label: '调用子流程',
      kind: 'call-workflow' as const,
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
      questions: 3,
    },
  ]
  const of = (aspect: ObservationAspect, type: 'workflow' | 'agent' = 'workflow') =>
    columnsOf({ aspect, type, detail: null, unitStages })

  test('the unit’s own stage rows: comments in quality, comments and questions in human', () => {
    expect(labels(of('quality'))).toEqual(['评审意见数'])
    expect(labels(of('human'))).toEqual(['评审意见数', '反问问题数'])
    expect(cell(of('human'), 'comments', stageRow('review'))).toBe('5')
    expect(cell(of('human'), 'questions', stageRow('call'))).toBe('3')
    expect(cell(of('human'), 'questions', stageRow('review'))).toBe('—')
    expect(labels(of('cost'))).toEqual(['它调起的任务'])
  })

  test('an agent task has one stage and nothing only its type has', () => {
    for (const aspect of ['overview', 'cost', 'time', 'quality', 'human', 'stability'] as const)
      expect(of(aspect, 'agent')).toEqual([])
  })
})

describe('RFC-630 type columns: the capability table of a type', () => {
  const row = (extra: ObservationBreakdownRow['extra']) =>
    ({ ...stageRow('cap-1'), extra }) as ObservationBreakdownRow
  const of = (aspect: ObservationAspect, type: 'workgroup' | 'digital-employee' | 'workflow') =>
    capabilityTypeColumns({ aspect, type, t })

  test('workgroup type: mode in overview, rounds and cards in time, coordination in cost', () => {
    expect(labels(of('overview', 'workgroup'))).toEqual(['模式'])
    expect(of('overview', 'workgroup')[0]!.cell(row({ mode: 'free_collab' }))).toBe('自由协作')
    expect(of('overview', 'workgroup')[0]!.cell(row({ mode: null }))).toBe('—')
    expect(labels(of('time', 'workgroup'))).toEqual(['轮数', '每个任务的派单数'])
    expect(of('time', 'workgroup')[1]!.cell(row({ assignmentsPerUnit: 3.25 }))).toBe('3.3')
    expect(labels(of('cost', 'workgroup'))).toEqual(['协调开销'])
    expect(of('cost', 'workgroup')[0]!.cell(row({ coordinationShare: 0.18 }))).toBe('18%')
    expect(of('quality', 'workgroup')).toEqual([])
  })

  test('digital-employee type: merge rate in quality, blocked rate in human', () => {
    expect(labels(of('quality', 'digital-employee'))).toEqual(['合入率'])
    expect(of('quality', 'digital-employee')[0]!.cell(row({ mergeRate: 0.6 }))).toBe('60%')
    expect(labels(of('human', 'digital-employee'))).toEqual(['阻塞率'])
    expect(of('human', 'digital-employee')[0]!.cell(row({}))).toBe('—')
    expect(of('cost', 'digital-employee')).toEqual([])
  })

  test('no other type has capability columns', () => {
    for (const aspect of ['overview', 'cost', 'time', 'quality', 'human'] as const)
      expect(of(aspect, 'workflow')).toEqual([])
  })
})

describe('RFC-630 type columns: "它调起的任务" is not part of the totals', () => {
  test('the call node row shows it; the totals row of the cost table does not', async () => {
    const rows = [
      stageRow('coder', {}, { costNano: 1_000_000_000 }),
      stageRow(
        'call',
        {
          label: '调用子流程',
          stage: { kind: 'call-workflow', parentKey: null, order: 1, removed: false },
          invoked: { tasks: 2, tokens: 9000, costNano: 2_400_000_000, unpriced: false },
        },
        { costNano: 0 },
      ),
    ]
    const totals = measures({ costNano: 1_000_000_000 })
    // The table links its rows: it is rendered inside the router, as on the page.
    renderRouted(() =>
      createElement(BreakdownTable, {
        breakdown: breakdown('stage', rows),
        aspect: 'cost',
        context: { grain: 'unit', runsAre: 'executions', totals, identities: [], type: 'workflow' },
        extraColumns: columnsOf({
          aspect: 'cost',
          type: 'workflow',
          detail: workflow,
          unitStages: null,
        }),
      }),
    )
    const invokedText = '¥2.40（2 个任务）'
    const callRow = (await screen.findByText('调用子流程')).closest('tr')!
    expect(within(callRow).getByText(invokedText)).toBeTruthy()
    const totalsRow = screen
      .getAllByRole('row')
      .find((candidate) => within(candidate).queryByText('合计') !== null)
    expect(totalsRow).toBeDefined()
    expect(totalsRow!.textContent).not.toContain('¥2.40')
    expect(screen.getAllByText(invokedText)).toHaveLength(1)
    // The column's header says so (`BreakdownExtraColumn.hint`).
    const header = screen.getByRole('columnheader', { name: '它调起的任务' })
    expect(header.getAttribute('title')).toBe(t('observation.breakdown.col.invokedHint'))
    expect(header.getAttribute('title')).toContain('不计入')
  })

  test('a column without a hint has no header description', () => {
    const columns = columnsOf({
      aspect: 'time',
      type: 'workflow',
      detail: workflow,
      unitStages: null,
    })
    expect(columns.every((column) => column.hint === undefined)).toBe(true)
    const invoked = columnsOf({
      aspect: 'cost',
      type: 'workflow',
      detail: workflow,
      unitStages: null,
    })
    expect(invoked.map((column) => column.hint)).toEqual([
      t('observation.breakdown.col.invokedHint'),
    ])
  })
})

// Locks that a mean equal to the maximum is not said twice. Carries over a scenario of the
// deleted old-page tests (rfc616-process-metrics-page "gate findings", RFC-630 WP9).
describe('RFC-630 type columns: loop rounds said once (carried over)', () => {
  test('when every task went round as often, or the maximum is unknown, the mean stands alone', () => {
    const loop = (roundsMean: number, roundsMax: number | null) => ({
      roundsMean,
      roundsMax,
      maxIterations: 5,
      capRate: 0,
      capIncludesFullRuns: false,
    })
    const columns = columnsOf({
      aspect: 'time',
      type: 'workflow',
      detail: workflowDetail({
        stages: [
          workflowStage('even', { kind: 'wrapper-loop', loop: loop(2, 2) }),
          workflowStage('unknown', { kind: 'wrapper-loop', loop: loop(1.5, null) }),
          workflowStage('uneven', { kind: 'wrapper-loop', loop: loop(2, 4) }),
        ],
      }),
      unitStages: null,
    })
    expect(cell(columns, 'loopRounds', stageRow('even'))).toBe('2')
    expect(cell(columns, 'loopRounds', stageRow('unknown'))).toBe('1.5')
    // A maximum above the mean is still said.
    expect(cell(columns, 'loopRounds', stageRow('uneven'))).toBe('2（最多 4）')
  })
})
