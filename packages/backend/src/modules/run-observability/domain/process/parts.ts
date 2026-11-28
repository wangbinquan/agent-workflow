// RFC-630 §5.4 — restriction to a part of each run.
//
// An "only" filter on a stage, an agent, a model, a cause or a system kind keeps,
// of every unit, the facts of that part and nothing else; the result has the same
// shape as the unit's facts, so everything that reads unit facts (the stage
// totals, the gate summaries, the measures) works on it unchanged.
//
//   part            executions / runs              usage slices                 human gates
//   stage           of the stage                   of the stage                 held there, and reviews of its output
//   stage (wrapper) of every stage inside it       of every stage inside it     of every stage inside it
//                   (nested wrappers included), and the wrapper's own invocations
//   cause           of the cause group             of the cause group           none
//   agent           none (counted as calls)        the agent's calls            reviews of the output of the stages it
//                                                                               worked on, and the questions they asked
//   model           none (counted as calls)        the model's part (by model)  none
//   system kind     the platform sessions of it    the calls of it              none
//
// Failure codes are those of the executions kept; for an agent or a model, those of
// the executions its calls were made for; a system kind has none.

import {
  PROCESS_CAUSE_GROUP_OF,
  parseObservationModelKey,
  processSystemWorkOfCall,
  type ObservationMeasures,
  type ObservationPartKind,
} from '@agent-workflow/shared'
import { UNIT_MEASURES, measuresOf, partPresent, samplesOf, type MeasureSpec } from './measures'
import {
  usageTotalsOfModels,
  usageTotalsOfSlices,
  type ProcessFailureCode,
  type ProcessRun,
  type ProcessStage,
  type ProcessUnitFacts,
} from './model'
import { unitNumbers, type ProcessUnitNumbers } from './unitSummary'

/** One "only" filter on a part of each run. */
export interface ProcessPart {
  readonly kind: ObservationPartKind
  readonly key: string
}

/** The system kind follow-up generation is recorded under; its calls are placed by time. */
const FOLLOWUP_KIND = 'clarify-followup'

export function isWrapperStage(stages: readonly ProcessStage[], key: string): boolean {
  return stages.find((stage) => stage.key === key)?.kind.startsWith('wrapper-') === true
}

/** The stage and, for a wrapper, every stage nested in it at any depth. */
export function stagesUnder(stages: readonly ProcessStage[], key: string): ReadonlySet<string> {
  const keys = new Set([key])
  let grew = true
  while (grew) {
    grew = false
    for (const stage of stages) {
      if (stage.parentKey === null || keys.has(stage.key) || !keys.has(stage.parentKey)) continue
      keys.add(stage.key)
      grew = true
    }
  }
  return keys
}

/** Failure codes of some runs, by stage and code. */
function failureCodesOfRuns(runs: readonly ProcessRun[]): ProcessFailureCode[] {
  const codes = new Map<string, ProcessFailureCode>()
  for (const run of runs) {
    if (!run.failed || run.failureCode === null) continue
    const key = `${run.stageKey}\u0000${run.failureCode}`
    const previous = codes.get(key)
    codes.set(key, {
      stageKey: run.stageKey,
      code: run.failureCode,
      runs: (previous?.runs ?? 0) + 1,
    })
  }
  return [...codes.values()]
}

const systemKindOf = (row: { readonly systemKind?: string | null }) =>
  processSystemWorkOfCall(row.systemKind)

/**
 * The facts of one unit restricted to a part. `stages` is the stage catalogue of the unit's
 * capability; it is needed to know what a wrapper holds.
 */
export function restrictToPart(
  facts: ProcessUnitFacts,
  part: ProcessPart,
  stages: readonly ProcessStage[] = [],
): ProcessUnitFacts {
  const none = {
    executions: [],
    runs: [],
    failureCodes: [],
    gates: [],
    usage: [],
    models: [],
    wrappers: [],
    invoked: [],
    attributedCalls: [],
  } as const
  let kept: Pick<
    ProcessUnitFacts,
    | 'executions'
    | 'runs'
    | 'failureCodes'
    | 'gates'
    | 'usage'
    | 'models'
    | 'wrappers'
    | 'invoked'
    | 'attributedCalls'
  >
  switch (part.kind) {
    case 'stage': {
      const keys = stagesUnder(stages, part.key)
      const inside = (row: { readonly stageKey: string }) => keys.has(row.stageKey)
      kept = {
        executions: facts.executions.filter(inside),
        runs: facts.runs.filter(inside),
        failureCodes: facts.failureCodes.filter(inside),
        gates: facts.gates.filter(
          (gate) =>
            keys.has(gate.stageKey) ||
            (gate.kind === 'review' &&
              gate.relatedStageKey !== null &&
              keys.has(gate.relatedStageKey)),
        ),
        usage: facts.usage.filter(inside),
        models: facts.models.filter(inside),
        wrappers: facts.wrappers.filter(inside),
        invoked: facts.invoked.filter(inside),
        attributedCalls: facts.attributedCalls.filter(inside),
      }
      break
    }
    case 'cause': {
      const of = (row: { readonly cause: keyof typeof PROCESS_CAUSE_GROUP_OF }) =>
        PROCESS_CAUSE_GROUP_OF[row.cause] === part.key
      const runs = facts.runs.filter(of)
      kept = {
        ...none,
        executions: facts.executions.filter(of),
        runs,
        failureCodes: failureCodesOfRuns(runs),
        usage: facts.usage.filter(of),
        models: facts.models.filter(of),
        attributedCalls: part.key === 'system' ? facts.attributedCalls : [],
      }
      break
    }
    case 'agent': {
      const usage = facts.usage.filter((slice) => slice.agentKey === part.key)
      const models = facts.models.filter((slice) => slice.agentKey === part.key)
      const worked = new Set([...usage, ...models].map((slice) => slice.stageKey))
      const runIds = new Set(
        [...usage, ...models].flatMap((slice) => (slice.runId === null ? [] : [slice.runId])),
      )
      const runs = facts.runs.filter((run) => runIds.has(run.id))
      kept = {
        ...none,
        runs,
        failureCodes: failureCodesOfRuns(runs),
        gates: facts.gates.filter(
          (gate) =>
            gate.inherited !== true &&
            (gate.kind === 'review' || gate.kind === 'clarify') &&
            gate.relatedStageKey !== null &&
            worked.has(gate.relatedStageKey),
        ),
        usage,
        models,
      }
      break
    }
    case 'model': {
      const key = parseObservationModelKey(part.key)
      const models =
        key === null
          ? []
          : facts.models.filter(
              (slice) => slice.runtimeKey === key.runtimeKey && slice.model === key.model,
            )
      const runIds = new Set(models.flatMap((slice) => (slice.runId === null ? [] : [slice.runId])))
      const runs = facts.runs.filter((run) => runIds.has(run.id))
      kept = { ...none, runs, failureCodes: failureCodesOfRuns(runs), models }
      break
    }
    case 'system': {
      const of = (row: { readonly cause: string; readonly systemKind?: string | null }) =>
        row.cause === 'system' && systemKindOf(row) === part.key
      kept = {
        ...none,
        executions: facts.executions.filter(of),
        runs: facts.runs.filter(of),
        usage: facts.usage.filter(of),
        models: facts.models.filter(of),
        attributedCalls: part.key === FOLLOWUP_KIND ? facts.attributedCalls : [],
      }
      break
    }
  }
  return {
    ...facts,
    ...kept,
    usageTotals:
      part.kind === 'model' ? usageTotalsOfModels(kept.models) : usageTotalsOfSlices(kept.usage),
    failedWrappers: kept.wrappers.filter(
      (wrapper) => wrapper.status === 'failed' || wrapper.status === 'exhausted',
    ).length,
  }
}

/** How a part is measured. */
export function partSpecOf(part: ProcessPart, stages: readonly ProcessStage[] = []): MeasureSpec {
  switch (part.kind) {
    case 'stage':
      return {
        grain: 'part',
        runsAre: 'executions',
        usage: 'calls',
        gates: true,
        wrapperKey: isWrapperStage(stages, part.key) ? part.key : null,
      }
    case 'cause':
      return {
        grain: 'part',
        runsAre: 'executions',
        usage: 'calls',
        gates: false,
        wrapperKey: null,
      }
    case 'agent':
      return { grain: 'part', runsAre: 'calls', usage: 'calls', gates: true, wrapperKey: null }
    case 'model':
      return { grain: 'part', runsAre: 'calls', usage: 'models', gates: false, wrapperKey: null }
    case 'system':
      return { grain: 'part', runsAre: 'calls', usage: 'calls', gates: false, wrapperKey: null }
  }
}

/**
 * Two parts at once (a breakdown under an "only" filter): calls are counted when either counts
 * calls, the model split is read when either is a model, gates only when both have them. A
 * wrapper's own invocations are no longer what is counted once the wrapper is narrowed further.
 */
export function combinedSpecOf(specs: readonly MeasureSpec[]): MeasureSpec {
  if (specs.length === 0) return UNIT_MEASURES
  if (specs.length === 1) return specs[0]!
  return {
    grain: 'part',
    runsAre: specs.some((spec) => spec.runsAre === 'calls') ? 'calls' : 'executions',
    usage: specs.some((spec) => spec.usage === 'models') ? 'models' : 'calls',
    gates: specs.every((spec) => spec.gates),
    wrapperKey: null,
  }
}

/** The spec of the parts applied in order; whole runs when there is none. */
export function specOfParts(
  parts: readonly ProcessPart[],
  stages: readonly ProcessStage[] = [],
): MeasureSpec {
  return combinedSpecOf(parts.map((part) => partSpecOf(part, stages)))
}

/**
 * The numbers of the units restricted to every part in turn, of the units that have something
 * in the result. With no part, the units as they are.
 */
export function partNumbersOf(
  items: readonly ProcessUnitNumbers[],
  parts: readonly ProcessPart[],
  stages: readonly ProcessStage[],
  now: number,
): ProcessUnitNumbers[] {
  if (parts.length === 0) return [...items]
  const spec = specOfParts(parts, stages)
  return items.flatMap((item) => {
    let facts = item.facts
    for (const part of parts) facts = restrictToPart(facts, part, stages)
    return partPresent(facts, spec) ? [unitNumbers(facts, now)] : []
  })
}

/** RFC-630 §5.4 — the measures of a part of each run (or of whole runs, with no part). */
export function partMeasuresOf(
  items: readonly ProcessUnitNumbers[],
  parts: readonly ProcessPart[],
  stages: readonly ProcessStage[],
  now: number,
): ObservationMeasures {
  const spec = specOfParts(parts, stages)
  return measuresOf(samplesOf(partNumbersOf(items, parts, stages, now), spec), spec)
}
