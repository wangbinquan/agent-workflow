// RFC-630 proposal §5.4 — one task or case: its row, its whole course (one line
// per stage with its executions and its waits), every gate round, and what the
// tasks it started spent.
//
// The rounds of a task the unit started are listed and drawn as waits, marked as
// inherited: they count toward the unit's waiting time only, never toward its
// interventions or gate statistics. What those tasks spent is never part of the
// unit's totals.

import {
  PROCESS_CAUSE_GROUP_OF,
  type ObservationGateRoundRow,
  type ObservationInvoked,
  type ObservationLabel,
  type ObservationTimelineRun,
  type ObservationTimelineStage,
  type ObservationTimelineWait,
  type ObservationUnitDetail,
  type ObservationUnitRef,
  type ObservationUnitRow,
} from '@agent-workflow/shared'
import {
  capabilityRefOf,
  type ProcessInvokedTask,
  type ProcessStage,
  type ProcessUnitFacts,
} from './model'
import { completeStages } from './stages'
import { unitRowOf, type ProcessUnitNumbers, type ProcessUnitRowExtras } from './unitSummary'

/** RFC-630 §8.1 — the row of a unit: the RFC-616 row with its type, capability and usage. */
export function observationUnitRowOf(
  item: ProcessUnitNumbers,
  extras: ProcessUnitRowExtras,
): ObservationUnitRow {
  const { unit, usageTotals } = item.facts
  return {
    ...unitRowOf(item, extras),
    type: unit.type,
    capability: capabilityRefOf(unit),
    waiting: unit.waiting,
    calls: usageTotals.calls,
    tokenClasses: usageTotals.tokenClasses,
    interventions: item.interventions,
    // RFC-633: a unit read from its live facts is never one whose facts were archived.
    archived: false,
  }
}

/** Every stage the unit refers to, in catalogue order. */
function stagesOfUnit(facts: ProcessUnitFacts, stages: readonly ProcessStage[]): ProcessStage[] {
  const referenced = new Set<string>()
  for (const run of facts.runs) referenced.add(run.stageKey)
  for (const gate of facts.gates) referenced.add(gate.stageKey)
  for (const wrapper of facts.wrappers) referenced.add(wrapper.stageKey)
  for (const item of facts.invoked) referenced.add(item.stageKey)
  for (const slice of facts.usage) referenced.add(slice.stageKey)
  return completeStages(stages, referenced).sort((a, b) => a.order - b.order)
}

/** A task this unit started, as a reference; null when the reader cannot name it. */
export type ChildRefOf = (taskId: string) => ObservationUnitRef | null

/**
 * The whole course of a unit: a line per stage with its executions (cause, failure, still
 * running), its waits (inherited ones marked) and the tasks it started. A wrapper's line holds
 * its own invocations. Stages with nothing to draw are left out.
 */
export function unitTimelineOf(input: {
  readonly facts: ProcessUnitFacts
  /** The stage catalogue of the unit's capability. */
  readonly stages: readonly ProcessStage[]
  readonly childRef: ChildRefOf
}): ObservationTimelineStage[] {
  const { facts } = input
  const byRun = new Map<
    string,
    {
      agentName: string | null
      models: Set<string>
      tokens: number
      costNano: number
      unpriced: boolean
    }
  >()
  const entryOf = (runId: string) => {
    let entry = byRun.get(runId)
    if (entry === undefined) {
      entry = { agentName: null, models: new Set(), tokens: 0, costNano: 0, unpriced: false }
      byRun.set(runId, entry)
    }
    return entry
  }
  for (const slice of facts.usage) {
    if (slice.runId === null) continue
    const entry = entryOf(slice.runId)
    entry.agentName ??= slice.agentName || null
    entry.tokens += slice.tokens
    entry.costNano += slice.costNano
    // Tokens without a price never read as free: the execution's cost is then a lower bound.
    entry.unpriced ||= slice.unpricedCalls > 0
  }
  for (const slice of facts.models) {
    if (slice.runId === null || slice.model === '') continue
    entryOf(slice.runId).models.add(slice.model)
  }
  return stagesOfUnit(facts, input.stages).flatMap((stage): ObservationTimelineStage[] => {
    const runs: ObservationTimelineRun[] = []
    for (const run of facts.runs) {
      if (run.stageKey !== stage.key || run.startedAt === null) continue
      const usage = byRun.get(run.id)
      runs.push({
        id: run.id,
        cause: PROCESS_CAUSE_GROUP_OF[run.cause],
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        failed: run.failed,
        interrupted: run.interrupted,
        failureCode: run.failureCode,
        agentName: usage?.agentName ?? null,
        models: usage === undefined ? [] : [...usage.models].sort(),
        tokens: usage?.tokens ?? 0,
        costNano: usage?.costNano ?? 0,
        unpriced: usage?.unpriced ?? false,
      })
    }
    for (const wrapper of facts.wrappers) {
      if (wrapper.stageKey !== stage.key || wrapper.startedAt === null) continue
      runs.push({
        id: wrapper.id,
        cause: PROCESS_CAUSE_GROUP_OF[wrapper.cause],
        startedAt: wrapper.startedAt,
        endedAt: wrapper.finishedAt,
        failed: wrapper.status === 'failed',
        interrupted: wrapper.status === 'interrupted',
        failureCode: null,
        agentName: null,
        models: [],
        tokens: 0,
        costNano: 0,
        unpriced: false,
      })
    }
    runs.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
    const waits: ObservationTimelineWait[] = facts.gates
      .filter((gate) => gate.stageKey === stage.key)
      .map((gate) => ({
        kind: gate.kind,
        ordinal: gate.ordinal,
        startedAt: gate.openedAt,
        endedAt: gate.closedAt,
        outcome: gate.outcome,
        inherited: gate.inherited === true,
      }))
      .sort((a, b) => a.startedAt - b.startedAt)
    const seen = new Set<string>()
    const children: ObservationUnitRef[] = []
    for (const item of facts.invoked) {
      if (item.stageKey !== stage.key || seen.has(item.taskId)) continue
      seen.add(item.taskId)
      const ref = input.childRef(item.taskId)
      if (ref !== null) children.push(ref)
    }
    if (runs.length === 0 && waits.length === 0 && children.length === 0) return []
    return [
      {
        key: stage.key,
        label: stage.label,
        kind: stage.kind,
        parentKey: stage.parentKey,
        runs,
        waits,
        children,
      },
    ]
  })
}

/**
 * Every gate round of a unit, oldest first: its own, and those of the tasks it started (marked
 * inherited, with the task they happened in). `people: false` hides who decided.
 */
export function unitGateRoundsOf(input: {
  readonly facts: ProcessUnitFacts
  readonly stages: readonly ProcessStage[]
  readonly childRef: ChildRefOf
  readonly people: boolean
}): ObservationGateRoundRow[] {
  const labels = new Map<string, ObservationLabel>(
    stagesOfUnit(input.facts, input.stages).map((stage) => [stage.key, stage.label]),
  )
  return [...input.facts.gates]
    .sort((a, b) => a.openedAt - b.openedAt || a.instanceKey.localeCompare(b.instanceKey))
    .map((gate): ObservationGateRoundRow => {
      const inherited = gate.inherited === true
      const child =
        inherited && gate.childTaskId !== undefined ? input.childRef(gate.childTaskId) : null
      return {
        stageKey: gate.stageKey,
        stageLabel: labels.get(gate.stageKey) ?? gate.stageKey,
        kind: gate.kind,
        ordinal: gate.ordinal,
        void: gate.void,
        inherited,
        child,
        openedAt: gate.openedAt,
        closedAt: gate.closedAt,
        outcome: gate.outcome,
        comments: gate.measures.comments ?? 0,
        questions: gate.measures.questions ?? 0,
        deciderUserId: input.people ? gate.deciderUserId : null,
        // A round of a task the reader cannot name is not addressed either.
        gateNodeRunId:
          gate.subject?.kind === 'node-run' && (!inherited || child !== null)
            ? gate.subject.id
            : null,
      }
    })
}

/** The tasks started by the units, once per task, without those that are units of the scope. */
function invokedTasksOf(
  units: readonly ProcessUnitFacts[],
  exclude: ReadonlySet<string>,
): ProcessInvokedTask[] {
  const tasks = new Map<string, ProcessInvokedTask>()
  for (const facts of units)
    for (const item of facts.invoked)
      if (!exclude.has(item.taskId) && !tasks.has(item.taskId)) tasks.set(item.taskId, item)
  return [...tasks.values()]
}

function invokedSumOf(tasks: readonly ProcessInvokedTask[]): ObservationInvoked | null {
  if (tasks.length === 0) return null
  const byStage = new Map<
    string,
    { tasks: number; tokens: number; costNano: number; unpriced: boolean }
  >()
  for (const item of tasks) {
    const entry = byStage.get(item.stageKey) ?? {
      tasks: 0,
      tokens: 0,
      costNano: 0,
      unpriced: false,
    }
    entry.tasks++
    entry.tokens += item.tokens
    entry.costNano += item.costNano
    entry.unpriced ||= item.unpriced
    byStage.set(item.stageKey, entry)
  }
  return {
    tasks: tasks.length,
    tokens: tasks.reduce((total, item) => total + item.tokens, 0),
    costNano: tasks.reduce((total, item) => total + item.costNano, 0),
    unpriced: tasks.some((item) => item.unpriced),
    byStage: [...byStage]
      .map(([stageKey, value]) => ({ stageKey, ...value }))
      .sort((a, b) => b.costNano - a.costNano || a.stageKey.localeCompare(b.stageKey)),
  }
}

/**
 * RFC-630 §5.2 — "the tasks it started spent another ¥x" for one capability or one unit: the
 * units' `invoked`, once per task, without the tasks that are units of this scope themselves
 * (`exclude`: the scope's task ids). Never part of a total; null when they started nothing.
 */
export function invokedOf(
  units: readonly ProcessUnitFacts[],
  exclude: ReadonlySet<string> = new Set(),
): ObservationInvoked | null {
  return invokedSumOf(invokedTasksOf(units, exclude))
}

/** The same for one unit, with the tasks themselves. */
export function unitInvokedOf(
  facts: ProcessUnitFacts,
  childOf: (
    taskId: string,
  ) => { readonly ref: ObservationUnitRef; readonly capabilityName: string | null } | null,
): ObservationUnitDetail['invoked'] {
  const tasks = invokedTasksOf(
    [facts],
    new Set(facts.unit.taskId === null ? [] : [facts.unit.taskId]),
  )
  const sum = invokedSumOf(tasks)
  if (sum === null) return null
  return {
    ...sum,
    units: tasks.flatMap((item) => {
      const child = childOf(item.taskId)
      return child === null
        ? []
        : [
            {
              ...child.ref,
              capabilityName: child.capabilityName,
              tokens: item.tokens,
              costNano: item.costNano,
              unpriced: item.unpriced,
            },
          ]
    }),
  }
}
