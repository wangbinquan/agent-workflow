// RFC-630 §5.7 (design/RFC-630-observability-scope-aspect-navigation) — hints on the
// observation page (`domain/process/hints.ts`).
//
// Locks that the fourteen rules are unchanged, that a task running one agent
// directly gets only the generic rules (`OBSERVATION_AGENT_HINTS`), that a hint
// carries the aspect and the kind of human gate its button leads to (from the
// shared maps), and the selection across several capabilities: each capability's
// most severe hint, at most one per rule, four in all, most severe first. The share of
// waiting the hints read is the wait-share tile's (`waitShareOf`).
import { describe, expect, test } from 'bun:test'
import {
  OBSERVATION_AGENT_HINTS,
  observationMetricValue,
  type ObservationCapabilityRef,
  type ProcessHint,
} from '@agent-workflow/shared'
import {
  HINTS_ACROSS_CAPABILITIES,
  hintsAcrossCapabilities,
  hintsOf,
  observationHintOf,
  type HintFacts,
} from '@/modules/run-observability/domain/process/hints'
import { partMeasuresOf } from '@/modules/run-observability/domain/process/parts'
import { waitShareOf } from '@/modules/run-observability/domain/process/unitSummary'
import { NOW, factsOf, gateOf, numbersOf, unitOf } from './helpers/rfc630ProcessBuilders'

const H = 3_600_000

const stage = (over: Partial<HintFacts['stages'][number]>): HintFacts['stages'][number] => ({
  key: 'code',
  units: 20,
  runs: 100,
  autoRetryRate: null,
  topFailureCode: null,
  topFailureShare: null,
  rejectRate: null,
  reviewRounds: 0,
  loopRuns: 0,
  loopCapRate: null,
  loopRoundsMean: null,
  roundsPerUnit: null,
  failureRate: null,
  ...over,
})

/** Facts on which every rule a workflow or an agent can have fires. */
function everything(kind: HintFacts['kind']): HintFacts {
  return {
    kind,
    units: 20,
    succeededUnits: 20,
    waitShare: 0.7,
    topWaitKind: 'clarify',
    topWaitShare: 0.5,
    gates: [{ kind: 'review', rounds: 9, p50: 9 * H, p90: 50 * H }],
    stages: [
      stage({ key: 'design', reviewRounds: 9, rejectRate: 0.7 }),
      stage({ key: 'loop', loopRuns: 9, loopCapRate: 0.5, loopRoundsMean: 3 }),
      stage({ key: 'code', autoRetryRate: 0.5 }),
    ],
    reworkTokenShare: 0.5,
    reworkTokens: 100,
    reworkCostNano: 10,
    clarify: { answered: 20, recommendable: 20, recommendedRate: 0.8, customRate: 0.4 },
    firstPassRate: 0.1,
    firstPassUnits: 20,
    coordinationShare: null,
    completion: null,
    delivery: null,
    blocked: null,
  }
}

const ids = (facts: HintFacts) => hintsOf(facts).map((hint) => hint.id)

describe('RFC-630 hint rules by type', () => {
  test('a task that runs one agent gets only the generic rules', () => {
    expect([...ids(everything('agent'))].sort()).toEqual([...OBSERVATION_AGENT_HINTS].sort())
    // The same facts of a workflow also fire the rules about reviews, rework and loops.
    expect(ids(everything('workflow'))).toEqual(
      expect.arrayContaining(['output-rejected', 'rework-cost', 'loop-capped']),
    )
    expect(ids(everything('workflow'))).toHaveLength(OBSERVATION_AGENT_HINTS.length + 3)
  })
})

describe('RFC-630 the share of waiting the hints read', () => {
  // Implementation gate, finding A6: "most of the time is waiting" fires on, and quotes, the
  // number the wait-share tile shows — over succeeded units that have a running-time record.
  test('units without a running-time record, and units that did not succeed, do not move it', () => {
    // Waited six of its ten hours.
    const timed = factsOf({
      unit: unitOf({ id: 't', endedAt: 10 * H, autoMs: 2 * H }),
      gates: [gateOf({ openedAt: H, closedAt: 7 * H })],
    })
    // Ten hours, no waiting, but no running-time record.
    const untimed = factsOf({ unit: unitOf({ id: 'u', endedAt: 10 * H, autoMs: null }) })
    const failed = factsOf({
      unit: unitOf({ id: 'f', status: 'failed', outcome: 'failed', endedAt: 10 * H }),
    })
    expect(waitShareOf(numbersOf([timed]))).toBe(0.6)
    const numbers = numbersOf([timed, untimed, failed])
    expect(waitShareOf(numbers)).toBe(0.6)
    expect(waitShareOf(numbers)).toBe(
      observationMetricValue(partMeasuresOf(numbers, [], [], NOW), 'waitShare'),
    )
    // Without a sample there is no share.
    expect(waitShareOf(numbersOf([untimed, failed]))).toBeNull()
  })
})

describe('RFC-630 a hint on the page', () => {
  const capability: ObservationCapabilityRef = {
    type: 'workflow',
    id: 'wf-1',
    name: 'Flow one',
    deleted: false,
  }
  const hint = (id: ProcessHint['id'], params: ProcessHint['params'] = {}): ProcessHint => ({
    id,
    severity: 'mid',
    params,
  })

  test('it leads to an aspect, and to a kind of human gate where the rule is about one', () => {
    expect(observationHintOf(hint('gate-slow', { gate: 'review' }), null)).toEqual({
      id: 'gate-slow',
      severity: 'mid',
      params: { gate: 'review' },
      capability: null,
      aspect: 'human',
      gate: 'review',
      stage: null,
    })
    expect(observationHintOf(hint('wait-dominant', { gate: 'clarify' }), capability)).toMatchObject(
      {
        aspect: 'human',
        gate: 'clarify',
        capability,
      },
    )
    expect(observationHintOf(hint('wait-dominant', { gate: null }), null).gate).toBeNull()
    expect(observationHintOf(hint('options-unfit'), null)).toMatchObject({
      aspect: 'human',
      gate: 'clarify',
    })
    expect(observationHintOf(hint('human-delivery-slow'), null).gate).toBe('delivery')
    expect(observationHintOf(hint('blocked-high'), null).gate).toBe('blocked')
    expect(observationHintOf(hint('output-rejected'), null)).toMatchObject({
      aspect: 'quality',
      gate: null,
    })
    expect(observationHintOf(hint('rework-cost'), null).aspect).toBe('cost')
    expect(observationHintOf(hint('loop-capped'), null).aspect).toBe('stability')
    expect(observationHintOf(hint('work-item-repeated'), null).aspect).toBe('time')
  })
})

describe('RFC-630 hints across capabilities', () => {
  const ref = (id: string): ObservationCapabilityRef => ({
    type: 'workflow',
    id,
    name: id,
    deleted: false,
  })
  const hint = (id: ProcessHint['id'], severity: ProcessHint['severity']): ProcessHint => ({
    id,
    severity,
    params: {},
  })

  test("each capability's most severe hint, one per rule, four in all, most severe first", () => {
    const picked = hintsAcrossCapabilities([
      { capability: ref('x'), hints: [hint('wait-dominant', 'high'), hint('gate-slow', 'mid')] },
      // Its top rule is already taken by x, and only its top hint is a candidate.
      { capability: ref('y'), hints: [hint('wait-dominant', 'high')] },
      { capability: ref('z'), hints: [hint('first-pass-low', 'mid')] },
      { capability: ref('w'), hints: [hint('rework-cost', 'info')] },
      { capability: ref('v'), hints: [hint('auto-retry-high', 'high')] },
      { capability: ref('t'), hints: [hint('loop-capped', 'high')] },
      { capability: ref('u'), hints: [] },
    ])
    expect(HINTS_ACROSS_CAPABILITIES).toBe(4)
    expect(picked.map((item) => [item.capability!.id, item.id])).toEqual([
      ['x', 'wait-dominant'],
      ['v', 'auto-retry-high'],
      ['t', 'loop-capped'],
      ['z', 'first-pass-low'],
    ])
    expect(picked.map((item) => item.aspect)).toEqual([
      'human',
      'stability',
      'stability',
      'quality',
    ])
  })

  test('a hint that names a stage carries the stage, so it can be read outside its capability', () => {
    const stageOf = (key: string) =>
      key === 'code' ? ({ label: 'Write code', kind: 'agent-single' } as const) : null
    const about = (id: ProcessHint['id'], stageKey?: string): ProcessHint => ({
      ...hint(id, 'mid'),
      params: stageKey === undefined ? {} : { stageKey },
    })
    const named = about('output-rejected', 'code')
    expect(observationHintOf(named, ref('a'), stageOf).stage).toEqual({
      key: 'code',
      label: 'Write code',
      kind: 'agent-single',
    })
    // Without a resolver, for a key the catalogue does not have, and for a hint that names none.
    expect(observationHintOf(named, ref('a')).stage).toBeNull()
    expect(observationHintOf(about('output-rejected', 'gone'), ref('a'), stageOf).stage).toBeNull()
    expect(observationHintOf(about('gate-slow'), ref('a'), stageOf).stage).toBeNull()
    // Across capabilities each hint is named by its own capability's stages.
    const picked = hintsAcrossCapabilities([
      { capability: ref('a'), hints: [named], stageOf },
      { capability: ref('b'), hints: [about('loop-capped', 'code')] },
    ])
    expect(picked.map((item) => [item.capability!.id, item.stage?.label ?? null])).toEqual([
      ['a', 'Write code'],
      ['b', null],
    ])
  })

  test('one capability alone keeps its top hint as it is', () => {
    const own = [hint('first-pass-low', 'high'), hint('gate-slow', 'mid')]
    expect(hintsAcrossCapabilities([{ capability: ref('x'), hints: own }])).toEqual([
      observationHintOf(own[0]!, ref('x')),
    ])
  })
})
