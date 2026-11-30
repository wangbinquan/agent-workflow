// RFC-633 §8.3 — the digital-employee kind of a summary read from the projection: the work-item
// catalogue, the employee's own summary (`kinds/employee.ts` `employeeSummary`, RFC-616's shape),
// its hints, and the columns only digital employees have on a breakdown by capability. Every number
// is summed in SQL over every case of the scope (`EmployeeQueries`) and finished here by the rules
// of the in-memory engine, with design §2.2's changes:
//
//   #1  first pass, rework and the boundary point are each case's own, by its own type revision
//       (judged when the case was projected);
//   #2  the type and revision a summary names, its regions and the work items it lists (names,
//       order, regions, rework flags) are the newest case's revision, read from the definition
//       saved with it; a work item the newest revision no longer lists keeps its reference and is
//       marked removed, as before;
//   #2a first pass applies when any case's own revision declares rework;
//   #2c where the employee's type page lists it now is read live.

import {
  type ObservationCapabilityExtra,
  type ProcessEmployeeCycle,
  type ProcessEmployeeSummary,
  type ProcessHint,
  type ProcessMetricId,
  type ProcessTimeSplit,
  type ProcessWorkItemRow,
} from '@agent-workflow/shared'
import type { ProcessEmployeeManifest } from '@/platform/contracts/processFacts'
import type { HintFacts } from '../../domain/process/hints'
import { hintsOf } from '../../domain/process/hints'
import {
  EMPTY_QUANTILE,
  statOfQuantile,
  type MeasureAggregates,
} from '../../domain/process/measureAggregates'
import { UNIT_MEASURES } from '../../domain/process/measures'
import type { ProcessStage } from '../../domain/process/model'
import { stageRowsOfAggregates } from '../../domain/process/stageSummary'
import { completeStages } from '../../domain/process/stages'
import { ratio } from '../../domain/process/stats'
import { boundaryWorkItemOf, employeeStagesOf } from '../process/kinds/employee'
import { stageHintFacts, topWaitOf } from '../process/summaryBase'
import {
  EMPTY_AGGREGATES,
  baseSummaryOf,
  commonMetricsOf,
  timeSplitOfAggregates,
  waitShareOfAggregates,
} from './baseSummary'
import type { EmployeeCaseSums, EmployeeCycleRead, EmployeeQueries } from './employeeQueriesPort'
import type { KindInput, KindStatistics } from './kinds'
import type { StageTotalsResult } from './projectionQueries'
import type { StatisticsScope } from './ports'

/** The type revision a case was projected under (its `type_json`). */
export function caseTypeOf(
  typeJson: unknown,
): { readonly typeId: string; readonly typeRevision: number } | null {
  if (typeJson === null || typeof typeJson !== 'object') return null
  const { typeId, typeRevision } = typeJson as {
    readonly typeId?: unknown
    readonly typeRevision?: unknown
  }
  return typeof typeId === 'string' && typeof typeRevision === 'number'
    ? { typeId, typeRevision }
    : null
}

/** The manifest saved with a revision (`employeeAssembly.ts` `employeeDefinitionOf`). */
function manifestOfCatalog(catalog: unknown): ProcessEmployeeManifest | null {
  if (catalog === null || typeof catalog !== 'object') return null
  const manifest = (catalog as { readonly manifest?: unknown }).manifest
  if (manifest === null || typeof manifest !== 'object') return null
  const value = manifest as Partial<ProcessEmployeeManifest>
  return typeof value.typeId === 'string' &&
    typeof value.typeRevision === 'number' &&
    Array.isArray(value.regions) &&
    Array.isArray(value.workItems)
    ? (manifest as ProcessEmployeeManifest)
    : null
}

/** `employeeMetrics` from the sums. */
export function employeeMetricsOf(
  sums: EmployeeCaseSums,
): Partial<Record<ProcessMetricId, number | null>> {
  return {
    mergeRate: ratio(sums.mergedEnded, sums.ended),
    blockedRate: ratio(sums.blockedUnits, sums.units),
  }
}

/** `employeeCapabilityExtra` from the sums. */
export function employeeCapabilityExtraOf(sums: EmployeeCaseSums): ObservationCapabilityExtra {
  const metrics = employeeMetricsOf(sums)
  return { mergeRate: metrics.mergeRate ?? null, blockedRate: metrics.blockedRate ?? null }
}

/**
 * The work items a catalogue starts from: the manifest's, then what the cases executed that it
 * does not list — by reference, removed when there was a manifest to be removed from
 * (`employeeSummary`, `scopeLoader.ts` `employeeStages`).
 */
export function workItemStagesOf(
  manifest: ProcessEmployeeManifest | null,
  executed: readonly string[],
): ProcessStage[] {
  const stages = employeeStagesOf(manifest)
  const known = new Set(stages.map((stage) => stage.key))
  let order = stages.length
  for (const key of executed) {
    if (known.has(key)) continue
    known.add(key)
    stages.push({
      key,
      label: key,
      kind: 'work-item-system',
      parentKey: null,
      order: 1e9 + order++,
      removed: manifest !== null,
    })
  }
  return stages
}

/** `cycleOf`: merged cases split where the first region's spine finished. */
export function employeeCycleOf(
  read: EmployeeCycleRead,
  manifest: ProcessEmployeeManifest | null,
): ProcessEmployeeCycle | null {
  if (read.merged === 0) return null
  return {
    sampleUnits: read.merged,
    beforeBoundaryMs: read.beforeBoundary.p50,
    afterBoundaryMs: read.afterBoundary.p50,
    waitMs: read.wait.p50,
    boundaryKey: read.split > 0 ? boundaryWorkItemOf(manifest) : null,
  }
}

/** The work item rows of the cases (`employeeSummary`'s `workItems`). */
function workItemRowsOf(input: {
  readonly stages: readonly ProcessStage[]
  readonly manifest: ProcessEmployeeManifest | null
  readonly totals: StageTotalsResult
  readonly durations: Awaited<ReturnType<EmployeeQueries['roundDurations']>>
  readonly rounds: Awaited<ReturnType<EmployeeQueries['roundsByItem']>>
}): ProcessWorkItemRow[] {
  const { manifest } = input
  const reworkRefs = new Set(manifest?.reworkWorkItemRefs ?? [])
  const itemById = new Map((manifest?.workItems ?? []).map((item) => [item.workItemRef, item]))
  return stageRowsOfAggregates({
    stages: input.stages,
    totals: input.totals.totals,
    allTokens: input.totals.allTokens,
    wrappers: input.totals.wrappers,
  }).map((row): ProcessWorkItemRow => {
    const counts = input.rounds.get(row.key) ?? { rounds: 0, attempts: 0 }
    return {
      key: row.key,
      label: row.label,
      kind: row.kind,
      regionId: itemById.get(row.key)?.regionId ?? null,
      // A region that declares no lanes gives its work items the empty lane id.
      laneId: itemById.get(row.key)?.laneId || null,
      order: row.order,
      rework: reworkRefs.has(row.key),
      units: row.units,
      roundsPerUnit: ratio(counts.rounds, row.units),
      roundMs: statOfQuantile(input.durations.get(row.key) ?? EMPTY_QUANTILE),
      attemptsPerRound: ratio(counts.rounds + counts.attempts, counts.rounds),
      tokensPerUnit: row.tokensPerUnit,
      failureRate: row.failureRate,
      autoRetryRate: row.autoRetryRate,
      gateRoundsPerUnit: row.gateRoundsPerUnit,
      gateWaitMsPerUnit: row.gateWaitMsPerUnit,
    }
  })
}

/** The hints of one digital employee (`employeeSummary`'s `hintsOf` call). */
function employeeHints(input: {
  readonly aggregates: MeasureAggregates
  readonly time: ProcessTimeSplit
  readonly metrics: Partial<Record<ProcessMetricId, number | null>>
  readonly totals: StageTotalsResult
  readonly workItems: readonly ProcessWorkItemRow[]
  readonly gates: HintFacts['gates']
  readonly blockedP50: number | null
  readonly blockedNow: number
}): ProcessHint[] {
  const { aggregates, time } = input
  const topWait = topWaitOf(time)
  return hintsOf({
    kind: 'digital-employee',
    units: aggregates.units,
    succeededUnits: aggregates.statuses.succeeded,
    waitShare: waitShareOfAggregates(aggregates),
    topWaitKind: topWait.kind,
    topWaitShare: topWait.share,
    gates: input.gates,
    stages: stageHintFacts(input.totals.totals, (key) => ({
      roundsPerUnit: input.workItems.find((item) => item.key === key)?.roundsPerUnit ?? null,
    })),
    reworkTokenShare: null,
    reworkTokens: 0,
    reworkCostNano: 0,
    clarify: null,
    firstPassRate: commonMetricsOf(aggregates).firstPassRate ?? null,
    firstPassUnits: aggregates.firstPass.sample,
    coordinationShare: null,
    completion: null,
    delivery: null,
    blocked: {
      rate: input.metrics.blockedRate ?? null,
      p50: input.blockedP50,
      current: input.blockedNow,
    },
  })
}

const HINT_GATES = ['review', 'clarify', 'approval', 'blocked'] as const

/** The newest case of a scope and the manifest of its own revision. */
interface NewestType {
  readonly unitId: string | null
  readonly manifest: ProcessEmployeeManifest | null
}

/** The digital-employee kind, reading the projection through its queries. */
export function createEmployeeStatistics(queries: EmployeeQueries): KindStatistics {
  // The newest case of the window (before a run-attribute filter) names the revision a summary
  // reads (design §2.2 #2): read once per summary.
  const newestTypes = new WeakMap<KindInput, Promise<NewestType>>()
  const newestTypeOf = (input: KindInput): Promise<NewestType> => {
    let found = newestTypes.get(input)
    if (found === undefined) {
      found = (async () => {
        const newest = await queries.newestCase(input.unfiltered)
        if (newest === null) return { unitId: null, manifest: null }
        const type = caseTypeOf(newest.typeJson)
        if (type === null) return { unitId: newest.unitId, manifest: null }
        const [row] = await input.queries.definitions([
          { subjectKind: 'employee-type', subjectId: type.typeId, revision: type.typeRevision },
        ])
        return { unitId: newest.unitId, manifest: manifestOfCatalog(row?.catalog ?? null) }
      })()
      newestTypes.set(input, found)
    }
    return found
  }
  const sumsOf = async (scope: StatisticsScope) => (await queries.caseSums(scope, 'none')).get('')!

  /** The work items of the cases of a scope, as their summary lists them. */
  async function workItemsOf(input: KindInput, manifest: ProcessEmployeeManifest | null) {
    const { scope, asOf } = input
    const [executed, totals, durations, rounds] = await Promise.all([
      queries.executedItems(scope),
      input.queries.stageTotals({ scope, asOf, loops: new Map() }),
      queries.roundDurations(scope),
      queries.roundsByItem(scope),
    ])
    const stages = workItemStagesOf(manifest, executed)
    return {
      totals,
      workItems: workItemRowsOf({ stages, manifest, totals, durations, rounds }),
    }
  }

  return {
    async stages(input) {
      const newest = await newestTypeOf(input)
      // A capability without a case in the window has no catalogue (`scopeLoader.ts`).
      if (newest.unitId === null) return []
      const [executed, references] = await Promise.all([
        queries.executedItems(input.unfiltered),
        input.queries.stageReferences([input.unfiltered]),
      ])
      return completeStages(
        workItemStagesOf(newest.manifest, executed),
        references.referenced,
        newest.manifest !== null,
      )
    },

    async detail(input) {
      const { scope, asOf } = input
      const projection = input.queries
      const [sums, baselineSums, newest] = await Promise.all([
        sumsOf(scope),
        input.baseline === null ? Promise.resolve(null) : sumsOf(input.baseline),
        newestTypeOf(input),
      ])
      // The summary names the newest case's revision only when it describes some case.
      const manifest = sums.units > 0 ? newest.manifest : null
      const metrics = employeeMetricsOf(sums)
      const [result, items, gates, gateHints, reasons, blocked, approvals, cycle, cases] =
        await Promise.all([
          baseSummaryOf({
            queries: projection,
            frame: input.frame,
            scope,
            baseline: input.baseline,
            metrics,
            baselineMetrics: baselineSums === null ? null : employeeMetricsOf(baselineSums),
            hints: [],
            // A revision split divides the range's own units, so the picker lists both groups.
            revisionScopes:
              input.frame.compare.mode === 'version' && input.baseline !== null
                ? [scope, input.baseline]
                : [scope],
          }),
          workItemsOf(input, manifest),
          projection.gateDetails({
            scope,
            parts: [],
            asOf,
            people: input.people,
            units: sums.units,
          }),
          projection.gateHintFacts(scope, asOf, HINT_GATES),
          queries.blockReasons(scope),
          queries.blockedDurations(scope),
          queries.approvals(scope),
          queries.cycle(scope),
          // Design §2.2 #2c: where the employee's type page lists it now, read live.
          sums.units > 0 && newest.unitId !== null
            ? input.sources.employees.casesByIds([newest.unitId])
            : Promise.resolve([]),
        ])
      const { base } = result
      const current = [...reasons].sort(
        (a, b) => b.units - a.units || a.reason.localeCompare(b.reason),
      )
      const hints = employeeHints({
        aggregates: result.current,
        time: base.time,
        metrics,
        totals: items.totals,
        workItems: items.workItems,
        gates: gateHints,
        blockedP50: statOfQuantile(blocked).p50,
        blockedNow: current.reduce((count, row) => count + row.units, 0),
      })
      const employee = cases[0]
      const detail: ProcessEmployeeSummary = {
        ...base,
        hints,
        kind: 'digital-employee',
        typeId: manifest?.typeId ?? null,
        typeRevision: manifest?.typeRevision ?? null,
        employeeTypeRef:
          employee === undefined ||
          employee.employeeTypeId === null ||
          employee.employeeTypeRevision === null
            ? null
            : { typeId: employee.employeeTypeId, revision: employee.employeeTypeRevision },
        outcomes: sums.outcomes,
        cycle: employeeCycleOf(cycle, manifest),
        firstPassApplicable: sums.reworkDeclared > 0,
        regions: manifest?.regions ?? [],
        workItems: items.workItems,
        review: gates.review,
        feedbackPerUnit: sums.feedbackUnits > 0 ? sums.feedbackSum / sums.feedbackUnits : null,
        approvals: {
          perUnit: ratio(approvals.endedSettled, sums.ended),
          waitMs: statOfQuantile(approvals.waits),
        },
        blocked: {
          units: sums.blockedUnits,
          perUnit: ratio(sums.blockedSpans, sums.units),
          durationMs: statOfQuantile(blocked),
          resumes: sums.resumes,
          terminations: sums.terminations,
          current,
        },
      }
      return { detail, hints }
    },

    async hints(input) {
      const { scope, asOf } = input
      const projection = input.queries
      const [sums, newest, samples, gateHints, reasons, blocked] = await Promise.all([
        sumsOf(scope),
        newestTypeOf(input),
        projection.samples({
          scope,
          parts: [],
          spec: UNIT_MEASURES,
          grouping: { kind: 'none' },
          asOf,
        }),
        projection.gateHintFacts(scope, asOf, HINT_GATES),
        queries.blockReasons(scope),
        queries.blockedDurations(scope),
      ])
      const items = await workItemsOf(input, sums.units > 0 ? newest.manifest : null)
      const aggregates = samples.groups.get('') ?? EMPTY_AGGREGATES
      return employeeHints({
        aggregates,
        time: timeSplitOfAggregates(aggregates),
        metrics: employeeMetricsOf(sums),
        totals: items.totals,
        workItems: items.workItems,
        gates: gateHints,
        blockedP50: statOfQuantile(blocked).p50,
        blockedNow: reasons.reduce((count, row) => count + row.units, 0),
      })
    },

    async capabilityExtras(_queries, scope) {
      const sums = await queries.caseSums(scope, 'capability')
      return new Map([...sums].map(([key, value]) => [key, employeeCapabilityExtraOf(value)]))
    },
  }
}
