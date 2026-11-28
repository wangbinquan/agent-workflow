// RFC-630 §5.5 — "break down by": one set of measures per value of a dimension.
//
// Dimensions of the position and of the run (type, capability, origin, owner,
// version) group the units. Dimensions inside the run (stage, agent, model, cause,
// system kind) restrict every unit to each value in turn; those rows are always at
// part grain. With an "only" filter active, a row shows both conditions at once,
// so (but for type and capability, which change the position and keep the filter)
// its `drill` is false.
//
// At most OBSERVATION_BREAKDOWN_ROWS rows are kept, the most costly first; the
// others are merged into `rest`, so the rows still add up to the scope's totals.
// Stages are never cut and keep the catalogue's order. A call that used two
// models is under both model rows: only tokens and cost add up there.
//
// Platform calls (calls that belong to no task) are passed in aggregated; under
// the scope "everything" they appear as the `platform` type, one capability row
// per system kind, and in the agent, model, cause (system) and system-kind rows.

import {
  OBSERVATION_BREAKDOWN_ROWS,
  PROCESS_CAUSE_GROUPS,
  observationModelKey,
  observationTokenTotal,
  processSystemWorkOfCall,
  type ObservationBreakdown,
  type ObservationBreakdownRow,
  type ObservationCapabilityExtra,
  type ObservationCapabilityRef,
  type ObservationDimension,
  type ObservationLabel,
  type ObservationPartKind,
} from '@agent-workflow/shared'
import {
  PLATFORM_MEASURES,
  UNIT_MEASURES,
  addPlatformSamples,
  emptySamples,
  measuresOf,
  mergeSamples,
  samplesOf,
  type MeasureSamples,
  type MeasureSpec,
  type PlatformCallTotals,
  type PlatformCalls,
} from './measures'
import { capabilityGroupKey, capabilityRefOf, type ProcessStage } from './model'
import { partNumbersOf, specOfParts, type ProcessPart } from './parts'
import type { ProcessUnitNumbers } from './unitSummary'

/** The key of the row that holds platform calls in a breakdown by origin or owner. */
export const PLATFORM_ROW_KEY = 'platform'
/** The key of a unit without an owner, or without a revision. */
export const NO_KEY = '-'

export interface BreakdownContext {
  /** The units of the scope, at full depth (run-attribute filters already applied). */
  readonly units: readonly ProcessUnitNumbers[]
  /** The active "only" filter on a part of each run; null when there is none. */
  readonly part: ProcessPart | null
  /** Any "only" filter is active, a part or a run attribute (origin, owner, version). */
  readonly filtered: boolean
  /** The stage catalogue of the scope's one capability: stage rows and wrapper parts. */
  readonly stages: readonly ProcessStage[]
  readonly now: number
  /** Calls that belong to no task, for the scope "everything"; absent elsewhere. */
  readonly platform?: PlatformCalls | null
  /** Columns only one type has, on the rows of a breakdown by capability. */
  readonly extraOf?: (
    capability: ObservationCapabilityRef,
    units: readonly ProcessUnitNumbers[],
  ) => ObservationCapabilityExtra | undefined
  /** The comparison baseline's units: stage rows carry their duration and tokens. */
  readonly baseline?: readonly ProcessUnitNumbers[] | null
}

interface Draft {
  readonly key: string
  readonly label: ObservationLabel | null
  readonly sub: string | null
  readonly drill: boolean
  readonly spec: MeasureSpec
  samples: MeasureSamples
  readonly extraFields: Omit<
    ObservationBreakdownRow,
    'key' | 'label' | 'sub' | 'drill' | 'measures'
  >
}

const PART_DIMENSIONS: ReadonlySet<ObservationDimension> = new Set([
  'stage',
  'agent',
  'model',
  'cause',
  'system',
])

/** The platform calls that fall in a part (or in two parts at once, where that can be told). */
function platformRowsOf(
  platform: PlatformCalls | null | undefined,
  parts: readonly ProcessPart[],
): readonly PlatformCallTotals[] {
  if (platform == null) return []
  // Platform calls are all system work: "cause = system" does not narrow them.
  const narrowing = parts.filter((part) => !(part.kind === 'cause' && part.key === 'system'))
  if (
    parts.some((part) => part.kind === 'stage' || (part.kind === 'cause' && part.key !== 'system'))
  )
    return []
  if (narrowing.length === 0) return platform.byKind
  // The store aggregates one dimension at a time: two narrowing parts cannot be told apart.
  if (narrowing.length > 1) return []
  const part = narrowing[0]!
  if (part.kind === 'agent') return platform.byAgent.filter((row) => row.key === part.key)
  if (part.kind === 'model') return platform.byModel.filter((row) => row.key === part.key)
  return platform.byKind.filter(
    (row) => processSystemWorkOfCall(row.systemKind ?? row.key) === part.key,
  )
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const item of items) {
    const value = key(item)
    const list = grouped.get(value)
    if (list) list.push(item)
    else grouped.set(value, [item])
  }
  return grouped
}

const isEmpty = (samples: MeasureSamples) =>
  samples.units === 0 &&
  samples.calls === 0 &&
  samples.costNano === 0 &&
  observationTokenTotal(samples.tokens) === 0

const rowOf = (draft: Draft): ObservationBreakdownRow => ({
  key: draft.key,
  label: draft.label,
  sub: draft.sub,
  drill: draft.drill,
  measures: measuresOf(draft.samples, draft.spec),
  ...draft.extraFields,
})

/** Rows of a dimension of the position or of the run: the units grouped. */
function unitRows(context: BreakdownContext, dimension: ObservationDimension): Draft[] {
  const parts = context.part === null ? [] : [context.part]
  const spec = context.part === null ? UNIT_MEASURES : specOfParts(parts, context.stages)
  const drill = dimension === 'type' || dimension === 'capability' || !context.filtered
  const keyOf = (item: ProcessUnitNumbers): string => {
    const unit = item.facts.unit
    switch (dimension) {
      case 'type':
        return unit.type
      case 'capability':
        return capabilityGroupKey(unit)
      case 'origin':
        return unit.origin
      case 'owner':
        return unit.ownerUserId ?? NO_KEY
      default:
        return unit.subjectRevision === null ? NO_KEY : String(unit.subjectRevision)
    }
  }
  const drafts: Draft[] = []
  for (const [key, items] of groupBy(context.units, keyOf)) {
    const unit = items[0]!.facts.unit
    const capability = capabilityRefOf(unit)
    const samples = samplesOf(partNumbersOf(items, parts, context.stages, context.now), spec)
    // Under a part filter, a group that has nothing in the part has no row.
    if (context.part !== null && isEmpty(samples)) continue
    const extra = dimension === 'capability' ? context.extraOf?.(capability, items) : undefined
    drafts.push({
      key,
      label: dimension === 'capability' ? capability.name : null,
      sub: dimension === 'capability' ? unit.type : null,
      drill,
      spec,
      samples,
      extraFields: {
        ...(dimension === 'capability' ? { capability } : {}),
        ...(dimension === 'owner' && unit.ownerUserId !== null ? { userId: unit.ownerUserId } : {}),
        ...(extra === undefined ? {} : { extra }),
      },
    })
  }
  const platform = platformRowsOf(context.platform, parts)
  if (platform.length === 0 || dimension === 'version') return drafts
  // The platform's row holds what the scope's totals hold of these calls: their tokens, cost and
  // calls always, and runs with their time only where the scope counts calls as runs. Where it
  // counts executions (whole runs; "only system work", which narrows to the system executions
  // of the units) a platform call is no run — a row that counted it would not add up to the
  // tiles, and its share of the run time could pass 100%.
  const platformSpec: MeasureSpec = { ...PLATFORM_MEASURES, runsAre: spec.runsAre }
  const platformDraft = (
    key: string,
    rows: readonly PlatformCallTotals[],
    fields: Draft['extraFields'],
  ): Draft => {
    const samples = emptySamples()
    addPlatformSamples(samples, rows, platformSpec)
    return {
      key,
      label: null,
      sub: null,
      drill,
      spec: platformSpec,
      samples,
      extraFields: fields,
    }
  }
  if (dimension === 'capability') {
    for (const [kind, rows] of groupBy(platform, (row) =>
      processSystemWorkOfCall(row.systemKind ?? row.key),
    )) {
      const capability: ObservationCapabilityRef = {
        type: 'platform',
        id: kind,
        name: null,
        deleted: false,
      }
      drafts.push({
        ...platformDraft(`platform:${kind}`, rows, { capability }),
        sub: 'platform',
      })
    }
  } else {
    drafts.push(platformDraft(PLATFORM_ROW_KEY, platform, {}))
  }
  return drafts
}

interface PartKeyMeta {
  readonly label: ObservationLabel | null
  readonly sub: string | null
  readonly fields: Draft['extraFields']
}

/** The values of a dimension inside the run that occur among the units (and platform calls). */
function partKeysOf(
  context: BreakdownContext,
  dimension: ObservationPartKind,
  items: readonly ProcessUnitNumbers[],
): Map<string, PartKeyMeta> {
  const keys = new Map<string, PartKeyMeta>()
  const note = (key: string, meta: PartKeyMeta) => {
    if (!keys.has(key)) keys.set(key, meta)
  }
  switch (dimension) {
    case 'stage':
      for (const stage of [...context.stages].sort((a, b) => a.order - b.order))
        note(stage.key, {
          label: stage.label,
          sub: null,
          fields: {
            stage: {
              kind: stage.kind,
              parentKey: stage.parentKey,
              order: stage.order,
              removed: stage.removed,
            },
          },
        })
      break
    case 'agent':
      for (const item of items) {
        for (const slice of item.facts.usage)
          note(slice.agentKey, { label: slice.agentName || null, sub: null, fields: {} })
        for (const slice of item.facts.models)
          note(slice.agentKey, { label: null, sub: null, fields: {} })
      }
      for (const row of context.platform?.byAgent ?? [])
        note(row.key, { label: row.label, sub: null, fields: {} })
      break
    case 'model':
      for (const item of items)
        for (const slice of item.facts.models)
          note(observationModelKey(slice.runtimeKey, slice.model), {
            label: slice.model === '' ? null : slice.model,
            sub: slice.runtimeName,
            fields: {
              model: {
                runtimeKey: slice.runtimeKey,
                runtimeName: slice.runtimeName,
                protocol: slice.protocol,
                model: slice.model,
              },
            },
          })
      for (const row of context.platform?.byModel ?? [])
        if (row.model !== undefined)
          note(row.key, {
            label: row.model.model === '' ? null : row.model.model,
            sub: row.model.runtimeName,
            fields: { model: row.model },
          })
      break
    case 'cause':
      for (const cause of PROCESS_CAUSE_GROUPS) note(cause, { label: null, sub: null, fields: {} })
      break
    case 'system': {
      const kinds = new Set<string>()
      for (const item of items) {
        for (const slice of item.facts.usage)
          if (slice.cause === 'system') kinds.add(processSystemWorkOfCall(slice.systemKind))
        for (const execution of item.facts.executions)
          if (execution.cause === 'system') kinds.add(processSystemWorkOfCall(execution.systemKind))
      }
      for (const row of context.platform?.byKind ?? [])
        kinds.add(processSystemWorkOfCall(row.systemKind ?? row.key))
      for (const kind of [...kinds].sort()) note(kind, { label: null, sub: null, fields: {} })
      break
    }
  }
  return keys
}

/**
 * The units that have calls of each agent, or of each model. A scope of two thousand units has
 * many agents and models, and each unit has few of them: restricting every unit to every value
 * in turn would be (units × values) restrictions, nearly all of them empty. Only the units
 * listed here can have anything left after the restriction (see `restrictToPart`: an agent or
 * a model part keeps nothing of a unit that has no slice of it).
 */
function unitsByCallKey(
  items: readonly ProcessUnitNumbers[],
  dimension: 'agent' | 'model',
): Map<string, ProcessUnitNumbers[]> {
  const index = new Map<string, ProcessUnitNumbers[]>()
  for (const item of items) {
    const keys = new Set<string>()
    if (dimension === 'agent') {
      for (const slice of item.facts.usage) keys.add(slice.agentKey)
      for (const slice of item.facts.models) keys.add(slice.agentKey)
    } else {
      for (const slice of item.facts.models)
        keys.add(observationModelKey(slice.runtimeKey, slice.model))
    }
    for (const key of keys) {
      const list = index.get(key)
      if (list) list.push(item)
      else index.set(key, [item])
    }
  }
  return index
}

/** Rows of a dimension inside the run: every unit restricted to each value in turn. */
function partRows(context: BreakdownContext, dimension: ObservationPartKind): Draft[] {
  const active = context.part === null ? [] : [context.part]
  // The keys are those of the scope as filtered: a value outside the active part has no row.
  const scoped = partNumbersOf(context.units, active, context.stages, context.now)
  const byCallKey =
    dimension === 'agent' || dimension === 'model' ? unitsByCallKey(context.units, dimension) : null
  const drafts: Draft[] = []
  for (const [key, meta] of partKeysOf(context, dimension, scoped)) {
    const parts: ProcessPart[] = [...active, { kind: dimension, key }]
    const spec = specOfParts(parts, context.stages)
    // A value only platform calls have (no unit has it) restricts nothing.
    const candidates = byCallKey === null ? context.units : (byCallKey.get(key) ?? [])
    const restricted = partNumbersOf(candidates, parts, context.stages, context.now)
    const samples = samplesOf(restricted, spec)
    addPlatformSamples(samples, platformRowsOf(context.platform, parts), spec)
    let fields = meta.fields
    if (dimension === 'stage') {
      // What the tasks this stage started spent: once per task, never part of a total.
      const tasks = new Map<string, { tokens: number; costNano: number; unpriced: boolean }>()
      for (const item of restricted)
        for (const invoked of item.facts.invoked)
          tasks.set(invoked.taskId, {
            tokens: invoked.tokens,
            costNano: invoked.costNano,
            unpriced: invoked.unpriced,
          })
      if (tasks.size > 0) {
        let tokens = 0
        let costNano = 0
        let unpriced = false
        for (const value of tasks.values()) {
          tokens += value.tokens
          costNano += value.costNano
          unpriced ||= value.unpriced
        }
        fields = { ...fields, invoked: { tasks: tasks.size, tokens, costNano, unpriced } }
      }
      if (context.baseline != null) {
        const base = measuresOf(
          samplesOf(partNumbersOf(context.baseline, parts, context.stages, context.now), spec),
          spec,
        )
        fields = {
          ...fields,
          baseline:
            base.units === 0
              ? null
              : {
                  runMsP50: base.runMs.p50,
                  tokens: observationTokenTotal(base.tokens),
                },
        }
      }
    }
    // A cause or system kind nothing ran for has no row; every stage of the catalogue does.
    if (isEmpty(samples) && dimension !== 'stage') continue
    drafts.push({
      key,
      label: meta.label,
      sub: meta.sub,
      drill: !context.filtered,
      spec,
      samples,
      extraFields: fields,
    })
  }
  return drafts
}

const costOrder = (a: Draft, b: Draft) =>
  b.samples.costNano - a.samples.costNano ||
  b.samples.units - a.samples.units ||
  a.key.localeCompare(b.key)

/** RFC-630 §5.5 — the breakdown of a scope by one dimension. */
export function breakdownOf(
  context: BreakdownContext,
  dimension: ObservationDimension,
): ObservationBreakdown {
  const drafts = PART_DIMENSIONS.has(dimension)
    ? partRows(context, dimension as ObservationPartKind)
    : unitRows(context, dimension)
  const countsAdditive = dimension !== 'model'
  if (dimension === 'stage' || dimension === 'cause') {
    return { dimension, rows: drafts.map(rowOf), rest: null, countsAdditive }
  }
  const sorted = [...drafts].sort(costOrder)
  const kept = sorted.slice(0, OBSERVATION_BREAKDOWN_ROWS)
  const others = sorted.slice(OBSERVATION_BREAKDOWN_ROWS)
  const rest =
    others.length === 0
      ? null
      : {
          rows: others.length,
          measures: measuresOf(
            others.map((draft) => draft.samples).reduce(mergeSamples, emptySamples()),
            // The widest spec among the merged rows: platform rows have no units to lose.
            others.find((draft) => draft.spec.grain === 'unit')?.spec ?? others[0]!.spec,
          ),
        }
  return { dimension, rows: kept.map(rowOf), rest, countsAdditive }
}

/** Every breakdown the scope offers (`observationDimensionsOf`), by dimension. */
export function breakdownsOf(
  context: BreakdownContext,
  dimensions: readonly ObservationDimension[],
): Partial<Record<ObservationDimension, ObservationBreakdown>> {
  const result: Partial<Record<ObservationDimension, ObservationBreakdown>> = {}
  for (const dimension of dimensions) result[dimension] = breakdownOf(context, dimension)
  return result
}
