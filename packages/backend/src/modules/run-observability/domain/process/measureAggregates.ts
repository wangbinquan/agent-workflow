// RFC-633 §8.3 — the measures of a set of units, finished from aggregates. Two engines fill the
// aggregates: the in-memory one of RFC-630 (from samples, `aggregatesOfSamples`) and the SQL one of
// RFC-633 (from the projection). Both are finished by `measuresOfAggregates`, so the two can only
// differ in what they add up, never in how a measure is derived from the sums.
//
// A quantile sample is carried as its size, nearest-rank median and P90, and sum: exactly what
// `statOf` derives from the raw values (`stats.ts:10-19`), and what SQL can give without
// returning the values.

import {
  PROCESS_CAUSE_GROUPS,
  PROCESS_GATE_KINDS,
  type ObservationMeasures,
  type ObservationTokens,
  type ObservationUnitStatus,
  type ProcessCauseGroup,
  type ProcessGateKind,
  type ProcessStat,
} from '@agent-workflow/shared'
import { nearestRank } from '../statistics'
import type { MeasureSamples, MeasureSpec } from './measures'
import { EMPTY_STAT } from './stats'

/** A quantile sample: its size, median, P90 and sum. */
export interface QuantileAggregate {
  readonly n: number
  readonly p50: number | null
  readonly p90: number | null
  readonly sum: number
}

export const EMPTY_QUANTILE: QuantileAggregate = { n: 0, p50: null, p90: null, sum: 0 }

/** The aggregate of raw values: what the SQL engine computes in the database. */
export function quantileOf(values: readonly number[]): QuantileAggregate {
  if (values.length === 0) return EMPTY_QUANTILE
  const sorted = [...values].sort((a, b) => a - b)
  let sum = 0
  for (const value of sorted) sum += value
  return {
    n: sorted.length,
    p50: nearestRank(sorted, 0.5),
    p90: nearestRank(sorted, 0.9),
    sum,
  }
}

/** `statOf` of the values the aggregate stands for. */
export function statOfQuantile(quantile: QuantileAggregate): ProcessStat {
  if (quantile.n === 0) return EMPTY_STAT
  return {
    n: quantile.n,
    p50: quantile.p50,
    p90: quantile.p90,
    mean: Math.round(quantile.sum / quantile.n),
  }
}

/**
 * 1-based nearest rank of a fraction of n values, in integers: ⌈p·n⌉ for p = 1/2 and 9/10.
 * `Math.ceil(0.9 * n)` and `(9n + 9) div 10` agree for every n: the floating-point product is
 * within a fraction of an ulp of 9n/10, never across an integer (design §8.2).
 */
export function nearestRankIndex(n: number, fraction: 0.5 | 0.9): number {
  if (n <= 0) return 0
  return fraction === 0.5 ? Math.floor((n + 1) / 2) : Math.floor((9 * n + 9) / 10)
}

export interface CauseAggregate {
  readonly tokens: number
  readonly costNano: number
  readonly runs: number
  readonly activeMs: number
}

export interface GateAggregate {
  readonly waits: QuantileAggregate
  readonly judged: number
  readonly rejected: number
}

/** Everything a set of measures is finished from. */
export interface MeasureAggregates {
  readonly units: number
  readonly statuses: Readonly<Record<ObservationUnitStatus, number>>
  readonly tokens: ObservationTokens
  readonly costNano: number
  readonly calls: number
  readonly endedCalls: number
  readonly failedCalls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  readonly perUnit: { readonly sample: number; readonly tokens: number; readonly costNano: number }
  readonly lead: QuantileAggregate
  readonly time: {
    readonly sample: number
    readonly leadMs: number
    readonly autoMs: number
    readonly waitMs: number
    readonly otherMs: number
    readonly waits: ReadonlyMap<ProcessGateKind, number>
  }
  readonly firstPass: { readonly sample: number; readonly passed: number }
  readonly interventions: {
    readonly sample: number
    readonly gates: number
    readonly manualRetries: number
    readonly operations: number
  }
  readonly causes: ReadonlyMap<ProcessCauseGroup, CauseAggregate>
  readonly system: ReadonlyMap<
    string,
    { readonly tokens: number; readonly costNano: number; readonly calls: number }
  >
  readonly runs: {
    readonly count: number
    readonly ended: number
    readonly failed: number
    readonly retries: number
    readonly interrupted: number
  }
  /** Per succeeded unit with runs: the quantile sample. */
  readonly runMs: QuantileAggregate
  /** Over every unit. */
  readonly runMsTotal: number
  /** Every failure code with its runs; the finish keeps the top `MEASURE_FAILURE_CODES`. */
  readonly failureCodes: ReadonlyMap<string, number>
  readonly gates: ReadonlyMap<ProcessGateKind, GateAggregate>
  readonly gateWaits: QuantileAggregate
  readonly review: { readonly firstRounds: number; readonly firstPassed: number }
  readonly clarify: { readonly units: number; readonly rounds: number }
  readonly stability: {
    readonly recoveries: number
    readonly manualRetries: number
    readonly limitCancellations: number
    readonly repairs: number
  }
}

export function aggregatesOfSamples(samples: MeasureSamples): MeasureAggregates {
  const gates = new Map<ProcessGateKind, GateAggregate>()
  for (const [kind, entry] of samples.gates) {
    gates.set(kind, {
      waits: quantileOf(entry.waits),
      judged: entry.judged,
      rejected: entry.rejected,
    })
  }
  return {
    units: samples.units,
    statuses: { ...samples.statuses },
    tokens: samples.tokens,
    costNano: samples.costNano,
    calls: samples.calls,
    endedCalls: samples.endedCalls,
    failedCalls: samples.failedCalls,
    incompleteCalls: samples.incompleteCalls,
    unpricedCalls: samples.unpricedCalls,
    perUnit: { ...samples.perUnit },
    lead: quantileOf(samples.lead),
    time: { ...samples.time, waits: new Map(samples.time.waits) },
    firstPass: { ...samples.firstPass },
    interventions: { ...samples.interventions },
    causes: new Map([...samples.causes].map(([group, value]) => [group, { ...value }])),
    system: new Map([...samples.system].map(([kind, value]) => [kind, { ...value }])),
    runs: { ...samples.runs },
    runMs: quantileOf(samples.runMs),
    runMsTotal: samples.runMsTotal,
    failureCodes: new Map(samples.failureCodes),
    gates,
    gateWaits: quantileOf(samples.gateWaits),
    review: { ...samples.review },
    clarify: { ...samples.clarify },
    stability: { ...samples.stability },
  }
}

/** At most this many failure codes are listed (`measures.ts` `MEASURE_FAILURE_CODES`). */
const FAILURE_CODES_LISTED = 10

/** Finish the aggregates: the one place a measure is derived from its sums. */
export function measuresOfAggregates(
  aggregates: MeasureAggregates,
  spec: MeasureSpec,
): ObservationMeasures {
  const unitGrain = spec.grain === 'unit'
  return {
    units: aggregates.units,
    statuses: unitGrain ? { ...aggregates.statuses } : null,
    tokens: aggregates.tokens,
    costNano: aggregates.costNano,
    calls: aggregates.calls,
    endedCalls: aggregates.endedCalls,
    failedCalls: aggregates.failedCalls,
    incompleteCalls: aggregates.incompleteCalls,
    unpricedCalls: aggregates.unpricedCalls,
    perUnit: unitGrain ? { ...aggregates.perUnit } : null,
    lead: unitGrain ? statOfQuantile(aggregates.lead) : null,
    time: unitGrain
      ? {
          sample: aggregates.time.sample,
          leadMs: aggregates.time.leadMs,
          autoMs: aggregates.time.autoMs,
          waitMs: aggregates.time.waitMs,
          otherMs: aggregates.time.otherMs,
          waits: PROCESS_GATE_KINDS.flatMap((kind) => {
            const ms = aggregates.time.waits.get(kind) ?? 0
            return ms > 0 ? [{ kind, ms }] : []
          }),
        }
      : null,
    firstPass: unitGrain ? { ...aggregates.firstPass } : null,
    interventions: unitGrain ? { ...aggregates.interventions } : null,
    causes: PROCESS_CAUSE_GROUPS.map((cause) => {
      const entry = aggregates.causes.get(cause)
      return {
        cause,
        tokens: entry?.tokens ?? 0,
        costNano: entry?.costNano ?? 0,
        runs: entry?.runs ?? 0,
        activeMs: entry?.activeMs ?? 0,
      }
    }),
    system: [...aggregates.system]
      .map(([kind, value]) => ({ kind, ...value }))
      .filter((entry) => entry.tokens > 0 || entry.costNano > 0 || entry.calls > 0)
      .sort(
        (a, b) => b.tokens - a.tokens || b.costNano - a.costNano || a.kind.localeCompare(b.kind),
      ),
    runs: { ...aggregates.runs },
    runMs: { ...statOfQuantile(aggregates.runMs), total: aggregates.runMsTotal },
    failureCodes: [...aggregates.failureCodes]
      .map(([code, runs]) => ({ code, runs }))
      .sort((a, b) => b.runs - a.runs || a.code.localeCompare(b.code))
      .slice(0, FAILURE_CODES_LISTED),
    gates: spec.gates
      ? PROCESS_GATE_KINDS.flatMap((kind) => {
          const entry = aggregates.gates.get(kind)
          if (entry === undefined || entry.waits.n === 0) return []
          return [
            {
              kind,
              rounds: entry.waits.n,
              waitMs: statOfQuantile(entry.waits),
              waitTotalMs: entry.waits.sum,
              judged: entry.judged,
              rejected: entry.rejected,
            },
          ]
        })
      : [],
    gateWaitMs: spec.gates
      ? { ...statOfQuantile(aggregates.gateWaits), total: aggregates.gateWaits.sum }
      : { ...EMPTY_STAT, total: 0 },
    review: spec.gates ? { ...aggregates.review } : null,
    clarify: spec.gates ? { ...aggregates.clarify } : null,
    stability: unitGrain ? { ...aggregates.stability } : null,
  }
}
