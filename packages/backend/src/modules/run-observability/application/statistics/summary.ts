// RFC-633 §8.4 — the summary of one scope in one window, read from the projection: every unit of
// the window, no limit. It is `observationSummary.ts` (RFC-630) with the loads replaced by SQL
// aggregates: the same request, the same rules, the same response — but the breakdowns are
// complete (no `rest`), lazy (stage and cause always, the others as asked), and the "only"
// candidates come with it.

import {
  OBSERVATION_LIVE_PAGE_SIZE,
  PROCESS_CAUSE_GROUPS,
  observationDimensionsOf,
  observationGrain,
  observationModelKey,
  observationTrendBucket,
  parseObservationModelKey,
  processSystemWorkOfCall,
  OBSERVATION_TREND_METRICS,
  observationBucketStart,
  observationBucketsOf,
  observationMetricValue,
  type ObservationAlert,
  type ObservationAspect,
  type ObservationBreakdown,
  type ObservationBreakdownRow,
  type ObservationBucket,
  type ObservationCapabilityDetail,
  type ObservationCapabilityExtra,
  type ObservationCapabilityRef,
  type ObservationCoverage,
  type ObservationDimension,
  type ObservationHint,
  type ObservationLabel,
  type ObservationMeasures,
  type ObservationNotApplicable,
  type ObservationOnlyCandidate,
  type ObservationOnlyKind,
  type ObservationSummary,
  type ObservationSummaryDeferred,
  type ObservationSummaryQuery,
  type ObservationTrendMetric,
  type ObservationTrendPoint,
  type ProcessHint,
  type ProcessStageKind,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { previousWindow } from '../../domain/process/compare'
import {
  HINT_THRESHOLDS,
  hintsAcrossCapabilities,
  observationHintOf,
  type HintStageOf,
} from '../../domain/process/hints'
import {
  measuresOfAggregates,
  type MeasureAggregates,
} from '../../domain/process/measureAggregates'
import {
  PLATFORM_MEASURES,
  type MeasureSpec,
  type PlatformCallTotals,
  type PlatformCalls,
} from '../../domain/process/measures'
import { OBSERVATION_NO_CAPABILITY } from '@agent-workflow/shared'
import type { ProcessStage } from '../../domain/process/model'
import { isWrapperStage, specOfParts, stagesUnder } from '../../domain/process/parts'
import {
  addPlatformMeasures,
  emptyBreakdown,
  platformMeasuresOf,
  withPlatformRows,
} from '../../domain/process/platformBreakdown'
import { NO_KEY, PLATFORM_ROW_KEY } from '../../domain/process/breakdown'
import { workflowStageCatalog } from '../../domain/process/stages'
import {
  observationUnsupported,
  type ObservationCaller,
  type ObservationQueries,
} from '../process/observationApi'
import {
  assertOnlyOffered,
  bareCapabilityOf,
  echoOf,
  identitiesOf,
  narrowsPlatform,
  onlyLabelOf,
  platformFilterOf,
  platformInScope,
  requestOf,
  scopeTargetOf,
  type ObservationRequest,
} from '../process/observationScope'
import type { PlatformFilter, PlatformLoad, ScopeLoader } from '../process/scopeLoader'
import { chunked, workflowNamesOf, type ProcessSources } from '../process/sources'
import { EMPTY_AGGREGATES, type ProjectedSummaryFrame } from './baseSummary'
import type { KindInput, KindStatistics } from './kinds'
import type { ProjectionQueries } from './projectionQueries'
import {
  createPriorityGate,
  withQueryPriority,
  type PartRestriction,
  type SampleGrouping,
  type ScopeUnitRef,
  type StageRowRestriction,
  type StatisticsScope,
} from './ports'
import { coveredWindow, retentionFloorOf, scopeKeyOf } from './coverage'
import { createResultCache, windowCachePartsOf } from './resultCache'
import { stableJson } from '../../domain/projection/rowDiff'

export type UnitType = 'workflow' | 'workgroup' | 'agent' | 'digital-employee'
const UNIT_TYPES: readonly UnitType[] = ['workflow', 'workgroup', 'agent', 'digital-employee']
/** How the sample engine joins a runtime key and a model name into one group key (`KEY_SEPARATOR`). */
export const MODEL_KEY_SEPARATOR = '\u001f'
const PART_DIMENSIONS: ReadonlySet<ObservationDimension> = new Set([
  'stage',
  'agent',
  'model',
  'cause',
  'system',
])

/** A capability's hints with the stages they may name. */
export interface CachedHints {
  readonly hints: readonly ProcessHint[]
  readonly stages: readonly ProcessStage[]
}

/** Hints are recomputed at most once a minute (design §8.10). */
const HINT_WINDOW_ALIGN_MS = 60_000

export interface ProjectedSummaryDeps {
  readonly sources: ProcessSources
  readonly loader: Pick<ScopeLoader, 'capabilityRef' | 'platformCalls'>
  readonly queries: ProjectionQueries
  readonly kinds: Readonly<Record<UnitType, KindStatistics>>
  readonly clock: () => number
  /** The coverage of the projection, with the version of the scope (design §6, §8.10). */
  readonly coverage: (now: number, scopeKey: string) => Promise<ObservationCoverage>
  /**
   * Design §8.1/§9 — whether to answer with a statistic job instead (a large scope of an account
   * that sees only some units); null computes now.
   */
  /**
   * Design §8.10 — hints by (capability, its version, the window aligned to a minute): computed
   * at most once a minute. Absent: computed with every summary.
   */
  readonly hintCache?: {
    read(
      key: string,
      version: number,
      compute: () => Promise<CachedHints>,
      bucket?: number,
      options?: { readonly background?: () => Promise<CachedHints> },
    ): Promise<{ readonly value: CachedHints }>
  }
  /** The version of a scope (`scopeKeyOf`), for the hint cache. */
  readonly versionOf?: (scopeKey: string) => Promise<number>
  readonly defer?: (
    actor: ObservationCaller,
    query: ObservationSummaryQuery,
    request: ObservationRequest,
  ) => Promise<ObservationSummaryDeferred | null>
}

const NO_GATES: ObservationSummary['gates'] = {
  review: null,
  clarify: null,
  mindmap: null,
  completion: null,
  planConfirm: null,
  people: null,
}

/** The measures of aggregates with the scope's platform calls added (`measuresWith`). */
function measuresWith(
  aggregates: MeasureAggregates | undefined,
  spec: MeasureSpec,
  platform: readonly PlatformCallTotals[] | undefined,
): ObservationMeasures {
  const measures = measuresOfAggregates(aggregates ?? EMPTY_AGGREGATES, spec)
  return platform === undefined ? measures : addPlatformMeasures(measures, platform, spec.runsAre)
}

/** The platform calls that fall in parts (`breakdown.ts` `platformRowsOf`). */
function platformRowsOf(
  platform: PlatformCalls | null | undefined,
  parts: readonly PartRestriction[],
): readonly PlatformCallTotals[] {
  if (platform == null) return []
  const narrowing = parts.filter((part) => !(part.kind === 'cause' && part.key === 'system'))
  if (
    parts.some((part) => part.kind === 'stage' || (part.kind === 'cause' && part.key !== 'system'))
  )
    return []
  if (narrowing.length === 0) return platform.byKind
  if (narrowing.length > 1) return []
  const part = narrowing[0]!
  if (part.kind === 'agent') return platform.byAgent.filter((row) => row.key === part.key)
  if (part.kind === 'model') return platform.byModel.filter((row) => row.key === part.key)
  return platform.byKind.filter(
    (row) => processSystemWorkOfCall(row.systemKind ?? row.key) === part.key,
  )
}

const isEmptyMeasures = (measures: ObservationMeasures) =>
  measures.units === 0 &&
  measures.calls === 0 &&
  measures.costNano === 0 &&
  measures.tokens.input +
    measures.tokens.cacheRead +
    measures.tokens.cacheWrite +
    measures.tokens.output ===
    0

const costOrder = (a: ObservationBreakdownRow, b: ObservationBreakdownRow) =>
  b.measures.costNano - a.measures.costNano ||
  b.measures.units - a.measures.units ||
  a.key.localeCompare(b.key)

/**
 * Runs independent summary sub-tasks with bounded concurrency; every underlying port call is
 * capped at <= 2 SQL statements and gated by `readLimiter` (4 page / 2 job), keeping PostgreSQL
 * pool usage strictly under `poolMax` (16) while utilizing parallel cores on cold 5.2M reads.
 */
async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await fn(items[index]!)
    }
  })
  await Promise.all(workers)
  return results
}

export function createProjectedSummary(deps: ProjectedSummaryDeps) {
  const { sources, loader, queries } = deps
  // Statement-level preemptive priority gate across live page summaries and background hint
  // refreshes: keeps PostgreSQL parallel query worker occupancy <= 3 (leaving CPU/buffer headroom
  // for concurrent writes under active 5-view refresh) while letting shorter-window live updates
  // (e.g. 7d) preempt longer-window refreshes (30d/90d) between individual SQL statements.
  const liveSqlGate = createPriorityGate(1)

  const viewerKeyOf = (scope: StatisticsScope) =>
    scope.viewer.canReadAll ? 'all' : `user:${scope.viewer.userId}`

  async function readHints(
    key: string,
    scopeKey: string,
    compute: () => Promise<CachedHints>,
    bucket = 0,
    gate?: (task: () => Promise<CachedHints>) => Promise<CachedHints>,
  ): Promise<CachedHints> {
    // Hints the summary waits for (never computed, or too old to stand in) run with the summary's
    // own priority; only a refresh behind the last hints yields to every other statement (`gate`).
    if (deps.hintCache === undefined || deps.versionOf === undefined) return await compute()
    return (
      await deps.hintCache.read(
        key,
        await deps.versionOf(scopeKey),
        compute,
        bucket,
        gate === undefined ? undefined : { background: () => gate(compute) },
      )
    ).value
  }

  /** A capability's own hints through the cache (`KindInput.hintsCached`). */
  function cachedHintsOf(
    request: ObservationRequest,
    groupKey: string | null,
    frame: ProjectedSummaryFrame,
    scope: StatisticsScope,
    asOf: number,
    gate?: (task: () => Promise<CachedHints>) => Promise<CachedHints>,
  ): KindInput['hintsCached'] {
    if (groupKey === null) return undefined
    const windowParts = windowCachePartsOf(scope, asOf, HINT_WINDOW_ALIGN_MS)
    const key = `own|${viewerKeyOf(scope)}|${groupKey}|${windowParts.key}|${stableJson({
      attribute: request.attribute,
      compare: frame.compare,
    })}`
    return async (compute) =>
      (
        await readHints(
          key,
          `capability:${groupKey}`,
          async () => ({
            hints: await compute(),
            stages: [],
          }),
          windowParts.bucket,
          gate,
        )
      ).hints
  }

  /** Configured mindmap categories per stage from the scope's newest workflow definitions (design §2.2 #3). */
  async function mindmapCategoriesOf(
    scope: StatisticsScope,
    capGroups: typeof queries.capabilityGroups,
  ): Promise<Readonly<Record<string, readonly string[]>> | undefined> {
    if (!scope.types.includes('workflow')) return undefined
    const groups = (await capGroups(scope)).filter((group) => group.newest.type === 'workflow')
    if (groups.length === 0) return {}
    const defs = await queries.definitions(
      groups.map((group) => ({
        subjectKind: 'workflow' as const,
        subjectId: group.newest.subjectId ?? group.newest.unitId,
        revision: group.newest.subjectId === null ? 0 : (group.newest.subjectRevision ?? 0),
      })),
    )
    const defByKey = new Map(defs.map((row) => [`${row.subjectId}\u0000${row.revision}`, row]))
    const categories: Record<string, readonly string[]> = {}
    for (const group of groups) {
      const subjectId = group.newest.subjectId ?? group.newest.unitId
      const revision = group.newest.subjectId === null ? 0 : (group.newest.subjectRevision ?? 0)
      const catalog = defByKey.get(`${subjectId}\u0000${revision}`)?.catalog as
        | { readonly definition?: WorkflowDefinition }
        | undefined
      if (catalog?.definition === undefined) continue
      for (const [stageKey, names] of workflowStageCatalog(catalog.definition, [])
        .mindmapCategories) {
        if (!(stageKey in categories)) categories[stageKey] = [...names]
      }
    }
    return categories
  }

  /** Current names of capabilities (design §2.2 #10): workflows and employees live, the others frozen. */
  async function capabilityRefs(
    groups: readonly { readonly newest: ScopeUnitRef }[],
  ): Promise<Map<string, ObservationCapabilityRef>> {
    const workflowIds = [
      ...new Set(
        groups
          .filter((group) => group.newest.type === 'workflow' && group.newest.subjectId !== null)
          .map((group) => group.newest.subjectId!),
      ),
    ]
    const caseIds = groups
      .filter((group) => group.newest.type === 'digital-employee')
      .map((group) => group.newest.unitId)
    const [workflowNames, cases] = await Promise.all([
      workflowNamesOf(sources, workflowIds),
      chunked(caseIds, (chunk) => sources.employees.casesByIds(chunk)),
    ])
    const employeeName = new Map(cases.map((row) => [row.caseId, row.employeeName]))
    const out = new Map<string, ObservationCapabilityRef>()
    for (const { newest } of groups) {
      const name =
        newest.type === 'workflow'
          ? newest.subjectId === null
            ? null
            : (workflowNames.get(newest.subjectId) ?? null)
          : newest.type === 'digital-employee'
            ? (employeeName.get(newest.unitId) ?? null)
            : newest.subjectNameFrozen
      out.set(`${newest.type}:${newest.capability}`, {
        type: newest.type,
        id: newest.capability,
        name,
        deleted: newest.subjectId !== null && newest.subjectId !== '' && name === null,
      })
    }
    return out
  }

  /** Builds breakdown rows of a unit-level dimension from a precomputed `samples` result. */
  async function unitRowsFromResult(
    input: {
      readonly scope: StatisticsScope
      readonly parts: readonly PartRestriction[]
      readonly spec: MeasureSpec
      readonly dimension: 'type' | 'capability' | 'origin' | 'owner' | 'version'
      readonly filtered: boolean
      readonly platform: PlatformCalls | null
      readonly asOf: number
      readonly extras: ReadonlyMap<string, ObservationCapabilityExtra> | null
      readonly capGroups: typeof queries.capabilityGroups
    },
    result: Awaited<ReturnType<ProjectionQueries['samples']>>,
  ): Promise<ObservationBreakdownRow[]> {
    const { dimension, spec } = input
    const drill = dimension === 'type' || dimension === 'capability' || !input.filtered
    const refs =
      dimension === 'capability'
        ? await capabilityRefs(await input.capGroups(input.scope))
        : new Map<string, ObservationCapabilityRef>()
    const rows: ObservationBreakdownRow[] = []
    for (const [key, aggregates] of result.groups) {
      const measures = measuresOfAggregates(aggregates, spec)
      if (input.parts.length > 0 && isEmptyMeasures(measures)) continue
      const capability = dimension === 'capability' ? refs.get(key) : undefined
      const extra = dimension === 'capability' ? input.extras?.get(key) : undefined
      rows.push({
        key,
        label: dimension === 'capability' ? (capability?.name ?? null) : null,
        sub: dimension === 'capability' ? (capability?.type ?? null) : null,
        drill,
        measures,
        ...(capability === undefined ? {} : { capability }),
        ...(dimension === 'owner' && key !== NO_KEY ? { userId: key } : {}),
        ...(extra === undefined ? {} : { extra }),
      })
    }
    const platform = platformRowsOf(input.platform, input.parts)
    if (platform.length > 0 && dimension !== 'version') {
      // The platform's own rows hold its tokens, cost and calls, runs only when the scope counts calls.
      const platformSpec: MeasureSpec = { ...PLATFORM_MEASURES, runsAre: spec.runsAre }
      if (dimension === 'capability') {
        const byKind = new Map<string, PlatformCallTotals[]>()
        for (const row of platform) {
          const kind = processSystemWorkOfCall(row.systemKind ?? row.key)
          byKind.set(kind, [...(byKind.get(kind) ?? []), row])
        }
        for (const [kind, parts] of byKind) {
          rows.push({
            key: `platform:${kind}`,
            label: null,
            sub: 'platform',
            drill,
            measures: addPlatformMeasures(
              measuresOfAggregates(EMPTY_AGGREGATES, platformSpec),
              parts,
              spec.runsAre,
            ),
            capability: { type: 'platform', id: kind, name: null, deleted: false },
          })
        }
      } else {
        rows.push({
          key: PLATFORM_ROW_KEY,
          label: null,
          sub: null,
          drill,
          measures: addPlatformMeasures(
            measuresOfAggregates(EMPTY_AGGREGATES, platformSpec),
            platform,
            spec.runsAre,
          ),
        })
      }
    }
    return rows
  }

  /** Breakdown rows of a dimension of the position or of the run: the units grouped. */
  async function unitRows(input: {
    readonly scope: StatisticsScope
    readonly parts: readonly PartRestriction[]
    readonly spec: MeasureSpec
    readonly dimension: 'type' | 'capability' | 'origin' | 'owner' | 'version'
    readonly filtered: boolean
    readonly platform: PlatformCalls | null
    readonly asOf: number
    readonly extras: ReadonlyMap<string, ObservationCapabilityExtra> | null
    readonly capGroups: typeof queries.capabilityGroups
    readonly samples: typeof queries.samples
  }): Promise<ObservationBreakdownRow[]> {
    const result = await input.samples({
      scope: input.scope,
      parts: input.parts,
      spec: input.spec,
      grouping: { kind: 'unit', dimension: input.dimension },
      asOf: input.asOf,
    })
    return await unitRowsFromResult(input, result)
  }

  /** Breakdown rows of a dimension inside the run: each value restricts every unit in turn. */
  async function partRows(input: {
    readonly scope: StatisticsScope
    readonly baseline: StatisticsScope | null
    readonly parts: readonly PartRestriction[]
    readonly dimension: 'stage' | 'agent' | 'model' | 'cause' | 'system'
    readonly stages: readonly ProcessStage[]
    readonly filtered: boolean
    readonly platform: PlatformCalls | null
    readonly asOf: number
    readonly emptyUnitSample?: boolean
  }): Promise<ObservationBreakdownRow[]> {
    const { dimension, parts, stages } = input
    const drill = !input.filtered
    const specOf = (key: string): MeasureSpec =>
      specOfParts(
        [...parts.map((part) => ({ kind: part.kind, key: part.key })), { kind: dimension, key }],
        stages,
      )
    const stageRows: StageRowRestriction[] =
      dimension === 'stage'
        ? [...stages]
            .sort((a, b) => a.order - b.order)
            .map((stage) => ({
              key: stage.key,
              stageKeys: [...stagesUnder(stages, stage.key)],
              wrapper: isWrapperStage(stages, stage.key),
            }))
        : []
    const grouping: SampleGrouping =
      dimension === 'stage' ? { kind: 'stage', rows: stageRows } : { kind: dimension }
    // One spec for all rows but a wrapper's: the sample engine takes the per-row spec from the
    // grouping (wrapper rows), so the common spec is that of an ordinary value.
    const commonSpec = specOf(dimension === 'stage' ? '' : 'x')
    const result =
      input.emptyUnitSample === true
        ? { groups: new Map(), meta: new Map() }
        : await queries.samples({
            scope: input.scope,
            parts,
            spec: commonSpec,
            grouping,
            asOf: input.asOf,
          })
    // Only a stage keeps the tasks a unit started (`restrictToPart`): under another part a stage
    // row has none; under a stage part, those of both stages.
    const activeStage = parts.find((part) => part.kind === 'stage')
    const invokedKept = parts.every((part) => part.kind === 'stage')
    const invoked =
      dimension === 'stage' && invokedKept
        ? await queries.invoked({
            scope: input.scope,
            stageKeys:
              activeStage === undefined ? null : (activeStage.stageKeys ?? [activeStage.key]),
            excludeScopeUnits: false,
            stageRows,
          })
        : null
    const baseline =
      dimension === 'stage' && input.baseline !== null
        ? await queries.samples({
            scope: input.baseline,
            parts,
            spec: commonSpec,
            grouping,
            asOf: input.asOf,
          })
        : null
    // The keys, in the order and with the names of `partKeysOf`.
    const keys: {
      key: string
      label: ObservationLabel | null
      sub: string | null
      fields: Partial<ObservationBreakdownRow>
    }[] = []
    if (dimension === 'stage') {
      for (const stage of [...stages].sort((a, b) => a.order - b.order))
        keys.push({
          key: stage.key,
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
    } else if (dimension === 'cause') {
      for (const cause of PROCESS_CAUSE_GROUPS)
        keys.push({ key: cause, label: null, sub: null, fields: {} })
    } else {
      const seen = new Set<string>()
      for (const [rawKey] of result.groups) {
        const meta = result.meta.get(rawKey)
        const key =
          dimension === 'model' && meta?.model !== undefined
            ? observationModelKey(meta.model.runtimeKey, meta.model.model)
            : rawKey
        if (seen.has(key)) continue
        seen.add(key)
        keys.push({
          key,
          label:
            dimension === 'agent'
              ? (meta?.agentName ?? null)
              : dimension === 'model'
                ? meta?.model === undefined || meta.model.model === ''
                  ? null
                  : meta.model.model
                : null,
          sub: dimension === 'model' ? (meta?.model?.runtimeName ?? null) : null,
          fields: dimension === 'model' && meta?.model !== undefined ? { model: meta.model } : {},
        })
      }
      // Values only platform calls have.
      const extra =
        dimension === 'agent'
          ? (input.platform?.byAgent ?? []).map((row) => ({
              key: row.key,
              label: row.label,
              sub: null,
              fields: {},
            }))
          : dimension === 'model'
            ? (input.platform?.byModel ?? []).flatMap((row) =>
                row.model === undefined
                  ? []
                  : [
                      {
                        key: row.key,
                        label: row.model.model === '' ? null : row.model.model,
                        sub: row.model.runtimeName,
                        fields: { model: row.model },
                      },
                    ],
              )
            : (input.platform?.byKind ?? []).map((row) => ({
                key: processSystemWorkOfCall(row.systemKind ?? row.key),
                label: null,
                sub: null,
                fields: {},
              }))
      for (const item of extra)
        if (!seen.has(item.key)) {
          seen.add(item.key)
          keys.push(item)
        }
      if (dimension === 'system') keys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    }
    // The sample engine keys model rows by runtime and model with the unit separator between them.
    const groupKeyOf = (key: string): string => {
      if (dimension !== 'model') return key
      const parsed = parseObservationModelKey(key)
      return parsed === null ? key : `${parsed.runtimeKey}${MODEL_KEY_SEPARATOR}${parsed.model}`
    }
    const rows: ObservationBreakdownRow[] = []
    for (const item of keys) {
      const spec = specOf(item.key)
      const aggregates = result.groups.get(groupKeyOf(item.key))
      let measures = measuresOfAggregates(aggregates ?? EMPTY_AGGREGATES, spec)
      const platform = platformRowsOf(input.platform, [
        ...parts,
        { kind: dimension, key: item.key },
      ])
      measures = addPlatformMeasures(measures, platform, spec.runsAre)
      let fields: Partial<ObservationBreakdownRow> = item.fields
      if (dimension === 'stage') {
        const started = invoked?.byRow.get(item.key)
        if (started !== undefined && started.tasks > 0)
          fields = {
            ...fields,
            invoked: {
              tasks: started.tasks,
              tokens: started.tokens,
              costNano: started.costNano,
              unpriced: started.unpriced,
            },
          }
        if (baseline !== null) {
          const base = baseline.groups.get(item.key)
          const baseMeasures = base === undefined ? null : measuresOfAggregates(base, spec)
          fields = {
            ...fields,
            baseline:
              baseMeasures === null || baseMeasures.units === 0
                ? null
                : {
                    runMsP50: baseMeasures.runMs.p50,
                    tokens:
                      baseMeasures.tokens.input +
                      baseMeasures.tokens.cacheRead +
                      baseMeasures.tokens.cacheWrite +
                      baseMeasures.tokens.output,
                  },
          }
        }
      }
      // A cause or system kind nothing ran for has no row; every stage of the catalogue does.
      if (isEmptyMeasures(measures) && dimension !== 'stage') continue
      rows.push({ key: item.key, label: item.label, sub: item.sub, drill, measures, ...fields })
    }
    return rows
  }

  /** The values each "only" kind can take inside the active filter (design §8.4). */
  async function candidatesOf(input: {
    readonly request: ObservationRequest
    readonly scope: StatisticsScope
    readonly parts: readonly PartRestriction[]
    readonly stages: readonly ProcessStage[]
    readonly platform: PlatformCalls | null
    readonly breakdowns: Partial<Record<ObservationDimension, ObservationBreakdown>>
    readonly asOf: number
    readonly concurrency?: number
  }): Promise<Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>>> {
    const { request } = input
    const offered = observationDimensionsOf(request.position, null, request.viewerScope).filter(
      (dimension): dimension is ObservationOnlyKind =>
        dimension !== 'type' && dimension !== 'capability',
    )
    const out: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>> = {}
    await mapConcurrent(offered, input.concurrency ?? 2, async (kind) => {
      if (kind === 'stage') {
        out.stage = [...input.stages]
          .sort((a, b) => a.order - b.order)
          .map((stage) => ({
            key: stage.key,
            label: stage.label,
            sub: null,
            stage: {
              kind: stage.kind,
              parentKey: stage.parentKey,
              order: stage.order,
              removed: stage.removed,
            },
          }))
      } else if (kind === 'cause') {
        out.cause = PROCESS_CAUSE_GROUPS.map((cause) => ({ key: cause, label: null, sub: null }))
      } else if (kind === 'agent' || kind === 'model' || kind === 'system') {
        const computed = input.breakdowns[kind]
        if (computed !== undefined && input.parts.length === 0) {
          out[kind] = computed.rows.map((row) => ({
            key: row.key,
            label: kind === 'system' ? null : row.label,
            sub: kind === 'model' ? row.sub : null,
            ...(kind === 'model' && row.model !== undefined ? { model: row.model } : {}),
          }))
          return
        }
        // When `parts` is empty and the `cause` breakdown has no `'system'` row, neither
        // `call-slice` nor `execution` contains any `k_cause = 'system'` row in scope — skip the
        // two fact scans and still merge any platform `byKind` candidates below.
        const skipEmptySystem =
          kind === 'system' &&
          input.parts.length === 0 &&
          input.breakdowns.cause !== undefined &&
          !input.breakdowns.cause.rows.some((row) => row.key === 'system')
        const keys = skipEmptySystem
          ? []
          : await queries.candidateKeys({
              scope: input.scope,
              parts: input.parts.filter((part) => part.kind !== kind),
              dimension: kind,
              asOf: input.asOf,
            })
        const list: ObservationOnlyCandidate[] = keys.map((item) => {
          if (kind === 'model' && item.model !== undefined)
            return {
              key: observationModelKey(item.model.runtimeKey, item.model.model),
              label: item.model.model === '' ? null : item.model.model,
              sub: item.model.runtimeName,
              model: item.model,
            }
          return {
            key: item.key,
            label: kind === 'agent' ? (item.agentName ?? null) : null,
            sub: null,
          }
        })
        const seen = new Set(list.map((item) => item.key))
        for (const row of kind === 'agent'
          ? (input.platform?.byAgent ?? [])
          : kind === 'model'
            ? (input.platform?.byModel ?? [])
            : (input.platform?.byKind ?? [])) {
          const key =
            kind === 'system' ? processSystemWorkOfCall(row.systemKind ?? row.key) : row.key
          if (seen.has(key)) continue
          seen.add(key)
          list.push(
            kind === 'model' && row.model !== undefined
              ? {
                  key,
                  label: row.model.model === '' ? null : row.model.model,
                  sub: row.model.runtimeName,
                  model: row.model,
                }
              : { key, label: kind === 'agent' ? row.label : null, sub: null },
          )
        }
        out[kind] = list
      } else {
        const computed = input.breakdowns[kind]
        if (computed !== undefined && input.scope.attribute === null && input.parts.length === 0) {
          out[kind] = computed.rows
            .filter((row) => row.key !== PLATFORM_ROW_KEY)
            .map((row) => ({
              key: row.key,
              label: null,
              sub: null,
              ...(kind === 'owner' && row.key !== NO_KEY ? { userId: row.key } : {}),
            }))
          return
        }
        const keys = await queries.attributeKeys({ ...input.scope, attribute: null }, kind)
        out[kind] = keys.map((key) => ({
          key,
          label: null,
          sub: null,
          ...(kind === 'owner' && key !== NO_KEY ? { userId: key } : {}),
        }))
      }
    })
    return out
  }

  function hintStagesOf(detail: ObservationCapabilityDetail): HintStageOf {
    const stages = new Map<string, { label: ObservationLabel; kind: ProcessStageKind }>()
    if (detail.kind === 'workflow')
      for (const stage of detail.stages)
        stages.set(stage.key, { label: stage.label, kind: stage.kind })
    else if (detail.kind === 'workgroup')
      for (const member of detail.members)
        stages.set(member.key, { label: member.name ?? member.key, kind: member.role })
    else if (detail.kind === 'digital-employee')
      for (const item of detail.workItems)
        stages.set(item.key, { label: item.label, kind: item.kind })
    return (stageKey) => stages.get(stageKey) ?? null
  }

  function trendOf(input: {
    readonly result: Awaited<ReturnType<ProjectionQueries['samples']>>
    readonly spec: MeasureSpec
    readonly from: number
    readonly to: number
    readonly tzOffset: number
    readonly bucket: ObservationBucket
    readonly platform: PlatformLoad['trend']
  }): ObservationTrendPoint[] {
    const platform = new Map<number, PlatformCallTotals[]>()
    for (const entry of input.platform) {
      const start = observationBucketStart(entry.start, input.bucket, input.tzOffset)
      platform.set(start, [...(platform.get(start) ?? []), ...entry.rows])
    }
    return observationBucketsOf(input.from, input.to, input.bucket, input.tzOffset).map(
      ({ start, end }) => {
        const measures = measuresWith(
          input.result.groups.get(String(start)),
          input.spec,
          platform.get(start),
        )
        const values = {} as Record<ObservationTrendMetric, number | null>
        for (const id of OBSERVATION_TREND_METRICS)
          values[id] = observationMetricValue(measures, id)
        return { start, end, values, tokens: measures.tokens }
      },
    )
  }

  async function resolvedAlertsOf(
    request: ObservationRequest,
    scope: StatisticsScope,
    page: number,
  ): Promise<ObservationSummary['resolvedAlerts']> {
    const pageSize = OBSERVATION_LIVE_PAGE_SIZE
    if (!request.readable) return { items: [], total: 0, page, pageSize }
    const found = await queries.resolvedAlerts(scope, {
      offset: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, (page - 1) * pageSize)),
      limit: pageSize,
    })
    const refs = await capabilityRefs(found.items.map((item) => ({ newest: item.unit })))
    const items: ObservationAlert[] = found.items.map((item) => ({
      id: item.id,
      rule: item.rule,
      severity: item.severity,
      detectedAt: item.detectedAt,
      resolvedAt: item.resolvedAt,
      unit: { type: item.unit.type, id: item.unit.unitId, name: item.unit.name },
      capabilityName: refs.get(`${item.unit.type}:${item.unit.capability}`)?.name ?? null,
      ...(item.archived ? { archived: true } : {}),
    }))
    return { items, total: found.total, page, pageSize }
  }

  async function platformSummary(
    request: ObservationRequest,
    query: ObservationSummaryQuery,
    asOf: number,
    bucket: ObservationBucket,
    coverage: ObservationCoverage,
  ): Promise<ObservationSummary> {
    const { viewer, position, only } = request
    const filter: PlatformFilter = {
      ...(position.capability === null ? {} : { systemKind: position.capability }),
      ...platformFilterOf(request.part),
    }
    const window = { from: query.from, to: query.to }
    const nothing: PlatformLoad = { calls: { byKind: [], byAgent: [], byModel: [] }, trend: [] }
    const platform = request.readable
      ? await loader.platformCalls(viewer, window, filter, {
          breakdown: true,
          trend: { bucket, tzOffset: query.tzOffset },
        })
      : nothing
    const totals = platformMeasuresOf(platform.calls.byKind)
    let baseline: ObservationMeasures | null = null
    if (query.compare === 'period' && request.readable) {
      const before = previousWindow(query.from, query.to)
      const previous = await loader.platformCalls(viewer, before, filter, { breakdown: false })
      const measures = platformMeasuresOf(previous.calls.byKind)
      baseline = measures.calls > 0 ? measures : null
    }
    const breakdowns: Partial<Record<ObservationDimension, ObservationBreakdown>> = {}
    for (const dimension of observationDimensionsOf(position, only, request.viewerScope))
      breakdowns[dimension] = withPlatformRows({
        breakdown: emptyBreakdown(dimension),
        dimension,
        platform: platform.calls,
        runsAre: 'calls',
        filtered: only !== null,
      })
    const capability: ObservationCapabilityRef | null =
      position.capability === null
        ? null
        : { type: 'platform', id: position.capability, name: null, deleted: false }
    const candidates: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>> = {}
    for (const row of breakdowns.agent?.rows ?? []) {
      candidates.agent = [
        ...(candidates.agent ?? []),
        { key: row.key, label: row.label, sub: row.sub },
      ]
    }
    for (const row of breakdowns.model?.rows ?? []) {
      candidates.model = [
        ...(candidates.model ?? []),
        {
          key: row.key,
          label: row.label,
          sub: row.sub,
          ...(row.model === undefined ? {} : { model: row.model }),
        },
      ]
    }
    return {
      asOf,
      scope: echoOf(request, capability, null, onlyLabelOf(only, { platform: platform.calls })),
      viewerScope: request.viewerScope,
      identities: [],
      coverage,
      from: query.from,
      to: query.to,
      note: {
        units: 0,
        unitsWithoutUsage: 0,
        unitsWithoutRuntime: 0,
        runsWithoutCause: 0,
        usageLowerBound: totals.incompleteCalls > 0,
        unpriced: totals.unpricedCalls > 0,
      },
      grain: 'part',
      runsAre: 'calls',
      notApplicable: { quality: 'platform', human: 'platform' },
      totals,
      baseline,
      compare: { mode: query.compare, split: null, baselineUnits: 0 },
      trend: {
        bucket,
        points: observationBucketsOf(query.from, query.to, bucket, query.tzOffset).map(
          ({ start, end }) => {
            const rows = platform.trend
              .filter(
                (entry) => observationBucketStart(entry.start, bucket, query.tzOffset) === start,
              )
              .flatMap((entry) => entry.rows)
            const measures = platformMeasuresOf(rows)
            const values = {} as Record<ObservationTrendMetric, number | null>
            for (const id of OBSERVATION_TREND_METRICS)
              values[id] = observationMetricValue(measures, id)
            return { start, end, values, tokens: measures.tokens }
          },
        ),
      },
      breakdowns,
      candidates,
      gates: NO_GATES,
      capability: null,
      invoked: null,
      hints: [],
      resolvedAlerts: {
        items: [],
        total: 0,
        page: query.resolvedPage,
        pageSize: OBSERVATION_LIVE_PAGE_SIZE,
      },
      revisions: [],
    }
  }

  async function unitSummary(
    request: ObservationRequest,
    query: ObservationSummaryQuery,
    asOf: number,
    bucket: ObservationBucket,
    coverage: ObservationCoverage,
    from: number,
    onProgress?: (step: 'units' | 'breakdowns' | 'trend' | 'gates' | 'compare') => Promise<void>,
  ): Promise<ObservationSummary | null> {
    const { viewer, people, position, level, part, only } = request
    // Memoize repeated read-only calls (`capabilityGroups`, `note`, `gateDetails`, `revisions`)
    // within one summary request so summary-level queries and `kind.detail()` share one SQL scan
    // when their inputs match (e.g. capability views calling `note`/`gateDetails`/`revisions` twice).
    const memoize = <Arg, Res>(fn: (arg: Arg) => Promise<Res>): ((arg: Arg) => Promise<Res>) => {
      const cache = new Map<string, Promise<Res>>()
      return (arg: Arg) => {
        const key = stableJson(arg)
        let pending = cache.get(key)
        if (pending === undefined) {
          pending = fn(arg)
          cache.set(key, pending)
        }
        return pending
      }
    }
    const capGroups: typeof queries.capabilityGroups = memoize((scope) =>
      queries.capabilityGroups(scope),
    )
    const reqQueries: ProjectionQueries = {
      ...queries,
      capabilityGroups: capGroups,
      samples: memoize((input) => queries.samples(input)),
      note: memoize((scope) => queries.note(scope)),
      gateDetails: memoize((input) => queries.gateDetails(input)),
      revisions: memoize((scopes) => queries.revisions(scopes)),
    }
    const target = scopeTargetOf(position)
    const types: readonly UnitType[] = !request.readable
      ? []
      : target.type === null
        ? UNIT_TYPES
        : [target.type]
    const unfiltered: StatisticsScope = {
      from,
      to: query.to,
      types,
      capability: position.capability,
      unitId: null,
      attribute: null,
      revision: null,
      viewer,
    }
    const filteredScope: StatisticsScope = { ...unfiltered, attribute: request.attribute }
    const split = query.compare === 'version' ? (query.split ?? 0) : null
    const current: StatisticsScope =
      split === null ? filteredScope : { ...filteredScope, revision: { side: 'current', split } }
    let baseline: StatisticsScope | null =
      split === null ? null : { ...filteredScope, revision: { side: 'baseline', split } }
    let unavailable: 'retention' | 'not-covered' | undefined
    if (query.compare === 'period') {
      const before = previousWindow(query.from, query.to)
      const floor = retentionFloorOf(asOf)
      if (before.from < floor) unavailable = 'retention'
      else if (coverage.coveredFrom === null || before.from < coverage.coveredFrom)
        unavailable = 'not-covered'
      else baseline = { ...filteredScope, from: before.from, to: before.to }
    }

    // The capability (design §2.2 #10): its name live, or frozen on its newest unit.
    const type = target.type
    const groupKey = level === 'capability' ? `${type}:${position.capability}` : null
    let capability: ObservationCapabilityRef | null = null
    let newest: ScopeUnitRef | null = null
    if (type !== null && position.capability !== null) {
      if (request.readable) {
        const units = await queries.newestUnits(unfiltered, 5)
        newest = units[0] ?? null
        // A capability whose units all lie outside the window is still a capability: its summary
        // is empty, not "not found". Archived units count (design §7.3) — their tasks are gone and
        // the projection is their only record, so the projection is asked before the owners' facts.
        const known =
          units.length > 0
            ? units
            : await queries.newestUnits({ ...unfiltered, from: 0, to: Number.MAX_SAFE_INTEGER }, 5)
        const seenNames =
          type === 'digital-employee'
            ? known[0] === undefined
              ? []
              : [(await sources.employees.casesByIds([known[0].unitId]))[0]?.employeeName ?? null]
            : known.map((unit) => (type === 'workflow' ? null : unit.subjectNameFrozen))
        capability = await loader.capabilityRef(viewer, type, position.capability, seenNames)
      } else capability = bareCapabilityOf(position)
      if (capability === null) return null
    }

    // RFC-633 §8.4 — a later page of the resolved alerts is read by itself: the page on screen
    // already holds the summary its first page came with, so nothing else is computed again.
    if (query.resolvedPage > 1) {
      const thinSpec = specOfParts(part === null ? [] : [part], [])
      return {
        asOf,
        scope: echoOf(request, capability, null, null),
        viewerScope: request.viewerScope,
        identities: [],
        coverage,
        from: query.from,
        to: query.to,
        note: {
          units: 0,
          unitsWithoutUsage: 0,
          unitsWithoutRuntime: 0,
          runsWithoutCause: 0,
          usageLowerBound: false,
          unpriced: false,
        },
        grain: observationGrain(position, only),
        runsAre: thinSpec.runsAre,
        notApplicable: {},
        totals: measuresOfAggregates(EMPTY_AGGREGATES, thinSpec),
        baseline: null,
        compare: { mode: query.compare, split, baselineUnits: 0 },
        trend: { bucket, points: [] },
        breakdowns: {},
        candidates: {},
        gates: NO_GATES,
        capability: null,
        invoked: null,
        hints: [],
        resolvedAlerts: await resolvedAlertsOf(request, current, query.resolvedPage),
        revisions: [],
        resolvedAlertsOnly: true,
      }
    }

    const withPlatform = request.readable && platformInScope(request)
    const filter = platformFilterOf(part)
    const platform = withPlatform
      ? await loader.platformCalls(viewer, { from, to: query.to }, filter, {
          breakdown: true,
          trend: { bucket, tzOffset: query.tzOffset },
        })
      : null
    const basePlatform =
      withPlatform && baseline !== null && query.compare === 'period'
        ? await loader.platformCalls(viewer, { from: baseline.from, to: baseline.to }, filter, {
            breakdown: false,
          })
        : null

    const kindOf = type === null ? null : deps.kinds[type]
    const frame: ProjectedSummaryFrame = {
      asOf,
      from: query.from,
      to: query.to,
      tzOffset: query.tzOffset,
      subjectId:
        capability === null
          ? null
          : type === 'agent' && capability.id.startsWith('~')
            ? null
            : capability.id === OBSERVATION_NO_CAPABILITY
              ? null
              : capability.id,
      subjectName: capability?.name ?? null,
      scope: request.viewerScope,
      compare: { mode: query.compare, split },
      identities: [],
    }
    // Live-page hint refreshes share `liveSqlGate` at lowest statement priority so background
    // `hintCache` refreshes yield between individual SQL statements to active views and writes.
    const hintGate =
      onProgress === undefined
        ? (task: () => Promise<CachedHints>) =>
            withQueryPriority(liveSqlGate, Number.MAX_SAFE_INTEGER, task)
        : undefined
    const kindInput: KindInput | null =
      kindOf === null || capability === null || groupKey === null
        ? null
        : {
            queries: reqQueries,
            sources,
            scope: current,
            baseline,
            unfiltered,
            asOf,
            capability,
            newest,
            people,
            frame,
            hintsCached: cachedHintsOf(request, groupKey, frame, current, asOf, hintGate),
          }
    const stages = kindInput === null ? [] : await kindOf!.stages(kindInput)
    const parts: PartRestriction[] =
      part === null
        ? []
        : [
            {
              kind: part.kind,
              key: part.key,
              ...(part.kind === 'stage' ? { stageKeys: [...stagesUnder(stages, part.key)] } : {}),
            },
          ]
    const spec = specOfParts(part === null ? [] : [part], stages)

    const narrowed = narrowsPlatform(part)
    const offered = observationDimensionsOf(position, only, request.viewerScope)
    const wanted = new Set<ObservationDimension>(query.breakdowns ?? offered)
    wanted.add('stage')
    wanted.add('cause')
    const wantedOffered = offered.filter((dimension) => wanted.has(dimension))
    const reusesTypeForTotals = wantedOffered.includes('type')
    const finishBreakdown = (
      dimension: ObservationDimension,
      rows: ObservationBreakdownRow[],
    ): ObservationBreakdown => {
      if (dimension !== 'stage' && dimension !== 'cause') rows.sort(costOrder)
      let breakdown: ObservationBreakdown = {
        dimension,
        rows,
        countsAdditive: dimension !== 'model',
      }
      if (platform !== null && narrowed)
        breakdown = withPlatformRows({
          breakdown,
          dimension,
          platform: platform.calls,
          runsAre: spec.runsAre,
          filtered: only !== null,
        })
      return breakdown
    }
    const computeOneBreakdown = async (
      dimension: ObservationDimension,
      extras: unknown,
      computedCause?: ObservationBreakdown,
      totalsForReuse?: Awaited<ReturnType<ProjectionQueries['samples']>>,
    ) => {
      let rows: ObservationBreakdownRow[]
      if (PART_DIMENSIONS.has(dimension)) {
        // When `parts` is empty and the `cause` breakdown has no `'system'` row, neither
        // `call-slice`, `execution`, nor `run` has any `k_cause = 'system'` row in scope — skip
        // scanning `observation_unit_facts` while still folding any `platform.byKind` rows.
        const emptyUnitSample =
          dimension === 'system' &&
          parts.length === 0 &&
          computedCause !== undefined &&
          !computedCause.rows.some((row) => row.key === 'system')
        rows = await partRows({
          scope: current,
          baseline: groupKey === null ? null : baseline,
          parts,
          dimension: dimension as 'stage' | 'agent' | 'model' | 'cause' | 'system',
          stages,
          filtered: only !== null,
          platform: platform !== null && !narrowed ? platform.calls : null,
          asOf,
          emptyUnitSample,
        })
      } else {
        // When `totals` is already computed and a unit attribute (`origin` / `owner` / `version`)
        // takes at most 1 distinct value in scope (e.g. every task has `origin = 'manual'`), that
        // single group is bit-for-bit identical to `totals` — avoid re-scanning millions of rows.
        if (
          parts.length === 0 &&
          totalsForReuse !== undefined &&
          (dimension === 'origin' || dimension === 'owner' || dimension === 'version')
        ) {
          const attrKeys = await reqQueries.attributeKeys(current, dimension)
          if (attrKeys.length <= 1) {
            const onlyGroup = totalsForReuse.groups.get('')
            const reused: Awaited<ReturnType<ProjectionQueries['samples']>> =
              attrKeys.length === 1 && onlyGroup !== undefined
                ? { groups: new Map([[attrKeys[0]!, onlyGroup]]), meta: new Map() }
                : { groups: new Map(), meta: new Map() }
            rows = await unitRowsFromResult(
              {
                scope: current,
                parts,
                spec,
                dimension,
                filtered: only !== null,
                platform: platform !== null && !narrowed ? platform.calls : null,
                asOf,
                extras: null,
                capGroups,
              },
              reused,
            )
            return finishBreakdown(dimension, rows)
          }
        }
        rows = await unitRows({
          scope: current,
          parts,
          spec,
          dimension: dimension as 'type' | 'capability' | 'origin' | 'owner' | 'version',
          filtered: only !== null,
          platform: platform !== null && !narrowed ? platform.calls : null,
          asOf,
          extras: extras as Awaited<ReturnType<NonNullable<KindStatistics['capabilityExtras']>>>,
          capGroups,
          samples: reqQueries.samples,
        })
      }
      return finishBreakdown(dimension, rows)
    }
    /**
     * Computes the `'type'` unit-partition breakdown and reuses its `SampleResult` directly for
     * `totals` (`grouping: 'none'`) whenever all matching units belong to at most one `o.type`
     * (exact mathematical identity — every quantile, distinct count, and sum matches bit-for-bit).
     */
    const computeTotalsAndType = async (
      extras: Awaited<ReturnType<NonNullable<KindStatistics['capabilityExtras']>>> | null,
    ): Promise<{
      readonly totals: Awaited<ReturnType<ProjectionQueries['samples']>>
      readonly typeBreakdown: ObservationBreakdown
    }> => {
      const typeSamples = await reqQueries.samples({
        scope: current,
        parts,
        spec,
        grouping: { kind: 'unit', dimension: 'type' },
        asOf,
      })
      const rows = await unitRowsFromResult(
        {
          scope: current,
          parts,
          spec,
          dimension: 'type',
          filtered: only !== null,
          platform: platform !== null && !narrowed ? platform.calls : null,
          asOf,
          extras,
          capGroups,
        },
        typeSamples,
      )
      const typeBreakdown = finishBreakdown('type', rows)
      let totals: Awaited<ReturnType<ProjectionQueries['samples']>>
      if (typeSamples.groups.size === 0) {
        totals = { groups: new Map(), meta: new Map() }
      } else if (typeSamples.groups.size === 1) {
        const [, onlyGroup] = [...typeSamples.groups][0]!
        totals = { groups: new Map([['', onlyGroup]]), meta: new Map() }
      } else {
        totals = await reqQueries.samples({
          scope: current,
          parts,
          spec,
          grouping: { kind: 'none' },
          asOf,
        })
      }
      return { totals, typeBreakdown }
    }
    const computeBreakdowns = async (
      precomputedType: ObservationBreakdown | null = null,
      totalsForReuse?: Awaited<ReturnType<ProjectionQueries['samples']>>,
    ) => {
      const extras =
        level === 'type' && type !== null && deps.kinds[type].capabilityExtras !== undefined
          ? await deps.kinds[type].capabilityExtras!(queries, current, asOf)
          : null
      const out: Partial<Record<ObservationDimension, ObservationBreakdown>> = {}
      if (precomputedType !== null) out.type = precomputedType
      const remaining =
        precomputedType === null
          ? wantedOffered
          : wantedOffered.filter((dimension) => dimension !== 'type')
      // Run non-slice breakdowns (`capability`, `cause`, `origin`, `owner`, `stage`, `version`)
      // at concurrency 2, then evaluate `system` (which can skip unit scans when `cause` found no
      // `'system'` rows), and run slice-heavy `agent` / `model` breakdowns sequentially so two
      // 5.2M-row per-unit quantile sorts never contend with each other for PG workers/work_mem.
      const standard = remaining.filter(
        (dimension) => dimension !== 'agent' && dimension !== 'model' && dimension !== 'system',
      )
      const sliceHeavy = remaining.filter(
        (dimension) => dimension === 'agent' || dimension === 'model',
      )
      await mapConcurrent(standard, 2, async (dimension) => {
        out[dimension] = await computeOneBreakdown(dimension, extras, undefined, totalsForReuse)
      })
      if (remaining.includes('system')) {
        out.system = await computeOneBreakdown('system', extras, out.cause, totalsForReuse)
      }
      for (const dimension of sliceHeavy) {
        out[dimension] = await computeOneBreakdown(dimension, extras, undefined, totalsForReuse)
      }
      const ordered: Partial<Record<ObservationDimension, ObservationBreakdown>> = {}
      for (const dimension of wantedOffered) {
        if (out[dimension] !== undefined) ordered[dimension] = out[dimension]
      }
      return ordered
    }
    const computeTrend = () =>
      reqQueries.samples({
        scope: current,
        parts,
        spec,
        grouping: { kind: 'bucket', bucket, tzOffset: query.tzOffset },
        asOf,
        trendOnly: true,
      })
    const computeDetail = () =>
      kindInput === null ? Promise.resolve(null) : kindOf!.detail(kindInput, stages)
    const computeInvoked = () =>
      groupKey === null
        ? Promise.resolve(null)
        : queries.invoked({
            scope: current,
            stageKeys:
              parts[0]?.kind === 'stage'
                ? (parts[0].stageKeys ?? [parts[0].key])
                : parts.length === 0
                  ? null
                  : [],
            excludeScopeUnits: true,
          })
    const computeGates = async (units: number) => {
      const mindmapCategories = spec.gates
        ? await mindmapCategoriesOf(unfiltered, capGroups)
        : undefined
      return await reqQueries.gateDetails({
        scope: current,
        parts,
        asOf,
        people,
        units,
        ...(mindmapCategories === undefined ? {} : { mindmapCategories }),
      })
    }
    const computeRevisions = () =>
      groupKey !== null && (type === 'workflow' || type === 'digital-employee')
        ? reqQueries.revisions(
            split !== null && baseline !== null ? [current, baseline] : [current],
          )
        : Promise.resolve([])

    let totalsResult: Awaited<ReturnType<ProjectionQueries['samples']>>
    let baselineResult: Awaited<ReturnType<ProjectionQueries['samples']>> | null
    let breakdowns: Partial<Record<ObservationDimension, ObservationBreakdown>>
    let gates: Awaited<ReturnType<ProjectionQueries['gateDetails']>>
    let trendResult: Awaited<ReturnType<ProjectionQueries['samples']>>
    let detailOut: Awaited<ReturnType<typeof computeDetail>>
    let candidates: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>>
    let invoked: Awaited<ReturnType<typeof computeInvoked>>
    let resolvedAlerts: Awaited<ReturnType<typeof resolvedAlertsOf>>
    let revisions: Awaited<ReturnType<typeof computeRevisions>>
    let note: Awaited<ReturnType<ProjectionQueries['note']>>
    let baselineNote: Awaited<ReturnType<ProjectionQueries['note']>> | null

    if (onProgress !== undefined) {
      // Statistic job path: preserve exact ordered progress phases for live job UI updates while
      // running one multi-million-row query at a time so wide 365-day breakdowns never contend
      // with each other for PG parallel workers, work_mem, or temp disk.
      await onProgress('units')
      let precomputedType: ObservationBreakdown | null = null
      if (reusesTypeForTotals) {
        const totalsAndType = await computeTotalsAndType(null)
        totalsResult = totalsAndType.totals
        precomputedType = totalsAndType.typeBreakdown
        baselineResult =
          baseline === null
            ? null
            : await reqQueries.samples({
                scope: baseline,
                parts,
                spec,
                grouping: { kind: 'none' },
                asOf,
              })
      } else {
        totalsResult = await reqQueries.samples({
          scope: current,
          parts,
          spec,
          grouping: { kind: 'none' },
          asOf,
        })
        baselineResult =
          baseline === null
            ? null
            : await reqQueries.samples({
                scope: baseline,
                parts,
                spec,
                grouping: { kind: 'none' },
                asOf,
              })
      }
      await onProgress('breakdowns')
      breakdowns = await computeBreakdowns(precomputedType, totalsResult)
      await onProgress('trend')
      const totalsUnits = measuresWith(
        totalsResult.groups.get(''),
        spec,
        platform?.calls.byKind,
      ).units
      ;[gates, trendResult, detailOut] = await Promise.all([
        computeGates(totalsUnits),
        computeTrend(),
        computeDetail(),
      ])
      await onProgress('gates')
      ;[candidates, invoked, resolvedAlerts] = await Promise.all([
        candidatesOf({
          request,
          scope: current,
          parts,
          stages,
          platform: platform?.calls ?? null,
          breakdowns,
          asOf,
          concurrency: 2,
        }),
        computeInvoked(),
        resolvedAlertsOf(request, current, query.resolvedPage),
      ])
      await onProgress('compare')
      ;[revisions, note, baselineNote] = await Promise.all([
        computeRevisions(),
        reqQueries.note(current),
        baseline !== null && parts.length > 0 ? reqQueries.note(baseline) : Promise.resolve(null),
      ])
    } else {
      // Live page path: run tasks one at a time inside the active `withQueryPriority(liveSqlGate)`
      // context so PG executes at most 1 SQL statement (<= 3 parallel workers) at any instant and
      // shorter-window live updates preempt longer-window refreshes between individual statements.
      const extras =
        level === 'type' && type !== null && deps.kinds[type].capabilityExtras !== undefined
          ? await deps.kinds[type].capabilityExtras!(queries, current, asOf)
          : null
      let totalsRes!: Awaited<ReturnType<ProjectionQueries['samples']>>
      let baselineRes: Awaited<ReturnType<ProjectionQueries['samples']>> | null = null
      const breakdownsRes: Partial<Record<ObservationDimension, ObservationBreakdown>> = {}
      let gatesRes!: Awaited<ReturnType<ProjectionQueries['gateDetails']>>
      let trendRes!: Awaited<ReturnType<ProjectionQueries['samples']>>
      let detailRes: Awaited<ReturnType<typeof computeDetail>> = null
      let invokedRes: Awaited<ReturnType<typeof computeInvoked>> = null
      let resolvedAlertsRes!: Awaited<ReturnType<typeof resolvedAlertsOf>>
      let revisionsRes: Awaited<ReturnType<typeof computeRevisions>> = []
      let noteRes!: Awaited<ReturnType<ProjectionQueries['note']>>
      let baselineNoteRes: Awaited<ReturnType<ProjectionQueries['note']>> | null = null

      const remainingBreakdowns = reusesTypeForTotals
        ? wantedOffered.filter((dimension) => dimension !== 'type')
        : wantedOffered
      const runTotals = async () => {
        if (reusesTypeForTotals) {
          const { totals, typeBreakdown } = await computeTotalsAndType(extras)
          totalsRes = totals
          breakdownsRes.type = typeBreakdown
        } else {
          totalsRes = await reqQueries.samples({
            scope: current,
            parts,
            spec,
            grouping: { kind: 'none' },
            asOf,
          })
        }
      }

      const tasks: (() => Promise<void>)[] =
        parts.length === 0
          ? [
              async () => {
                noteRes = await reqQueries.note(current)
                gatesRes = await computeGates(noteRes.units)
              },
              runTotals,
              ...remainingBreakdowns.map((dimension) => async () => {
                breakdownsRes[dimension] = await computeOneBreakdown(
                  dimension,
                  extras,
                  breakdownsRes.cause,
                  totalsRes,
                )
              }),
              async () => {
                trendRes = await computeTrend()
              },
              async () => {
                resolvedAlertsRes = await resolvedAlertsOf(request, current, query.resolvedPage)
              },
            ]
          : [
              async () => {
                await runTotals()
                gatesRes = await computeGates(
                  measuresWith(totalsRes.groups.get(''), spec, platform?.calls.byKind).units,
                )
              },
              ...remainingBreakdowns.map((dimension) => async () => {
                breakdownsRes[dimension] = await computeOneBreakdown(
                  dimension,
                  extras,
                  breakdownsRes.cause,
                )
              }),
              async () => {
                trendRes = await computeTrend()
              },
              async () => {
                noteRes = await reqQueries.note(current)
              },
              async () => {
                resolvedAlertsRes = await resolvedAlertsOf(request, current, query.resolvedPage)
              },
            ]
      if (baseline !== null) {
        tasks.push(async () => {
          baselineRes = await reqQueries.samples({
            scope: baseline,
            parts,
            spec,
            grouping: { kind: 'none' },
            asOf,
          })
          if (parts.length > 0) baselineNoteRes = await reqQueries.note(baseline)
        })
      }
      if (kindInput !== null) {
        tasks.push(async () => {
          detailRes = await computeDetail()
        })
      }
      if (groupKey !== null) {
        tasks.push(async () => {
          invokedRes = await computeInvoked()
        })
      }
      if (groupKey !== null && (type === 'workflow' || type === 'digital-employee')) {
        tasks.push(async () => {
          revisionsRes = await computeRevisions()
        })
      }
      await mapConcurrent(tasks, 1, (run) => run())
      const candidatesRes = await candidatesOf({
        request,
        scope: current,
        parts,
        stages,
        platform: platform?.calls ?? null,
        breakdowns: breakdownsRes,
        asOf,
        concurrency: 1,
      })
      totalsResult = totalsRes
      baselineResult = baselineRes
      breakdowns = breakdownsRes
      gates = gatesRes
      trendResult = trendRes
      detailOut = detailRes
      candidates = candidatesRes
      invoked = invokedRes
      resolvedAlerts = resolvedAlertsRes
      revisions = revisionsRes
      note = noteRes
      baselineNote = baselineNoteRes
    }

    const totals = measuresWith(totalsResult.groups.get(''), spec, platform?.calls.byKind)
    let baselineMeasures: ObservationMeasures | null = null
    if (baselineResult !== null) {
      const measures = measuresWith(baselineResult.groups.get(''), spec, basePlatform?.calls.byKind)
      baselineMeasures = measures.units === 0 && measures.calls === 0 ? null : measures
    }

    let detail: ObservationCapabilityDetail | null = null
    let hints: ObservationHint[]
    if (detailOut !== null) {
      detail = detailOut.detail
      const stageOf = hintStagesOf(detailOut.detail)
      hints = detailOut.hints.map((hint) => observationHintOf(hint, null, stageOf))
    } else {
      hints = await hintsAcross(current, asOf, people, frame, capGroups, hintGate)
    }

    const notApplicable: Partial<Record<ObservationAspect, ObservationNotApplicable>> = spec.gates
      ? {}
      : { human: 'no-gates' }
    const identities = await identitiesOf(sources, request, [
      ...(breakdowns.owner?.rows.map((row) => row.userId) ?? []),
      ...(candidates.owner?.map((row) => row.userId) ?? []),
      ...(gates.people?.map((row) => row.userId) ?? []),
      ...detailPeople(detail),
      only?.kind === 'owner' ? only.key : null,
    ])
    const label =
      only?.kind === 'model'
        ? modelOnlyLabel(only.key, candidates.model, platform?.calls.byModel ?? null)
        : (onlyLabelOf(only, {
            stages,
            platform: platform?.calls ?? null,
            identities,
          }) ?? labelFromCandidates(only, candidates))

    return {
      asOf,
      scope: echoOf(request, capability, null, label),
      viewerScope: request.viewerScope,
      identities,
      coverage,
      from: query.from,
      to: query.to,
      note: {
        units: note.units,
        unitsWithoutUsage: note.unitsWithoutUsage,
        unitsWithoutRuntime: note.unitsWithoutRuntime,
        runsWithoutCause: note.runsWithoutCause,
        usageLowerBound: totals.incompleteCalls > 0,
        unpriced: totals.unpricedCalls > 0,
      },
      grain: observationGrain(position, only),
      runsAre: spec.runsAre,
      notApplicable,
      totals,
      baseline: baselineMeasures,
      compare: {
        mode: query.compare,
        split,
        baselineUnits:
          baseline === null
            ? 0
            : parts.length > 0
              ? (baselineNote?.units ?? 0)
              : (baselineResult?.groups.get('')?.units ?? 0),
        ...(unavailable === undefined ? {} : { unavailable }),
      },
      trend: {
        bucket,
        points: trendOf({
          result: trendResult,
          spec,
          from: query.from,
          to: query.to,
          tzOffset: query.tzOffset,
          bucket,
          platform: platform?.trend ?? [],
        }),
      },
      breakdowns,
      candidates,
      gates,
      capability: detail,
      invoked: invoked?.total ?? null,
      hints,
      resolvedAlerts,
      revisions,
    }
  }

  /** Design §8.3 — each capability with enough units gives its most severe hint, four in all. */
  async function hintsAcross(
    scope: StatisticsScope,
    asOf: number,
    people: boolean,
    frame: ProjectedSummaryFrame,
    capGroups: typeof queries.capabilityGroups,
    hintGate?: (task: () => Promise<CachedHints>) => Promise<CachedHints>,
  ): Promise<ObservationHint[]> {
    const rawGroups = await capGroups(scope)
    const unfilteredGroups =
      scope.attribute === null ? null : await capGroups({ ...scope, attribute: null })
    const unfilteredNewest = new Map(
      (unfilteredGroups ?? []).map((group) => [
        `${group.newest.type}:${group.newest.capability}`,
        group.newest,
      ]),
    )
    const groups = rawGroups
      .filter((group) => group.units >= HINT_THRESHOLDS.minUnits)
      .map((group) => {
        const key = `${group.newest.type}:${group.newest.capability}`
        return { ...group, newest: unfilteredNewest.get(key) ?? group.newest }
      })
    const refs = await capabilityRefs(groups)
    const perCapability = await mapConcurrent(
      groups,
      hintGate === undefined ? 2 : 1,
      async (group) => {
        const key = `${group.newest.type}:${group.newest.capability}`
        const capability = refs.get(key)!
        const kind = deps.kinds[group.newest.type]
        const input: KindInput = {
          queries,
          sources,
          scope: { ...scope, types: [group.newest.type], capability: group.newest.capability },
          baseline: null,
          unfiltered: {
            ...scope,
            attribute: null,
            types: [group.newest.type],
            capability: group.newest.capability,
          },
          asOf,
          capability,
          newest: group.newest,
          people,
          frame: {
            ...frame,
            subjectId: group.newest.subjectId,
            subjectName: capability.name,
            compare: { mode: 'off', split: null },
          },
        }
        const computeHints = async (): Promise<CachedHints> => {
          const catalogue = await kind.stages(input)
          return { hints: await kind.hints(input, catalogue), stages: catalogue }
        }
        const hintWindow = windowCachePartsOf(scope, asOf, HINT_WINDOW_ALIGN_MS)
        const { hints, stages } = await readHints(
          `across|${viewerKeyOf(scope)}|${key}|${hintWindow.key}|${stableJson(scope.attribute)}`,
          `capability:${key}`,
          computeHints,
          hintWindow.bucket,
          hintGate,
        )
        // The stages a hint may name are those its capability's own summary lists (`hintStagesOf`):
        // every catalogue stage of a workflow; none for a single agent; a workgroup's members and a
        // digital employee's work items only — never their platform work or what nothing could place.
        const named =
          group.newest.type === 'agent'
            ? []
            : group.newest.type === 'workgroup' || group.newest.type === 'digital-employee'
              ? stages.filter(
                  (stage) => !stage.key.startsWith('system:') && stage.kind !== 'unattributed',
                )
              : stages
        return {
          capability,
          hints,
          stageOf: (stageKey: string) => {
            const stage = named.find((item) => item.key === stageKey)
            return stage === undefined ? null : { label: stage.label, kind: stage.kind }
          },
        }
      },
    )
    return hintsAcrossCapabilities(perCapability)
  }

  return async function summary(
    actor: ObservationCaller,
    query: ObservationSummaryQuery,
    onProgress?: (step: 'units' | 'breakdowns' | 'trend' | 'gates' | 'compare') => Promise<void>,
  ): Promise<ObservationSummary | ObservationSummaryDeferred | null> {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    assertOnlyOffered(request)
    if (query.compare === 'version') {
      const type = request.position.type
      if (request.level !== 'capability' || (type !== 'workflow' && type !== 'digital-employee'))
        throw observationUnsupported('compare-version')
      if (request.only?.kind === 'version') throw observationUnsupported('only-not-allowed')
    }
    const bucket = observationTrendBucket(query.to - query.from)
    const coverage = await deps.coverage(asOf, scopeKeyOf(request.position))
    if (request.position.type === 'platform') {
      await onProgress?.('units')
      return await platformSummary(request, query, asOf, bucket, coverage)
    }
    // A window the history backfill has not reached is answered without numbers (design §6); one
    // that starts before the retention period is cut at its start.
    const { from } = coveredWindow(query, coverage, asOf)
    const deferred = deps.defer === undefined ? null : await deps.defer(actor, query, request)
    if (deferred !== null) return deferred
    if (onProgress === undefined) {
      const scopeFactor = request.position.capability !== null ? 0.5 : 1
      const viewPriority = Math.max(0, query.to - query.from) * scopeFactor
      return await withQueryPriority(liveSqlGate, viewPriority, () =>
        unitSummary(request, query, asOf, bucket, coverage, from, undefined),
      )
    }
    return await unitSummary(request, query, asOf, bucket, coverage, from, onProgress)
  }
}

/** Accounts a capability's own summary names (its review and question people). */
function detailPeople(detail: ObservationCapabilityDetail | null): string[] {
  if (detail === null || detail.kind === 'agent') return []
  const ids: string[] = []
  if (detail.kind !== 'workgroup')
    for (const row of detail.review?.people ?? []) ids.push(row.userId)
  if (detail.kind !== 'digital-employee')
    for (const row of detail.clarify?.people ?? []) ids.push(row.userId)
  return ids
}

/** A model "only" label resolved from model candidates and platform calls (matching `onlyLabelOf`). */
function modelOnlyLabel(
  key: string,
  modelCandidates: readonly ObservationOnlyCandidate[] | undefined,
  platformModels: readonly PlatformCallTotals[] | null,
): ObservationLabel | null {
  const parsed = parseObservationModelKey(key)
  if (parsed === null || parsed.model === '') return null
  let runtimeName: string | null = null
  for (const candidate of modelCandidates ?? []) {
    if (candidate.model?.runtimeKey === parsed.runtimeKey && candidate.model.runtimeName !== null) {
      runtimeName = candidate.model.runtimeName
      break
    }
    if (candidate.key === key && candidate.sub !== null) {
      runtimeName ??= candidate.sub
    }
  }
  if (runtimeName === null) {
    for (const row of platformModels ?? []) {
      if (row.model?.runtimeKey === parsed.runtimeKey && row.model.runtimeName !== null) {
        runtimeName = row.model.runtimeName
        break
      }
    }
  }
  return runtimeName === null ? parsed.model : `${parsed.model} (${runtimeName})`
}

/** An agent's or a model's label when only the projection knows it (no facts are loaded now). */
function labelFromCandidates(
  only: ObservationRequest['only'],
  candidates: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>>,
): ObservationLabel | null {
  if (only === null) return null
  const found = candidates[only.kind]?.find((candidate) => candidate.key === only.key)
  if (found === undefined) return null
  if (only.kind === 'model' && found.label !== null && found.sub !== null)
    return `${found.label} (${found.sub})`
  return found.label
}

/**
 * A page that is open reads its view at least every 30 seconds (the window slides): a last result
 * older than this is of a page that was closed, and is not given in place of a new one.
 */
export const SUMMARY_MAX_STALE_MS = 2 * 60_000
/** Hints are refreshed at most once a minute while read; older than this they are computed first. */
export const HINTS_MAX_STALE_MS = 5 * 60_000

/**
 * Design §8.10: each view of an account that reads every task is computed once at a time and served
 * from its last result while its scope's version has not moved. Accounts that see only some units
 * read small scopes directly and large ones through a job.
 */
export function createCachedSummary(deps: {
  readonly compute: ObservationQueries['summary']
  readonly versionOf: (scopeKey: string) => Promise<number>
  readonly clock: () => number
  readonly monotonicClock?: () => number
  /** Design §5.5: views taking turns on the page share (SQLite: 1; PG: 1 fast + 1 heavy lane). */
  readonly maxConcurrent?: number
  readonly maxFastConcurrent?: number
  readonly maxHeavyConcurrent?: number
  readonly heavyThresholdMs?: number
  readonly report?: (error: unknown) => void
}): ObservationQueries['summary'] & { readonly clear: () => void } {
  const cache = createResultCache<Awaited<ReturnType<ObservationQueries['summary']>>>({
    clock: deps.clock,
    maxStaleMs: SUMMARY_MAX_STALE_MS,
    ...(deps.monotonicClock === undefined ? {} : { monotonicClock: deps.monotonicClock }),
    report: deps.report,
    ...(deps.maxConcurrent === undefined ? {} : { maxConcurrent: deps.maxConcurrent }),
    ...(deps.maxFastConcurrent === undefined ? {} : { maxFastConcurrent: deps.maxFastConcurrent }),
    ...(deps.maxHeavyConcurrent === undefined
      ? {}
      : { maxHeavyConcurrent: deps.maxHeavyConcurrent }),
    ...(deps.heavyThresholdMs === undefined ? {} : { heavyThresholdMs: deps.heavyThresholdMs }),
  })
  const HEAVY_WINDOW_SPAN_MS = 14 * 24 * 60 * 60 * 1_000
  const fn: ObservationQueries['summary'] = async (actor, query) => {
    const reading = requestOf(actor, query)
    if (!reading.viewer.canReadAll) return await deps.compute(actor, query)
    // A later page of resolved alerts is one cheap read (`resolvedAlertsOnly`): not a view to keep.
    if (query.resolvedPage > 1) return await deps.compute(actor, query)
    const version = await deps.versionOf(scopeKeyOf(reading.position))
    const { from: _from, to: _to, ...view } = query
    const windowParts = windowCachePartsOf(query, deps.clock())
    const key = stableJson({ ...view, window: windowParts.key })
    // Classify wide non-capability spans (> 14d, e.g. all-30d / all-90d) into the heavy lane
    // explicitly so a transient cold-disk spike on a 7d or single-capability view can never demote
    // it behind 30d/90d refreshes (design §5.5 / §8.10).
    const heavy =
      Math.max(0, query.to - query.from) > HEAVY_WINDOW_SPAN_MS &&
      reading.position.capability === null
    return (
      await cache.read(key, version, () => deps.compute(actor, query), windowParts.bucket, {
        heavy,
      })
    ).value
  }
  return Object.assign(fn, { clear: () => cache.clear() })
}

export { OBSERVATION_FIGURE_RULES } from '../../domain/process/figureRules'
export { platformRowsOf, measuresWith }
