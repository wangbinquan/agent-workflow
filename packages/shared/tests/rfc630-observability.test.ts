// RFC-630 (design/RFC-630-observability-scope-aspect-navigation, design §4) — locks the
// pure rules both the backend and the page read from one place: where an "only" filter is
// offered, which dimensions a scope is broken down by, how a time range is cut into
// buckets, how a model key is encoded, and the one definition of every headline number.
//
// Why this file exists: the page is "one scope, seven aspects, the same measures
// everywhere". If the backend and the page each kept their own copy of these rules, a
// breakdown row would stop matching the summary it drills into, and the time buckets of a
// custom range would be labelled differently from how they were aggregated.
import { describe, expect, test } from 'bun:test'
import {
  OBSERVATION_AGENT_HINTS,
  OBSERVATION_BUCKET_MS,
  OBSERVATION_DIMENSIONS,
  OBSERVATION_HINT_ASPECT,
  OBSERVATION_HINT_GATE,
  OBSERVATION_METRIC_BETTER,
  OBSERVATION_METRIC_IDS,
  OBSERVATION_ONLY_KINDS,
  OBSERVATION_RATE_METRICS,
  OBSERVATION_TREND_METRICS,
  OBSERVATION_TYPES,
  ObservationActualQuerySchema,
  ObservationLiveQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitParamsSchema,
  ObservationUnitsQuerySchema,
  PROCESS_GATE_KINDS,
  PROCESS_HINT_IDS,
  PROCESS_SYSTEM_WORK_KINDS,
  type ObservationMeasures,
  type ObservationOnlyKind,
  type ObservationPosition,
  type ObservationType,
  observationActualBucket,
  observationActualOffered,
  observationAgentKey,
  observationBucketStart,
  observationBucketsOf,
  observationDimensionsOf,
  observationGrain,
  observationLevel,
  observationMetricValue,
  observationModelKey,
  observationOnlyAllowed,
  observationTrendBucket,
  parseObservationModelKey,
} from '../src'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const at = (
  type: ObservationType | null,
  capability: string | null = null,
  unit: string | null = null,
): ObservationPosition => ({ type, capability, unit })

describe('RFC-630 scope', () => {
  test('the level follows the deepest part of the position', () => {
    expect(observationLevel(at(null))).toBe('all')
    expect(observationLevel(at('workflow'))).toBe('type')
    expect(observationLevel(at('workflow', 'wf'))).toBe('capability')
    expect(observationLevel(at('workflow', 'wf', 'task'))).toBe('unit')
    // A unit link may omit the capability.
    expect(observationLevel(at('workflow', null, 'task'))).toBe('unit')
  })

  test('numbers are about a part of each run only under a part filter, and always for platform calls', () => {
    expect(observationGrain(at(null), null)).toBe('unit')
    expect(observationGrain(at('workflow', 'wf'), { kind: 'origin', key: 'manual' })).toBe('unit')
    expect(observationGrain(at('workflow', 'wf'), { kind: 'version', key: '3' })).toBe('unit')
    for (const kind of ['stage', 'agent', 'model', 'cause', 'system'] as const) {
      expect(observationGrain(at('workflow', 'wf'), { kind, key: 'x' }), kind).toBe('part')
    }
    expect(observationGrain(at('platform'), null)).toBe('part')
  })

  // proposal §4.3, one line per cell that is not obvious.
  const table: readonly [ObservationPosition, ObservationOnlyKind, boolean][] = [
    [at(null), 'stage', false],
    [at('workflow'), 'stage', false],
    [at('workflow', 'wf'), 'stage', true],
    [at('workflow', 'wf', 't'), 'stage', true],
    [at('workgroup', 'wg'), 'stage', true],
    [at('digital-employee', 'de'), 'stage', true],
    [at('agent', 'a'), 'stage', false],
    [at('agent', 'a', 't'), 'stage', false],
    [at('platform', 'memory-distill'), 'stage', false],
    [at(null), 'agent', true],
    [at('platform'), 'agent', true],
    [at('workflow', 'wf', 't'), 'model', true],
    [at(null), 'cause', true],
    [at('platform'), 'cause', false],
    [at(null), 'system', true],
    [at('platform'), 'system', false],
    [at(null), 'origin', true],
    [at('workflow', 'wf'), 'origin', true],
    [at('workflow', 'wf', 't'), 'origin', false],
    [at('platform'), 'origin', false],
    [at(null), 'owner', true],
    [at('workflow', 'wf', 't'), 'owner', false],
    [at('platform'), 'owner', false],
    [at(null), 'version', false],
    [at('workflow'), 'version', false],
    [at('workflow', 'wf'), 'version', true],
    [at('digital-employee', 'de'), 'version', true],
    [at('workgroup', 'wg'), 'version', false],
    [at('agent', 'a'), 'version', false],
    [at('workflow', 'wf', 't'), 'version', false],
  ]
  test.each(table)('only %j by %s is offered: %s', (position, kind, allowed) => {
    expect(observationOnlyAllowed(position, kind, 'all')).toBe(allowed)
  })

  test('the owner filter needs the right to read every task; nothing else depends on it', () => {
    expect(observationOnlyAllowed(at(null), 'owner', 'own')).toBe(false)
    for (const kind of OBSERVATION_ONLY_KINDS) {
      if (kind === 'owner') continue
      for (const position of [at(null), at('workflow', 'wf'), at('workflow', 'wf', 't')]) {
        expect(observationOnlyAllowed(position, kind, 'own'), kind).toBe(
          observationOnlyAllowed(position, kind, 'all'),
        )
      }
    }
  })

  test('dimensions: positions are offered above their own level, the active filter is left out', () => {
    expect(observationDimensionsOf(at(null), null, 'all')).toEqual([
      'type',
      'capability',
      'agent',
      'model',
      'cause',
      'system',
      'origin',
      'owner',
    ])
    expect(observationDimensionsOf(at('workflow'), null, 'own')).toEqual([
      'capability',
      'agent',
      'model',
      'cause',
      'system',
      'origin',
    ])
    expect(
      observationDimensionsOf(at('workflow', 'wf'), { kind: 'agent', key: 'a' }, 'all'),
    ).toEqual(['stage', 'model', 'cause', 'system', 'origin', 'owner', 'version'])
    // One unit: only the parts of a run are left.
    expect(observationDimensionsOf(at('workflow', 'wf', 't'), null, 'all')).toEqual([
      'stage',
      'agent',
      'model',
      'cause',
      'system',
    ])
    expect(observationDimensionsOf(at('agent', 'a', 't'), null, 'all')).toEqual([
      'agent',
      'model',
      'cause',
      'system',
    ])
    expect(observationDimensionsOf(at('platform'), null, 'all')).toEqual([
      'capability',
      'agent',
      'model',
    ])
    for (const dimension of observationDimensionsOf(at(null), null, 'all')) {
      expect(OBSERVATION_DIMENSIONS).toContain(dimension)
    }
  })

  // Implementation gate, finding A4: the sessions of commit and push and of conflict resolution
  // record their calls as system work of their kind (`taskAgentRun.ts`), so every kind is a filter
  // of the call ledger; platform calls are counted by their own start already, so they have none.
  test('actual spend exists where the call ledger alone can answer', () => {
    expect(observationActualOffered(at(null), null)).toBe(true)
    expect(observationActualOffered(at('workflow'), null)).toBe(true)
    expect(observationActualOffered(at('workflow', 'wf'), null)).toBe(true)
    // One unit has no window.
    expect(observationActualOffered(at('workflow', 'wf', 't'), null)).toBe(false)
    for (const kind of ['agent', 'model', 'origin', 'owner', 'version'] as const)
      expect(observationActualOffered(at('workflow', 'wf'), { kind, key: 'x' }), kind).toBe(true)
    // A stage and a cause are told apart by executions.
    expect(observationActualOffered(at('workflow', 'wf'), { kind: 'stage', key: 'n' })).toBe(false)
    expect(observationActualOffered(at(null), { kind: 'cause', key: 'first' })).toBe(false)
    // Every kind of system work, the platform's sessions inside a task included.
    for (const key of [...PROCESS_SYSTEM_WORK_KINDS, 'intent', 'runtime-smoke'])
      for (const position of [at(null), at('workflow'), at('workflow', 'wf')])
        expect(
          [key, observationActualOffered(position, { kind: 'system', key })],
          JSON.stringify(position),
        ).toEqual([key, true])
    // Platform calls: not with any filter, not for one kind of them.
    expect(observationActualOffered(at('platform'), null)).toBe(false)
    expect(observationActualOffered(at('platform', 'memory-distill'), null)).toBe(false)
    for (const kind of ['agent', 'model'] as const)
      expect(observationActualOffered(at('platform'), { kind, key: 'x' }), kind).toBe(false)
  })

  test('agent and model keys', () => {
    expect(observationAgentKey('01AGENT', 'coder')).toBe('01AGENT')
    expect(observationAgentKey(null, 'coder')).toBe('~coder')
    expect(observationAgentKey('', 'coder')).toBe('~coder')
    for (const [runtime, model] of [
      ['01RUNTIME', 'claude-sonnet'],
      ['builtin:opencode', 'anthropic/claude-3.5:beta'],
      ['a/b', 'c%2Fd'],
      ['x', ''],
    ] as const) {
      const key = observationModelKey(runtime, model)
      expect(key.split('/')).toHaveLength(2)
      expect(parseObservationModelKey(key)).toEqual({ runtimeKey: runtime, model })
    }
    expect(parseObservationModelKey('no-separator')).toBeNull()
    expect(parseObservationModelKey('a/b/c')).toBeNull()
    expect(parseObservationModelKey('%E0%A4%A/x')).toBeNull()
  })
})

describe('RFC-630 time buckets', () => {
  test('the four presets keep the buckets they had', () => {
    expect([DAY, 7 * DAY, 30 * DAY, 90 * DAY].map(observationTrendBucket)).toEqual([
      '3h',
      'day',
      'week',
      'week',
    ])
    expect([DAY, 7 * DAY, 30 * DAY, 90 * DAY].map(observationActualBucket)).toEqual([
      '3h',
      'day',
      'day',
      'week',
    ])
  })

  test('a custom range picks its bucket by its length, at the stated limits', () => {
    expect(observationTrendBucket(12 * HOUR)).toBe('1h')
    expect(observationTrendBucket(12 * HOUR + 1)).toBe('3h')
    expect(observationTrendBucket(4 * DAY)).toBe('3h')
    expect(observationTrendBucket(4 * DAY + 1)).toBe('day')
    expect(observationTrendBucket(14 * DAY)).toBe('day')
    expect(observationTrendBucket(14 * DAY + 1)).toBe('week')
    expect(observationActualBucket(12 * HOUR)).toBe('1h')
    expect(observationActualBucket(4 * DAY + 1)).toBe('day')
    expect(observationActualBucket(62 * DAY)).toBe('day')
    expect(observationActualBucket(62 * DAY + 1)).toBe('week')
    // The longest window stays readable: at most 62 daily or 54 weekly columns.
    expect(366 / 7).toBeLessThan(54)
  })

  test('buckets are aligned to local time', () => {
    // 2026-11-27 10:30 UTC is 18:30 at UTC+8, a Friday.
    const time = Date.UTC(2026, 10, 27, 10, 30)
    expect(observationBucketStart(time, '1h', 480)).toBe(Date.UTC(2026, 10, 27, 10, 0))
    // 18:00 local is a three-hour boundary.
    expect(observationBucketStart(time, '3h', 480)).toBe(Date.UTC(2026, 10, 27, 10, 0))
    // Local midnight of the 27th is 16:00 UTC of the 26th.
    expect(observationBucketStart(time, 'day', 480)).toBe(Date.UTC(2026, 10, 26, 16, 0))
    // Monday the 23rd, local midnight.
    expect(observationBucketStart(time, 'week', 480)).toBe(Date.UTC(2026, 10, 22, 16, 0))
    // A Monday is its own week start; a Sunday belongs to the week before.
    expect(observationBucketStart(Date.UTC(2026, 10, 23, 0, 0), 'week', 0)).toBe(
      Date.UTC(2026, 10, 23),
    )
    expect(observationBucketStart(Date.UTC(2026, 10, 22, 23, 59), 'week', 0)).toBe(
      Date.UTC(2026, 10, 16),
    )
    // West of UTC, and before the epoch's first Monday.
    expect(observationBucketStart(Date.UTC(2026, 10, 27, 2, 0), 'day', -480)).toBe(
      Date.UTC(2026, 10, 26, 8, 0),
    )
    expect(observationBucketStart(0, 'week', 0)).toBe(Date.UTC(1969, 11, 29))
  })

  test('the buckets of a window cover it without gaps; the ends may be partial', () => {
    const from = Date.UTC(2026, 10, 10, 5, 0)
    const to = Date.UTC(2026, 10, 15, 5, 0)
    const buckets = observationBucketsOf(from, to, 'day', 0)
    expect(buckets).toHaveLength(6)
    expect(buckets[0]!.start).toBe(Date.UTC(2026, 10, 10))
    expect(buckets.at(-1)!.end).toBe(Date.UTC(2026, 10, 16))
    for (let index = 1; index < buckets.length; index++) {
      expect(buckets[index]!.start).toBe(buckets[index - 1]!.end)
      expect(buckets[index]!.end - buckets[index]!.start).toBe(OBSERVATION_BUCKET_MS.day)
    }
    // An aligned window has no partial bucket.
    expect(
      observationBucketsOf(Date.UTC(2026, 10, 10), Date.UTC(2026, 10, 15), 'day', 0),
    ).toHaveLength(5)
    expect(observationBucketsOf(from, from + 8 * HOUR, '1h', 0)).toHaveLength(8)
  })
})

describe('RFC-630 hints', () => {
  test('every hint leads to an aspect, and a fixed gate kind is a real one', () => {
    expect(Object.keys(OBSERVATION_HINT_ASPECT).sort()).toEqual([...PROCESS_HINT_IDS].sort())
    expect(PROCESS_HINT_IDS).toHaveLength(14)
    for (const [id, kind] of Object.entries(OBSERVATION_HINT_GATE)) {
      expect(PROCESS_HINT_IDS).toContain(id as (typeof PROCESS_HINT_IDS)[number])
      expect(PROCESS_GATE_KINDS).toContain(kind)
      expect(OBSERVATION_HINT_ASPECT[id as keyof typeof OBSERVATION_HINT_GATE]).toBe('human')
    }
    for (const id of OBSERVATION_AGENT_HINTS) expect(PROCESS_HINT_IDS).toContain(id)
    // Rules about reviews, loops, workgroups and digital employees do not apply to agent tasks.
    for (const id of [
      'output-rejected',
      'rework-cost',
      'loop-capped',
      'coordination-high',
      'completion-rejected',
      'human-delivery-slow',
      'blocked-high',
      'work-item-repeated',
    ] as const) {
      expect(OBSERVATION_AGENT_HINTS).not.toContain(id)
    }
  })
})

const stat = (p50: number | null, p90: number | null = p50, n = p50 === null ? 0 : 3) => ({
  n,
  p50,
  p90,
  mean: p50,
})

const measures = (patch: Partial<ObservationMeasures> = {}): ObservationMeasures => ({
  units: 10,
  statuses: { succeeded: 6, failed: 1, canceled: 1, interrupted: 1, active: 1 },
  tokens: { input: 100, cacheRead: 600, cacheWrite: 100, output: 200 },
  costNano: 4_000,
  calls: 20,
  endedCalls: 19,
  failedCalls: 2,
  incompleteCalls: 0,
  unpricedCalls: 0,
  perUnit: { sample: 8, tokens: 800, costNano: 3_200 },
  lead: stat(60_000, 600_000, 6),
  time: { sample: 6, leadMs: 1_000, autoMs: 300, waitMs: 600, otherMs: 100, waits: [] },
  firstPass: { sample: 6, passed: 3 },
  interventions: { sample: 8, gates: 10, manualRetries: 1, operations: 1 },
  causes: [
    { cause: 'first', tokens: 600, costNano: 2_400, runs: 14, activeMs: 700 },
    { cause: 'review-rework', tokens: 150, costNano: 600, runs: 3, activeMs: 150 },
    { cause: 'clarify-rerun', tokens: 50, costNano: 200, runs: 1, activeMs: 50 },
    { cause: 'auto-retry', tokens: 50, costNano: 200, runs: 1, activeMs: 50 },
    { cause: 'other-rerun', tokens: 50, costNano: 200, runs: 1, activeMs: 50 },
    { cause: 'system', tokens: 100, costNano: 400, runs: 0, activeMs: 0 },
  ],
  system: [{ kind: 'commit-push', tokens: 100, costNano: 400, calls: 2 }],
  runs: { count: 20, ended: 18, failed: 2, retries: 1, interrupted: 1 },
  runMs: { ...stat(5_000, 9_000), total: 100_000 },
  failureCodes: [{ code: 'runner-timeout', runs: 2 }],
  gates: [
    {
      kind: 'review',
      rounds: 8,
      waitMs: stat(1_000, 4_000, 8),
      waitTotalMs: 12_000,
      judged: 8,
      rejected: 2,
    },
    {
      kind: 'clarify',
      rounds: 4,
      waitMs: stat(500, 900, 4),
      waitTotalMs: 2_400,
      judged: 0,
      rejected: 0,
    },
    {
      kind: 'completion',
      rounds: 2,
      waitMs: stat(100, 100, 2),
      waitTotalMs: 200,
      judged: 2,
      rejected: 1,
    },
  ],
  gateWaitMs: { ...stat(800, 3_000, 14), total: 14_600 },
  review: { firstRounds: 5, firstPassed: 4 },
  clarify: { units: 3, rounds: 4 },
  stability: { recoveries: 1, manualRetries: 1, limitCancellations: 0, repairs: 0 },
  ...patch,
})

describe('RFC-630 headline numbers', () => {
  test('every metric says which way is better, and every rate is a known metric', () => {
    expect(Object.keys(OBSERVATION_METRIC_BETTER).sort()).toEqual(
      [...OBSERVATION_METRIC_IDS].sort(),
    )
    for (const id of OBSERVATION_RATE_METRICS) expect(OBSERVATION_METRIC_IDS).toContain(id)
    for (const id of OBSERVATION_TREND_METRICS) expect(OBSERVATION_METRIC_IDS).toContain(id)
    // Counts and the share of system work carry a direction but no verdict.
    for (const id of ['units', 'calls', 'runs', 'gateRounds', 'systemShare'] as const) {
      expect(OBSERVATION_METRIC_BETTER[id]).toBe('neutral')
    }
  })

  test('the success rate divides by ended units: interrupted and active ones are left out', () => {
    expect(observationMetricValue(measures(), 'successRate')).toBe(6 / 8)
    expect(observationMetricValue(measures(), 'interruptedUnits')).toBe(1)
    expect(
      observationMetricValue(
        measures({ statuses: { succeeded: 0, failed: 0, canceled: 0, interrupted: 2, active: 3 } }),
        'successRate',
      ),
    ).toBeNull()
  })

  test('tokens are the four classes; per-unit numbers divide by their own sample', () => {
    const m = measures()
    expect(observationMetricValue(m, 'tokens')).toBe(1_000)
    expect(observationMetricValue(m, 'tokensPerUnit')).toBe(100)
    expect(observationMetricValue(m, 'costNanoPerUnit')).toBe(400)
    expect(observationMetricValue(m, 'costNanoPerRun')).toBe(200)
    expect(observationMetricValue(m, 'interventionsPerUnit')).toBe(12 / 8)
    expect(observationMetricValue(m, 'runsPerUnit')).toBe(2)
  })

  test('time shares come from the same sample and add up to one', () => {
    const m = measures()
    const shares = (['flowEfficiency', 'waitShare', 'otherShare'] as const).map(
      (id) => observationMetricValue(m, id)!,
    )
    expect(shares).toEqual([0.3, 0.6, 0.1])
    expect(shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12)
    expect(observationMetricValue(m, 'leadP50')).toBe(60_000)
    expect(observationMetricValue(m, 'leadP90')).toBe(600_000)
  })

  test('rework and retries are review rework, failed retries and other reruns; clarify reruns are not', () => {
    const m = measures()
    expect(observationMetricValue(m, 'wasteShare')).toBe(250 / 1_000)
    expect(observationMetricValue(m, 'wasteRunShare')).toBe(5 / 20)
    expect(observationMetricValue(m, 'systemShare')).toBe(100 / 1_000)
  })

  test('review numbers and gate numbers', () => {
    const m = measures()
    expect(observationMetricValue(m, 'firstPassRate')).toBe(0.5)
    expect(observationMetricValue(m, 'reviewFirstPassRate')).toBe(0.8)
    expect(observationMetricValue(m, 'reviewRejectRate')).toBe(0.25)
    // Every judged round of every kind.
    expect(observationMetricValue(m, 'gateRejectRate')).toBe(3 / 10)
    expect(observationMetricValue(m, 'gateRounds')).toBe(14)
    expect(observationMetricValue(m, 'reviewWaitP50')).toBe(1_000)
    expect(observationMetricValue(m, 'reviewWaitP90')).toBe(4_000)
    expect(observationMetricValue(m, 'clarifyAnswerP50')).toBe(500)
    expect(observationMetricValue(m, 'gateWaitP50')).toBe(800)
    expect(observationMetricValue(m, 'gateWaitTotal')).toBe(14_600)
  })

  test('run numbers: failures over ended runs, retries over all runs', () => {
    const m = measures()
    expect(observationMetricValue(m, 'runFailureRate')).toBe(2 / 18)
    expect(observationMetricValue(m, 'retryRate')).toBe(1 / 20)
    // A wrapper counts its own invocations (4 here) while its retries are those of the 20
    // runs inside it: the rate stays "retries over the runs inside", never above one.
    const wrapper = measures({
      runs: { count: 4, ended: 18, failed: 2, retries: 5, interrupted: 0 },
    })
    expect(observationMetricValue(wrapper, 'retryRate')).toBe(5 / 20)
    expect(observationMetricValue(wrapper, 'runs')).toBe(4)
    expect(observationMetricValue(m, 'runMsP50')).toBe(5_000)
    expect(observationMetricValue(m, 'runMsTotal')).toBe(100_000)
  })

  test('at part grain the numbers of whole runs have no value, and no sample is never zero', () => {
    const part = measures({
      statuses: null,
      perUnit: null,
      lead: null,
      time: null,
      firstPass: null,
      interventions: null,
      review: null,
      clarify: null,
      stability: null,
      gates: [],
      gateWaitMs: { ...stat(null), total: 0 },
    })
    for (const id of [
      'successRate',
      'succeededUnits',
      'costNanoPerUnit',
      'tokensPerUnit',
      'leadP50',
      'flowEfficiency',
      'waitShare',
      'firstPassRate',
      'reviewFirstPassRate',
      'reviewRejectRate',
      'gateRejectRate',
      'interventionsPerUnit',
      'reviewWaitP50',
      'gateWaitP50',
    ] as const) {
      expect(observationMetricValue(part, id), id).toBeNull()
    }
    // What a part still has.
    expect(observationMetricValue(part, 'units')).toBe(10)
    expect(observationMetricValue(part, 'costNano')).toBe(4_000)
    expect(observationMetricValue(part, 'runFailureRate')).toBe(2 / 18)
    const empty = measures({
      units: 0,
      tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      causes: [],
      runs: { count: 0, ended: 0, failed: 0, retries: 0, interrupted: 0 },
    })
    for (const id of [
      'wasteShare',
      'wasteRunShare',
      'systemShare',
      'runFailureRate',
      'retryRate',
      'runsPerUnit',
      'costNanoPerRun',
    ] as const) {
      expect(observationMetricValue(empty, id), id).toBeNull()
    }
  })

  test('every metric id has a definition', () => {
    for (const id of OBSERVATION_METRIC_IDS) {
      const value = observationMetricValue(measures(), id)
      expect(value === null || Number.isFinite(value), id).toBe(true)
    }
  })
})

describe('RFC-630 queries', () => {
  const window = { from: '1000', to: '2000' }

  test('a capability needs its type, and an "only" filter needs both halves', () => {
    expect(ObservationSummaryQuerySchema.safeParse(window).success).toBe(true)
    expect(ObservationSummaryQuerySchema.safeParse({ ...window, capability: 'wf' }).success).toBe(
      false,
    )
    expect(
      ObservationSummaryQuerySchema.safeParse({ ...window, type: 'workflow', capability: 'wf' })
        .success,
    ).toBe(true)
    expect(ObservationSummaryQuerySchema.safeParse({ ...window, onlyKind: 'agent' }).success).toBe(
      false,
    )
    expect(ObservationSummaryQuerySchema.safeParse({ ...window, only: 'a' }).success).toBe(false)
    expect(
      ObservationSummaryQuerySchema.safeParse({ ...window, onlyKind: 'agent', only: 'a' }).success,
    ).toBe(true)
    expect(OBSERVATION_TYPES).toHaveLength(5)
  })

  test('the window must be positive and at most 366 days; a version comparison needs its split', () => {
    expect(ObservationSummaryQuerySchema.safeParse({ from: '2000', to: '1000' }).success).toBe(
      false,
    )
    expect(ObservationSummaryQuerySchema.safeParse({ from: '5', to: '5' }).success).toBe(false)
    expect(
      ObservationActualQuerySchema.safeParse({ from: '0', to: String(366 * DAY) }).success,
    ).toBe(true)
    expect(
      ObservationActualQuerySchema.safeParse({ from: '0', to: String(366 * DAY + 1) }).success,
    ).toBe(false)
    expect(ObservationSummaryQuerySchema.safeParse({ ...window, compare: 'version' }).success).toBe(
      false,
    )
    const parsed = ObservationSummaryQuerySchema.parse({
      ...window,
      compare: 'version',
      split: '3',
    })
    expect(parsed.split).toBe(3)
    expect(parsed.tzOffset).toBe(0)
  })

  test('the unit list: defaults, the seven filters, the four sorts', () => {
    const parsed = ObservationUnitsQuerySchema.parse(window)
    expect([parsed.status, parsed.sort, parsed.direction, parsed.page]).toEqual([
      'all',
      'start',
      'desc',
      1,
    ])
    for (const status of [
      'all',
      'running',
      'waiting',
      'interrupted',
      'succeeded',
      'failed',
      'canceled',
    ]) {
      expect(ObservationUnitsQuerySchema.safeParse({ ...window, status }).success, status).toBe(
        true,
      )
    }
    expect(ObservationUnitsQuerySchema.safeParse({ ...window, status: 'active' }).success).toBe(
      false,
    )
    for (const sort of ['start', 'lead', 'cost', 'interventions']) {
      expect(ObservationUnitsQuerySchema.safeParse({ ...window, sort }).success, sort).toBe(true)
    }
    expect(ObservationUnitsQuerySchema.safeParse({ ...window, page: '0' }).success).toBe(false)
    expect(ObservationUnitsQuerySchema.parse({ ...window, q: '  login  ' }).q).toBe('login')
  })

  test('"right now" takes no window; a unit is addressed by a type that has units', () => {
    expect(ObservationLiveQuerySchema.safeParse({}).success).toBe(true)
    expect(
      ObservationLiveQuerySchema.safeParse({ type: 'workflow', capability: 'wf' }).success,
    ).toBe(true)
    expect(ObservationUnitParamsSchema.safeParse({ type: 'agent', unitId: 't' }).success).toBe(true)
    expect(ObservationUnitParamsSchema.safeParse({ type: 'platform', unitId: 't' }).success).toBe(
      false,
    )
  })
})
