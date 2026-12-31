// RFC-616 §6.1 — from the facts of one task to the unified model. Workflow,
// workgroup and agent units are all tasks; they differ only in how a node run
// maps to a stage, which the caller supplies.
//
// RFC-630 §5.2 — a task unit's usage is its own calls only. The tasks it started
// through call nodes are units of their own capabilities: what they spent is
// listed per task in `invoked` (on the call node that started them) and enters
// no total; their review and clarify rounds stay as inherited copies, which only
// the time split reads.

import {
  PROCESS_UNATTRIBUTED_STAGE,
  processSystemWorkOfCall,
  processSystemWorkOfRerunCause,
  type ProcessCause,
  type ProcessUnitStatus,
} from '@agent-workflow/shared'
import type {
  ProcessNodeRunRow,
  ProcessTaskGateRoundRow,
  ProcessTaskUnitRow,
} from '@/platform/contracts/processFacts'
import {
  classifyExecutions,
  executionInputOfRun,
  judgeCause,
  judgeWrapperInvocations,
} from '../../../domain/process/causes'
import {
  NO_USAGE,
  tokenClassesOf,
  tokensOfUsage,
  unitEnded,
  usageRecorded,
  type ProcessAttributedCall,
  type ProcessCallPlace,
  type ProcessCallSlice,
  type ProcessFailureCode,
  type ProcessGateRound,
  type ProcessInvokedTask,
  type ProcessModelSlice,
  type ProcessOperation,
  type ProcessRun,
  type ProcessUnit,
  type ProcessUnitFacts,
  type ProcessWrapperRun,
} from '../../../domain/process/model'
import { apportion, sum } from '../../../domain/process/stats'
import type { CallSlice, ModelSlice, SystemCallSlice } from '../../ports/callStore'
import { CLARIFY_FOLLOWUP_KIND, type ProcessDepth, type TaskBundle } from '../sources'

const LIMIT_SUMMARIES = new Set(['task-time-limit-exceeded', 'task-token-limit-exceeded'])
const SYSTEM_OTHER_STAGE = 'system:other'

/** RFC-630 §8.1: five classes. An interrupted task waits for someone to resume or cancel it. */
export function taskUnitStatus(status: string): ProcessUnitStatus {
  switch (status) {
    case 'done':
      return 'succeeded'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'canceled'
    case 'interrupted':
      return 'interrupted'
    default:
      return 'active'
  }
}

const WAITING_TASK_STATUSES: ReadonlySet<string> = new Set(['awaiting_review', 'awaiting_human'])

/**
 * The unit of a task row. `subjectName` is the capability's name where the caller resolved it
 * (a workflow's current name); by default the name frozen on the task.
 */
export function unitOfTask(
  row: ProcessTaskUnitRow,
  subjectName: string | null = row.subjectName,
): ProcessUnit {
  const status = taskUnitStatus(row.status)
  return {
    id: row.taskId,
    taskId: row.taskId,
    type: row.subjectKind,
    subjectId: row.subjectId,
    subjectName,
    subjectRevision: row.subjectRevision,
    name: row.name,
    status,
    outcome: row.status,
    origin: row.origin,
    ownerUserId: row.ownerUserId,
    startedAt: row.startedAt,
    // An interrupted task has not ended: its lead time runs to now.
    endedAt: unitEnded({ status }) ? row.finishedAt : null,
    autoMs: row.autoMs,
    limitCanceled: row.errorSummary !== null && LIMIT_SUMMARIES.has(row.errorSummary),
    waiting: status === 'active' && WAITING_TASK_STATUSES.has(row.status),
  }
}

export interface TaskStageResolvers {
  /** The stage of a node id (aggregated rows, wrappers, call nodes). */
  stageOfNode(nodeId: string): string
  /** The stage of one node run; defaults to its node's stage. */
  stageOfRun?(run: ProcessNodeRunRow): string
  /** The workgroup round of one node run; defaults to none. */
  roundOfRun?(run: ProcessNodeRunRow): number | null
  /** Where an own gate round is held and what it relates to; defaults to its nodes' stages. */
  stageOfGate?(row: ProcessTaskGateRoundRow): {
    readonly stageKey: string
    readonly relatedStageKey: string | null
  }
}

/** One gate round of a task, the unit's own or (`inherited`) one of a task it started. */
export function gateOfTaskRound(
  row: ProcessTaskGateRoundRow,
  placement: { readonly stageKey: string; readonly relatedStageKey: string | null },
  inherited: boolean,
): ProcessGateRound {
  return {
    stageKey: placement.stageKey,
    relatedStageKey: placement.relatedStageKey,
    kind: row.kind,
    subject: { kind: 'node-run', id: row.gateNodeRunId },
    // Rounds of a called task must never be numbered together with the unit's own.
    // RFC-633: PostgreSQL text cannot hold NUL, so separate with ASCII unit separator (\u001f).
    instanceKey: inherited ? `${row.taskId}\u001f${row.instanceKey}` : row.instanceKey,
    ordinal: row.ordinal,
    void: row.void,
    ...(inherited ? { inherited: true, childTaskId: row.taskId } : {}),
    openedAt: row.openedAt,
    closedAt: row.closedAt,
    outcome: row.outcome,
    deciderUserId: row.deciderUserId,
    mindmap: row.mindmap,
    measures: row.measures,
    people: row.people,
    ...(row.categories === undefined ? {} : { categories: row.categories }),
  }
}

/** A call slice of the store, placed in the unit. */
export function callSliceOf(
  row: CallSlice,
  place: Omit<ProcessCallPlace, 'agentKey' | 'runtimeKey'>,
): ProcessCallSlice {
  return {
    ...place,
    agentKey: row.agentKey,
    agentName: row.agentName,
    runtimeKey: row.runtimeKey,
    calls: row.calls,
    endedCalls: row.endedCalls,
    failedCalls: row.failedCalls,
    incompleteCalls: row.incompleteCalls,
    unpricedCalls: row.unpricedCalls,
    durationMs: row.durationMs,
    tokenClasses: tokenClassesOf(row),
    tokens: tokensOfUsage(row),
    costNano: row.costNano,
  }
}

/** A model slice of the store, placed in the unit. */
export function modelSliceOf(
  row: ModelSlice,
  place: Omit<ProcessCallPlace, 'agentKey' | 'runtimeKey'>,
): ProcessModelSlice {
  return {
    ...place,
    agentKey: row.agentKey,
    runtimeKey: row.runtimeKey,
    runtimeName: row.runtimeName,
    protocol: row.protocol,
    model: row.model,
    calls: row.calls,
    endedCalls: row.endedCalls,
    failedCalls: row.failedCalls,
    durationMs: row.durationMs,
    unpricedCalls: row.unpricedCalls,
    tokenClasses: tokenClassesOf(row),
    tokens: tokensOfUsage(row),
    costNano: row.costNano,
  }
}

/** Split `total` by the first set of weights that has any weight; everything to the first part without one. */
function spread(total: number, weightSets: readonly (readonly number[])[]): number[] {
  for (const weights of weightSets) if (sum(weights) > 0) return apportion(total, weights)
  return (weightSets[0] ?? []).map((_, index) => (index === 0 ? total : 0))
}

interface TimeGroup {
  readonly stageKey: string
  calls: number
  tokens: number
  costNano: number
  durationMs: number
}

/** The counts of a slice spread over the stages, by what each count is weighed with. */
interface SpreadFields<T> {
  readonly byCalls: readonly (keyof T & string)[]
  readonly byTokens: readonly (keyof T & string)[]
  readonly byCost: readonly (keyof T & string)[]
  readonly byDuration: readonly (keyof T & string)[]
}

/**
 * Follow-up generation has no node run: its calls are placed on the clarify stage whose round
 * was open when each call started. The store groups those calls into slices (by agent, runtime,
 * model); each slice is spread over the stages the way its calls fell, every count exactly.
 */
function spreadOverGroups<T extends CallSlice | ModelSlice>(
  row: T,
  groups: readonly TimeGroup[],
  fields: SpreadFields<T>,
): { readonly stageKey: string; readonly row: T }[] {
  const source = row as unknown as Readonly<Record<string, unknown>>
  const calls = groups.map((group) => group.calls)
  const tokens = groups.map((group) => group.tokens)
  const cost = groups.map((group) => group.costNano)
  const duration = groups.map((group) => group.durationMs)
  const parts = groups.map((): Record<string, number> => ({}))
  const assign = (field: string, weightSets: readonly (readonly number[])[]) => {
    const values = spread(Number(source[field] ?? 0), weightSets)
    values.forEach((value, index) => {
      parts[index]![field] = value
    })
  }
  for (const field of fields.byCalls) assign(field, [calls])
  for (const field of fields.byTokens) assign(field, [tokens, calls])
  for (const field of fields.byCost) assign(field, [cost, tokens, calls])
  for (const field of fields.byDuration) assign(field, [duration, calls])
  return groups
    .map((group, index) => ({ stageKey: group.stageKey, row: { ...row, ...parts[index]! } as T }))
    .filter((part) => part.row.calls > 0 || tokensOfUsage(part.row) > 0 || part.row.costNano > 0)
}

const CALL_FIELDS: SpreadFields<CallSlice> = {
  byCalls: ['calls', 'endedCalls', 'failedCalls', 'incompleteCalls', 'unpricedCalls'],
  byTokens: ['input', 'cacheRead', 'cacheWrite', 'output'],
  byCost: ['costNano'],
  byDuration: ['durationMs'],
}

const MODEL_FIELDS: SpreadFields<ModelSlice> = {
  byCalls: ['calls', 'endedCalls', 'failedCalls', 'unpricedCalls'],
  byTokens: ['input', 'cacheRead', 'cacheWrite', 'output'],
  byCost: ['costNano'],
  byDuration: ['durationMs'],
}

/** Where each follow-up call fell, grouped by stage, oldest stage first. */
function followupGroups(
  followups: readonly SystemCallSlice[],
  gates: readonly ProcessGateRound[],
): { readonly groups: TimeGroup[]; readonly attributed: ProcessAttributedCall[] } {
  const groups = new Map<string, TimeGroup>()
  const attributed: ProcessAttributedCall[] = []
  for (const call of followups) {
    const round = gates.find(
      (gate) =>
        gate.kind === 'clarify' &&
        gate.inherited !== true &&
        gate.openedAt <= call.startedAt &&
        (gate.closedAt === null || call.startedAt <= gate.closedAt),
    )
    const stageKey = round?.stageKey ?? SYSTEM_OTHER_STAGE
    attributed.push({ callId: call.id, stageKey })
    let group = groups.get(stageKey)
    if (group === undefined) {
      group = { stageKey, calls: 0, tokens: 0, costNano: 0, durationMs: 0 }
      groups.set(stageKey, group)
    }
    group.calls++
    group.tokens += call.tokens
    group.costNano += call.costNano
    if (call.endedAt !== null) group.durationMs += Math.max(0, call.endedAt - call.startedAt)
  }
  return { groups: [...groups.values()], attributed }
}

export interface TaskUnitInput {
  readonly unit: ProcessUnit
  readonly bundle: TaskBundle
  readonly depth: ProcessDepth
  /** Start of the oldest recorded runtime call; null when none was ever recorded. */
  readonly usageSince: number | null
  readonly resolvers: TaskStageResolvers
  /** Gate rounds the subject kind derives itself (workgroup deliveries, confirmations). */
  readonly extraGates?: readonly ProcessGateRound[]
}

/** Everything known about one task-backed unit. */
export function taskUnitFacts(input: TaskUnitInput): ProcessUnitFacts {
  const { unit, bundle, resolvers } = input
  const taskId = unit.id
  const full = input.depth === 'full'
  const stageOfRun = resolvers.stageOfRun ?? ((run) => resolvers.stageOfNode(run.nodeId))
  const roundOfRun = resolvers.roundOfRun ?? (() => null)
  const stageOfGate =
    resolvers.stageOfGate ??
    ((row) => ({
      stageKey: resolvers.stageOfNode(row.stageNodeId),
      relatedStageKey: row.relatedNodeId === null ? null : resolvers.stageOfNode(row.relatedNodeId),
    }))
  const descendants = bundle.descendants.get(taskId) ?? []
  const nodeRuns = bundle.nodeRuns.get(taskId) ?? []
  const wrapperRows = bundle.wrappers.get(taskId) ?? []
  const wrapperJudgement = judgeWrapperInvocations(wrapperRows)
  const runById = new Map(nodeRuns.map((run) => [run.nodeRunId, run]))
  const causeOfRun = (run: ProcessNodeRunRow): ProcessCause | null =>
    judgeCause(
      {
        rerunCause: run.rerunCause,
        stageKey: stageOfRun(run),
        containerRunId: run.containerRunId,
      },
      wrapperJudgement,
    ).cause

  const classified = full
    ? classifyExecutions(
        nodeRuns.map((run) =>
          executionInputOfRun({
            stageKey: stageOfRun(run),
            rerunCause: run.rerunCause,
            containerRunId: run.containerRunId,
            round: roundOfRun(run),
            status: run.status,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
          }),
        ),
        wrapperJudgement,
      )
    : classifyExecutions(
        (bundle.executions.get(taskId) ?? []).map((row) => ({
          stageKey: resolvers.stageOfNode(row.nodeId),
          rerunCause: row.rerunCause,
          containerRunId: row.containerRunId,
          round: row.wgRound,
          runs: row.runs,
          endedRuns: row.endedRuns,
          failedRuns: row.failedRuns,
          interruptedRuns: row.interruptedRuns,
          activeMs: row.activeMs,
        })),
        wrapperJudgement,
      )

  // One record per real execution: placeholders of manual retries are none.
  const runs: ProcessRun[] = []
  const failureCodes = new Map<string, ProcessFailureCode>()
  for (const run of nodeRuns) {
    const cause = causeOfRun(run)
    if (cause === null) continue
    const stageKey = stageOfRun(run)
    runs.push({
      id: run.nodeRunId,
      stageKey,
      cause,
      systemKind: cause === 'system' ? processSystemWorkOfRerunCause(run.rerunCause) : null,
      round: roundOfRun(run),
      startedAt: run.startedAt,
      endedAt: run.finishedAt,
      status: run.status,
      failed: run.status === 'failed',
      interrupted: run.status === 'interrupted',
      failureCode: run.failureCode,
    })
    if (run.status !== 'failed' || run.failureCode === null) continue
    const key = `${stageKey}\u0000${run.failureCode}`
    const previous = failureCodes.get(key)
    failureCodes.set(key, { stageKey, code: run.failureCode, runs: (previous?.runs ?? 0) + 1 })
  }

  // A placeholder on a wrapper's slot is not an invocation: it has no rounds and no shards of its own.
  const wrappers: ProcessWrapperRun[] = wrapperRows
    .filter((row) => wrapperJudgement.innerCause.has(row.runId))
    .map((row) => ({
      id: row.runId,
      stageKey: resolvers.stageOfNode(row.nodeId),
      cause: wrapperJudgement.innerCause.get(row.runId) ?? 'first',
      status: row.status,
      wentOnLater: row.wentOnLater,
      rounds: row.rounds,
      shards: row.shards,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      durationMs:
        row.startedAt !== null && row.finishedAt !== null
          ? Math.max(0, row.finishedAt - row.startedAt)
          : null,
    }))
  // A retry aimed at a canceled or interrupted wrapper revives it without a placeholder; the
  // recorded operation is then the only trace. Each retry leaves at most one of each, so the
  // larger of the two counts is the number of retries.
  const retryOperations = (bundle.taskOperations.get(taskId) ?? []).filter(
    (operation) => operation.action === 'task.retry-node',
  ).length

  const stageOfCallNode = (nodeId: string | null) =>
    nodeId === null ? PROCESS_UNATTRIBUTED_STAGE : resolvers.stageOfNode(nodeId)

  const ownGateRows = bundle.gates.get(taskId) ?? []
  const gates: ProcessGateRound[] = ownGateRows.map((row) =>
    gateOfTaskRound(row, stageOfGate(row), false),
  )
  // What the tasks it started spent, once per task; their rounds count toward waiting only.
  const invoked: ProcessInvokedTask[] = []
  const seen = new Set<string>([taskId])
  for (const descendant of descendants) {
    if (seen.has(descendant.taskId)) continue
    seen.add(descendant.taskId)
    const stageKey = stageOfCallNode(descendant.callNodeId)
    const totals = bundle.usageTotals.get(descendant.taskId) ?? NO_USAGE
    invoked.push({
      taskId: descendant.taskId,
      stageKey,
      calls: totals.calls,
      tokens: totals.tokens,
      costNano: totals.costNano,
      unpriced: totals.unpricedCalls > 0,
    })
    for (const row of bundle.gates.get(descendant.taskId) ?? []) {
      gates.push(gateOfTaskRound(row, { stageKey, relatedStageKey: null }, true))
    }
  }
  if (input.extraGates) gates.push(...input.extraGates)

  const usageTotals = bundle.usageTotals.get(taskId) ?? NO_USAGE

  const usage: ProcessCallSlice[] = []
  const models: ProcessModelSlice[] = []
  let attributedCalls: ProcessAttributedCall[] = []
  if (full) {
    const followups = bundle.followups.get(taskId) ?? []
    // Where the calls of one (node run, purpose, system kind) belong; null: placed by time.
    const placeOf = (row: {
      readonly taskId: string
      readonly nodeRunId: string | null
      readonly purpose: 'task' | 'system'
      readonly systemKind: string | null
    }): Omit<ProcessCallPlace, 'agentKey' | 'runtimeKey'> | null => {
      const run = row.nodeRunId === null ? undefined : runById.get(row.nodeRunId)
      const runId = run?.nodeRunId ?? null
      // No node run leads a call table to these calls: they are found by what they were recorded
      // with (RFC-630 proposal §5.7, the table lists the calls the summary counts).
      const withoutRun =
        row.nodeRunId === null
          ? {
              withoutRun: {
                taskId: row.taskId,
                purpose: row.purpose,
                systemKind: row.systemKind,
              },
            }
          : {}
      if (row.purpose === 'system') {
        // Follow-up generation has no node run; it is placed below, call by call, by time.
        if (run === undefined && row.systemKind === CLARIFY_FOLLOWUP_KIND && followups.length > 0)
          return null
        return {
          stageKey: run === undefined ? SYSTEM_OTHER_STAGE : stageOfRun(run),
          cause: 'system',
          systemKind: processSystemWorkOfCall(row.systemKind),
          runId,
          nodeRunId: row.nodeRunId,
          ...withoutRun,
        }
      }
      const cause = (run === undefined ? null : causeOfRun(run)) ?? 'first'
      return {
        stageKey: run === undefined ? PROCESS_UNATTRIBUTED_STAGE : stageOfRun(run),
        cause,
        // A call made for a system execution (the session of commit and push or of conflict
        // resolution) is that execution's work. The recorder writes those calls as system work
        // of their kind; one recorded as a task call would still be counted here, by its run.
        ...(cause === 'system'
          ? { systemKind: processSystemWorkOfRerunCause(run?.rerunCause) }
          : {}),
        runId,
        nodeRunId: row.nodeRunId,
        ...withoutRun,
      }
    }
    const { groups, attributed } = followupGroups(followups, gates)
    attributedCalls = attributed
    const followupPlace = (
      stageKey: string,
    ): Omit<ProcessCallPlace, 'agentKey' | 'runtimeKey'> => ({
      stageKey,
      cause: 'system',
      systemKind: CLARIFY_FOLLOWUP_KIND,
      runId: null,
      nodeRunId: null,
    })
    for (const row of bundle.calls.get(taskId) ?? []) {
      const place = placeOf(row)
      if (place !== null) {
        usage.push(callSliceOf(row, place))
        continue
      }
      for (const part of spreadOverGroups(row, groups, CALL_FIELDS))
        usage.push(callSliceOf(part.row, followupPlace(part.stageKey)))
    }
    for (const row of bundle.models.get(taskId) ?? []) {
      const place = placeOf(row)
      if (place !== null) {
        models.push(modelSliceOf(row, place))
        continue
      }
      for (const part of spreadOverGroups(row, groups, MODEL_FIELDS))
        models.push(modelSliceOf(part.row, followupPlace(part.stageKey)))
    }
  }

  const operations: ProcessOperation[] = [...(bundle.taskOperations.get(taskId) ?? [])]
  const seenRuns = new Set<string>()
  for (const row of ownGateRows) {
    if (seenRuns.has(row.gateNodeRunId)) continue
    seenRuns.add(row.gateNodeRunId)
    operations.push(...(bundle.runOperations.get(row.gateNodeRunId) ?? []))
  }

  // Waiting for a person: its status says so, or a round of its own is open.
  const openRound = gates.some(
    (gate) => gate.inherited !== true && !gate.void && gate.closedAt === null,
  )
  const waiting = unit.status === 'active' && (unit.waiting || openRound)

  return {
    unit: waiting === unit.waiting ? unit : { ...unit, waiting },
    executions: classified.executions,
    runs,
    failureCodes: [...failureCodes.values()],
    gates,
    usage,
    models,
    usageTotals,
    hasUsageRecord: usageRecorded(unit.startedAt, usageTotals, input.usageSince),
    invoked,
    usageTaskIds: [taskId],
    attributedCalls,
    operations,
    manualRetries: Math.max(classified.manualRetries, retryOperations),
    failedWrappers: wrappers.filter(
      (wrapper) => wrapper.status === 'failed' || wrapper.status === 'exhausted',
    ).length,
    runsWithoutCause: classified.runsWithoutCause,
    wrappers,
  }
}
