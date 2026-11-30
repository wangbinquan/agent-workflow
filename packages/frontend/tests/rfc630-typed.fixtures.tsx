// RFC-630 (design/RFC-630-observability-scope-aspect-navigation) — shared fixtures of the tests
// of what only one capability type or one unit has on the observation page (package B):
// rfc630-stage-overview, rfc630-type-columns, rfc630-capability-cards and rfc630-unit-view.
// Every builder returns a complete response shape of the frozen contract with neutral defaults,
// so a test states only the numbers it is about.
import type { ReactElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type AnyRouter,
} from '@tanstack/react-router'
import { render } from '@testing-library/react'
import type {
  ObservationBreakdown,
  ObservationBreakdownRow,
  ObservationCapabilityDetail,
  ObservationCoverage,
  ObservationGateDetails,
  ObservationGateRoundRow,
  ObservationMeasures,
  ObservationSummary,
  ObservationTimelineRun,
  ObservationTimelineStage,
  ObservationTimelineWait,
  ObservationUnitDetail,
  ObservationUnitRow,
  ProcessDataNote,
  ProcessEmployeeSummary,
  ProcessStageRow,
  ProcessStat,
  ProcessWorkItemRow,
  ProcessWorkflowSummary,
  ProcessWorkgroupMemberRow,
  ProcessWorkgroupSummary,
} from '@agent-workflow/shared'

export const MIN = 60_000
export const HOUR = 60 * MIN

export const stat = (p50: number | null, p90: number | null = p50, n = 3): ProcessStat => ({
  n: p50 === null ? 0 : n,
  p50,
  p90,
  mean: p50,
})

export function measures(over: Partial<ObservationMeasures> = {}): ObservationMeasures {
  return {
    units: 10,
    statuses: { succeeded: 8, failed: 1, canceled: 0, interrupted: 0, active: 1 },
    tokens: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 500 },
    costNano: 1_000_000_000,
    calls: 10,
    endedCalls: 10,
    failedCalls: 0,
    incompleteCalls: 0,
    unpricedCalls: 0,
    perUnit: { sample: 9, tokens: 1500, costNano: 1_000_000_000 },
    lead: stat(HOUR),
    time: {
      sample: 8,
      leadMs: 8 * HOUR,
      autoMs: 4 * HOUR,
      waitMs: 3 * HOUR,
      otherMs: HOUR,
      waits: [],
    },
    firstPass: { sample: 8, passed: 4 },
    interventions: { sample: 9, gates: 9, manualRetries: 0, operations: 0 },
    causes: [{ cause: 'first', tokens: 1500, costNano: 1_000_000_000, runs: 10, activeMs: HOUR }],
    system: [],
    runs: { count: 10, ended: 10, failed: 1, retries: 1, interrupted: 0 },
    runMs: { ...stat(10 * MIN), total: 100 * MIN },
    failureCodes: [],
    gates: [],
    gateWaitMs: { ...stat(null), total: 0 },
    review: null,
    clarify: null,
    stability: { recoveries: 0, manualRetries: 0, limitCancellations: 0, repairs: 0 },
    ...over,
  }
}

/** A part of each run: the whole-run fields are null. */
export function partMeasures(over: Partial<ObservationMeasures> = {}): ObservationMeasures {
  return measures({
    statuses: null,
    perUnit: null,
    lead: null,
    time: null,
    firstPass: null,
    interventions: null,
    stability: null,
    ...over,
  })
}

/** RFC-633: statistics that are complete and caught up, at version 1 of their scope. */
export const COVERED: ObservationCoverage = {
  coveredFrom: 0,
  complete: true,
  backfill: { done: 100, total: 100 },
  lagMs: null,
  failedUnits: 0,
  unfinishedProjected: true,
  version: 1,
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

export function stageRow(
  key: string,
  over: Partial<ObservationBreakdownRow> = {},
  measuresOver: Partial<ObservationMeasures> = {},
): ObservationBreakdownRow {
  return {
    key,
    label: key,
    sub: null,
    drill: true,
    measures: partMeasures(measuresOver),
    stage: { kind: 'agent-single', parentKey: null, order: 0, removed: false },
    ...over,
  }
}

export function breakdown(
  dimension: ObservationBreakdown['dimension'],
  rows: readonly ObservationBreakdownRow[],
): ObservationBreakdown {
  return { dimension, rows, countsAdditive: true }
}

export const NO_GATE_DETAILS: ObservationGateDetails = {
  review: null,
  clarify: null,
  mindmap: null,
  completion: null,
  planConfirm: null,
  people: null,
}

export function summary(over: Partial<ObservationSummary> = {}): ObservationSummary {
  return {
    asOf: 1_700_000_000_000,
    scope: { type: null, capability: null, unit: null, only: null },
    viewerScope: 'all',
    identities: [],
    coverage: COVERED,
    from: 1_700_000_000_000 - 30 * 24 * HOUR,
    to: 1_700_000_000_000,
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
    gates: NO_GATE_DETAILS,
    capability: null,
    invoked: null,
    hints: [],
    resolvedAlerts: { items: [], total: 0, page: 1, pageSize: 50 },
    revisions: [],
    ...over,
  }
}

/** The scope echo of one capability. */
export function capabilityScope(
  type: 'workflow' | 'workgroup' | 'digital-employee' | 'agent',
  id = 'cap-1',
  name = '需求开发',
): ObservationSummary['scope'] {
  return {
    type,
    capability: { type, id, name, deleted: false },
    unit: null,
    only: null,
  }
}

const base = {
  asOf: 1,
  from: 0,
  to: 1,
  subjectId: 'cap-1',
  subjectName: '需求开发',
  scope: 'all' as const,
  note: note(),
  identities: [],
  compare: { mode: 'off' as const, split: null, baselineUnits: 0 },
  counts: { total: 10, succeeded: 8, failed: 1, canceled: 0, interrupted: 0, active: 1 },
  metrics: {},
  time: { sampleUnits: 8, leadMs: HOUR, autoMs: HOUR / 2, waits: [], otherMs: HOUR / 2 },
  causes: [],
  systemWork: [],
  interventions: { gates: [], manualRetriesPerUnit: 0, operationsPerUnit: 0 },
  trend: [],
  stability: {
    failureCodes: [],
    autoRetries: 0,
    interruptions: 0,
    recoveries: 0,
    manualRetries: 0,
    limitCancellations: 0,
    operations: 0,
  },
  hints: [],
  revisions: [],
}

export function workflowStage(key: string, over: Partial<ProcessStageRow> = {}): ProcessStageRow {
  return {
    key,
    label: key,
    kind: 'agent-single',
    parentKey: null,
    order: 0,
    removed: false,
    units: 10,
    runsPerUnit: 1,
    durationMs: stat(10 * MIN),
    tokensPerUnit: 1000,
    costNanoPerUnit: 100_000_000,
    tokenShare: 0.2,
    failureRate: 0,
    autoRetryRate: 0,
    topFailureCode: null,
    topFailureShare: null,
    rejectRate: null,
    clarifyRate: null,
    reworkTokenShare: null,
    gateRoundsPerUnit: null,
    gateWaitMsPerUnit: null,
    gateFirstPassRate: null,
    loop: null,
    fanout: null,
    baseline: null,
    ...over,
  }
}

export function workflowDetail(over: Partial<ProcessWorkflowSummary> = {}): ProcessWorkflowSummary {
  return {
    ...base,
    kind: 'workflow',
    origins: [],
    stages: [],
    definition: null,
    review: null,
    clarify: null,
    mindmap: null,
    ...over,
  }
}

export function member(
  key: string,
  over: Partial<ProcessWorkgroupMemberRow> = {},
): ProcessWorkgroupMemberRow {
  return {
    key,
    name: key,
    role: 'member-agent',
    roleNote: null,
    assignmentsPerUnit: 2,
    durationMs: stat(5 * MIN),
    tokensPerUnit: 1000,
    failureRate: 0.1,
    protocolRetryRate: 0.05,
    clarifyPerUnit: 0.5,
    deliveryMs: stat(null),
    ...over,
  }
}

export function workgroupDetail(
  over: Partial<ProcessWorkgroupSummary> = {},
): ProcessWorkgroupSummary {
  return {
    ...base,
    kind: 'workgroup',
    mode: 'leader_worker',
    actors: [],
    rounds: [],
    budget: null,
    assignmentSources: { leader: 3, human: 1, self: 0 },
    members: [],
    human: {
      messagesPerUnit: 2,
      directAssignmentsPerUnit: 1,
      configChangesPerUnit: 0,
      deliveryMs: stat(null),
    },
    completion: null,
    planConfirm: null,
    clarify: null,
    clarifyByAsker: null,
    ...over,
  }
}

export function workItem(key: string, over: Partial<ProcessWorkItemRow> = {}): ProcessWorkItemRow {
  return {
    key,
    label: { 'zh-CN': key, 'en-US': key },
    kind: 'work-item-tool',
    regionId: 'delivery',
    laneId: 'main',
    order: 0,
    rework: false,
    units: 5,
    roundsPerUnit: 1.5,
    roundMs: stat(20 * MIN, 40 * MIN),
    attemptsPerRound: 1.2,
    tokensPerUnit: 2000,
    failureRate: 0.1,
    autoRetryRate: 0,
    gateRoundsPerUnit: null,
    gateWaitMsPerUnit: null,
    ...over,
  }
}

export function employeeDetail(over: Partial<ProcessEmployeeSummary> = {}): ProcessEmployeeSummary {
  return {
    ...base,
    kind: 'digital-employee',
    typeId: 'type-1',
    typeRevision: 3,
    employeeTypeRef: { typeId: 'type-1', revision: 3 },
    outcomes: { merged: 4, noChange: 1, otherFinished: 0, failed: 1 },
    cycle: null,
    firstPassApplicable: true,
    regions: [],
    workItems: [],
    review: null,
    feedbackPerUnit: 1.5,
    approvals: { perUnit: null, waitMs: stat(null) },
    blocked: {
      units: 0,
      perUnit: null,
      durationMs: stat(null),
      resumes: 0,
      terminations: 0,
      current: [],
    },
    ...over,
  }
}

/** One capability's summary of the given detail. */
export function capabilitySummary(
  detail: ObservationCapabilityDetail,
  over: Partial<ObservationSummary> = {},
): ObservationSummary {
  return summary({ scope: capabilityScope(detail.kind), capability: detail, ...over })
}

// --- one unit --------------------------------------------------------------------------------

export function unitRow(over: Partial<ObservationUnitRow> = {}): ObservationUnitRow {
  return {
    unitId: 't-1',
    taskId: 't-1',
    name: '修复登录',
    status: 'succeeded',
    outcome: 'done',
    origin: 'manual',
    ownerUserId: 'u-1',
    revision: 3,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_000_000 + 2 * HOUR,
    leadMs: 2 * HOUR,
    autoMs: HOUR,
    waits: [{ kind: 'review', ms: 50 * MIN }],
    otherMs: 10 * MIN,
    tokens: 1500,
    costNano: 1_000_000_000,
    usageLowerBound: false,
    unpriced: false,
    gateRounds: [{ kind: 'review', rounds: 2 }],
    autoRetries: 0,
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
    calls: 4,
    tokenClasses: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 500 },
    interventions: 2,
    archived: false,
    ...over,
  }
}

export function run(over: Partial<ObservationTimelineRun> = {}): ObservationTimelineRun {
  return {
    id: 'nr-1',
    cause: 'first',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_000_000 + 10 * MIN,
    failed: false,
    interrupted: false,
    failureCode: null,
    agentName: 'coder',
    models: ['model-a'],
    tokens: 1500,
    costNano: 1_000_000_000,
    unpriced: false,
    ...over,
  }
}

export function wait(over: Partial<ObservationTimelineWait> = {}): ObservationTimelineWait {
  return {
    kind: 'review',
    ordinal: 1,
    startedAt: 1_700_000_000_000 + 10 * MIN,
    endedAt: 1_700_000_000_000 + 60 * MIN,
    outcome: 'approved',
    inherited: false,
    ...over,
  }
}

export function lane(
  key: string,
  over: Partial<ObservationTimelineStage> = {},
): ObservationTimelineStage {
  return {
    key,
    label: key,
    kind: 'agent-single',
    parentKey: null,
    runs: [],
    waits: [],
    children: [],
    ...over,
  }
}

export function gateRound(over: Partial<ObservationGateRoundRow> = {}): ObservationGateRoundRow {
  return {
    stageKey: 'review-1',
    stageLabel: '方案评审',
    kind: 'review',
    ordinal: 1,
    void: false,
    inherited: false,
    child: null,
    openedAt: 1_700_000_000_000 + 10 * MIN,
    closedAt: 1_700_000_000_000 + 60 * MIN,
    outcome: 'approved',
    comments: 3,
    questions: 0,
    deciderUserId: 'u-2',
    gateNodeRunId: 'run-review-1',
    ...over,
  }
}

export function unitDetail(over: Partial<ObservationUnitDetail> = {}): ObservationUnitDetail {
  const unit = over.unit ?? unitRow()
  return {
    asOf: 1_700_000_000_000 + 3 * HOUR,
    scope: {
      type: unit.type,
      capability: unit.capability,
      unit: { type: unit.type, id: unit.unitId, name: unit.name, taskId: unit.taskId },
      only: null,
    },
    viewerScope: 'all',
    identities: [
      { id: 'u-1', username: 'alice', displayName: 'Alice' },
      { id: 'u-2', username: 'bob', displayName: 'Bob' },
    ],
    coverage: COVERED,
    unit,
    note: note({ units: 1 }),
    grain: 'unit',
    runsAre: 'executions',
    totals: measures({ units: 1 }),
    invoked: null,
    breakdowns: {},
    stages: [],
    timeline: [],
    gateRounds: [],
    operations: [],
    alerts: [],
    recovery: [],
    ...over,
  }
}

// --- rendering -----------------------------------------------------------------------------------

/**
 * Renders `ui` as the page at `initial`, with the pages it links to registered, a query client
 * that does not retry, and the router returned so a test can read where a link or a jump went.
 */
export function renderRouted(ui: (router: AnyRouter) => ReactElement, initial = '/observability') {
  const root = createRootRoute({ component: () => <Outlet /> })
  let routerRef: AnyRouter | null = null
  const page = createRoute({
    getParentRoute: () => root,
    path: '/observability',
    validateSearch: (raw: Record<string, unknown>) => raw,
    component: () => ui(routerRef!),
  })
  const others = ['/tasks/$id', '/tasks/employee-cases/$caseId', '/reviews'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => <p>{path}</p> }),
  )
  const router = createRouter({
    routeTree: root.addChildren([page, ...others]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  routerRef = router as AnyRouter
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as AnyRouter} />
    </QueryClientProvider>,
  )
  return { ...view, router: router as AnyRouter, client }
}
