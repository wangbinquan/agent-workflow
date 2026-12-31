// RFC-616 §4 — the one model every process metric is computed from.
//
// A workflow task, a workgroup task, an agent task and a digital employee's case
// are all a *unit*; a canvas node, a workgroup member and a work item are all a
// *stage*. The assemblers of the subject kinds turn their facts into these types;
// nothing below this file knows which kind it is looking at.
//
// RFC-630 §5.2 — a unit knows its type and capability and has five statuses. Its
// usage is its own calls only: what the tasks it started spent is kept apart as
// `invoked` and is part of no total. Usage is carried by stage, cause, agent,
// runtime and node run (call slices) and, for tokens and cost exactly, by model
// (model slices).

import {
  OBSERVATION_NO_CAPABILITY,
  type ObservationCapabilityRef,
  type ObservationTokens,
  type ObservationUnitType,
  type ProcessCause,
  type ProcessGateKind,
  type ProcessOperationAction,
  type ProcessOperationSubjectKind,
  type ProcessOrigin,
  type ProcessStageKind,
  type ProcessUnitStatus,
} from '@agent-workflow/shared'
import type { ProcessGateMeasure } from '@/platform/contracts/processFacts'

export type ProcessLabel = string | { readonly 'zh-CN': string; readonly 'en-US': string }

/** RFC-630: what kind of capability a unit is a run of. */
export type ProcessUnitType = ObservationUnitType

/** One run of a subject. */
export interface ProcessUnit {
  readonly id: string
  /** The task a reader can open; null for a digital employee's case. */
  readonly taskId: string | null
  /** RFC-630: workflow, workgroup, agent (a task running one agent) or digital-employee (a case). */
  readonly type: ProcessUnitType
  readonly subjectId: string | null
  /**
   * RFC-630: the capability's name — a workflow's current name, the group or agent
   * name frozen on the task, the employee's current name; null when it is unknown
   * (a deleted workflow or employee, a task without a source).
   */
  readonly subjectName: string | null
  readonly subjectRevision: number | null
  readonly name: string
  /** RFC-630: five classes; `interrupted` has not ended. */
  readonly status: ProcessUnitStatus
  /** Raw task status, or the case's terminal kind. */
  readonly outcome: string
  readonly origin: ProcessOrigin
  readonly ownerUserId: string | null
  readonly startedAt: number
  /** null while the unit has not ended (an interrupted task included: its lead time runs to now). */
  readonly endedAt: number | null
  /** Time spent executing; null when the unit has no running-time record. */
  readonly autoMs: number | null
  /** Canceled because it exceeded its time or token limit. */
  readonly limitCanceled: boolean
  /**
   * RFC-630: active, and a person has to act — the task waits for a review or a person, or the
   * unit has an open gate round of its own (inherited rounds belong to the task they happened in).
   */
  readonly waiting: boolean
}

export interface ProcessStage {
  readonly key: string
  readonly label: ProcessLabel
  readonly kind: ProcessStageKind
  readonly parentKey: string | null
  readonly order: number
  /** Executed by some unit but absent from the newest definition. */
  readonly removed: boolean
}

/** Executions of one stage for one cause inside one unit. */
export interface ProcessExecution {
  readonly stageKey: string
  readonly cause: ProcessCause
  /** RFC-630: for a `system` execution, what the platform was doing (commit and push, …). */
  readonly systemKind?: string
  /** Workgroup round; null elsewhere. */
  readonly round: number | null
  readonly runs: number
  readonly endedRuns: number
  readonly failedRuns: number
  readonly interruptedRuns: number
  readonly activeMs: number
}

/**
 * RFC-630: one execution — a node run of a task, a round of a case. Full depth only;
 * the executions above are derived from these where they exist.
 */
export interface ProcessRun {
  /** The node run id; the round id of a case. */
  readonly id: string
  readonly stageKey: string
  readonly cause: ProcessCause
  /** For a `system` run: what the platform was doing. */
  readonly systemKind: string | null
  readonly round: number | null
  /** null while it has not started. */
  readonly startedAt: number | null
  /** null while it runs. */
  readonly endedAt: number | null
  /** The raw node run status, or the round's state. */
  readonly status: string
  readonly failed: boolean
  readonly interrupted: boolean
  readonly failureCode: string | null
}

/** Failed executions of one stage by failure code inside one unit. */
export interface ProcessFailureCode {
  readonly stageKey: string
  readonly code: string
  readonly runs: number
}

/** A span a unit spent waiting for a person. */
export interface ProcessGateRound {
  readonly stageKey: string
  /** The reviewed stage, or the stage that asked. */
  readonly relatedStageKey: string | null
  readonly kind: ProcessGateKind
  /** What human operations are recorded against; null when nothing is. */
  readonly subject: { readonly kind: ProcessOperationSubjectKind; readonly id: string } | null
  /** Rounds of one instance are numbered together. */
  readonly instanceKey: string
  /** 1-based among the instance's valid rounds; 0 for a void round. */
  readonly ordinal: number
  /** Counts toward waiting time only. */
  readonly void: boolean
  /**
   * The round happened in a task this unit started. It is part of the unit's waiting
   * time only (RFC-630 §6.2 rule 3): gate statistics and human interventions count the
   * unit's own rounds.
   */
  readonly inherited?: boolean
  /** RFC-630: with `inherited`, the task the round happened in. */
  readonly childTaskId?: string
  readonly openedAt: number
  readonly closedAt: number | null
  readonly outcome: string | null
  readonly deciderUserId: string | null
  /** Workgroup: the round the gate was opened in. */
  readonly round?: number | null
  readonly mindmap: boolean
  readonly measures: Readonly<Partial<Record<ProcessGateMeasure, number>>>
  readonly people: readonly {
    readonly userId: string
    readonly comments: number
    readonly answers: number
  }[]
  /** A mindmap round: the top-level categories its questions fall under. */
  readonly categories?: readonly string[]
}

/** RFC-630: the calls of one task recorded without a node run, with one purpose and system kind. */
export interface ProcessCallsWithoutRun {
  readonly taskId: string
  readonly purpose: 'task' | 'system'
  /** As recorded: null when the calls carry no system kind. */
  readonly systemKind: string | null
}

/** RFC-630: where one group of calls belongs inside a unit. */
export interface ProcessCallPlace {
  readonly stageKey: string
  readonly cause: ProcessCause
  /** For a `system` slice: what the platform was doing (`processSystemWorkOf…`). */
  readonly systemKind?: string
  /** The run (`ProcessRun.id`) the calls were made for; null for calls beside every run. */
  readonly runId: string | null
  /** The node run the calls recorded; null for platform calls beside the graph. */
  readonly nodeRunId: string | null
  /**
   * RFC-630: on calls that name no node run and are placed together, which recorded calls they
   * are. No node run leads a call table to them, so it finds them by these (proposal §5.7: the
   * table lists the calls the summary counts). Calls placed one by one by time carry none: they
   * are listed by id (`ProcessAttributedCall`).
   */
  readonly withoutRun?: ProcessCallsWithoutRun
  /** `agent_id`, or `~` + the agent name when the calls carry no agent id. */
  readonly agentKey: string
  /** The runtime registration id, or `builtin:<protocol>`. */
  readonly runtimeKey: string
}

/** RFC-630: the calls of one (stage, cause, system kind, run, agent, runtime) inside one unit. */
export interface ProcessCallSlice extends ProcessCallPlace {
  readonly agentName: string
  readonly calls: number
  readonly endedCalls: number
  /** Ended calls that failed or were interrupted. */
  readonly failedCalls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  /** Summed duration of the ended calls. */
  readonly durationMs: number
  readonly tokenClasses: ObservationTokens
  /** The four classes summed. */
  readonly tokens: number
  readonly costNano: number
}

/**
 * RFC-630: the part of a group of calls one model produced. A call that used two models is in
 * both slices, so only tokens and cost add up across models; `model: ''` is the part no model was
 * attributed to.
 */
export interface ProcessModelSlice extends ProcessCallPlace {
  readonly runtimeName: string | null
  readonly protocol: string
  readonly model: string
  /** Calls that used this model, the ended and the failed-or-interrupted ones, their duration. */
  readonly calls: number
  readonly endedCalls: number
  readonly failedCalls: number
  readonly durationMs: number
  readonly unpricedCalls: number
  readonly tokenClasses: ObservationTokens
  readonly tokens: number
  readonly costNano: number
}

export interface ProcessUsageTotals {
  readonly calls: number
  /** The four classes summed. */
  readonly tokens: number
  /** RFC-630: input, cache read, cache write, output (reasoning included). */
  readonly tokenClasses: ObservationTokens
  readonly costNano: number
  /** Calls whose usage is a lower bound. */
  readonly incompleteCalls: number
  readonly unpricedCalls: number
}

export const NO_TOKEN_CLASSES: ObservationTokens = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
}

export const NO_USAGE: ProcessUsageTotals = {
  calls: 0,
  tokens: 0,
  tokenClasses: NO_TOKEN_CLASSES,
  costNano: 0,
  incompleteCalls: 0,
  unpricedCalls: 0,
}

export function addTokenClasses(a: ObservationTokens, b: ObservationTokens): ObservationTokens {
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
  }
}

export function addUsageTotals(a: ProcessUsageTotals, b: ProcessUsageTotals): ProcessUsageTotals {
  return {
    calls: a.calls + b.calls,
    tokens: a.tokens + b.tokens,
    tokenClasses: addTokenClasses(a.tokenClasses, b.tokenClasses),
    costNano: a.costNano + b.costNano,
    incompleteCalls: a.incompleteCalls + b.incompleteCalls,
    unpricedCalls: a.unpricedCalls + b.unpricedCalls,
  }
}

/** The totals of some call slices. */
export function usageTotalsOfSlices(slices: readonly ProcessCallSlice[]): ProcessUsageTotals {
  let totals = NO_USAGE
  for (const slice of slices) {
    totals = addUsageTotals(totals, {
      calls: slice.calls,
      tokens: slice.tokens,
      tokenClasses: slice.tokenClasses,
      costNano: slice.costNano,
      incompleteCalls: slice.incompleteCalls,
      unpricedCalls: slice.unpricedCalls,
    })
  }
  return totals
}

/** The totals of some model slices: tokens and cost exact, call counts overlapping. */
export function usageTotalsOfModels(slices: readonly ProcessModelSlice[]): ProcessUsageTotals {
  let totals = NO_USAGE
  for (const slice of slices) {
    totals = addUsageTotals(totals, {
      calls: slice.calls,
      tokens: slice.tokens,
      tokenClasses: slice.tokenClasses,
      costNano: slice.costNano,
      incompleteCalls: 0,
      unpricedCalls: slice.unpricedCalls,
    })
  }
  return totals
}

/**
 * Whether a unit's usage is on record. `usageSince` is the start of the oldest recorded call —
 * the only trace of when recording began. A unit that started at or after it ran while calls were
 * being recorded. A unit's own calls start after the unit does, so the units that made the oldest
 * calls (the first tasks of an installation) start before `usageSince` by construction: they are
 * judged by having a recorded call of their own. What is left out is a unit with no recorded call
 * that started before the oldest one: nothing says whether it used nothing or predates recording.
 */
export function usageRecorded(
  startedAt: number,
  usage: ProcessUsageTotals,
  usageSince: number | null,
): boolean {
  return usage.calls > 0 || (usageSince !== null && startedAt >= usageSince)
}

/** Something a person did, recorded by the route registry. */
export interface ProcessOperation {
  readonly action: ProcessOperationAction
  readonly subjectKind: ProcessOperationSubjectKind
  readonly subjectId: string
  readonly actorUserId: string
  readonly firstAt: number
  readonly lastAt: number
}

/** One invocation of a loop, fan-out or git wrapper, or one run with which it went on after it had finished. */
export interface ProcessWrapperRun {
  /** RFC-630: the wrapper's own node run. */
  readonly id: string
  readonly stageKey: string
  /** RFC-630: why it was invoked (the cause what runs inside a first time takes). */
  readonly cause: ProcessCause
  readonly status: string
  /** The wrapper went on from it later: it is no loop of its own, the last of them speaks for all. */
  readonly wentOnLater: boolean
  /** Rounds and shards of the body, whichever of the runs that share it drove them. */
  readonly rounds: number
  readonly shards: number
  /** RFC-630: when the invocation started and finished; null when not recorded or still running. */
  readonly startedAt: number | null
  readonly finishedAt: number | null
  /** Start to finish of the invocation; null while it has not finished. */
  readonly durationMs: number | null
}

/**
 * RFC-630: a task a unit started (through a call node, or a workflow a case ran as a tool), and
 * what that task's own calls spent. Never part of the unit's totals: the task is a unit of its own
 * capability. Listed once per task, however deep it sits.
 */
export interface ProcessInvokedTask {
  readonly taskId: string
  /** The stage that started it: a call node, or the work item whose round ran it. */
  readonly stageKey: string
  readonly calls: number
  readonly tokens: number
  readonly costNano: number
  readonly unpriced: boolean
}

/**
 * RFC-630: a call placed on a stage by its time rather than by a node run (clarify follow-ups).
 * The other calls without a node run are placed together and say so on their slice
 * (`ProcessCallPlace.withoutRun`).
 */
export interface ProcessAttributedCall {
  readonly callId: string
  readonly stageKey: string
}

/** Everything known about one unit. */
export interface ProcessUnitFacts {
  readonly unit: ProcessUnit
  readonly executions: readonly ProcessExecution[]
  /** RFC-630: one record per execution; empty at list depth. */
  readonly runs: readonly ProcessRun[]
  readonly failureCodes: readonly ProcessFailureCode[]
  readonly gates: readonly ProcessGateRound[]
  /** The unit's own calls by stage, cause, agent and runtime; empty at list depth. */
  readonly usage: readonly ProcessCallSlice[]
  /** RFC-630: the same calls by model; empty at list depth. */
  readonly models: readonly ProcessModelSlice[]
  /** The unit's own calls. */
  readonly usageTotals: ProcessUsageTotals
  /** false: no call of the unit is on record and it started before the first recorded call (`usageRecorded`). */
  readonly hasUsageRecord: boolean
  /** RFC-630: what the tasks this unit started spent; part of no total. */
  readonly invoked: readonly ProcessInvokedTask[]
  /** RFC-630: the tasks whose own calls are this unit's usage (the task; a case's internal host tasks). */
  readonly usageTaskIds: readonly string[]
  /** RFC-630: calls placed on a stage by time (full depth). */
  readonly attributedCalls: readonly ProcessAttributedCall[]
  readonly operations: readonly ProcessOperation[]
  /** Manual retries: placeholders in the ledger, or recorded retry operations where those are more. */
  readonly manualRetries: number
  /** Wrapper invocations that ended failed or exhausted: failures no leaf execution shows. */
  readonly failedWrappers: number
  /** Executions whose cause was never recorded. */
  readonly runsWithoutCause: number
  readonly wrappers: readonly ProcessWrapperRun[]
  /**
   * Set by subject kinds that judge first-pass themselves (digital employee);
   * `undefined` lets the generic rule decide, `null` means not applicable.
   */
  readonly firstPassOverride?: boolean | null
}

/**
 * Operations a unit's "human interventions" count besides gate rounds and manual retries.
 * Resuming a digital-employee case is not among them: only a blocked case can be resumed, so
 * every resume closes a blocked round, and that round is already the intervention.
 */
export const INTERVENTION_ACTIONS: ReadonlySet<ProcessOperationAction> = new Set([
  'task.resume',
  'task.repair',
  'task.sync-workflow',
  'task.cancel',
  'employee-case.terminate',
])

/** Operations the stability block counts as resume / repair. */
export const RECOVERY_ACTIONS: ReadonlySet<ProcessOperationAction> = new Set([
  'task.resume',
  'task.repair',
  'employee-case.resume',
])

const ENDED_STATUSES: ReadonlySet<ProcessUnitStatus> = new Set(['succeeded', 'failed', 'canceled'])

/** RFC-630 §4.3: succeeded, failed or canceled. An interrupted task has not ended. */
export function unitEnded(unit: Pick<ProcessUnit, 'status'>): boolean {
  return ENDED_STATUSES.has(unit.status)
}

export function tokensOfUsage(row: {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}): number {
  return row.input + row.cacheRead + row.cacheWrite + row.output
}

export function tokenClassesOf(row: {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}): ObservationTokens {
  return {
    input: row.input,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    output: row.output,
  }
}

/**
 * RFC-630 §4.1: the capability id a unit is grouped and addressed by — its source id; `~` + the
 * frozen name for an agent task that has none (old agent tasks); `-` otherwise.
 */
export function capabilityKeyOf(
  unit: Pick<ProcessUnit, 'type' | 'subjectId' | 'subjectName'>,
): string {
  if (unit.subjectId !== null && unit.subjectId !== '') return unit.subjectId
  if (unit.type === 'agent' && unit.subjectName !== null && unit.subjectName !== '')
    return `~${unit.subjectName}`
  return OBSERVATION_NO_CAPABILITY
}

/** RFC-630: one key per capability across types (two types can both have units without a source). */
export function capabilityGroupKey(
  unit: Pick<ProcessUnit, 'type' | 'subjectId' | 'subjectName'>,
): string {
  return `${unit.type}:${capabilityKeyOf(unit)}`
}

/**
 * RFC-630: the capability reference of a unit. A unit whose source id names nothing the
 * directories know any more (no name) is a run of a deleted capability.
 */
export function capabilityRefOf(unit: ProcessUnit): ObservationCapabilityRef {
  const id = capabilityKeyOf(unit)
  return {
    type: unit.type,
    id,
    name: unit.subjectName,
    deleted: unit.subjectId !== null && unit.subjectId !== '' && unit.subjectName === null,
  }
}
