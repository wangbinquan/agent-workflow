// RFC-633 §8.3 — what one subject kind contributes to a summary read from the projection: its
// stage catalogue, its own summary (RFC-616's shapes), its hints, and the columns only its type
// has on a breakdown by capability. Workflow and agent tasks are here; workgroups and digital
// employees implement the same interface in their own modules.

import {
  PROCESS_ORIGINS,
  type ObservationCapabilityDetail,
  type ObservationCapabilityExtra,
  type ObservationCapabilityRef,
  type ProcessHint,
  type ProcessOrigin,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { hintsOf } from '../../domain/process/hints'
import type { ProcessStage } from '../../domain/process/model'
import { stageRowsOfAggregates } from '../../domain/process/stageSummary'
import {
  AGENT_STAGE,
  agentStageCatalog,
  completeStages,
  workflowStageCatalog,
  type WorkflowStageCatalog,
} from '../../domain/process/stages'
import { clarifyHintFacts, stageHintFacts, topWaitOf } from '../process/summaryBase'
import type { ProcessSources } from '../process/sources'
import {
  baseSummaryOf,
  commonMetricsOf,
  timeSplitOfAggregates,
  waitShareOfAggregates,
  type ProjectedSummaryFrame,
} from './baseSummary'
import { UNIT_MEASURES } from '../../domain/process/measures'
import type { ProjectionQueries } from './projectionQueries'
import type { SampleResult, ScopeUnitRef, StatisticsScope } from './ports'

export interface KindInput {
  readonly queries: ProjectionQueries
  readonly sources: ProcessSources
  /** The capability's units (the current group of a comparison). */
  readonly scope: StatisticsScope
  /** The comparison baseline's units; null when comparison is off. */
  readonly baseline: StatisticsScope | null
  /** The window's units before a run-attribute filter (origin counts). */
  readonly unfiltered: StatisticsScope
  readonly asOf: number
  readonly capability: ObservationCapabilityRef
  /** The newest unit of the capability (catalogues and names are its, design §2.2). */
  readonly newest: ScopeUnitRef | null
  readonly people: boolean
  readonly frame: ProjectedSummaryFrame
  /**
   * Design §8.10 — the capability's own hints through the summary's hint cache (at most once a
   * minute per capability version); absent: computed now.
   */
  readonly hintsCached?: (
    compute: () => Promise<readonly ProcessHint[]>,
  ) => Promise<readonly ProcessHint[]>
}

/** The hints of a kind, through the cache when the summary gives one. */
export const cachedHints = (
  input: KindInput,
  compute: () => Promise<readonly ProcessHint[]>,
): Promise<readonly ProcessHint[]> =>
  input.hintsCached === undefined ? compute() : input.hintsCached(compute)

export interface KindStatistics {
  /** The stage catalogue: what the parts, the stage breakdown and the labels use. */
  stages(input: KindInput): Promise<readonly ProcessStage[]>
  detail(
    input: KindInput,
    stages: readonly ProcessStage[],
  ): Promise<{
    readonly detail: ObservationCapabilityDetail
    readonly hints: readonly ProcessHint[]
  }>
  /** Hints only (a capability of a scope of several, design §8.3). */
  hints(input: KindInput, stages: readonly ProcessStage[]): Promise<readonly ProcessHint[]>
  /** Columns only this type has on a type-level breakdown by capability, by `capabilityGroupKey`. */
  capabilityExtras?(
    queries: ProjectionQueries,
    scope: StatisticsScope,
    asOf: number,
  ): Promise<ReadonlyMap<string, ObservationCapabilityExtra>>
}

/**
 * The workflow catalogue reads raw node ids; the projection keeps stage keys. A synthetic node
 * id maps to its system stage, so one representative id per system stage builds the same
 * catalogue (`stages.ts` `systemStageOf`).
 */
const SYSTEM_REPRESENTATIVES: Readonly<Record<string, string>> = {
  'system:repo-prep': '__repo_prep__',
  'system:commit-push': '__commit_push__',
  'system:merge-resolve': '__merge_resolve__',
  'system:orchestrator': '__dw_orchestrator__',
  'system:other': '__other__',
}
const executedIdsOf = (keys: readonly string[]) =>
  keys.map((key) => SYSTEM_REPRESENTATIVES[key] ?? key)

/** The newest unit's definition (design §2.2 #3), saved with its revision. */
async function definitionOf(input: KindInput): Promise<WorkflowDefinition | null> {
  const newest = input.newest
  if (newest === null || newest.type !== 'workflow') return null
  const [row] = await input.queries.definitions([
    {
      subjectKind: 'workflow',
      subjectId: newest.subjectId ?? newest.unitId,
      revision: newest.subjectId === null ? 0 : (newest.subjectRevision ?? 0),
    },
  ])
  const catalog = row?.catalog as { readonly definition?: WorkflowDefinition } | undefined
  return catalog?.definition ?? null
}

type CatalogBase = {
  readonly definition: WorkflowDefinition | null
  readonly catalog: WorkflowStageCatalog
  /** Stages the window's units refer to, before a run-attribute filter or a revision split. */
  readonly referenced: readonly string[]
}
const catalogBases = new WeakMap<KindInput, Promise<CatalogBase>>()

/**
 * The capability's catalogue (`scopeLoader.ts` `stagesOf`, `kinds/workflow.ts`): the newest
 * unit's definition with every node the window's units executed — all of them, before a
 * run-attribute filter or a revision split, never the comparison period's.
 */
function catalogBaseOf(input: KindInput): Promise<CatalogBase> {
  let found = catalogBases.get(input)
  if (found === undefined) {
    found = (async () => {
      const references = await input.queries.stageReferences([input.unfiltered])
      const executed = executedIdsOf(references.executed)
      if (input.capability.type === 'agent') {
        const label = input.newest?.subjectNameFrozen ?? null
        return {
          definition: null,
          catalog: agentStageCatalog(label === '' ? null : label, executed),
          referenced: references.referenced,
        }
      }
      const definition = await definitionOf(input)
      return {
        definition,
        catalog: workflowStageCatalog(definition, executed),
        referenced: references.referenced,
      }
    })()
    catalogBases.set(input, found)
  }
  return found
}

/**
 * The catalogue completed with what some units refer to: the window's units for the shared
 * catalogue (parts, the stage breakdown), the current group and the baseline for the stage rows
 * of the capability's own summary (`workflowSummary`).
 */
async function workflowCatalog(input: KindInput, rows: 'shared' | 'detail' = 'shared') {
  const base = await catalogBaseOf(input)
  const definitionRead = base.definition !== null || input.capability.type === 'agent'
  const matchesUnfiltered =
    input.baseline === null &&
    input.scope.attribute === null &&
    input.scope.revision === null &&
    input.scope.tokenSample === input.unfiltered.tokenSample
  const referenced =
    rows === 'shared' || matchesUnfiltered
      ? base.referenced
      : (
          await input.queries.stageReferences(
            input.baseline === null ? [input.scope] : [input.scope, input.baseline],
          )
        ).referenced
  return {
    definition: base.definition,
    catalog: base.catalog,
    stages: completeStages(base.catalog.stages, referenced, definitionRead),
  }
}

/** Workflow and agent hints (`kinds/workflow.ts` `workflowHintsOf`). */
async function workflowHints(
  input: KindInput,
  kind: 'workflow' | 'agent',
  catalogue: readonly ProcessStage[],
  loops: ReadonlyMap<
    string,
    { readonly maxIterations: number | null; readonly continuesAtCap: boolean }
  >,
  clarify: Awaited<ReturnType<ProjectionQueries['gateDetails']>>['clarify'],
  precomputed?: {
    readonly samples?: SampleResult
    readonly stages?: Awaited<ReturnType<ProjectionQueries['stageTotals']>>
  },
): Promise<ProcessHint[]> {
  const { queries, scope, asOf } = input
  const samples =
    precomputed?.samples ??
    (await queries.samples({
      scope,
      parts: [],
      spec: {
        grain: 'unit',
        runsAre: 'executions',
        usage: 'calls',
        gates: false,
        wrapperKey: null,
      },
      grouping: { kind: 'none' },
      asOf,
      skipQuantiles: true,
      skipFailures: true,
    }))
  const stages =
    precomputed?.stages ?? (await queries.stageTotals({ scope, asOf, loops, hintsOnly: true }))
  const gates = await queries.gateHintFacts(scope, asOf, ['review', 'clarify'])
  const aggregates = samples.groups.get('')
  const anyRework = aggregates?.causes.get('review-rework')
  const rework =
    anyRework === undefined || (anyRework.tokens === 0 && anyRework.costNano === 0)
      ? null
      : // The token sample's rework tokens (`reworkTokensOf`): its units only.
        await queries.samples({
          scope: { ...scope, tokenSample: true },
          parts: [{ kind: 'cause', key: 'review-rework' }],
          spec: {
            grain: 'part',
            runsAre: 'executions',
            usage: 'calls',
            gates: false,
            wrapperKey: null,
          },
          grouping: { kind: 'none' },
          asOf,
          skipQuantiles: true,
          skipFailures: true,
        })
  const time = aggregates === undefined ? null : timeSplitOfAggregates(aggregates)
  const topWait = time === null ? { kind: null, share: null } : topWaitOf(time)
  const metrics = aggregates === undefined ? {} : commonMetricsOf(aggregates)
  const tokenSample = aggregates?.perUnit.sample ?? 0
  // Rework tokens of the token sample (`reworkTokensOf`): the cause share among the sample's units.
  const reworkTokens = rework?.groups.get('')
  const reworkOfSample = reworkTokens?.causes.get('review-rework')
  const allTokens = aggregates?.perUnit.tokens ?? 0
  // Loop facts as the stage rows give them (`row.loop`): loop stages of the catalogue that ran or
  // have settings; the invocations counted are those of ended units.
  const loopRows = new Map(
    stageRowsOfAggregates({
      stages: catalogue,
      totals: stages.totals,
      allTokens: stages.allTokens,
      wrappers: stages.wrappers,
      loops,
    }).flatMap((row) => (row.loop === null ? [] : [[row.key, row.loop] as const])),
  )
  return hintsOf({
    kind,
    units: aggregates?.units ?? 0,
    succeededUnits: aggregates?.statuses.succeeded ?? 0,
    waitShare: aggregates === undefined ? null : waitShareOfAggregates(aggregates),
    topWaitKind: topWait.kind,
    topWaitShare: topWait.share,
    gates,
    stages: stageHintFacts(stages.totals, (key) => {
      const loop = loopRows.get(key)
      return loop === undefined
        ? {}
        : {
            loopRuns: stages.wrappers.get(key)?.loop.runs ?? 0,
            loopCapRate: loop.capRate,
            loopRoundsMean: loop.roundsMean,
          }
    }),
    reworkTokenShare: allTokens > 0 ? (reworkOfSample?.tokens ?? 0) / allTokens : null,
    reworkTokens: tokenSample ? Math.round((reworkOfSample?.tokens ?? 0) / tokenSample) : 0,
    reworkCostNano: tokenSample ? Math.round((reworkOfSample?.costNano ?? 0) / tokenSample) : 0,
    clarify: clarifyHintFacts(clarify),
    firstPassRate: metrics.firstPassRate ?? null,
    firstPassUnits: aggregates?.firstPass.sample ?? 0,
    coordinationShare: null,
    completion: null,
    delivery: null,
    blocked: null,
  })
}

/** Workflow tasks and tasks that run one agent directly (`kinds/workflow.ts`). */
export const workflowStatistics: KindStatistics = {
  async stages(input) {
    return (await workflowCatalog(input)).stages
  },
  async detail(input, stages) {
    const { queries, scope, asOf } = input
    const { catalog, definition, stages: rowStages } = await workflowCatalog(input, 'detail')
    const loops = catalog.loops
    const note = await queries.note(scope)
    const origins = await queries.attributeCounts(input.unfiltered, 'origin')
    // The categories of the newest definition (design §2.2 #3). A definition that cannot be read
    // has none — the coverage is then unknown, as in the summary's own gates — rather than each
    // unit's coverage against its own version.
    const mindmapCategories = Object.fromEntries(
      [...catalog.mindmapCategories].map(([stage, categories]) => [stage, [...categories]]),
    )
    const gates = await queries.gateDetails({
      scope,
      parts: [],
      asOf,
      people: input.people,
      units: note.units,
      mindmapCategories,
    })
    if (input.capability.type === 'agent') {
      const hints = await cachedHints(input, async () => {
        const totalsSample = await queries.samples({
          scope,
          parts: [],
          spec: UNIT_MEASURES,
          grouping: { kind: 'none' },
          asOf,
        })
        return await workflowHints(input, 'agent', stages, loops, gates.clarify, {
          samples: totalsSample,
        })
      })
      return { detail: { kind: 'agent' }, hints }
    }
    const stageTotals = await queries.stageTotals({ scope, asOf, loops })
    const baselineTotals =
      input.baseline === null
        ? null
        : await queries.stageTotals({ scope: input.baseline, asOf, loops })
    const hints = await cachedHints(input, async () => {
      // Reuse the request-memoized unit totals (`samples` with `UNIT_MEASURES`, identical to
      // `summary.ts`'s `totals` and `baseSummaryOf`'s `sampleOf(scope)`) and `stageTotals` above.
      const totalsSample = await queries.samples({
        scope,
        parts: [],
        spec: UNIT_MEASURES,
        grouping: { kind: 'none' },
        asOf,
      })
      return await workflowHints(input, 'workflow', rowStages, loops, gates.clarify, {
        samples: totalsSample,
        stages: stageTotals,
      })
    })
    const rows = stageRowsOfAggregates({
      stages: rowStages,
      totals: stageTotals.totals,
      allTokens: stageTotals.allTokens,
      wrappers: stageTotals.wrappers,
      loops,
      baseline: baselineTotals?.totals ?? null,
    })
    const { base } = await baseSummaryOf({
      queries,
      frame: input.frame,
      scope,
      baseline: input.baseline,
      metrics: {},
      baselineMetrics: input.baseline === null ? null : {},
      hints,
      // A revision split divides the range's own units, so the picker lists both groups.
      revisionScopes:
        input.frame.compare.mode === 'version' && input.baseline !== null
          ? [scope, input.baseline]
          : [scope],
    })
    return {
      detail: {
        ...base,
        kind: 'workflow',
        origins: PROCESS_ORIGINS.filter((origin) => origins.has(origin)).map(
          (origin: ProcessOrigin) => ({ origin, units: origins.get(origin)! }),
        ),
        stages: rows,
        definition,
        review: gates.review,
        clarify: gates.clarify,
        mindmap: gates.mindmap,
      },
      hints,
    }
  },
  async hints(input, stages) {
    const { catalog } = await workflowCatalog(input)
    const samples = await input.queries.samples({
      scope: input.scope,
      parts: [],
      spec: {
        grain: 'unit',
        runsAre: 'executions',
        usage: 'calls',
        gates: false,
        wrapperKey: null,
      },
      grouping: { kind: 'none' },
      asOf: input.asOf,
      skipQuantiles: true,
      skipFailures: true,
    })
    const units = samples.groups.get('')?.units ?? 0
    const gates = await input.queries.gateDetails({
      scope: input.scope,
      parts: [],
      asOf: input.asOf,
      people: false,
      units,
      clarifyOnly: true,
    })
    return await workflowHints(
      input,
      input.capability.type === 'agent' ? 'agent' : 'workflow',
      stages,
      catalog.loops,
      gates.clarify,
      { samples },
    )
  },
}

export { AGENT_STAGE }
