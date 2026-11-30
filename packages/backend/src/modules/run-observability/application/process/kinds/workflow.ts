// RFC-616 §6.1 — workflows. A unit is a task; a stage is a canvas node.
// RFC-630 — agent tasks (one agent run directly) go through this loader too: a
// fourth type with a single stage.

import {
  PROCESS_ORIGINS,
  type ProcessHint,
  type ProcessOrigin,
  type ProcessUnitStageRow,
  type ProcessWorkflowSummary,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { ProcessTaskUnitRow } from '@/platform/contracts/processFacts'
import {
  clarifySummaryOf,
  mindmapSummaryOf,
  reviewSummaryOf,
} from '../../../domain/process/gateSummary'
import { hintsOf } from '../../../domain/process/hints'
import {
  capabilityGroupKey,
  unitEnded,
  type ProcessStage,
  type ProcessUnitFacts,
} from '../../../domain/process/model'
import {
  AGENT_STAGE,
  agentStageCatalog,
  completeStages,
  workflowStageCatalog,
  type WorkflowStageCatalog,
} from '../../../domain/process/stages'
import { stageRowsOf, stageTotalsOf } from '../../../domain/process/stageSummary'
import { gateSpan, unionLength } from '../../../domain/process/timeline'
import {
  commonMetrics,
  timeSplitOf,
  waitShareOf,
  type ProcessUnitNumbers,
} from '../../../domain/process/unitSummary'
import { loadTaskBundle, workflowNamesOf, type ProcessDepth, type ProcessSources } from '../sources'
import {
  baseSummary,
  clarifyHintFacts,
  firstPassUnitsOf,
  gateHintFacts,
  reworkTokensOf,
  stageHintFacts,
  topWaitOf,
  type SummaryFrame,
} from '../summaryBase'
import { taskUnitFacts, unitOfTask } from './taskUnits'

/** RFC-630 §5.3: what one capability of a batch is classified by. */
export interface WorkflowCapabilityLoad {
  /** null at list depth for a workflow: stages are the raw node ids there. */
  readonly catalog: WorkflowStageCatalog | null
  /** The newest unit's frozen definition; null for agent tasks and at list depth. */
  readonly definition: WorkflowDefinition | null
}

export interface WorkflowLoad {
  readonly facts: readonly ProcessUnitFacts[]
  /**
   * The catalogue and definition of the capability of the newest row (what a summary of one
   * capability reads). Same as `capabilities.get(capabilityGroupKey(facts[0].unit))`.
   */
  readonly catalog: WorkflowStageCatalog | null
  readonly definition: WorkflowDefinition | null
  /** RFC-630: every capability among the rows, by `capabilityGroupKey`. */
  readonly capabilities: ReadonlyMap<string, WorkflowCapabilityLoad>
  /** Follow-up generation calls, by the unit that made them. */
  readonly followups: ReadonlyMap<
    string,
    readonly {
      /** RFC-633: the call, for the projection's `mindmap-call` rows. */
      readonly callId: string
      readonly durationMs: number | null
      readonly tokens: number
    }[]
  >
}

/** Stage keys anything of the units refers to. */
export function referencedStages(facts: readonly ProcessUnitFacts[]): Set<string> {
  const keys = new Set<string>()
  for (const unit of facts) {
    for (const execution of unit.executions) keys.add(execution.stageKey)
    for (const slice of unit.usage) keys.add(slice.stageKey)
    for (const gate of unit.gates) keys.add(gate.stageKey)
    for (const wrapper of unit.wrappers) keys.add(wrapper.stageKey)
    for (const item of unit.invoked) keys.add(item.stageKey)
  }
  return keys
}

/**
 * Units of workflows and of agent tasks (RFC-630: a task running one agent is a fourth type with
 * one stage, no review, and clarify when its launch allowed it).
 *
 * RFC-630 §5.3: the rows may belong to any number of capabilities. The facts are read once for
 * all of them; what differs per capability is the definition (stage catalogue, loop limits,
 * mindmap categories, stage names), read once per workflow from that workflow's newest row, and
 * used to classify that workflow's units. Agent tasks need no definition.
 */
export async function loadWorkflowUnits(
  sources: ProcessSources,
  rows: readonly ProcessTaskUnitRow[],
  depth: ProcessDepth,
  /** RFC-633: the projection reads the calls ended by its snapshot (`loadTaskBundle`). */
  options: { readonly endedAtOrBefore?: number } = {},
): Promise<WorkflowLoad> {
  const taskIds = rows.map((row) => row.taskId)
  const [bundle, usageSince, names] = await Promise.all([
    loadTaskBundle(
      sources,
      taskIds,
      depth,
      options.endedAtOrBefore === undefined ? {} : { endedAtOrBefore: options.endedAtOrBefore },
    ),
    sources.calls.usageSince(),
    workflowNamesOf(
      sources,
      new Set(rows.filter((row) => row.subjectKind === 'workflow').map((row) => row.subjectId)),
    ),
  ])
  const units = rows.map((row) =>
    unitOfTask(
      row,
      row.subjectKind === 'workflow'
        ? row.subjectId === null
          ? null
          : (names.get(row.subjectId) ?? null)
        : row.subjectName,
    ),
  )
  // Rows are newest first: each capability follows its newest unit.
  const byCapability = new Map<string, number[]>()
  units.forEach((unit, index) => {
    const key = capabilityGroupKey(unit)
    const list = byCapability.get(key)
    if (list) list.push(index)
    else byCapability.set(key, [index])
  })
  const capabilities = new Map<string, WorkflowCapabilityLoad>()
  for (const [key, indexes] of byCapability) {
    const newest = rows[indexes[0]!]!
    const executed = new Set<string>()
    for (const index of indexes) {
      const taskId = rows[index]!.taskId
      for (const run of bundle.nodeRuns.get(taskId) ?? []) executed.add(run.nodeId)
      for (const wrapper of bundle.wrappers.get(taskId) ?? []) executed.add(wrapper.nodeId)
      for (const gate of bundle.gates.get(taskId) ?? []) {
        executed.add(gate.stageNodeId)
        if (gate.relatedNodeId !== null) executed.add(gate.relatedNodeId)
      }
      for (const descendant of bundle.descendants.get(taskId) ?? []) {
        if (descendant.callNodeId !== null) executed.add(descendant.callNodeId)
      }
    }
    if (newest.subjectKind === 'agent') {
      capabilities.set(key, {
        catalog: agentStageCatalog(units[indexes[0]!]!.subjectName, executed),
        definition: null,
      })
      continue
    }
    if (depth !== 'full') {
      capabilities.set(key, { catalog: null, definition: null })
      continue
    }
    const definition = await sources.tasks.definition(newest.taskId)
    capabilities.set(key, { catalog: workflowStageCatalog(definition, executed), definition })
  }
  const identity = (nodeId: string) => nodeId
  const facts = rows.map((row, index) => {
    const unit = units[index]!
    const catalog = capabilities.get(capabilityGroupKey(unit))?.catalog ?? null
    return taskUnitFacts({
      unit,
      bundle,
      depth,
      usageSince,
      resolvers: { stageOfNode: catalog?.stageOf ?? identity },
    })
  })
  const first = facts[0] ? capabilities.get(capabilityGroupKey(facts[0].unit)) : undefined
  const catalog = first?.catalog ?? null
  const definition = first?.definition ?? null
  const followups = new Map(
    taskIds.map((taskId) => [
      taskId,
      (bundle.followups.get(taskId) ?? []).map((call) => ({
        callId: call.id,
        durationMs: call.endedAt === null ? null : Math.max(0, call.endedAt - call.startedAt),
        tokens: call.tokens,
      })),
    ]),
  )
  return { facts, catalog, definition, capabilities, followups }
}

/** RFC-630: the catalogue load of one capability; the newest row's when none is named. */
export function workflowCapabilityOf(
  load: WorkflowLoad,
  capability?: string,
): WorkflowCapabilityLoad {
  if (capability !== undefined) {
    const found = load.capabilities.get(capability)
    if (found !== undefined) return found
  }
  return { catalog: load.catalog, definition: load.definition }
}

/**
 * Every stage of one capability's units: its catalogue, completed with anything the units
 * refer to. `capability` (a `capabilityGroupKey`) picks the capability; by default the newest row's.
 */
function stagesOf(
  load: WorkflowLoad,
  facts: readonly ProcessUnitFacts[],
  capability?: string,
): ProcessStage[] {
  const { catalog, definition } = workflowCapabilityOf(load, capability)
  const agent = catalog !== null && catalog.stages[0]?.key === AGENT_STAGE
  return completeStages(
    catalog?.stages ?? [],
    referencedStages(facts),
    definition !== null || agent,
  )
}

/** The hints of one workflow, or of one agent (which only gets the generic rules). */
function workflowHintsOf(input: {
  readonly kind: 'workflow' | 'agent'
  readonly current: readonly ProcessUnitNumbers[]
  readonly rows: ReturnType<typeof stageRowsOf>
  readonly clarify: ReturnType<typeof clarifySummaryOf>
  readonly now: number
}): ProcessHint[] {
  const { current, rows, now } = input
  const facts = current.map((item) => item.facts)
  const topWait = topWaitOf(timeSplitOf(current))
  const rework = reworkTokensOf(current)
  const metrics = commonMetrics(current)
  const loopRows = new Map(rows.filter((row) => row.loop !== null).map((row) => [row.key, row]))
  // The invocations the cap rate is a share of: those of ended units (stageSummary's loop facts).
  const loopRuns = new Map<string, number>()
  for (const unit of facts) {
    if (!unitEnded(unit.unit)) continue
    for (const wrapper of unit.wrappers) {
      loopRuns.set(wrapper.stageKey, (loopRuns.get(wrapper.stageKey) ?? 0) + 1)
    }
  }
  return hintsOf({
    kind: input.kind,
    units: current.length,
    succeededUnits: current.filter((item) => item.facts.unit.status === 'succeeded').length,
    waitShare: waitShareOf(current),
    topWaitKind: topWait.kind,
    topWaitShare: topWait.share,
    gates: gateHintFacts(facts, ['review', 'clarify']),
    stages: stageHintFacts(stageTotalsOf(current, now).totals, (key) => {
      const loop = loopRows.get(key)?.loop
      return loop
        ? {
            loopRuns: loopRuns.get(key) ?? 0,
            loopCapRate: loop.capRate,
            loopRoundsMean: loop.roundsMean,
          }
        : {}
    }),
    reworkTokenShare: rework.share,
    reworkTokens: rework.tokens,
    reworkCostNano: rework.costNano,
    clarify: clarifyHintFacts(input.clarify),
    firstPassRate: metrics.firstPassRate ?? null,
    firstPassUnits: firstPassUnitsOf(current),
    coordinationShare: null,
    completion: null,
    delivery: null,
    blocked: null,
  })
}

/**
 * RFC-630 §5.7 — the hints of one agent capability (tasks that run one agent directly): only
 * the generic rules (`OBSERVATION_AGENT_HINTS`) apply.
 */
export function agentHints(input: {
  readonly load: WorkflowLoad
  readonly current: readonly ProcessUnitNumbers[]
  /** The agent capability (`capabilityGroupKey`); by default the newest row's. */
  readonly capability?: string
  readonly now: number
}): ProcessHint[] {
  const facts = input.current.map((item) => item.facts)
  const rows = stageRowsOf({
    stages: stagesOf(input.load, facts, input.capability),
    numbers: input.current,
    now: input.now,
  })
  return workflowHintsOf({
    kind: 'agent',
    current: input.current,
    rows,
    clarify: clarifySummaryOf(facts, { people: false }),
    now: input.now,
  })
}

export function workflowSummary(input: {
  readonly frame: SummaryFrame
  readonly load: WorkflowLoad
  readonly current: readonly ProcessUnitNumbers[]
  readonly baseline: readonly ProcessUnitNumbers[] | null
  /** Units of the window before the origin filter, for the origin counts. */
  readonly originRows: readonly { readonly origin: ProcessOrigin }[]
  readonly people: boolean
  readonly now: number
  /**
   * RFC-630: the workflow (`capabilityGroupKey`) being described when the load holds several;
   * by default the newest row's.
   */
  readonly capability?: string
}): ProcessWorkflowSummary {
  const { load, current, baseline, now } = input
  const { catalog, definition } = workflowCapabilityOf(load, input.capability)
  const facts = current.map((item) => item.facts)
  const stages = stagesOf(
    load,
    [...facts, ...(baseline ?? []).map((item) => item.facts)],
    input.capability,
  )
  const rows = stageRowsOf({
    stages,
    numbers: current,
    loops: catalog?.loops,
    baseline,
    now,
  })
  const review = reviewSummaryOf(facts, { people: input.people })
  const clarify = clarifySummaryOf(facts, { people: input.people })
  const mindmap = mindmapSummaryOf(facts, {
    // Of the units being described: under a revision split the load holds both groups.
    followups: facts.flatMap((unit) => load.followups.get(unit.unit.id) ?? []),
    categories: catalog?.mindmapCategories ?? new Map(),
  })
  const hints = workflowHintsOf({ kind: 'workflow', current, rows, clarify, now })
  const originCounts = new Map<ProcessOrigin, number>()
  for (const row of input.originRows) {
    originCounts.set(row.origin, (originCounts.get(row.origin) ?? 0) + 1)
  }
  return {
    ...baseSummary(input.frame, current, baseline, {
      metrics: {},
      baselineMetrics: baseline === null ? null : {},
      hints,
      // A revision split divides the range's own units, so the picker lists both groups;
      // a period comparison's baseline belongs to another range and stays out of it.
      revisionUnits:
        input.frame.compare.mode === 'version' ? [...current, ...(baseline ?? [])] : current,
    }),
    kind: 'workflow',
    origins: PROCESS_ORIGINS.filter((origin) => originCounts.has(origin)).map((origin) => ({
      origin,
      units: originCounts.get(origin)!,
    })),
    stages: rows,
    definition,
    review,
    clarify,
    mindmap,
  }
}

/** The stages of one unit, for its expanded row. */
export function unitStageRows(
  stages: readonly ProcessStage[],
  facts: ProcessUnitFacts,
  now: number,
): ProcessUnitStageRow[] {
  const end = Math.max(facts.unit.startedAt, facts.unit.endedAt ?? now)
  return [...stages]
    .sort((a, b) => a.order - b.order)
    .map((stage): ProcessUnitStageRow => {
      const executions = facts.executions.filter((item) => item.stageKey === stage.key)
      const gates = facts.gates.filter((gate) => gate.stageKey === stage.key)
      // RFC-630: rounds of a task this unit started count toward the waiting time only.
      const own = gates.filter((gate) => gate.inherited !== true)
      const wrapperMs = facts.wrappers
        .filter((wrapper) => wrapper.stageKey === stage.key && wrapper.durationMs !== null)
        .reduce((total, wrapper) => total + (wrapper.durationMs ?? 0), 0)
      return {
        key: stage.key,
        label: stage.label,
        kind: stage.kind,
        parentKey: stage.parentKey,
        removed: stage.removed,
        runs: executions.reduce((total, item) => total + item.runs, 0),
        failedRuns: executions.reduce((total, item) => total + item.failedRuns, 0),
        autoRetries: executions
          .filter((item) => item.cause === 'auto-retry')
          .reduce((total, item) => total + item.runs, 0),
        durationMs:
          wrapperMs > 0 ? wrapperMs : executions.reduce((total, item) => total + item.activeMs, 0),
        tokens: facts.usage
          .filter((slice) => slice.stageKey === stage.key)
          .reduce((total, slice) => total + slice.tokens, 0),
        gateRounds: own.filter((gate) => !gate.void && gate.closedAt !== null).length,
        // The time the unit waited here, as in the summary: two rounds open at once are waited
        // for once, not twice.
        gateWaitMs: unionLength(
          gates.flatMap((gate) => {
            const span = gateSpan(gate, facts.unit.startedAt, end)
            return span === null ? [] : [span]
          }),
        ),
        comments: own.reduce((total, gate) => total + (gate.measures.comments ?? 0), 0),
        questions: own.reduce((total, gate) => total + (gate.measures.questions ?? 0), 0),
      }
    })
    .filter(
      (row) =>
        row.runs > 0 ||
        // A wrapper has no runs of its own, only the span of its invocations.
        row.durationMs > 0 ||
        row.gateRounds > 0 ||
        row.gateWaitMs > 0 ||
        row.tokens > 0,
    )
}

export { stagesOf as workflowStagesOf }
