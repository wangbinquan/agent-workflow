// RFC-630 §5.5 (design/RFC-630-observability-scope-aspect-navigation) — "break down
// by" (`domain/process/breakdown.ts`).
//
// Locks the additivity the page promises (proposal AC-6): in every dimension the
// rows add up to the scope's tokens and cost — platform calls included
// under "everything" — a capability is the sum of its units and a type the sum of
// its capabilities, its quantiles taken over all their units; the model rows split
// tokens and cost exactly while their call counts overlap (`countsAdditive: false`);
// an active "only" filter makes the rows
// of other dimensions unclickable (`drill: false`) while type and capability rows
// still change the position; RFC-633: every row is kept, the most costly first — no
// row limit and no merged `rest` row any more (design §8.4); stages keep the
// catalogue's order, are never cut, and carry what the tasks a call node started
// spent, outside every total.
import { describe, expect, test } from 'bun:test'
import {
  observationModelKey,
  observationTokenTotal,
  type ObservationDimension,
  type ObservationMeasures,
  type ProcessCause,
} from '@agent-workflow/shared'
import {
  breakdownOf,
  type BreakdownContext,
} from '@/modules/run-observability/domain/process/breakdown'
import {
  UNIT_MEASURES,
  addPlatformSamples,
  measuresOf,
  samplesOf,
  type PlatformCallTotals,
  type PlatformCalls,
} from '@/modules/run-observability/domain/process/measures'
import type {
  ProcessUnit,
  ProcessUnitFacts,
} from '@/modules/run-observability/domain/process/model'
import type { ProcessUnitNumbers } from '@/modules/run-observability/domain/process/unitSummary'
import {
  HOUR,
  MIN,
  NOW,
  RUNTIME,
  callOf,
  execOf,
  factsOf,
  invokedOf,
  modelOf,
  numbersOf,
  stageOf,
  tokens,
  unitOf,
} from './helpers/rfc630ProcessBuilders'

interface Spend {
  readonly stageKey?: string
  readonly agent: string
  readonly cause?: ProcessCause
  readonly systemKind?: string
  readonly tokens: number
  readonly cost: number
  /** [model, tokens, cost]; by default one model `m1` with all of it. */
  readonly models?: readonly (readonly [string, number, number])[]
}

function unitWith(
  over: Partial<ProcessUnit> & { id: string },
  spends: readonly Spend[],
): ProcessUnitFacts {
  const place = (spend: Spend) => ({
    stageKey: spend.stageKey ?? 'design',
    cause: spend.cause ?? 'first',
    ...(spend.systemKind === undefined ? {} : { systemKind: spend.systemKind }),
    agentKey: spend.agent,
  })
  return factsOf({
    unit: unitOf({ taskId: over.id, ...over }),
    usage: spends.map((spend) =>
      callOf({
        ...place(spend),
        agentName: spend.agent.toUpperCase(),
        tokenClasses: tokens(spend.tokens),
        costNano: spend.cost,
      }),
    ),
    models: spends.flatMap((spend) =>
      (spend.models ?? [['m1', spend.tokens, spend.cost] as const]).map(([model, count, cost]) =>
        modelOf({ ...place(spend), model, tokenClasses: tokens(count), costNano: cost }),
      ),
    ),
    executions: spends.map((spend) =>
      execOf({
        stageKey: spend.stageKey ?? 'design',
        cause: spend.cause ?? 'first',
        // A system execution carries its kind, as `classifyExecutions` keeps it; without it the
        // execution would be system work of an unnamed kind, a row of its own.
        ...(spend.systemKind === undefined ? {} : { systemKind: spend.systemKind }),
      }),
    ),
  })
}

const scope = () =>
  numbersOf([
    unitWith({ id: 'w1', subjectId: 'wf-1', subjectName: 'Flow one' }, [
      {
        agent: 'A',
        tokens: 100,
        cost: 10,
        models: [
          ['m1', 60, 6],
          ['m2', 40, 4],
        ],
      },
      {
        stageKey: 'system:other',
        agent: 'S',
        cause: 'system',
        systemKind: 'memory-distill',
        tokens: 10,
        cost: 1,
      },
    ]),
    unitWith(
      {
        id: 'w2',
        subjectId: 'wf-1',
        subjectName: 'Flow one',
        status: 'failed',
        outcome: 'failed',
        origin: 'api',
        ownerUserId: 'bob',
      },
      [{ agent: 'B', tokens: 50, cost: 5 }],
    ),
    unitWith({ id: 'w3', subjectId: 'wf-2', subjectName: 'Flow two' }, [
      { stageKey: 'code', agent: 'A', tokens: 30, cost: 3 },
    ]),
    unitWith({ id: 'g1', type: 'workgroup', subjectId: 'wg-1', subjectName: 'Squad' }, [
      { stageKey: 'leader', agent: 'A', cause: 'review-rework', tokens: 20, cost: 2 },
    ]),
    unitWith({ id: 'a1', type: 'agent', subjectId: 'ag-1', subjectName: 'Helper' }, [
      { stageKey: 'agent', agent: 'C', cause: 'auto-retry', tokens: 15, cost: 1 },
    ]),
    unitWith(
      { id: 'e1', taskId: null, type: 'digital-employee', subjectId: 'emp-1', subjectName: 'Java' },
      [{ stageKey: 'implement', agent: 'D', tokens: 25, cost: 2 }],
    ),
  ])

const platformRow = (key: string, over: Partial<PlatformCallTotals> = {}): PlatformCallTotals => ({
  key,
  label: null,
  calls: 1,
  endedCalls: 1,
  failedCalls: 0,
  incompleteCalls: 0,
  unpricedCalls: 0,
  durationMs: 0,
  tokens: tokens(5),
  costNano: 1,
  ...over,
})

const M9 = observationModelKey('builtin:claude', 'm9')
const PLATFORM: PlatformCalls = {
  byKind: [platformRow('runtime-probe', { systemKind: 'runtime-probe' })],
  byAgent: [platformRow('agent-p', { label: 'probe' })],
  byModel: [
    platformRow(M9, {
      model: { runtimeKey: 'builtin:claude', runtimeName: null, protocol: 'claude', model: 'm9' },
    }),
  ],
}

const context = (over: Partial<BreakdownContext> = {}): BreakdownContext => ({
  units: scope(),
  part: null,
  filtered: false,
  stages: [],
  now: NOW,
  platform: PLATFORM,
  ...over,
})

/** The scope's totals: the units, and (under "everything") the platform calls. */
function totals(): ObservationMeasures {
  const samples = samplesOf(scope(), UNIT_MEASURES)
  addPlatformSamples(samples, PLATFORM.byKind, UNIT_MEASURES)
  return measuresOf(samples, UNIT_MEASURES)
}

/** The measures of whole runs of some units. */
const measuresOfUnits = (units: readonly ProcessUnitNumbers[]) =>
  measuresOf(samplesOf(units, UNIT_MEASURES), UNIT_MEASURES)

/** RFC-633: the rows are every value of the dimension (there is no rest row any more). */
const rowsAndRest = (dimension: ObservationDimension, over: Partial<BreakdownContext> = {}) =>
  breakdownOf(context(over), dimension).rows.map((row) => row.measures)
/** RFC-630's row limit (`OBSERVATION_BREAKDOWN_ROWS`), removed by RFC-633. */
const RFC630_BREAKDOWN_ROWS = 200
const tokenSum = (list: readonly ObservationMeasures[]) =>
  list.reduce((sum, measures) => sum + observationTokenTotal(measures.tokens), 0)
const costSum = (list: readonly ObservationMeasures[]) =>
  list.reduce((sum, measures) => sum + measures.costNano, 0)

describe('RFC-630 breakdowns add up', () => {
  test('in every dimension the rows add up to the tokens and cost of the scope', () => {
    const expected = totals()
    expect(observationTokenTotal(expected.tokens)).toBe(255)
    expect(expected.costNano).toBe(25)
    for (const dimension of [
      'type',
      'capability',
      'agent',
      'model',
      'cause',
      'origin',
      'owner',
    ] as const) {
      const list = rowsAndRest(dimension)
      expect([dimension, tokenSum(list), costSum(list)]).toEqual([dimension, 255, 25])
    }
    // System kinds add up to the system cause: the unit's memory extraction and the platform's probe.
    const system = breakdownOf(context(), 'system')
    expect(system.rows.map((row) => [row.key, observationTokenTotal(row.measures.tokens)])).toEqual(
      [
        ['memory-distill', 10],
        ['runtime-probe', 5],
      ],
    )
    expect(expected.causes.find((cause) => cause.cause === 'system')!.tokens).toBe(15)
  })

  test('the six causes add up to the totals', () => {
    const rows = breakdownOf(context(), 'cause').rows
    expect(
      rows.map((row) => [
        row.key,
        observationTokenTotal(row.measures.tokens),
        row.measures.costNano,
      ]),
    ).toEqual([
      ['first', 205, 20],
      ['review-rework', 20, 2],
      ['auto-retry', 15, 1],
      ['system', 15, 2],
    ])
  })

  test('a capability is the sum of its units; a type the sum of its capabilities', () => {
    const units = scope()
    const breakdown = breakdownOf(context({ platform: null }), 'capability')
    const row = (key: string) => breakdown.rows.find((item) => item.key === key)!
    const flowOne = units.filter((item) => item.facts.unit.subjectId === 'wf-1')
    const flowTwo = units.filter((item) => item.facts.unit.subjectId === 'wf-2')
    expect(row('workflow:wf-1').measures).toEqual(measuresOfUnits(flowOne))
    expect(row('workflow:wf-1')).toMatchObject({
      label: 'Flow one',
      sub: 'workflow',
      drill: true,
      capability: { type: 'workflow', id: 'wf-1', name: 'Flow one', deleted: false },
    })
    const types = breakdownOf(context({ platform: null }), 'type')
    const workflows = types.rows.find((item) => item.key === 'workflow')!.measures
    expect(workflows).toEqual(measuresOfUnits([...flowOne, ...flowTwo]))
    // Its units, tokens and cost are those of its capabilities' rows, added up.
    const flows = [row('workflow:wf-1').measures, row('workflow:wf-2').measures]
    expect([workflows.units, observationTokenTotal(workflows.tokens), workflows.costNano]).toEqual([
      flows.reduce((sum, measures) => sum + measures.units, 0),
      tokenSum(flows),
      costSum(flows),
    ])
  })

  test("a type's quantiles are taken over all its units, not averaged over its capabilities", () => {
    const flow = (id: string, subjectId: string, hours: number) =>
      factsOf({
        unit: unitOf({ id, taskId: id, subjectId, endedAt: hours * HOUR, autoMs: HOUR / 2 }),
      })
    const units = numbersOf([flow('a1', 'wf-1', 1), flow('a2', 'wf-1', 2), flow('b1', 'wf-2', 9)])
    const leads = (dimension: ObservationDimension) =>
      breakdownOf(context({ units, platform: null }), dimension).rows.map((item) => ({
        key: item.key,
        lead: item.measures.lead,
      }))
    // Lead times 1 h, 2 h | 9 h: the median of the three is 2 h (not the mean of 1 h and 9 h).
    expect(leads('capability')).toMatchObject([
      { key: 'workflow:wf-1', lead: { n: 2, p50: HOUR } },
      { key: 'workflow:wf-2', lead: { n: 1, p50: 9 * HOUR } },
    ])
    expect(leads('type')).toMatchObject([
      { key: 'workflow', lead: { n: 3, p50: 2 * HOUR, p90: 9 * HOUR } },
    ])
  })

  test('platform calls are their own type, one capability per system kind, one row by origin', () => {
    expect(
      breakdownOf(context(), 'type').rows.find((row) => row.key === 'platform')!.measures,
    ).toMatchObject({
      units: 0,
      calls: 1,
      costNano: 1,
      statuses: null,
    })
    expect(
      breakdownOf(context(), 'capability').rows.find((row) => row.key === 'platform:runtime-probe'),
    ).toMatchObject({
      sub: 'platform',
      capability: { type: 'platform', id: 'runtime-probe', name: null, deleted: false },
    })
    expect(
      breakdownOf(context(), 'origin')
        .rows.map((row) => row.key)
        .sort(),
    ).toEqual(['api', 'manual', 'platform'])
    expect(breakdownOf(context(), 'agent').rows.find((row) => row.key === 'agent-p')!.label).toBe(
      'probe',
    )
  })

  test('model rows split tokens and cost exactly; their call counts overlap', () => {
    const breakdown = breakdownOf(context(), 'model')
    expect(breakdown.countsAdditive).toBe(false)
    const m2 = breakdown.rows.find((row) => row.key === observationModelKey(RUNTIME, 'm2'))!
    expect(m2).toMatchObject({
      label: 'm2',
      sub: 'OpenCode',
      model: { runtimeKey: RUNTIME, runtimeName: 'OpenCode', protocol: 'opencode', model: 'm2' },
    })
    expect(breakdown.rows.map((row) => row.key).sort()).toEqual(
      [observationModelKey(RUNTIME, 'm1'), observationModelKey(RUNTIME, 'm2'), M9].sort(),
    )
    // One call of w1 used two models: it is under both.
    const calls = breakdown.rows.reduce((sum, row) => sum + row.measures.calls, 0)
    expect(calls).toBe(9)
    expect(totals().calls).toBe(8)
    expect(breakdownOf(context(), 'agent').countsAdditive).toBe(true)
  })
})

describe('RFC-630 breakdowns under an "only" filter', () => {
  test('without a filter every row can be clicked', () => {
    for (const dimension of ['type', 'capability', 'agent', 'cause', 'owner'] as const)
      expect(breakdownOf(context(), dimension).rows.every((row) => row.drill)).toBe(true)
  })

  test('with a filter on a run attribute, only the position rows can be clicked', () => {
    expect(
      breakdownOf(context({ filtered: true }), 'capability').rows.every((row) => row.drill),
    ).toBe(true)
    expect(breakdownOf(context({ filtered: true }), 'owner').rows.some((row) => row.drill)).toBe(
      false,
    )
    expect(breakdownOf(context({ filtered: true }), 'agent').rows.some((row) => row.drill)).toBe(
      false,
    )
  })

  test('with a part filter, rows show both conditions at once, at part grain', () => {
    const only = { part: { kind: 'agent' as const, key: 'A' }, filtered: true }
    const capabilities = breakdownOf(context(only), 'capability')
    // Capabilities that never used the agent have no row; platform calls of other agents neither.
    expect(
      capabilities.rows.map((row) => [row.key, observationTokenTotal(row.measures.tokens)]),
    ).toEqual([
      ['workflow:wf-1', 100],
      ['workflow:wf-2', 30],
      ['workgroup:wg-1', 20],
    ])
    expect(capabilities.rows.every((row) => row.drill && row.measures.statuses === null)).toBe(true)
    const causes = breakdownOf(context(only), 'cause')
    expect(
      causes.rows.map((row) => [row.key, observationTokenTotal(row.measures.tokens), row.drill]),
    ).toEqual([
      ['first', 130, false],
      ['review-rework', 20, false],
    ])
  })
})

describe('RFC-630 breakdown rows', () => {
  // RFC-633 (design §8.4, proposal AC-1): past RFC-630's limit of 200 rows every value keeps its
  // own row — none is merged into a rest row — most costly first, and the rows add up.
  test('every row is kept past the old row limit, the most costly first, and the rows add up', () => {
    const many = numbersOf(
      Array.from({ length: RFC630_BREAKDOWN_ROWS + 5 }, (_, index) =>
        unitWith({ id: `t${index}`, subjectId: `wf-${index}`, subjectName: `flow ${index}` }, [
          { agent: 'A', tokens: 1, cost: index + 1 },
        ]),
      ),
    )
    const breakdown = breakdownOf(context({ units: many, platform: null }), 'capability')
    expect(breakdown.rows).toHaveLength(RFC630_BREAKDOWN_ROWS + 5)
    expect('rest' in breakdown).toBe(false)
    expect(breakdown.rows[0]!.measures.costNano).toBe(RFC630_BREAKDOWN_ROWS + 5)
    // The cheapest ones, which RFC-630 merged, are the last rows.
    expect(breakdown.rows.slice(-5).map((row) => row.measures.costNano)).toEqual([5, 4, 3, 2, 1])
    const list = breakdown.rows.map((row) => row.measures)
    expect(costSum(list)).toBe(measuresOfUnits(many).costNano)
    expect(tokenSum(list)).toBe(RFC630_BREAKDOWN_ROWS + 5)
  })

  test('stages: the catalogue order, never cut, with what a call node started outside the totals', () => {
    const stages = [
      stageOf('design', { order: 0 }),
      stageOf('call', { kind: 'call-workflow', order: 1 }),
      stageOf('review', { kind: 'review', order: 2 }),
      stageOf('loop', { kind: 'wrapper-loop', order: 3 }),
      stageOf('code', { parentKey: 'loop', order: 4 }),
    ]
    const units = numbersOf([
      factsOf({
        unit: unitOf({ id: 's1', taskId: 's1' }),
        executions: [
          execOf({ stageKey: 'design', activeMs: 10 * MIN }),
          execOf({ stageKey: 'call' }),
        ],
        usage: [callOf({ stageKey: 'design', tokenClasses: tokens(100), costNano: 10 })],
        invoked: [invokedOf({ taskId: 'child-1', stageKey: 'call', tokens: 500, costNano: 50 })],
      }),
      factsOf({
        unit: unitOf({ id: 's2', taskId: 's2' }),
        executions: [execOf({ stageKey: 'call' }), execOf({ stageKey: 'code' })],
        usage: [callOf({ stageKey: 'code', tokenClasses: tokens(50), costNano: 5 })],
        // Its calls have no price yet: the row's cost of started tasks is a lower bound.
        invoked: [
          invokedOf({
            taskId: 'child-2',
            stageKey: 'call',
            tokens: 70,
            costNano: 7,
            unpriced: true,
          }),
        ],
      }),
    ])
    const baseline = numbersOf([
      factsOf({
        unit: unitOf({ id: 'b1', taskId: 'b1' }),
        executions: [execOf({ stageKey: 'design', activeMs: 30 * MIN })],
        usage: [callOf({ stageKey: 'design', tokenClasses: tokens(40) })],
      }),
    ])
    const breakdown = breakdownOf(context({ units, stages, platform: null, baseline }), 'stage')
    expect(breakdown.rows.map((row) => row.key)).toEqual([
      'design',
      'call',
      'review',
      'loop',
      'code',
    ])
    expect('rest' in breakdown).toBe(false)
    const row = (key: string) => breakdown.rows.find((item) => item.key === key)!
    expect(row('call').invoked).toEqual({ tasks: 2, tokens: 570, costNano: 57, unpriced: true })
    expect(row('design').invoked).toBeUndefined()
    expect(row('code').stage).toEqual({
      kind: 'agent-single',
      parentKey: 'loop',
      order: 4,
      removed: false,
    })
    expect(row('design').baseline).toEqual({ runMsP50: 30 * MIN, tokens: 40 })
    expect(row('review').baseline).toBeNull()
    expect(row('review').measures.units).toBe(0)
    // The tasks the call node started are not in any total.
    expect(
      costSum(
        breakdown.rows
          .filter((item) => item.stage?.parentKey === null)
          .map((item) => item.measures),
      ),
    ).toBe(15)
  })

  test('capability rows carry the columns only their type has', () => {
    const breakdown = breakdownOf(
      context({
        platform: null,
        extraOf: (capability) =>
          capability.type === 'workgroup' ? { mode: 'leader_worker' } : undefined,
      }),
      'capability',
    )
    expect(breakdown.rows.find((row) => row.key === 'workgroup:wg-1')!.extra).toEqual({
      mode: 'leader_worker',
    })
    expect(breakdown.rows.find((row) => row.key === 'workflow:wf-1')!.extra).toBeUndefined()
  })
})
