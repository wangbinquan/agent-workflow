// RFC-630 — hand-made unit facts for the tests of the pure engine
// (`modules/run-observability/domain/process`). Every builder fills what a test
// does not care about with a neutral value: a succeeded workflow task, one ended
// call of the default agent and runtime, a closed review round.
import type { ObservationTokens } from '@agent-workflow/shared'
import {
  NO_USAGE,
  usageTotalsOfSlices,
  type ProcessCallSlice,
  type ProcessExecution,
  type ProcessGateRound,
  type ProcessInvokedTask,
  type ProcessModelSlice,
  type ProcessRun,
  type ProcessStage,
  type ProcessUnit,
  type ProcessUnitFacts,
  type ProcessWrapperRun,
} from '@/modules/run-observability/domain/process/model'
import {
  unitNumbers,
  type ProcessUnitNumbers,
} from '@/modules/run-observability/domain/process/unitSummary'

export const MIN = 60_000
export const HOUR = 60 * MIN
export const NOW = 1_000 * HOUR

export const AGENT = 'agent-1'
export const RUNTIME = 'builtin:opencode'

export function tokens(
  input: number,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
): ObservationTokens {
  return { input, cacheRead, cacheWrite, output }
}

export function unitOf(over: Partial<ProcessUnit> = {}): ProcessUnit {
  return {
    id: 'u1',
    taskId: 'u1',
    type: 'workflow',
    subjectId: 'wf-1',
    subjectName: 'Flow one',
    subjectRevision: 1,
    name: 'unit',
    status: 'succeeded',
    outcome: 'done',
    origin: 'manual',
    ownerUserId: 'alice',
    startedAt: 0,
    endedAt: 10 * HOUR,
    autoMs: 4 * HOUR,
    limitCanceled: false,
    waiting: false,
    ...over,
  }
}

/** Unit facts; `usageTotals` follow `usage` unless given. */
export function factsOf(over: Partial<ProcessUnitFacts> = {}): ProcessUnitFacts {
  const unit = over.unit ?? unitOf()
  const usage = over.usage ?? []
  return {
    unit,
    executions: [],
    runs: [],
    failureCodes: [],
    gates: [],
    usage,
    models: [],
    usageTotals: usage.length > 0 ? usageTotalsOfSlices(usage) : NO_USAGE,
    hasUsageRecord: true,
    invoked: [],
    usageTaskIds: unit.taskId === null ? [] : [unit.taskId],
    attributedCalls: [],
    operations: [],
    manualRetries: 0,
    failedWrappers: 0,
    runsWithoutCause: 0,
    wrappers: [],
    ...over,
  }
}

export function execOf(over: Partial<ProcessExecution> = {}): ProcessExecution {
  return {
    stageKey: 'design',
    cause: 'first',
    round: null,
    runs: 1,
    endedRuns: 1,
    failedRuns: 0,
    interruptedRuns: 0,
    activeMs: 10 * MIN,
    ...over,
  }
}

export function runOf(over: Partial<ProcessRun> & { id: string }): ProcessRun {
  return {
    stageKey: 'design',
    cause: 'first',
    systemKind: null,
    round: null,
    startedAt: 0,
    endedAt: 10 * MIN,
    status: 'done',
    failed: false,
    interrupted: false,
    failureCode: null,
    ...over,
  }
}

export function gateOf(over: Partial<ProcessGateRound> = {}): ProcessGateRound {
  return {
    stageKey: 'review',
    relatedStageKey: 'design',
    kind: 'review',
    subject: null,
    instanceKey: 'review-1',
    ordinal: 1,
    void: false,
    openedAt: HOUR,
    closedAt: 2 * HOUR,
    outcome: 'approved',
    deciderUserId: 'bob',
    mindmap: false,
    measures: {},
    people: [],
    ...over,
  }
}

/** A call slice; its tokens are `tokenClasses` summed. */
export function callOf(
  over: Partial<ProcessCallSlice> & { tokenClasses?: ObservationTokens } = {},
): ProcessCallSlice {
  const classes = over.tokenClasses ?? tokens(0)
  return {
    stageKey: 'design',
    cause: 'first',
    runId: null,
    nodeRunId: null,
    agentKey: AGENT,
    agentName: 'coder',
    runtimeKey: RUNTIME,
    calls: 1,
    endedCalls: 1,
    failedCalls: 0,
    incompleteCalls: 0,
    unpricedCalls: 0,
    durationMs: 0,
    costNano: 0,
    ...over,
    tokenClasses: classes,
    tokens: classes.input + classes.cacheRead + classes.cacheWrite + classes.output,
  }
}

/** A model slice; its tokens are `tokenClasses` summed. */
export function modelOf(
  over: Partial<ProcessModelSlice> & { model: string; tokenClasses?: ObservationTokens },
): ProcessModelSlice {
  const classes = over.tokenClasses ?? tokens(0)
  return {
    stageKey: 'design',
    cause: 'first',
    runId: null,
    nodeRunId: null,
    agentKey: AGENT,
    runtimeKey: RUNTIME,
    runtimeName: 'OpenCode',
    protocol: 'opencode',
    calls: 1,
    endedCalls: 1,
    failedCalls: 0,
    durationMs: 0,
    unpricedCalls: 0,
    costNano: 0,
    ...over,
    tokenClasses: classes,
    tokens: classes.input + classes.cacheRead + classes.cacheWrite + classes.output,
  }
}

export function wrapperOf(
  over: Partial<ProcessWrapperRun> & { stageKey: string },
): ProcessWrapperRun {
  return {
    id: `w-${over.stageKey}`,
    cause: 'first',
    status: 'done',
    wentOnLater: false,
    rounds: 1,
    shards: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    ...over,
  }
}

export function invokedOf(
  over: Partial<ProcessInvokedTask> & { taskId: string },
): ProcessInvokedTask {
  return { stageKey: 'call', calls: 1, tokens: 0, costNano: 0, unpriced: false, ...over }
}

export function stageOf(key: string, over: Partial<ProcessStage> = {}): ProcessStage {
  return {
    key,
    label: key,
    kind: 'agent-single',
    parentKey: null,
    order: 0,
    removed: false,
    ...over,
  }
}

export const numbersOf = (list: readonly ProcessUnitFacts[], now = NOW): ProcessUnitNumbers[] =>
  list.map((item) => unitNumbers(item, now))
