// RFC-630 §4.2 / §4.3 (design/RFC-630-observability-scope-aspect-navigation) — one
// set of measures over unit facts (`domain/process/measures.ts`).
//
// Locks the sampling rules every number on the observation page rests on:
//   - five statuses; the success rate is succeeded ÷ (succeeded + failed + canceled),
//     so interrupted and active units are in no denominator;
//   - an interrupted task has not ended: its lead time runs to now;
//   - usage totals cover every unit, running ones up to now; per-unit numbers cover
//     ended units with a usage record;
//   - a unit's usage is its own calls: what the tasks it started spent (`invoked`)
//     is in no total;
//   - interventions count the unit's own gate rounds only, while the time split
//     still counts the rounds it inherited from the tasks it started;
//   - the six causes are totals whose tokens and cost add up to the totals;
//   - run durations: the median and P90 over succeeded units (RFC-616), the total over every
//     unit like the count beside it (implementation gate, finding A5);
//   - gates are the own closed, non-void rounds, with decisions and rejections;
//   - samples of disjoint units add up, and a merged row's quantiles are
//     recomputed from the merged samples, never averaged.
import { describe, expect, test } from 'bun:test'
import {
  OBSERVATION_UNIT_STATUSES,
  PROCESS_UNIT_STATUSES,
  observationMetricValue,
  observationTokenTotal,
} from '@agent-workflow/shared'
import {
  UNIT_MEASURES,
  mergedMeasuresOf,
  samplesOf,
  unitMeasuresOf,
} from '@/modules/run-observability/domain/process/measures'
import { unitEnded } from '@/modules/run-observability/domain/process/model'
import {
  NO_ROW_EXTRAS,
  unitCounts,
  unitNumbers,
  unitRowOf,
} from '@/modules/run-observability/domain/process/unitSummary'
import { invokedOf } from '@/modules/run-observability/domain/process/unitView'
import {
  HOUR,
  MIN,
  NOW,
  callOf,
  execOf,
  factsOf,
  gateOf,
  invokedOf as invokedTask,
  numbersOf,
  tokens,
  unitOf,
} from './helpers/rfc630ProcessBuilders'

describe('RFC-630 statuses', () => {
  test('five classes; the success rate is over succeeded, failed and canceled only', () => {
    expect([...PROCESS_UNIT_STATUSES]).toEqual([...OBSERVATION_UNIT_STATUSES])
    const list = numbersOf([
      factsOf({ unit: unitOf({ id: 's' }) }),
      factsOf({ unit: unitOf({ id: 'f', status: 'failed', outcome: 'failed' }) }),
      factsOf({ unit: unitOf({ id: 'c', status: 'canceled', outcome: 'canceled' }) }),
      factsOf({
        unit: unitOf({ id: 'i', status: 'interrupted', outcome: 'interrupted', endedAt: null }),
      }),
      factsOf({ unit: unitOf({ id: 'a', status: 'active', outcome: 'running', endedAt: null }) }),
    ])
    const measures = unitMeasuresOf(list)
    expect(measures.units).toBe(5)
    expect(measures.statuses).toEqual({
      succeeded: 1,
      failed: 1,
      canceled: 1,
      interrupted: 1,
      active: 1,
    })
    expect(observationMetricValue(measures, 'successRate')).toBe(1 / 3)
    expect(observationMetricValue(measures, 'interruptedUnits')).toBe(1)
    // Interventions are a per-ended-unit number: the interrupted one has not ended.
    expect(measures.interventions!.sample).toBe(3)
    expect(unitCounts(list)).toEqual({
      total: 5,
      succeeded: 1,
      failed: 1,
      canceled: 1,
      interrupted: 1,
      active: 1,
    })
  })

  test("an interrupted task's lead time runs to now, and it is not in the lead time sample", () => {
    const item = unitNumbers(
      factsOf({
        unit: unitOf({
          status: 'interrupted',
          outcome: 'interrupted',
          startedAt: 10 * HOUR,
          endedAt: null,
          autoMs: HOUR,
        }),
      }),
      NOW,
    )
    expect(unitEnded(item.facts.unit)).toBe(false)
    expect(item.time.leadMs).toBe(NOW - 10 * HOUR)
    expect(unitRowOf(item, NO_ROW_EXTRAS)).toMatchObject({
      status: 'interrupted',
      endedAt: null,
      leadMs: NOW - 10 * HOUR,
    })
    expect(unitMeasuresOf([item]).lead).toMatchObject({ n: 0, p50: null })
  })
})

describe('RFC-630 usage', () => {
  test('totals cover every unit, running ones up to now; per unit only ended units with a record', () => {
    const measures = unitMeasuresOf(
      numbersOf([
        factsOf({
          unit: unitOf({ id: 'a' }),
          usage: [callOf({ tokenClasses: tokens(100, 20), costNano: 1_000 })],
        }),
        factsOf({
          unit: unitOf({ id: 'b', status: 'active', outcome: 'running', endedAt: null }),
          usage: [callOf({ tokenClasses: tokens(50), costNano: 500, endedCalls: 0 })],
        }),
        // Ended before calls were recorded, and left none.
        factsOf({
          unit: unitOf({ id: 'c', status: 'failed', outcome: 'failed' }),
          hasUsageRecord: false,
        }),
        factsOf({
          unit: unitOf({ id: 'd', status: 'canceled', outcome: 'canceled' }),
          usage: [
            callOf({
              tokenClasses: tokens(30),
              costNano: 300,
              failedCalls: 1,
              incompleteCalls: 1,
              unpricedCalls: 1,
            }),
          ],
        }),
      ]),
    )
    expect(measures.tokens).toEqual(tokens(180, 20))
    expect(measures.costNano).toBe(1_800)
    expect(measures).toMatchObject({
      calls: 3,
      endedCalls: 2,
      failedCalls: 1,
      incompleteCalls: 1,
      unpricedCalls: 1,
    })
    // a and d: ended, with a record. b is running, c left no record.
    expect(measures.perUnit).toEqual({ sample: 2, tokens: 150, costNano: 1_300 })
    expect(observationMetricValue(measures, 'costNanoPerUnit')).toBe(650)
    expect(observationMetricValue(measures, 'tokensPerUnit')).toBe(75)
  })

  test("a unit's usage is its own: what the tasks it started spent is in no total", () => {
    const facts = factsOf({
      usage: [callOf({ stageKey: 'call', tokenClasses: tokens(10), costNano: 100 })],
      invoked: [
        invokedTask({ taskId: 'child', stageKey: 'call', tokens: 1_000, costNano: 10_000 }),
      ],
    })
    const measures = unitMeasuresOf(numbersOf([facts]))
    expect(observationTokenTotal(measures.tokens)).toBe(10)
    expect(measures.costNano).toBe(100)
    expect(measures.causes.reduce((sum, cause) => sum + cause.tokens, 0)).toBe(10)
    expect(measures.perUnit).toEqual({ sample: 1, tokens: 10, costNano: 100 })
    // It is listed apart, once per task.
    expect(invokedOf([facts, facts])).toEqual({
      tasks: 1,
      tokens: 1_000,
      costNano: 10_000,
      unpriced: false,
      byStage: [{ stageKey: 'call', tasks: 1, tokens: 1_000, costNano: 10_000, unpriced: false }],
    })
    // A started task that is itself a unit of the scope is not "another" spend.
    expect(invokedOf([facts], new Set(['child']))).toBeNull()
  })
})

describe('RFC-630 interventions and waiting', () => {
  test('interventions count own rounds only; the time split keeps the inherited ones', () => {
    const item = unitNumbers(
      factsOf({
        gates: [
          gateOf({ openedAt: HOUR, closedAt: 2 * HOUR }),
          gateOf({
            kind: 'clarify',
            stageKey: 'call',
            relatedStageKey: null,
            instanceKey: 'child\u0000ask',
            inherited: true,
            childTaskId: 'child',
            openedAt: 3 * HOUR,
            closedAt: 5 * HOUR,
            outcome: 'continue',
          }),
        ],
      }),
      NOW,
    )
    expect(item.interventions).toBe(1)
    expect(item.time.waits).toEqual([
      { kind: 'review', ms: HOUR },
      { kind: 'clarify', ms: 2 * HOUR },
    ])
    const measures = unitMeasuresOf([item])
    expect(measures.interventions).toEqual({ sample: 1, gates: 1, manualRetries: 0, operations: 0 })
    expect(measures.time).toMatchObject({ sample: 1, leadMs: 10 * HOUR, waitMs: 3 * HOUR })
    expect(measures.time!.waits).toEqual([
      { kind: 'review', ms: HOUR },
      { kind: 'clarify', ms: 2 * HOUR },
    ])
    // The gate statistics describe the unit's own gates.
    expect(measures.gates.map((gate) => gate.kind)).toEqual(['review'])
    expect(measures.clarify).toEqual({ units: 0, rounds: 0 })
  })
})

describe('RFC-630 composition', () => {
  test('the six causes are totals; their tokens and cost add up to the totals', () => {
    const measures = unitMeasuresOf(
      numbersOf([
        factsOf({
          unit: unitOf({ id: 'a' }),
          usage: [
            callOf({ tokenClasses: tokens(100), costNano: 10 }),
            callOf({ cause: 'review-rework', tokenClasses: tokens(40), costNano: 4 }),
            callOf({
              stageKey: 'system:other',
              cause: 'system',
              systemKind: 'memory-distill',
              tokenClasses: tokens(7),
              costNano: 1,
            }),
          ],
          executions: [
            execOf({ runs: 1, activeMs: 10 * MIN }),
            execOf({ cause: 'review-rework', runs: 1, activeMs: 5 * MIN }),
          ],
        }),
        factsOf({
          unit: unitOf({ id: 'b', status: 'active', outcome: 'running', endedAt: null }),
          usage: [
            callOf({ tokenClasses: tokens(50), costNano: 5 }),
            callOf({ cause: 'cascade', tokenClasses: tokens(3) }),
            callOf({ cause: 'recovery', tokenClasses: tokens(2) }),
            callOf({ cause: 'auto-retry', tokenClasses: tokens(8), costNano: 1 }),
          ],
        }),
      ]),
    )
    expect(measures.causes.map((cause) => [cause.cause, cause.tokens, cause.costNano])).toEqual([
      ['first', 150, 15],
      ['review-rework', 40, 4],
      ['clarify-rerun', 0, 0],
      ['auto-retry', 8, 1],
      ['other-rerun', 5, 0],
      ['system', 7, 1],
    ])
    expect(measures.causes.reduce((sum, cause) => sum + cause.tokens, 0)).toBe(
      observationTokenTotal(measures.tokens),
    )
    expect(measures.causes.reduce((sum, cause) => sum + cause.costNano, 0)).toBe(measures.costNano)
    // Executions per cause: what ran for it and for how long.
    expect(measures.causes[0]).toMatchObject({ runs: 1, activeMs: 10 * MIN })
    expect(observationMetricValue(measures, 'wasteShare')).toBe((40 + 8 + 5) / 210)
    expect(measures.system).toEqual([{ kind: 'memory-distill', tokens: 7, costNano: 1, calls: 1 }])
  })

  test('executions over every unit, run duration quantiles over succeeded ones, at most ten failure codes', () => {
    const codes = Array.from({ length: 12 }, (_, index) => ({
      stageKey: 'design',
      code: `c${String(index).padStart(2, '0')}`,
      runs: 20 - index,
    }))
    const measures = unitMeasuresOf(
      numbersOf([
        factsOf({
          unit: unitOf({ id: 'a' }),
          executions: [
            execOf({ runs: 2, endedRuns: 2, failedRuns: 1, activeMs: 20 * MIN }),
            execOf({ cause: 'auto-retry', runs: 1, endedRuns: 1, activeMs: 5 * MIN }),
            execOf({ cause: 'recovery', runs: 1, endedRuns: 0, interruptedRuns: 1, activeMs: 0 }),
          ],
          failureCodes: codes,
        }),
        factsOf({
          unit: unitOf({ id: 'b', status: 'failed', outcome: 'failed' }),
          executions: [execOf({ runs: 1, endedRuns: 1, failedRuns: 1, activeMs: 7 * MIN })],
        }),
      ]),
    )
    expect(measures.runs).toEqual({ count: 5, ended: 4, failed: 2, retries: 1, interrupted: 1 })
    expect(observationMetricValue(measures, 'runFailureRate')).toBe(2 / 4)
    expect(observationMetricValue(measures, 'retryRate')).toBe(1 / 5)
    // The failed unit's seven minutes are not a quantile sample; they are in the total.
    expect(measures.runMs).toEqual({
      n: 1,
      p50: 25 * MIN,
      p90: 25 * MIN,
      mean: 25 * MIN,
      total: 32 * MIN,
    })
    expect(measures.failureCodes).toHaveLength(10)
    expect(measures.failureCodes[0]).toEqual({ code: 'c00', runs: 20 })
    expect(measures.failureCodes.at(-1)).toEqual({ code: 'c09', runs: 11 })
  })

  test('the total duration is over every unit, the quantiles over succeeded units', () => {
    const executions = (minutes: number) => [execOf({ runs: 1, activeMs: minutes * MIN })]
    const list = numbersOf([
      factsOf({ unit: unitOf({ id: 'ok' }), executions: executions(10) }),
      factsOf({
        unit: unitOf({ id: 'failed', status: 'failed', outcome: 'failed' }),
        executions: executions(20),
      }),
      factsOf({
        unit: unitOf({ id: 'canceled', status: 'canceled', outcome: 'canceled' }),
        executions: executions(30),
      }),
      factsOf({
        unit: unitOf({
          id: 'interrupted',
          status: 'interrupted',
          outcome: 'interrupted',
          endedAt: null,
        }),
        executions: executions(40),
      }),
      factsOf({
        unit: unitOf({ id: 'running', status: 'active', outcome: 'running', endedAt: null }),
        executions: executions(50),
      }),
    ])
    const measures = unitMeasuresOf(list)
    expect(measures.runs.count).toBe(5)
    expect(measures.runMs).toMatchObject({ n: 1, p50: 10 * MIN, p90: 10 * MIN })
    expect(measures.runMs.total).toBe((10 + 20 + 30 + 40 + 50) * MIN)
    expect(observationMetricValue(measures, 'runMsTotal')).toBe(150 * MIN)
    // Calls at part grain: the same rule.
    const calls = {
      grain: 'part',
      runsAre: 'calls',
      usage: 'calls',
      gates: false,
      wrapperKey: null,
    } as const
    const byCalls = mergedMeasuresOf(
      [
        samplesOf(
          numbersOf([
            factsOf({ unit: unitOf({ id: 'a' }), usage: [callOf({ durationMs: 3 * MIN })] }),
            factsOf({
              unit: unitOf({ id: 'b', status: 'failed', outcome: 'failed' }),
              usage: [callOf({ durationMs: 4 * MIN })],
            }),
          ]),
          calls,
        ),
      ],
      calls,
    )
    expect(byCalls.runMs).toMatchObject({ n: 1, p50: 3 * MIN, total: 7 * MIN })
    // Disjoint sets merged: the totals add up, the quantiles are recomputed.
    const merged = mergedMeasuresOf(
      [samplesOf(list.slice(0, 2), UNIT_MEASURES), samplesOf(list.slice(2), UNIT_MEASURES)],
      UNIT_MEASURES,
    )
    expect(merged.runMs).toEqual(measures.runMs)
  })

  test('stability counts', () => {
    const measures = unitMeasuresOf(
      numbersOf([
        factsOf({
          unit: unitOf({ id: 'a', status: 'canceled', outcome: 'canceled', limitCanceled: true }),
          executions: [execOf({ cause: 'recovery', runs: 2 })],
          manualRetries: 1,
          operations: [
            {
              action: 'task.resume',
              subjectKind: 'task',
              subjectId: 'a',
              actorUserId: 'bob',
              firstAt: 0,
              lastAt: 0,
            },
            {
              action: 'task.repair',
              subjectKind: 'task',
              subjectId: 'a',
              actorUserId: 'bob',
              firstAt: 1,
              lastAt: 1,
            },
          ],
        }),
      ]),
    )
    expect(measures.stability).toEqual({
      recoveries: 2,
      manualRetries: 1,
      limitCancellations: 1,
      repairs: 2,
    })
  })
})

describe('RFC-630 human gates', () => {
  test('own closed, non-void rounds per kind, with decisions, rejections and first rounds', () => {
    const measures = unitMeasuresOf(
      numbersOf([
        factsOf({
          gates: [
            gateOf({ instanceKey: 'r1', openedAt: HOUR, closedAt: 2 * HOUR, outcome: 'iterated' }),
            gateOf({ instanceKey: 'r1', ordinal: 2, openedAt: 3 * HOUR, closedAt: 3.5 * HOUR }),
            gateOf({ instanceKey: 'r2', openedAt: 4 * HOUR, closedAt: 6 * HOUR }),
            // A void round is waiting time only; an open one is not closed yet.
            gateOf({
              instanceKey: 'r2',
              ordinal: 0,
              void: true,
              openedAt: 4 * HOUR,
              closedAt: 5 * HOUR,
            }),
            gateOf({ instanceKey: 'r3', openedAt: 8 * HOUR, closedAt: null, outcome: null }),
            gateOf({
              kind: 'completion',
              stageKey: 'leader',
              instanceKey: 'completion',
              openedAt: 6 * HOUR,
              closedAt: 7 * HOUR,
              outcome: 'rejected',
            }),
            gateOf({
              kind: 'clarify',
              stageKey: 'ask',
              instanceKey: 'ask',
              openedAt: 7 * HOUR,
              closedAt: 7.5 * HOUR,
              outcome: 'continue',
            }),
            // Inherited from a task this unit started: waiting only.
            gateOf({ instanceKey: 'child\u0000r', inherited: true, childTaskId: 'child' }),
          ],
        }),
      ]),
    )
    expect(measures.gates).toEqual([
      {
        kind: 'review',
        rounds: 3,
        waitMs: { n: 3, p50: HOUR, p90: 2 * HOUR, mean: (3.5 * HOUR) / 3 },
        waitTotalMs: 3.5 * HOUR,
        judged: 3,
        rejected: 1,
      },
      {
        kind: 'clarify',
        rounds: 1,
        waitMs: { n: 1, p50: HOUR / 2, p90: HOUR / 2, mean: HOUR / 2 },
        waitTotalMs: HOUR / 2,
        judged: 0,
        rejected: 0,
      },
      {
        kind: 'completion',
        rounds: 1,
        waitMs: { n: 1, p50: HOUR, p90: HOUR, mean: HOUR },
        waitTotalMs: HOUR,
        judged: 1,
        rejected: 1,
      },
    ])
    expect(measures.gateWaitMs).toEqual({
      n: 5,
      p50: HOUR,
      p90: 2 * HOUR,
      mean: HOUR,
      total: 5 * HOUR,
    })
    expect(measures.review).toEqual({ firstRounds: 2, firstPassed: 1 })
    expect(measures.clarify).toEqual({ units: 1, rounds: 1 })
    expect(observationMetricValue(measures, 'reviewRejectRate')).toBe(1 / 3)
    expect(observationMetricValue(measures, 'gateRejectRate')).toBe(2 / 4)
    expect(observationMetricValue(measures, 'reviewFirstPassRate')).toBe(1 / 2)
  })
})

describe('RFC-630 merging', () => {
  const groupA = () =>
    numbersOf([
      factsOf({
        unit: unitOf({ id: 'a1', endedAt: HOUR, autoMs: HOUR / 2 }),
        usage: [callOf({ tokenClasses: tokens(10, 1), costNano: 7 })],
        executions: [execOf({ activeMs: 3 * MIN })],
        failureCodes: [{ stageKey: 'design', code: 'x', runs: 1 }],
      }),
      factsOf({
        unit: unitOf({ id: 'a2', endedAt: 2 * HOUR, autoMs: HOUR }),
        gates: [gateOf({ openedAt: 0, closedAt: HOUR / 4 })],
      }),
    ])
  const groupB = () =>
    numbersOf([
      factsOf({
        unit: unitOf({ id: 'b1', endedAt: 9 * HOUR, autoMs: 2 * HOUR }),
        usage: [callOf({ cause: 'system', systemKind: 'commit-push', tokenClasses: tokens(5) })],
        failureCodes: [{ stageKey: 'design', code: 'x', runs: 2 }],
      }),
      factsOf({ unit: unitOf({ id: 'b2', status: 'failed', outcome: 'failed' }) }),
    ])

  test('two disjoint sets add up to the measures of their union', () => {
    expect(
      mergedMeasuresOf(
        [samplesOf(groupA(), UNIT_MEASURES), samplesOf(groupB(), UNIT_MEASURES)],
        UNIT_MEASURES,
      ),
    ).toEqual(unitMeasuresOf([...groupA(), ...groupB()]))
  })

  test('the quantiles of a merged set are recomputed, not averaged', () => {
    const merged = mergedMeasuresOf(
      [samplesOf(groupA(), UNIT_MEASURES), samplesOf(groupB(), UNIT_MEASURES)],
      UNIT_MEASURES,
    )
    // Lead times 1 h, 2 h | 9 h: the median of the three is 2 h (not the mean of 1 h and 9 h).
    expect(unitMeasuresOf(groupA()).lead!.p50).toBe(HOUR)
    expect(unitMeasuresOf(groupB()).lead!.p50).toBe(9 * HOUR)
    expect(merged.lead).toMatchObject({ n: 3, p50: 2 * HOUR, p90: 9 * HOUR })
  })
})
