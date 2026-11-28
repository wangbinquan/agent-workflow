// RFC-630 §4.2 — one set of measures. The summary of a scope, its baseline, every
// trend point and every row of every breakdown are this one shape, computed here
// from unit facts and nowhere else.
//
// Measures are built in two steps: the samples (sums and raw duration samples) of
// a set of units, then the finished measures. Samples of disjoint unit sets add
// up, so a merged row ("rest") is finished from merged samples — its quantiles
// are recomputed, never averaged.
//
// Samples (proposal §6.3):
//   - counts: every unit; success rate: ended units (in `observationMetricValue`);
//   - lead and time split, first pass: succeeded units (the split: those with a
//     running-time record);
//   - usage totals: every unit, running ones up to now;
//   - per unit: ended units with a usage record;
//   - interventions: ended units, their own gate rounds only;
//   - executions, failure codes: every execution;
//   - run durations: the summed duration of a unit's runs; the median and P90 over succeeded
//     units (RFC-616), the total over every unit, like the count beside it;
//   - gates: the units' own closed, non-void rounds.
//
// At part grain (an "only" filter on a stage, agent, model, cause or system kind)
// the measures describe that part of each run; what only whole runs have is null.

import {
  PROCESS_CAUSE_GROUPS,
  PROCESS_CAUSE_GROUP_OF,
  PROCESS_GATE_KINDS,
  processSystemWorkOfCall,
  type ObservationMeasures,
  type ObservationTokens,
  type ObservationUnitStatus,
  type ProcessCauseGroup,
  type ProcessGateKind,
} from '@agent-workflow/shared'
import {
  NO_TOKEN_CLASSES,
  RECOVERY_ACTIONS,
  addTokenClasses,
  unitEnded,
  type ProcessGateRound,
  type ProcessUnitFacts,
} from './model'
import { EMPTY_STAT, statOf, sum } from './stats'
import type { ProcessUnitNumbers } from './unitSummary'

export type MeasureGrain = 'unit' | 'part'

/** How a set of units is measured. */
export interface MeasureSpec {
  readonly grain: MeasureGrain
  /** What `runs` and `runMs` count: node runs (and case rounds), or runtime calls. */
  readonly runsAre: 'executions' | 'calls'
  /** Where usage is read: the call slices, or (a model) the model slices. */
  readonly usage: 'calls' | 'models'
  /** The part has human gates of its own (whole runs, a stage, an agent). */
  readonly gates: boolean
  /** A wrapper stage: the wrapper's own invocations are what `runs.count` and `runMs` count. */
  readonly wrapperKey: string | null
}

/** Whole runs. */
export const UNIT_MEASURES: MeasureSpec = {
  grain: 'unit',
  runsAre: 'executions',
  usage: 'calls',
  gates: true,
  wrapperKey: null,
}

/** Calls that belong to no task: no runs, no gates. */
export const PLATFORM_MEASURES: MeasureSpec = {
  grain: 'part',
  runsAre: 'calls',
  usage: 'calls',
  gates: false,
  wrapperKey: null,
}

interface GateSample {
  readonly waits: number[]
  judged: number
  rejected: number
}

interface CauseSample {
  tokens: number
  costNano: number
  runs: number
  activeMs: number
}

/** Everything a set of measures is finished from. Samples of disjoint units add up. */
export interface MeasureSamples {
  units: number
  readonly statuses: Record<ObservationUnitStatus, number>
  tokens: ObservationTokens
  costNano: number
  calls: number
  endedCalls: number
  failedCalls: number
  incompleteCalls: number
  unpricedCalls: number
  readonly perUnit: { sample: number; tokens: number; costNano: number }
  readonly lead: number[]
  readonly time: {
    sample: number
    leadMs: number
    autoMs: number
    waitMs: number
    otherMs: number
    readonly waits: Map<ProcessGateKind, number>
  }
  readonly firstPass: { sample: number; passed: number }
  readonly interventions: {
    sample: number
    gates: number
    manualRetries: number
    operations: number
  }
  readonly causes: Map<ProcessCauseGroup, CauseSample>
  readonly system: Map<string, { tokens: number; costNano: number; calls: number }>
  readonly runs: {
    count: number
    ended: number
    failed: number
    retries: number
    interrupted: number
  }
  /** Per succeeded unit: the quantile sample. */
  readonly runMs: number[]
  /** Over every unit. */
  runMsTotal: number
  readonly failureCodes: Map<string, number>
  readonly gates: Map<ProcessGateKind, GateSample>
  readonly gateWaits: number[]
  readonly review: { firstRounds: number; firstPassed: number }
  readonly clarify: { units: number; rounds: number }
  readonly stability: {
    recoveries: number
    manualRetries: number
    limitCancellations: number
    repairs: number
  }
}

export function emptySamples(): MeasureSamples {
  return {
    units: 0,
    statuses: { succeeded: 0, failed: 0, canceled: 0, interrupted: 0, active: 0 },
    tokens: NO_TOKEN_CLASSES,
    costNano: 0,
    calls: 0,
    endedCalls: 0,
    failedCalls: 0,
    incompleteCalls: 0,
    unpricedCalls: 0,
    perUnit: { sample: 0, tokens: 0, costNano: 0 },
    lead: [],
    time: { sample: 0, leadMs: 0, autoMs: 0, waitMs: 0, otherMs: 0, waits: new Map() },
    firstPass: { sample: 0, passed: 0 },
    interventions: { sample: 0, gates: 0, manualRetries: 0, operations: 0 },
    causes: new Map(),
    system: new Map(),
    runs: { count: 0, ended: 0, failed: 0, retries: 0, interrupted: 0 },
    runMs: [],
    runMsTotal: 0,
    failureCodes: new Map(),
    gates: new Map(),
    gateWaits: [],
    review: { firstRounds: 0, firstPassed: 0 },
    clarify: { units: 0, rounds: 0 },
    stability: { recoveries: 0, manualRetries: 0, limitCancellations: 0, repairs: 0 },
  }
}

function causeOf(samples: MeasureSamples, group: ProcessCauseGroup): CauseSample {
  let entry = samples.causes.get(group)
  if (entry === undefined) {
    entry = { tokens: 0, costNano: 0, runs: 0, activeMs: 0 }
    samples.causes.set(group, entry)
  }
  return entry
}

function systemOf(samples: MeasureSamples, kind: string) {
  let entry = samples.system.get(kind)
  if (entry === undefined) {
    entry = { tokens: 0, costNano: 0, calls: 0 }
    samples.system.set(kind, entry)
  }
  return entry
}

function gateOf(samples: MeasureSamples, kind: ProcessGateKind): GateSample {
  let entry = samples.gates.get(kind)
  if (entry === undefined) {
    entry = { waits: [], judged: 0, rejected: 0 }
    samples.gates.set(kind, entry)
  }
  return entry
}

/** Outcomes that are a decision, and those of them that did not approve, by gate kind. */
const DECISIONS: Partial<
  Record<
    ProcessGateKind,
    { readonly decided: ReadonlySet<string>; readonly rejected: ReadonlySet<string> }
  >
> = {
  review: {
    decided: new Set(['approved', 'iterated', 'rejected']),
    rejected: new Set(['iterated', 'rejected']),
  },
  completion: { decided: new Set(['approved', 'rejected']), rejected: new Set(['rejected']) },
  'plan-confirm': { decided: new Set(['approved', 'rejected']), rejected: new Set(['rejected']) },
  approval: { decided: new Set(['approved', 'rejected']), rejected: new Set(['rejected']) },
}

const ownRound = (gate: ProcessGateRound) => gate.inherited !== true
const counted = (gate: ProcessGateRound) => ownRound(gate) && !gate.void && gate.closedAt !== null

/**
 * Whether a unit restricted to a part has anything in it. At part grain only such units count:
 * `units` is "units that have something in the part".
 */
export function partPresent(facts: ProcessUnitFacts, spec: MeasureSpec): boolean {
  const slices = spec.usage === 'models' ? facts.models : facts.usage
  return (
    facts.executions.length > 0 ||
    facts.runs.length > 0 ||
    slices.length > 0 ||
    facts.gates.length > 0 ||
    facts.wrappers.length > 0 ||
    facts.invoked.length > 0
  )
}

/** Add one unit (restricted to the part at part grain) to the samples. */
export function addUnitSamples(
  samples: MeasureSamples,
  item: ProcessUnitNumbers,
  spec: MeasureSpec,
): void {
  const { facts } = item
  const unit = facts.unit
  const unitGrain = spec.grain === 'unit'
  if (!unitGrain && !partPresent(facts, spec)) return
  samples.units++
  const slices = spec.usage === 'models' ? facts.models : facts.usage

  // Usage. Whole runs read the unit's totals (they equal its call slices at full depth).
  if (unitGrain && spec.usage === 'calls') {
    const totals = facts.usageTotals
    samples.tokens = addTokenClasses(samples.tokens, totals.tokenClasses)
    samples.costNano += totals.costNano
    samples.calls += totals.calls
    samples.incompleteCalls += totals.incompleteCalls
    samples.unpricedCalls += totals.unpricedCalls
    for (const slice of facts.usage) {
      samples.endedCalls += slice.endedCalls
      samples.failedCalls += slice.failedCalls
    }
  } else {
    for (const slice of slices) {
      samples.tokens = addTokenClasses(samples.tokens, slice.tokenClasses)
      samples.costNano += slice.costNano
      samples.calls += slice.calls
      samples.endedCalls += slice.endedCalls
      samples.failedCalls += slice.failedCalls
      samples.unpricedCalls += slice.unpricedCalls
      if ('incompleteCalls' in slice) samples.incompleteCalls += slice.incompleteCalls
    }
  }

  // Causes and system work: tokens and cost from the slices.
  for (const slice of slices) {
    const cause = causeOf(samples, PROCESS_CAUSE_GROUP_OF[slice.cause])
    cause.tokens += slice.tokens
    cause.costNano += slice.costNano
    if (spec.runsAre === 'calls') {
      cause.runs += slice.calls
      cause.activeMs += slice.durationMs
    }
    if (slice.cause !== 'system') continue
    const system = systemOf(samples, processSystemWorkOfCall(slice.systemKind))
    system.tokens += slice.tokens
    system.costNano += slice.costNano
    system.calls += slice.calls
  }

  // Runs: executions or calls.
  let unitRuns = 0
  let unitRunMs = 0
  if (spec.runsAre === 'calls') {
    for (const slice of slices) {
      samples.runs.count += slice.calls
      samples.runs.ended += slice.endedCalls
      samples.runs.failed += slice.failedCalls
      if (slice.cause === 'auto-retry') samples.runs.retries += slice.calls
      unitRuns += slice.calls
      unitRunMs += slice.durationMs
    }
  } else {
    for (const execution of facts.executions) {
      const cause = causeOf(samples, PROCESS_CAUSE_GROUP_OF[execution.cause])
      cause.runs += execution.runs
      cause.activeMs += execution.activeMs
      samples.runs.ended += execution.endedRuns
      samples.runs.failed += execution.failedRuns
      samples.runs.interrupted += execution.interruptedRuns
      if (execution.cause === 'auto-retry') samples.runs.retries += execution.runs
      if (spec.wrapperKey !== null) continue
      samples.runs.count += execution.runs
      unitRuns += execution.runs
      unitRunMs += execution.activeMs
    }
    // A wrapper's count and duration are its own invocations, not the sum of what ran inside.
    if (spec.wrapperKey !== null) {
      for (const wrapper of facts.wrappers) {
        if (wrapper.stageKey !== spec.wrapperKey) continue
        samples.runs.count++
        unitRuns++
        if (wrapper.durationMs !== null) unitRunMs += wrapper.durationMs
      }
    }
  }
  // RFC-630: the median and P90 are read from succeeded units (RFC-616 proposal §5); the total is
  // over every unit, like the number of runs and the tokens it sits beside.
  samples.runMsTotal += unitRunMs
  if (unit.status === 'succeeded' && unitRuns > 0) samples.runMs.push(unitRunMs)
  for (const failure of facts.failureCodes) {
    samples.failureCodes.set(
      failure.code,
      (samples.failureCodes.get(failure.code) ?? 0) + failure.runs,
    )
  }

  // Human gates: the unit's own closed, non-void rounds.
  if (spec.gates) {
    const firstRounds = new Map<string, string | null>()
    let asked = false
    for (const gate of facts.gates) {
      if (!ownRound(gate)) continue
      if (gate.kind === 'clarify') asked = true
      if (gate.kind === 'review' && gate.ordinal === 1 && gate.closedAt !== null && !gate.void)
        firstRounds.set(gate.instanceKey, gate.outcome)
      if (!counted(gate)) continue
      const wait = Math.max(0, gate.closedAt! - gate.openedAt)
      const entry = gateOf(samples, gate.kind)
      entry.waits.push(wait)
      samples.gateWaits.push(wait)
      const decisions = DECISIONS[gate.kind]
      if (decisions !== undefined && gate.outcome !== null && decisions.decided.has(gate.outcome)) {
        entry.judged++
        if (decisions.rejected.has(gate.outcome)) entry.rejected++
      }
      if (gate.kind === 'clarify') samples.clarify.rounds++
    }
    if (asked) samples.clarify.units++
    for (const outcome of firstRounds.values()) {
      samples.review.firstRounds++
      if (outcome === 'approved') samples.review.firstPassed++
    }
  }

  if (!unitGrain) return
  samples.statuses[unit.status]++
  if (item.tokenSample) {
    samples.perUnit.sample++
    samples.perUnit.tokens += facts.usageTotals.tokens
    samples.perUnit.costNano += facts.usageTotals.costNano
  }
  if (unit.status === 'succeeded') {
    samples.lead.push(item.time.leadMs)
    if (item.time.autoMs !== null) {
      samples.time.sample++
      samples.time.leadMs += item.time.leadMs
      samples.time.autoMs += item.time.autoMs
      samples.time.waitMs += item.time.waitMs
      samples.time.otherMs += item.time.otherMs ?? 0
      for (const wait of item.time.waits)
        samples.time.waits.set(wait.kind, (samples.time.waits.get(wait.kind) ?? 0) + wait.ms)
    }
    if (item.firstPass !== null) {
      samples.firstPass.sample++
      if (item.firstPass) samples.firstPass.passed++
    }
  }
  if (unitEnded(unit)) {
    samples.interventions.sample++
    samples.interventions.gates += sum([...item.gateRounds.values()])
    samples.interventions.manualRetries += facts.manualRetries
    samples.interventions.operations += item.operations
  }
  samples.stability.recoveries += item.recoveries
  samples.stability.manualRetries += facts.manualRetries
  if (unit.limitCanceled) samples.stability.limitCancellations++
  samples.stability.repairs += facts.operations.filter((operation) =>
    RECOVERY_ACTIONS.has(operation.action),
  ).length
}

export function samplesOf(items: readonly ProcessUnitNumbers[], spec: MeasureSpec): MeasureSamples {
  const samples = emptySamples()
  for (const item of items) addUnitSamples(samples, item, spec)
  return samples
}

/**
 * RFC-630: totals of calls that belong to no task (platform calls), as the call store
 * aggregates them: by system kind, by agent or by model. `systemKind` is set on the rows of a
 * breakdown by kind; a row by agent or by model does not know its kinds.
 */
export interface PlatformCallTotals {
  readonly key: string
  readonly label: string | null
  readonly systemKind?: string
  readonly calls: number
  readonly endedCalls: number
  readonly failedCalls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  readonly durationMs: number
  readonly tokens: ObservationTokens
  readonly costNano: number
  /** Rows by model: which model of which runtime. */
  readonly model?: {
    readonly runtimeKey: string
    readonly runtimeName: string | null
    readonly protocol: string
    readonly model: string
  }
}

/** Platform calls of a window, aggregated three ways. */
export interface PlatformCalls {
  readonly byKind: readonly PlatformCallTotals[]
  readonly byAgent: readonly PlatformCallTotals[]
  readonly byModel: readonly PlatformCallTotals[]
}

/**
 * Add platform calls. They are system work by definition; they have no unit, so they add usage
 * and (when runs are calls) calls, never units, statuses or executions.
 */
export function addPlatformSamples(
  samples: MeasureSamples,
  rows: readonly PlatformCallTotals[],
  spec: MeasureSpec,
): void {
  for (const row of rows) {
    const tokens =
      row.tokens.input + row.tokens.cacheRead + row.tokens.cacheWrite + row.tokens.output
    samples.tokens = addTokenClasses(samples.tokens, row.tokens)
    samples.costNano += row.costNano
    samples.calls += row.calls
    samples.endedCalls += row.endedCalls
    samples.failedCalls += row.failedCalls
    samples.incompleteCalls += row.incompleteCalls
    samples.unpricedCalls += row.unpricedCalls
    const cause = causeOf(samples, 'system')
    cause.tokens += tokens
    cause.costNano += row.costNano
    if (spec.runsAre === 'calls') {
      cause.runs += row.calls
      cause.activeMs += row.durationMs
      samples.runs.count += row.calls
      samples.runs.ended += row.endedCalls
      samples.runs.failed += row.failedCalls
      // The total sits beside the count: it covers the same calls. (No median or P90 of them:
      // those are per unit, and a platform call belongs to none.)
      samples.runMsTotal += row.durationMs
    }
    if (row.systemKind === undefined) continue
    const system = systemOf(samples, processSystemWorkOfCall(row.systemKind))
    system.tokens += tokens
    system.costNano += row.costNano
    system.calls += row.calls
  }
}

/** The samples of two disjoint sets of units, added. */
export function mergeSamples(a: MeasureSamples, b: MeasureSamples): MeasureSamples {
  const merged = emptySamples()
  for (const samples of [a, b]) {
    merged.units += samples.units
    for (const status of Object.keys(samples.statuses) as ObservationUnitStatus[])
      merged.statuses[status] += samples.statuses[status]
    merged.tokens = addTokenClasses(merged.tokens, samples.tokens)
    merged.costNano += samples.costNano
    merged.calls += samples.calls
    merged.endedCalls += samples.endedCalls
    merged.failedCalls += samples.failedCalls
    merged.incompleteCalls += samples.incompleteCalls
    merged.unpricedCalls += samples.unpricedCalls
    merged.perUnit.sample += samples.perUnit.sample
    merged.perUnit.tokens += samples.perUnit.tokens
    merged.perUnit.costNano += samples.perUnit.costNano
    merged.lead.push(...samples.lead)
    merged.time.sample += samples.time.sample
    merged.time.leadMs += samples.time.leadMs
    merged.time.autoMs += samples.time.autoMs
    merged.time.waitMs += samples.time.waitMs
    merged.time.otherMs += samples.time.otherMs
    for (const [kind, ms] of samples.time.waits)
      merged.time.waits.set(kind, (merged.time.waits.get(kind) ?? 0) + ms)
    merged.firstPass.sample += samples.firstPass.sample
    merged.firstPass.passed += samples.firstPass.passed
    merged.interventions.sample += samples.interventions.sample
    merged.interventions.gates += samples.interventions.gates
    merged.interventions.manualRetries += samples.interventions.manualRetries
    merged.interventions.operations += samples.interventions.operations
    for (const [group, value] of samples.causes) {
      const entry = causeOf(merged, group)
      entry.tokens += value.tokens
      entry.costNano += value.costNano
      entry.runs += value.runs
      entry.activeMs += value.activeMs
    }
    for (const [kind, value] of samples.system) {
      const entry = systemOf(merged, kind)
      entry.tokens += value.tokens
      entry.costNano += value.costNano
      entry.calls += value.calls
    }
    merged.runs.count += samples.runs.count
    merged.runs.ended += samples.runs.ended
    merged.runs.failed += samples.runs.failed
    merged.runs.retries += samples.runs.retries
    merged.runs.interrupted += samples.runs.interrupted
    merged.runMs.push(...samples.runMs)
    merged.runMsTotal += samples.runMsTotal
    for (const [code, runs] of samples.failureCodes)
      merged.failureCodes.set(code, (merged.failureCodes.get(code) ?? 0) + runs)
    for (const [kind, value] of samples.gates) {
      const entry = gateOf(merged, kind)
      entry.waits.push(...value.waits)
      entry.judged += value.judged
      entry.rejected += value.rejected
    }
    merged.gateWaits.push(...samples.gateWaits)
    merged.review.firstRounds += samples.review.firstRounds
    merged.review.firstPassed += samples.review.firstPassed
    merged.clarify.units += samples.clarify.units
    merged.clarify.rounds += samples.clarify.rounds
    merged.stability.recoveries += samples.stability.recoveries
    merged.stability.manualRetries += samples.stability.manualRetries
    merged.stability.limitCancellations += samples.stability.limitCancellations
    merged.stability.repairs += samples.stability.repairs
  }
  return merged
}

/** At most this many failure codes are listed. */
export const MEASURE_FAILURE_CODES = 10

/** Finish the samples. */
export function measuresOf(samples: MeasureSamples, spec: MeasureSpec): ObservationMeasures {
  const unitGrain = spec.grain === 'unit'
  return {
    units: samples.units,
    statuses: unitGrain ? { ...samples.statuses } : null,
    tokens: samples.tokens,
    costNano: samples.costNano,
    calls: samples.calls,
    endedCalls: samples.endedCalls,
    failedCalls: samples.failedCalls,
    incompleteCalls: samples.incompleteCalls,
    unpricedCalls: samples.unpricedCalls,
    perUnit: unitGrain ? { ...samples.perUnit } : null,
    lead: unitGrain ? statOf(samples.lead) : null,
    time: unitGrain
      ? {
          sample: samples.time.sample,
          leadMs: samples.time.leadMs,
          autoMs: samples.time.autoMs,
          waitMs: samples.time.waitMs,
          otherMs: samples.time.otherMs,
          waits: PROCESS_GATE_KINDS.flatMap((kind) => {
            const ms = samples.time.waits.get(kind) ?? 0
            return ms > 0 ? [{ kind, ms }] : []
          }),
        }
      : null,
    firstPass: unitGrain ? { ...samples.firstPass } : null,
    interventions: unitGrain ? { ...samples.interventions } : null,
    causes: PROCESS_CAUSE_GROUPS.map((cause) => {
      const entry = samples.causes.get(cause)
      return {
        cause,
        tokens: entry?.tokens ?? 0,
        costNano: entry?.costNano ?? 0,
        runs: entry?.runs ?? 0,
        activeMs: entry?.activeMs ?? 0,
      }
    }),
    system: [...samples.system]
      .map(([kind, value]) => ({ kind, ...value }))
      .filter((entry) => entry.tokens > 0 || entry.costNano > 0 || entry.calls > 0)
      .sort(
        (a, b) => b.tokens - a.tokens || b.costNano - a.costNano || a.kind.localeCompare(b.kind),
      ),
    runs: { ...samples.runs },
    runMs: { ...statOf(samples.runMs), total: samples.runMsTotal },
    failureCodes: [...samples.failureCodes]
      .map(([code, runs]) => ({ code, runs }))
      .sort((a, b) => b.runs - a.runs || a.code.localeCompare(b.code))
      .slice(0, MEASURE_FAILURE_CODES),
    gates: spec.gates
      ? PROCESS_GATE_KINDS.flatMap((kind) => {
          const entry = samples.gates.get(kind)
          if (entry === undefined || entry.waits.length === 0) return []
          return [
            {
              kind,
              rounds: entry.waits.length,
              waitMs: statOf(entry.waits),
              waitTotalMs: sum(entry.waits),
              judged: entry.judged,
              rejected: entry.rejected,
            },
          ]
        })
      : [],
    gateWaitMs: spec.gates
      ? { ...statOf(samples.gateWaits), total: sum(samples.gateWaits) }
      : { ...EMPTY_STAT, total: 0 },
    review: spec.gates ? { ...samples.review } : null,
    clarify: spec.gates ? { ...samples.clarify } : null,
    stability: unitGrain ? { ...samples.stability } : null,
  }
}

/** RFC-630 §4.2 — the measures of whole runs. */
export function unitMeasuresOf(items: readonly ProcessUnitNumbers[]): ObservationMeasures {
  return measuresOf(samplesOf(items, UNIT_MEASURES), UNIT_MEASURES)
}

/** Measures of two disjoint unit sets, added (quantiles recomputed from the merged samples). */
export function mergedMeasuresOf(
  parts: readonly MeasureSamples[],
  spec: MeasureSpec,
): ObservationMeasures {
  return measuresOf(parts.reduce(mergeSamples, emptySamples()), spec)
}
