// RFC-630 — response builders for the observation page tests (rfc630-observation-page,
// rfc630-observation-records, rfc630-observation-breakdown). Every builder returns a complete,
// self-consistent response of the frozen HTTP contract (packages/shared/src/schemas/observability.ts)
// that a test overrides field by field.
//
// RFC-633: every response carries its coverage (complete, caught up, version 1 by default); the
// lists of "right now" and the resolved alerts are pages; nothing is `partial` or `truncated`.
import {
  PROCESS_CAUSE_GROUPS,
  type ObservationAlert,
  type ObservationAlertPage,
  type ObservationBreakdown,
  type ObservationBreakdownRow,
  type ObservationCallPage,
  type ObservationCallRow,
  type ObservationCoverage,
  type ObservationJob,
  type ObservationLive,
  type ObservationMeasures,
  type ObservationScopeEcho,
  type ObservationScopes,
  type ObservationSummary,
  type ObservationUnitPage,
  type ObservationUnitRow,
  type ObservationWaitingRow,
  type ProcessDataNote,
  type ProcessStat,
} from '@agent-workflow/shared'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
/** ¥1 in nano-yuan. */
export const YUAN = 1_000_000_000

export const stat = (p50: number | null, p90: number | null = p50, n = 3): ProcessStat => ({
  n: p50 === null ? 0 : n,
  p50,
  p90,
  mean: p50,
})

/** Measures of whole runs: ten units, ¥2, 2,000 tokens. */
export function measures(over: Partial<ObservationMeasures> = {}): ObservationMeasures {
  return {
    units: 10,
    statuses: { succeeded: 6, failed: 2, canceled: 1, interrupted: 0, active: 1 },
    tokens: { input: 1000, cacheRead: 500, cacheWrite: 100, output: 400 },
    costNano: 2 * YUAN,
    calls: 20,
    endedCalls: 19,
    failedCalls: 1,
    incompleteCalls: 0,
    unpricedCalls: 0,
    perUnit: { sample: 9, tokens: 1800, costNano: 1.8 * YUAN },
    lead: stat(2 * HOUR, 5 * HOUR, 6),
    time: {
      sample: 6,
      leadMs: 12 * HOUR,
      autoMs: 4 * HOUR,
      waitMs: 6 * HOUR,
      otherMs: 2 * HOUR,
      waits: [{ kind: 'review', ms: 6 * HOUR }],
    },
    firstPass: { sample: 6, passed: 3 },
    interventions: { sample: 9, gates: 4, manualRetries: 1, operations: 2 },
    causes: PROCESS_CAUSE_GROUPS.map((cause) => ({
      cause,
      tokens: cause === 'first' ? 1600 : cause === 'review-rework' ? 400 : 0,
      costNano: cause === 'first' ? 1.6 * YUAN : cause === 'review-rework' ? 0.4 * YUAN : 0,
      runs: cause === 'first' ? 25 : cause === 'review-rework' ? 5 : 0,
      activeMs: cause === 'first' ? 3 * HOUR : cause === 'review-rework' ? HOUR : 0,
    })),
    system: [],
    runs: { count: 30, ended: 29, failed: 3, retries: 2, interrupted: 1 },
    runMs: { ...stat(20 * MINUTE, 40 * MINUTE, 9), total: 4 * HOUR },
    failureCodes: [{ code: 'E_TIMEOUT', runs: 2 }],
    gates: [
      {
        kind: 'review',
        rounds: 4,
        waitMs: stat(30 * MINUTE, 2 * HOUR, 4),
        waitTotalMs: 6 * HOUR,
        judged: 4,
        rejected: 1,
      },
    ],
    gateWaitMs: { ...stat(30 * MINUTE, 2 * HOUR, 4), total: 6 * HOUR },
    review: { firstRounds: 3, firstPassed: 2 },
    clarify: { units: 1, rounds: 2 },
    stability: { recoveries: 1, manualRetries: 1, limitCancellations: 0, repairs: 0 },
    ...over,
  }
}

/** Measures of a part of each run: what only whole runs have is null. */
export function partMeasures(over: Partial<ObservationMeasures> = {}): ObservationMeasures {
  return measures({
    statuses: null,
    perUnit: null,
    lead: null,
    time: null,
    firstPass: null,
    interventions: null,
    review: null,
    clarify: null,
    stability: null,
    ...over,
  })
}

export function note(over: Partial<ProcessDataNote> = {}): ProcessDataNote {
  return {
    units: 10,
    unitsWithoutUsage: 0,
    unitsWithoutRuntime: 0,
    runsWithoutCause: 0,
    usageLowerBound: false,
    unpriced: false,
    ...over,
  }
}

/** RFC-633: statistics that are complete and caught up, at version 1 of their scope. */
export function coverage(over: Partial<ObservationCoverage> = {}): ObservationCoverage {
  return {
    coveredFrom: 0,
    complete: true,
    backfill: { done: 100, total: 100 },
    lagMs: null,
    failedUnits: 0,
    unfinishedProjected: true,
    version: 1,
    ...over,
  }
}

/** RFC-633: one page of a list, the whole list when nothing else is said. */
export function listPage<T>(
  items: readonly T[],
  over: Partial<{ total: number; page: number; pageSize: number }> = {},
): { items: readonly T[]; total: number; page: number; pageSize: number } {
  return { items, total: items.length, page: 1, pageSize: 50, ...over }
}

export const alertPage = (
  items: readonly ObservationAlert[],
  over: Partial<Omit<ObservationAlertPage, 'items'>> = {},
): ObservationAlertPage => listPage(items, over)

export const waitingPage = (
  items: readonly ObservationWaitingRow[],
  over: Partial<{ total: number; page: number; pageSize: number }> = {},
): ObservationLive['waiting'] => listPage(items, over)

/** RFC-633: a statistic job, pending unless said otherwise. */
export function job(over: Partial<ObservationJob> = {}): ObservationJob {
  return {
    id: 'job-1',
    state: 'pending',
    progress: { done: 0, total: 0, step: null },
    createdAt: 1_800_000_000_000,
    startedAt: null,
    finishedAt: null,
    expiresAt: null,
    stale: false,
    result: null,
    error: null,
    ...over,
  }
}

export function echo(over: Partial<ObservationScopeEcho> = {}): ObservationScopeEcho {
  return { type: null, capability: null, unit: null, only: null, ...over }
}

export function row(
  key: string,
  over: Partial<ObservationBreakdownRow> = {},
): ObservationBreakdownRow {
  return { key, label: null, sub: null, drill: true, measures: measures(), ...over }
}

export function breakdown(
  dimension: ObservationBreakdown['dimension'],
  rows: readonly ObservationBreakdownRow[],
  over: Partial<ObservationBreakdown> = {},
): ObservationBreakdown {
  return { dimension, rows, countsAdditive: true, ...over }
}

export function summary(over: Partial<ObservationSummary> = {}): ObservationSummary {
  return {
    asOf: 1_800_000_000_000,
    scope: echo(),
    viewerScope: 'all',
    identities: [],
    coverage: coverage(),
    from: 1_797_408_000_000,
    to: 1_800_000_000_000,
    note: note(),
    grain: 'unit',
    runsAre: 'executions',
    notApplicable: {},
    totals: measures(),
    baseline: null,
    compare: { mode: 'off', split: null, baselineUnits: 0 },
    trend: { bucket: 'week', points: [] },
    breakdowns: {},
    candidates: {},
    gates: {
      review: null,
      clarify: null,
      mindmap: null,
      completion: null,
      planConfirm: null,
      people: [],
    },
    capability: null,
    invoked: null,
    hints: [],
    resolvedAlerts: alertPage([]),
    revisions: [],
    ...over,
  }
}

export function scopes(over: Partial<ObservationScopes> = {}): ObservationScopes {
  return {
    asOf: 1_800_000_000_000,
    from: 1_797_408_000_000,
    to: 1_800_000_000_000,
    viewerScope: 'all',
    coverage: coverage(),
    types: [
      {
        type: 'workflow',
        units: 10,
        capabilities: [
          { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false, units: 10 },
        ],
      },
      { type: 'workgroup', units: 0, capabilities: [] },
      { type: 'digital-employee', units: 0, capabilities: [] },
      { type: 'agent', units: 0, capabilities: [] },
      { type: 'platform', units: 3, capabilities: [] },
    ],
    recentUnits: null,
    revisions: null,
    ...over,
  }
}

export function live(over: Partial<ObservationLive> = {}): ObservationLive {
  return {
    asOf: 1_800_000_000_000,
    scope: echo(),
    viewerScope: 'all',
    identities: [],
    coverage: coverage(),
    counts: { running: 2, waiting: 1, interrupted: 0, openAlerts: 0 },
    longestWaitMs: 3 * HOUR,
    waiting: waitingPage([]),
    alerts: alertPage([]),
    ...over,
  }
}

export function unitRow(over: Partial<ObservationUnitRow> = {}): ObservationUnitRow {
  return {
    unitId: 'task-1',
    taskId: 'task-1',
    name: '实现登录',
    status: 'succeeded',
    outcome: 'done',
    origin: 'manual',
    ownerUserId: 'u-1',
    revision: 3,
    startedAt: 1_799_000_000_000,
    endedAt: 1_799_003_600_000,
    leadMs: HOUR,
    autoMs: 40 * MINUTE,
    waits: [{ kind: 'review', ms: 15 * MINUTE }],
    otherMs: 5 * MINUTE,
    tokens: 12_400,
    costNano: 1.5 * YUAN,
    usageLowerBound: false,
    unpriced: false,
    gateRounds: [
      { kind: 'review', rounds: 2 },
      { kind: 'clarify', rounds: 1 },
    ],
    autoRetries: 1,
    manualRetries: 0,
    firstPass: false,
    rounds: null,
    assignments: null,
    completionRejections: null,
    capped: false,
    rework: [],
    type: 'workflow',
    capability: { type: 'workflow', id: 'wf-1', name: '需求开发', deleted: false },
    waiting: false,
    calls: 7,
    tokenClasses: { input: 8000, cacheRead: 3000, cacheWrite: 400, output: 1000 },
    interventions: 3,
    archived: false,
    ...over,
  }
}

export function unitPage(
  items: readonly ObservationUnitRow[],
  over: Partial<ObservationUnitPage> = {},
): ObservationUnitPage {
  return {
    asOf: 1_800_000_000_000,
    scope: echo(),
    viewerScope: 'all',
    identities: [{ id: 'u-1', username: 'lin', displayName: '林' }],
    coverage: coverage(),
    from: 1_797_408_000_000,
    to: 1_800_000_000_000,
    items,
    total: items.length,
    page: 1,
    pageSize: 25,
    stageLabels: {},
    ...over,
  }
}

export function callRow(over: Partial<ObservationCallRow> = {}): ObservationCallRow {
  return {
    id: 'call-1',
    purpose: 'task',
    taskId: 'task-1',
    systemKind: null,
    systemLabel: null,
    nodeRunId: 'nr-1',
    nodeId: 'code',
    attempt: 2,
    agentId: 'agent-1',
    agentName: 'coder',
    runtimeId: 'rt-1',
    runtimeName: 'Claude 主力',
    protocol: 'claude-code',
    status: 'done',
    startedAt: 1_799_000_000_000,
    endedAt: 1_799_000_090_000,
    usageState: 'complete',
    costState: 'priced',
    input: 123_456,
    cacheRead: 7_890,
    cacheWrite: 1_200,
    output: 4_321,
    reasoning: 0,
    costNano: 0.25 * YUAN,
    models: [
      {
        model: 'opus',
        input: 123_456,
        cacheRead: 7_890,
        cacheWrite: 1_200,
        output: 4_321,
        reasoning: 0,
        costNano: 0.25 * YUAN,
      },
    ],
    unit: { type: 'workflow', id: 'task-1', name: '实现登录' },
    capabilityName: '需求开发',
    stageKey: 'code',
    stageLabel: '编码',
    cause: 'auto-retry',
    ...over,
  }
}

export function callPage(
  items: readonly ObservationCallRow[],
  over: Partial<ObservationCallPage> = {},
): ObservationCallPage {
  return {
    asOf: 1_800_000_000_000,
    scope: echo(),
    viewerScope: 'all',
    identities: [],
    coverage: coverage(),
    items,
    total: items.length,
    page: 1,
    pageSize: 50,
    ...over,
  }
}
