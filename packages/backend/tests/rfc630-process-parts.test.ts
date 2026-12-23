// RFC-630 §5.4 (design/RFC-630-observability-scope-aspect-navigation) — restriction
// to a part of each run (`domain/process/parts.ts`), and the measures of a part.
//
// Locks what each "only" filter keeps of a unit:
//   - an ordinary stage: its executions and calls, the gates held there and the
//     reviews of its output;
//   - a wrapper: everything inside it, nested wrappers included; its count and
//     duration are its own invocations, its cost, failures and gates those inside;
//   - a cause: the executions and calls of that cause group, no gates;
//   - an agent: its calls (counted as calls), the failure codes of the executions
//     they were made for, the reviews and questions of the stages it worked on;
//   - a model: its part of the calls (tokens and cost exact), no gates;
//   - a system kind: the platform's sessions and calls of that kind, no failure codes;
// and that the measures of a part leave whole-run fields empty and count only the
// units that have something in the part.
import { describe, expect, test } from 'bun:test'
import { observationModelKey, observationTokenTotal } from '@agent-workflow/shared'
import {
  UNIT_MEASURES,
  measuresOf,
  samplesOf,
} from '@/modules/run-observability/domain/process/measures'
import {
  combinedSpecOf,
  partMeasuresOf,
  partSpecOf,
  restrictToPart,
  stagesUnder,
} from '@/modules/run-observability/domain/process/parts'
import {
  HOUR,
  MIN,
  NOW,
  RUNTIME,
  callOf,
  execOf,
  factsOf,
  gateOf,
  modelOf,
  numbersOf,
  runOf,
  stageOf,
  tokens,
  unitOf,
  wrapperOf,
} from './helpers/rfc630ProcessBuilders'

const STAGES = [
  stageOf('design', { order: 0 }),
  stageOf('review', { kind: 'review', order: 1 }),
  stageOf('loop', { kind: 'wrapper-loop', order: 2 }),
  stageOf('code', { parentKey: 'loop', order: 3 }),
  stageOf('inner', { kind: 'wrapper-loop', parentKey: 'loop', order: 4 }),
  stageOf('fix', { parentKey: 'inner', order: 5 }),
  stageOf('ask', { kind: 'clarify', order: 6 }),
]

const AGENT_A = 'agent-a'
const AGENT_B = 'agent-b'

function scenario() {
  return factsOf({
    executions: [
      execOf({ stageKey: 'design', runs: 2, endedRuns: 2, activeMs: 20 * MIN }),
      execOf({ stageKey: 'design', cause: 'review-rework', activeMs: 10 * MIN }),
      execOf({ stageKey: 'code', activeMs: 5 * MIN }),
      execOf({ stageKey: 'fix', failedRuns: 1, activeMs: 3 * MIN }),
      execOf({
        stageKey: 'system:commit-push',
        cause: 'system',
        systemKind: 'commit-push',
        activeMs: MIN,
      }),
    ],
    runs: [
      runOf({ id: 'r-d1', stageKey: 'design' }),
      runOf({ id: 'r-d2', stageKey: 'design' }),
      runOf({ id: 'r-d3', stageKey: 'design', cause: 'review-rework' }),
      runOf({ id: 'r-c1', stageKey: 'code' }),
      runOf({
        id: 'r-f1',
        stageKey: 'fix',
        failed: true,
        status: 'failed',
        failureCode: 'timeout',
      }),
      runOf({
        id: 'r-cp',
        stageKey: 'system:commit-push',
        cause: 'system',
        systemKind: 'commit-push',
      }),
    ],
    failureCodes: [{ stageKey: 'fix', code: 'timeout', runs: 1 }],
    usage: [
      callOf({
        stageKey: 'design',
        runId: 'r-d1',
        agentKey: AGENT_A,
        tokenClasses: tokens(100),
        costNano: 10,
        durationMs: 4 * MIN,
      }),
      callOf({
        stageKey: 'design',
        cause: 'review-rework',
        runId: 'r-d3',
        agentKey: AGENT_A,
        tokenClasses: tokens(40),
        costNano: 4,
        durationMs: 2 * MIN,
      }),
      callOf({
        stageKey: 'code',
        runId: 'r-c1',
        agentKey: AGENT_B,
        tokenClasses: tokens(30),
        costNano: 3,
      }),
      callOf({
        stageKey: 'fix',
        runId: 'r-f1',
        agentKey: AGENT_B,
        tokenClasses: tokens(20),
        costNano: 2,
        failedCalls: 1,
      }),
      callOf({
        stageKey: 'system:other',
        cause: 'system',
        systemKind: 'memory-distill',
        agentKey: 'agent-system',
        tokenClasses: tokens(7),
        costNano: 1,
      }),
      callOf({
        stageKey: 'system:commit-push',
        cause: 'system',
        systemKind: 'commit-push',
        runId: 'r-cp',
        agentKey: AGENT_A,
        tokenClasses: tokens(5),
        costNano: 1,
      }),
    ],
    models: [
      // One call of design used two models: it is under both, its tokens split between them.
      modelOf({
        stageKey: 'design',
        runId: 'r-d1',
        agentKey: AGENT_A,
        model: 'm1',
        tokenClasses: tokens(60),
        costNano: 6,
      }),
      modelOf({
        stageKey: 'design',
        runId: 'r-d1',
        agentKey: AGENT_A,
        model: 'm2',
        tokenClasses: tokens(40),
        costNano: 4,
      }),
      modelOf({
        stageKey: 'design',
        cause: 'review-rework',
        runId: 'r-d3',
        agentKey: AGENT_A,
        model: 'm1',
        tokenClasses: tokens(40),
        costNano: 4,
      }),
      modelOf({
        stageKey: 'code',
        runId: 'r-c1',
        agentKey: AGENT_B,
        model: 'm1',
        tokenClasses: tokens(30),
        costNano: 3,
      }),
      modelOf({
        stageKey: 'fix',
        runId: 'r-f1',
        agentKey: AGENT_B,
        model: 'm1',
        tokenClasses: tokens(20),
        costNano: 2,
        failedCalls: 1,
      }),
    ],
    gates: [
      gateOf({ instanceKey: 'rv-design', relatedStageKey: 'design' }),
      gateOf({
        kind: 'clarify',
        stageKey: 'ask',
        relatedStageKey: 'design',
        instanceKey: 'ask',
        outcome: 'continue',
      }),
      gateOf({ instanceKey: 'rv-loop', relatedStageKey: 'loop', outcome: 'iterated' }),
      gateOf({ instanceKey: 'rv-fix', relatedStageKey: 'fix', outcome: 'rejected' }),
    ],
    wrappers: [
      wrapperOf({ id: 'w-loop', stageKey: 'loop', durationMs: 40 * MIN }),
      wrapperOf({ id: 'w-inner-1', stageKey: 'inner', durationMs: 10 * MIN }),
      wrapperOf({ id: 'w-inner-2', stageKey: 'inner', durationMs: 12 * MIN }),
    ],
  })
}

const keysOf = (rows: readonly { readonly stageKey: string }[]) => rows.map((row) => row.stageKey)
const gateKeys = (rows: readonly { readonly instanceKey: string }[]) =>
  rows.map((row) => row.instanceKey)

describe('RFC-630 restriction to a stage', () => {
  test('an ordinary stage keeps its executions and calls, its gates and the reviews of its output', () => {
    const part = restrictToPart(scenario(), { kind: 'stage', key: 'design' }, STAGES)
    expect(keysOf(part.executions)).toEqual(['design', 'design'])
    expect(part.runs.map((run) => run.id)).toEqual(['r-d1', 'r-d2', 'r-d3'])
    expect(keysOf(part.usage)).toEqual(['design', 'design'])
    expect(part.models).toHaveLength(3)
    // The question it asked is held at the clarify stage, not here.
    expect(gateKeys(part.gates)).toEqual(['rv-design'])
    expect(part.failureCodes).toEqual([])
    expect(part.usageTotals).toMatchObject({ calls: 2, tokens: 140, costNano: 14 })

    const measures = partMeasuresOf(
      numbersOf([scenario()]),
      [{ kind: 'stage', key: 'design' }],
      STAGES,
      NOW,
    )
    expect(measures).toMatchObject({
      units: 1,
      statuses: null,
      perUnit: null,
      lead: null,
      time: null,
      firstPass: null,
      interventions: null,
      stability: null,
      costNano: 14,
      runs: { count: 3, ended: 3, failed: 0, retries: 0, interrupted: 0 },
      runMs: { n: 1, p50: 30 * MIN, total: 30 * MIN },
    })
    expect(observationTokenTotal(measures.tokens)).toBe(140)
    expect(measures.gates.map((gate) => [gate.kind, gate.rounds])).toEqual([['review', 1]])
  })

  test('a wrapper holds everything inside it, nested wrappers included; it counts its own invocations', () => {
    expect([...stagesUnder(STAGES, 'loop')].sort()).toEqual(['code', 'fix', 'inner', 'loop'])
    const part = restrictToPart(scenario(), { kind: 'stage', key: 'loop' }, STAGES)
    expect(keysOf(part.executions)).toEqual(['code', 'fix'])
    expect(keysOf(part.usage)).toEqual(['code', 'fix'])
    expect(gateKeys(part.gates)).toEqual(['rv-loop', 'rv-fix'])
    expect(part.failureCodes).toEqual([{ stageKey: 'fix', code: 'timeout', runs: 1 }])
    expect(part.wrappers.map((wrapper) => wrapper.id)).toEqual(['w-loop', 'w-inner-1', 'w-inner-2'])

    expect(partSpecOf({ kind: 'stage', key: 'loop' }, STAGES).wrapperKey).toBe('loop')
    const measures = partMeasuresOf(
      numbersOf([scenario()]),
      [{ kind: 'stage', key: 'loop' }],
      STAGES,
      NOW,
    )
    // One invocation of 40 minutes; what ran inside ended twice and failed once.
    expect(measures.runs).toEqual({ count: 1, ended: 2, failed: 1, retries: 0, interrupted: 0 })
    expect(measures.runMs).toMatchObject({ n: 1, p50: 40 * MIN, total: 40 * MIN })
    expect(measures.costNano).toBe(5)
    expect(measures.failureCodes).toEqual([{ code: 'timeout', runs: 1 }])
    expect(measures.gates).toMatchObject([{ kind: 'review', rounds: 2, judged: 2, rejected: 2 }])

    // The nested wrapper: its two invocations, the stage inside it.
    const inner = partMeasuresOf(
      numbersOf([scenario()]),
      [{ kind: 'stage', key: 'inner' }],
      STAGES,
      NOW,
    )
    expect(inner.runs.count).toBe(2)
    expect(inner.runMs.total).toBe(22 * MIN)
    expect(inner.costNano).toBe(2)
  })
})

describe('RFC-630 restriction to a cause, an agent, a model, a system kind', () => {
  test('a cause: its executions and calls, no gates', () => {
    const part = restrictToPart(scenario(), { kind: 'cause', key: 'review-rework' }, STAGES)
    expect(part.executions).toHaveLength(1)
    expect(part.runs.map((run) => run.id)).toEqual(['r-d3'])
    expect(part.usageTotals).toMatchObject({ tokens: 40, costNano: 4 })
    expect(part.gates).toEqual([])
    const measures = partMeasuresOf(
      numbersOf([scenario()]),
      [{ kind: 'cause', key: 'review-rework' }],
      STAGES,
      NOW,
    )
    expect(measures).toMatchObject({ units: 1, gates: [], review: null, clarify: null })
    expect(measures.runs.count).toBe(1)
  })

  test('an agent: its calls, the failures of the executions they were for, the gates of the stages it worked on', () => {
    const a = restrictToPart(scenario(), { kind: 'agent', key: AGENT_A }, STAGES)
    expect(a.executions).toEqual([])
    expect(keysOf(a.usage)).toEqual(['design', 'design', 'system:commit-push'])
    expect(a.runs.map((run) => run.id)).toEqual(['r-d1', 'r-d3', 'r-cp'])
    // The review of design's output and the question design asked.
    expect(gateKeys(a.gates)).toEqual(['rv-design', 'ask'])
    expect(a.failureCodes).toEqual([])

    const b = restrictToPart(scenario(), { kind: 'agent', key: AGENT_B }, STAGES)
    expect(b.failureCodes).toEqual([{ stageKey: 'fix', code: 'timeout', runs: 1 }])
    expect(gateKeys(b.gates)).toEqual(['rv-fix'])
    const measures = partMeasuresOf(
      numbersOf([scenario()]),
      [{ kind: 'agent', key: AGENT_B }],
      STAGES,
      NOW,
    )
    // Counted as calls: two calls, one of them failed.
    expect(measures.runs).toMatchObject({ count: 2, ended: 2, failed: 1 })
    expect(measures.failureCodes).toEqual([{ code: 'timeout', runs: 1 }])
  })

  test('a model: its part of the calls, tokens and cost exactly, no gates', () => {
    const key = observationModelKey(RUNTIME, 'm2')
    const part = restrictToPart(scenario(), { kind: 'model', key }, STAGES)
    expect(part.usage).toEqual([])
    expect(part.models.map((slice) => slice.model)).toEqual(['m2'])
    expect(part.usageTotals).toMatchObject({ tokens: 40, costNano: 4 })
    expect(part.gates).toEqual([])
    const measures = partMeasuresOf(numbersOf([scenario()]), [{ kind: 'model', key }], STAGES, NOW)
    expect(measures).toMatchObject({ units: 1, calls: 1, costNano: 4, gates: [], review: null })
    // The two models add up to every model slice of the unit (190), although one call is in both.
    const m1 = partMeasuresOf(
      numbersOf([scenario()]),
      [{ kind: 'model', key: observationModelKey(RUNTIME, 'm1') }],
      STAGES,
      NOW,
    )
    expect(observationTokenTotal(m1.tokens) + observationTokenTotal(measures.tokens)).toBe(190)
  })

  test('a system kind: the platform sessions and calls of it, no failure codes', () => {
    const part = restrictToPart(scenario(), { kind: 'system', key: 'commit-push' }, STAGES)
    expect(keysOf(part.executions)).toEqual(['system:commit-push'])
    expect(part.runs.map((run) => run.id)).toEqual(['r-cp'])
    expect(part.usageTotals).toMatchObject({ tokens: 5, costNano: 1 })
    expect(part.failureCodes).toEqual([])
    const memory = restrictToPart(scenario(), { kind: 'system', key: 'memory-distill' }, STAGES)
    expect(memory.executions).toEqual([])
    expect(memory.usageTotals.tokens).toBe(7)
  })
})

describe('RFC-630 measures of a part', () => {
  test('only units with something in the part are counted', () => {
    const other = factsOf({
      unit: unitOf({ id: 'u2', taskId: 'u2', endedAt: 2 * HOUR }),
      executions: [execOf({ stageKey: 'code' })],
    })
    const list = numbersOf([scenario(), other])
    expect(partMeasuresOf(list, [{ kind: 'stage', key: 'design' }], STAGES, NOW).units).toBe(1)
    expect(partMeasuresOf(list, [{ kind: 'stage', key: 'code' }], STAGES, NOW).units).toBe(2)
    // No part: the whole runs.
    expect(partMeasuresOf(list, [], STAGES, NOW)).toEqual(
      measuresOf(samplesOf(list, UNIT_MEASURES), UNIT_MEASURES),
    )
  })

  test('two parts at once count calls when either does, and have gates only when both do', () => {
    const spec = combinedSpecOf([
      partSpecOf({ kind: 'stage', key: 'design' }, STAGES),
      partSpecOf({ kind: 'model', key: 'x' }),
    ])
    expect(spec).toEqual({
      grain: 'part',
      runsAre: 'calls',
      usage: 'models',
      gates: false,
      wrapperKey: null,
    })
    const both = partMeasuresOf(
      numbersOf([scenario()]),
      [
        { kind: 'stage', key: 'design' },
        { kind: 'agent', key: AGENT_A },
      ],
      STAGES,
      NOW,
    )
    expect(both).toMatchObject({ units: 1, costNano: 14, runs: { count: 2 } })
  })
})
