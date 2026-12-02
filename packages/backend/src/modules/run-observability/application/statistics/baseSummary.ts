// RFC-633 §8.3 — the part of a capability's own summary every subject kind shares (RFC-616's
// `summaryBase.ts` `baseSummary`), finished from the projection's aggregates: counts, the common
// metrics, the time split, causes and system work, interventions, the weekly trend, stability,
// the data note and the revisions.

import {
  PROCESS_CAUSE_GROUPS,
  PROCESS_GATE_KINDS,
  type ProcessCauseSlice,
  type ProcessCompareMode,
  type ProcessDataNote,
  type ProcessHint,
  type ProcessIdentity,
  type ProcessMetricId,
  type ProcessSubjectSummary,
  type ProcessSystemWorkSlice,
  type ProcessTimeSplit,
  type ProcessTrendPoint,
} from '@agent-workflow/shared'
import { dayIndex, dayLabel } from '../../domain/statistics'
import { comparedMetrics, type MetricValues } from '../../domain/process/compare'
import { statOfQuantile, type MeasureAggregates } from '../../domain/process/measureAggregates'
import { UNIT_MEASURES } from '../../domain/process/measures'
import { apportion, ratio, sum } from '../../domain/process/stats'
import type { ProjectionQueries } from './projectionQueries'
import type { StatisticsScope } from './ports'

type SummaryBase = Omit<
  Extract<ProcessSubjectSummary, { kind: 'workflow' }>,
  'kind' | 'origins' | 'stages' | 'definition' | 'review' | 'clarify' | 'mindmap'
>

export interface ProjectedSummaryFrame {
  readonly asOf: number
  readonly from: number
  readonly to: number
  readonly tzOffset: number
  readonly subjectId: string | null
  readonly subjectName: string | null
  readonly scope: 'all' | 'own'
  readonly compare: { readonly mode: ProcessCompareMode; readonly split: number | null }
  readonly identities: readonly ProcessIdentity[]
}

/** `commonMetrics` from aggregates. */
export function commonMetricsOf(
  aggregates: MeasureAggregates,
): Partial<Record<ProcessMetricId, number | null>> {
  const { statuses } = aggregates
  const ended = statuses.succeeded + statuses.failed + statuses.canceled
  const lead = statOfQuantile(aggregates.lead)
  const perUnit = aggregates.perUnit
  const tokens = perUnit.sample > 0 ? perUnit.tokens / perUnit.sample : null
  const cost = perUnit.sample > 0 ? perUnit.costNano / perUnit.sample : null
  const interventions = aggregates.interventions
  return {
    units: aggregates.units,
    successRate: ratio(statuses.succeeded, ended),
    leadP50: lead.p50,
    leadP90: lead.p90,
    flowEfficiency: ratio(aggregates.time.autoMs, aggregates.time.leadMs),
    tokensPerUnit: tokens === null ? null : Math.round(tokens),
    costNanoPerUnit: cost === null ? null : Math.round(cost),
    firstPassRate: ratio(aggregates.firstPass.passed, aggregates.firstPass.sample),
    interventionsPerUnit:
      interventions.sample > 0
        ? (interventions.gates + interventions.manualRetries + interventions.operations) /
          interventions.sample
        : null,
  }
}

/** `timeSplitOf` from aggregates: the mean lead time split as each unit's is. */
export function timeSplitOfAggregates(aggregates: MeasureAggregates): ProcessTimeSplit {
  const time = aggregates.time
  if (time.sample === 0) return { sampleUnits: 0, leadMs: null, autoMs: 0, waits: [], otherMs: 0 }
  const leadMs = Math.round(time.leadMs / time.sample)
  const [autoMs, otherMs, ...waitParts] = apportion(leadMs, [
    time.autoMs,
    time.otherMs,
    ...PROCESS_GATE_KINDS.map((kind) => time.waits.get(kind) ?? 0),
  ])
  return {
    sampleUnits: time.sample,
    leadMs,
    autoMs: autoMs!,
    waits: PROCESS_GATE_KINDS.map((kind, index) => ({ kind, ms: waitParts[index]! })).filter(
      (wait) => wait.ms > 0,
    ),
    otherMs: otherMs!,
  }
}

/** Waiting ÷ lead time of succeeded units with a running-time record (`waitShareOf`). */
export const waitShareOfAggregates = (aggregates: MeasureAggregates): number | null =>
  ratio(aggregates.time.waitMs, aggregates.time.leadMs)

/** `causeSlicesOf` from aggregates (tokens from the slices, duration share of the executions). */
export function causeSlicesOfAggregates(aggregates: MeasureAggregates): ProcessCauseSlice[] {
  const activeTotal = sum([...aggregates.causes.values()].map((entry) => entry.activeMs))
  return PROCESS_CAUSE_GROUPS.map((cause) => {
    const entry = aggregates.causes.get(cause)
    return {
      cause,
      tokens: entry?.tokens ?? 0,
      costNano: entry?.costNano ?? 0,
      durationShare: ratio(entry?.activeMs ?? 0, activeTotal),
    }
  })
}

/** `systemWorkOf` from aggregates: the system slice apportioned over its kinds. */
export function systemWorkOfAggregates(
  aggregates: MeasureAggregates,
  causes: readonly ProcessCauseSlice[],
): ProcessSystemWorkSlice[] {
  const system = causes.find((slice) => slice.cause === 'system')
  const kinds = [...aggregates.system.keys()].sort()
  const tokenParts = apportion(
    system?.tokens ?? 0,
    kinds.map((kind) => aggregates.system.get(kind)!.tokens),
  )
  const costParts = apportion(
    system?.costNano ?? 0,
    kinds.map((kind) => aggregates.system.get(kind)!.costNano),
  )
  return kinds
    .map((kind, index) => ({ kind, tokens: tokenParts[index]!, costNano: costParts[index]! }))
    .filter((slice) => slice.tokens > 0 || slice.costNano > 0)
    .sort((a, b) => b.tokens - a.tokens || b.costNano - a.costNano || a.kind.localeCompare(b.kind))
}

const WEEK_DAYS = 7
const weekOfDay = (day: number) => Math.floor((day + 3) / WEEK_DAYS)
const firstDayOfWeek = (week: number) => week * WEEK_DAYS - 3

/** `trendOf`: one point per calendar week (Monday first) touched by [from, to). */
async function weeklyTrend(
  queries: ProjectionQueries,
  scope: StatisticsScope,
  frame: ProjectedSummaryFrame,
): Promise<ProcessTrendPoint[]> {
  const result = await queries.samples({
    scope,
    parts: [],
    spec: { ...UNIT_MEASURES, gates: false },
    grouping: { kind: 'bucket', bucket: 'week', tzOffset: frame.tzOffset },
    asOf: frame.asOf,
    trendOnly: true,
    skipCauses: true,
  })
  const byWeek = new Map<number, MeasureAggregates>()
  for (const [key, aggregates] of result.groups) {
    const start = Number(key)
    byWeek.set(weekOfDay(dayIndex(start, frame.tzOffset)), aggregates)
  }
  const points: ProcessTrendPoint[] = []
  const last = weekOfDay(dayIndex(frame.to - 1, frame.tzOffset))
  for (let week = weekOfDay(dayIndex(frame.from, frame.tzOffset)); week <= last; week++) {
    const aggregates = byWeek.get(week)
    const metrics = aggregates === undefined ? null : commonMetricsOf(aggregates)
    points.push({
      week: dayLabel(firstDayOfWeek(week)),
      units: aggregates?.units ?? 0,
      leadP50: metrics?.leadP50 ?? null,
      tokensPerUnit: metrics?.tokensPerUnit ?? null,
      firstPassRate: metrics?.firstPassRate ?? null,
    })
  }
  return points
}

export interface BaseSummaryInput {
  readonly queries: ProjectionQueries
  readonly frame: ProjectedSummaryFrame
  readonly scope: StatisticsScope
  readonly baseline: StatisticsScope | null
  /** Metrics only this subject kind has. */
  readonly metrics: MetricValues
  readonly baselineMetrics: MetricValues | null
  readonly hints: readonly ProcessHint[]
  /** Scopes the revision picker lists: both groups of a revision split. */
  readonly revisionScopes: readonly StatisticsScope[]
}

export interface BaseSummaryResult {
  readonly base: SummaryBase
  /** The aggregates of the current units, for the kind's own metrics. */
  readonly current: MeasureAggregates
  readonly baselineAggregates: MeasureAggregates | null
}

export async function baseSummaryOf(input: BaseSummaryInput): Promise<BaseSummaryResult> {
  const { queries, frame, scope } = input
  const sampleOf = async (target: StatisticsScope) =>
    (
      await queries.samples({
        scope: target,
        parts: [],
        spec: UNIT_MEASURES,
        grouping: { kind: 'none' },
        asOf: frame.asOf,
      })
    ).groups.get('')
  const current = await sampleOf(scope)
  const baseline = input.baseline === null ? undefined : await sampleOf(input.baseline)
  const note = await queries.note(scope)
  const endedGates = await queries.endedGateRounds(scope)
  const trend = await weeklyTrend(queries, scope, frame)
  const revisions = await queries.revisions(input.revisionScopes)
  const aggregates = current ?? EMPTY_AGGREGATES
  const metrics: MetricValues = { ...commonMetricsOf(aggregates), ...input.metrics }
  const baselineMetrics: MetricValues | null =
    input.baseline === null
      ? null
      : { ...commonMetricsOf(baseline ?? EMPTY_AGGREGATES), ...(input.baselineMetrics ?? {}) }
  const causes = causeSlicesOfAggregates(aggregates)
  const ended = aggregates.interventions.sample
  const perUnit = (value: number) => (ended ? value / ended : 0)
  const statuses = aggregates.statuses
  const dataNote: ProcessDataNote = {
    units: note.units,
    unitsWithoutUsage: note.unitsWithoutUsage,
    unitsWithoutRuntime: note.unitsWithoutRuntime,
    runsWithoutCause: note.runsWithoutCause,
    usageLowerBound: aggregates.incompleteCalls > 0,
    unpriced: aggregates.unpricedCalls > 0,
  }
  return {
    current: aggregates,
    baselineAggregates: baseline ?? (input.baseline === null ? null : EMPTY_AGGREGATES),
    base: {
      asOf: frame.asOf,
      from: frame.from,
      to: frame.to,
      subjectId: frame.subjectId,
      subjectName: frame.subjectName,
      scope: frame.scope,
      note: dataNote,
      identities: frame.identities,
      compare: {
        mode: frame.compare.mode,
        split: frame.compare.split,
        baselineUnits: baseline?.units ?? 0,
      },
      counts: {
        total: aggregates.units,
        succeeded: statuses.succeeded,
        failed: statuses.failed,
        canceled: statuses.canceled,
        interrupted: statuses.interrupted,
        active: statuses.active,
      },
      metrics: comparedMetrics(metrics, baselineMetrics),
      time: timeSplitOfAggregates(aggregates),
      causes,
      systemWork: systemWorkOfAggregates(aggregates, causes),
      interventions: {
        gates: PROCESS_GATE_KINDS.map((kind) => ({
          kind,
          perUnit: perUnit(endedGates.get(kind) ?? 0),
        })).filter((gate) => gate.perUnit > 0),
        manualRetriesPerUnit: perUnit(aggregates.interventions.manualRetries),
        operationsPerUnit: perUnit(aggregates.interventions.operations),
      },
      trend,
      stability: {
        failureCodes: [...aggregates.failureCodes]
          .map(([code, runs]) => ({ code, runs }))
          .sort((a, b) => b.runs - a.runs || a.code.localeCompare(b.code))
          .slice(0, 10),
        autoRetries: aggregates.runs.retries,
        interruptions: aggregates.runs.interrupted,
        recoveries: aggregates.stability.recoveries,
        manualRetries: aggregates.stability.manualRetries,
        limitCancellations: aggregates.stability.limitCancellations,
        operations: aggregates.stability.repairs,
      },
      hints: input.hints,
      revisions,
    },
  }
}

/** The aggregates of no unit. */
export const EMPTY_AGGREGATES: MeasureAggregates = {
  units: 0,
  statuses: { succeeded: 0, failed: 0, canceled: 0, interrupted: 0, active: 0 },
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  costNano: 0,
  calls: 0,
  endedCalls: 0,
  failedCalls: 0,
  incompleteCalls: 0,
  unpricedCalls: 0,
  perUnit: { sample: 0, tokens: 0, costNano: 0 },
  lead: { n: 0, p50: null, p90: null, sum: 0 },
  time: { sample: 0, leadMs: 0, autoMs: 0, waitMs: 0, otherMs: 0, waits: new Map() },
  firstPass: { sample: 0, passed: 0 },
  interventions: { sample: 0, gates: 0, manualRetries: 0, operations: 0 },
  causes: new Map(),
  system: new Map(),
  runs: { count: 0, ended: 0, failed: 0, retries: 0, interrupted: 0 },
  runMs: { n: 0, p50: null, p90: null, sum: 0 },
  runMsTotal: 0,
  failureCodes: new Map(),
  gates: new Map(),
  gateWaits: { n: 0, p50: null, p90: null, sum: 0 },
  review: { firstRounds: 0, firstPassed: 0 },
  clarify: { units: 0, rounds: 0 },
  stability: { recoveries: 0, manualRetries: 0, limitCancellations: 0, repairs: 0 },
}
