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
} from '@agent-workflow/shared'
import type { Actor } from '@/auth/actor'
import { previousWindow } from '../../domain/process/compare'
import { HINT_THRESHOLDS, hintsAcrossCapabilities, observationHintOf, type HintStageOf } from '../../domain/process/hints'
import { measuresOfAggregates, type MeasureAggregates } from '../../domain/process/measureAggregates'
import { PLATFORM_MEASURES, type MeasureSpec, type PlatformCallTotals, type PlatformCalls } from '../../domain/process/measures'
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
import { observationUnsupported } from '../process/observationApi'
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
import type {
  PartRestriction,
  SampleGrouping,
  ScopeUnitRef,
  StageRowRestriction,
  StatisticsScope,
} from './ports'
import { coveredWindow, retentionFloorOf, scopeKeyOf } from './coverage'
import { windowKeyOf } from './resultCache'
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
    ): Promise<{ readonly value: CachedHints }>
  }
  /** The version of a scope (`scopeKeyOf`), for the hint cache. */
  readonly versionOf?: (scopeKey: string) => Promise<number>
  readonly defer?: (
    actor: Actor,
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
  if (parts.some((part) => part.kind === 'stage' || (part.kind === 'cause' && part.key !== 'system')))
    return []
  if (narrowing.length === 0) return platform.byKind
  if (narrowing.length > 1) return []
  const part = narrowing[0]!
  if (part.kind === 'agent') return platform.byAgent.filter((row) => row.key === part.key)
  if (part.kind === 'model') return platform.byModel.filter((row) => row.key === part.key)
  return platform.byKind.filter((row) => processSystemWorkOfCall(row.systemKind ?? row.key) === part.key)
}

const isEmptyMeasures = (measures: ObservationMeasures) =>
  measures.units === 0 &&
  measures.calls === 0 &&
  measures.costNano === 0 &&
  measures.tokens.input + measures.tokens.cacheRead + measures.tokens.cacheWrite + measures.tokens.output === 0

const costOrder = (a: ObservationBreakdownRow, b: ObservationBreakdownRow) =>
  b.measures.costNano - a.measures.costNano ||
  b.measures.units - a.measures.units ||
  a.key.localeCompare(b.key)

export function createProjectedSummary(deps: ProjectedSummaryDeps) {
  const { sources, loader, queries } = deps

  const viewerKeyOf = (scope: StatisticsScope) =>
    scope.viewer.canReadAll ? 'all' : `user:${scope.viewer.userId}`

  async function readHints(
    key: string,
    scopeKey: string,
    compute: () => Promise<CachedHints>,
  ): Promise<CachedHints> {
    if (deps.hintCache === undefined || deps.versionOf === undefined) return await compute()
    return (await deps.hintCache.read(key, await deps.versionOf(scopeKey), compute)).value
  }

  /** A capability's own hints through the cache (`KindInput.hintsCached`). */
  function cachedHintsOf(
    request: ObservationRequest,
    groupKey: string | null,
    frame: ProjectedSummaryFrame,
    scope: StatisticsScope,
    asOf: number,
  ): KindInput['hintsCached'] {
    if (groupKey === null) return undefined
    const key = `own|${viewerKeyOf(scope)}|${groupKey}|${windowKeyOf(scope, asOf, HINT_WINDOW_ALIGN_MS)}|${stableJson(
      { attribute: request.attribute, compare: frame.compare },
    )}`
    return async (compute) =>
      (
        await readHints(key, `capability:${groupKey}`, async () => ({
          hints: await compute(),
          stages: [],
        }))
      ).hints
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
  }): Promise<ObservationBreakdownRow[]> {
    const { dimension, spec } = input
    const drill = dimension === 'type' || dimension === 'capability' || !input.filtered
    const result = await queries.samples({
      scope: input.scope,
      parts: input.parts,
      spec,
      grouping: { kind: 'unit', dimension },
      asOf: input.asOf,
    })
    const refs =
      dimension === 'capability'
        ? await capabilityRefs(await queries.capabilityGroups(input.scope))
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
            measures: addPlatformMeasures(measuresOfAggregates(EMPTY_AGGREGATES, platformSpec), parts, spec.runsAre),
            capability: { type: 'platform', id: kind, name: null, deleted: false },
          })
        }
      } else {
        rows.push({
          key: PLATFORM_ROW_KEY,
          label: null,
          sub: null,
          drill,
          measures: addPlatformMeasures(measuresOfAggregates(EMPTY_AGGREGATES, platformSpec), platform, spec.runsAre),
        })
      }
    }
    return rows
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
    const result = await queries.samples({ scope: input.scope, parts, spec: commonSpec, grouping, asOf: input.asOf })
    // Only a stage keeps the tasks a unit started (`restrictToPart`): under another part a stage
    // row has none; under a stage part, those of both stages.
    const activeStage = parts.find((part) => part.kind === 'stage')
    const invokedKept = parts.every((part) => part.kind === 'stage')
    const [invoked, baseline] = await Promise.all([
      dimension === 'stage' && invokedKept
        ? queries.invoked({
            scope: input.scope,
            stageKeys: activeStage === undefined ? null : (activeStage.stageKeys ?? [activeStage.key]),
            excludeScopeUnits: false,
            stageRows,
          })
        : Promise.resolve(null),
      dimension === 'stage' && input.baseline !== null
        ? queries.samples({ scope: input.baseline, parts, spec: commonSpec, grouping, asOf: input.asOf })
        : Promise.resolve(null),
    ])
    // The keys, in the order and with the names of `partKeysOf`.
    const keys: { key: string; label: ObservationLabel | null; sub: string | null; fields: Partial<ObservationBreakdownRow> }[] = []
    if (dimension === 'stage') {
      for (const stage of [...stages].sort((a, b) => a.order - b.order))
        keys.push({
          key: stage.key,
          label: stage.label,
          sub: null,
          fields: { stage: { kind: stage.kind, parentKey: stage.parentKey, order: stage.order, removed: stage.removed } },
        })
    } else if (dimension === 'cause') {
      for (const cause of PROCESS_CAUSE_GROUPS) keys.push({ key: cause, label: null, sub: null, fields: {} })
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
          ? (input.platform?.byAgent ?? []).map((row) => ({ key: row.key, label: row.label, sub: null, fields: {} }))
          : dimension === 'model'
            ? (input.platform?.byModel ?? []).flatMap((row) =>
                row.model === undefined
                  ? []
                  : [{
                      key: row.key,
                      label: row.model.model === '' ? null : row.model.model,
                      sub: row.model.runtimeName,
                      fields: { model: row.model },
                    }],
              )
            : (input.platform?.byKind ?? []).map((row) => ({
                key: processSystemWorkOfCall(row.systemKind ?? row.key),
                label: null,
                sub: null,
                fields: {},
              }))
      for (const item of extra) if (!seen.has(item.key)) {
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
      const platform = platformRowsOf(input.platform, [...parts, { kind: dimension, key: item.key }])
      measures = addPlatformMeasures(measures, platform, spec.runsAre)
      let fields: Partial<ObservationBreakdownRow> = item.fields
      if (dimension === 'stage') {
        const started = invoked?.byRow.get(item.key)
        if (started !== undefined && started.tasks > 0)
          fields = {
            ...fields,
            invoked: { tasks: started.tasks, tokens: started.tokens, costNano: started.costNano, unpriced: started.unpriced },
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
                      baseMeasures.tokens.input + baseMeasures.tokens.cacheRead +
                      baseMeasures.tokens.cacheWrite + baseMeasures.tokens.output,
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
    readonly asOf: number
  }): Promise<Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>>> {
    const { request } = input
    const offered = observationDimensionsOf(request.position, null, request.viewerScope).filter(
      (dimension): dimension is ObservationOnlyKind =>
        dimension !== 'type' && dimension !== 'capability',
    )
    const out: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>> = {}
    for (const kind of offered) {
      if (kind === 'stage') {
        out.stage = [...input.stages]
          .sort((a, b) => a.order - b.order)
          .map((stage) => ({
            key: stage.key,
            label: stage.label,
            sub: null,
            stage: { kind: stage.kind, parentKey: stage.parentKey, order: stage.order, removed: stage.removed },
          }))
      } else if (kind === 'cause') {
        out.cause = PROCESS_CAUSE_GROUPS.map((cause) => ({ key: cause, label: null, sub: null }))
      } else if (kind === 'agent' || kind === 'model' || kind === 'system') {
        const keys = await queries.candidateKeys({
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
          return { key: item.key, label: kind === 'agent' ? (item.agentName ?? null) : null, sub: null }
        })
        const seen = new Set(list.map((item) => item.key))
        for (const row of kind === 'agent'
          ? (input.platform?.byAgent ?? [])
          : kind === 'model'
            ? (input.platform?.byModel ?? [])
            : (input.platform?.byKind ?? [])) {
          const key = kind === 'system' ? processSystemWorkOfCall(row.systemKind ?? row.key) : row.key
          if (seen.has(key)) continue
          seen.add(key)
          list.push(
            kind === 'model' && row.model !== undefined
              ? { key, label: row.model.model === '' ? null : row.model.model, sub: row.model.runtimeName, model: row.model }
              : { key, label: kind === 'agent' ? row.label : null, sub: null },
          )
        }
        out[kind] = list
      } else {
        const keys = await queries.attributeKeys({ ...input.scope, attribute: null }, kind)
        out[kind] = keys.map((key) => ({
          key,
          label: null,
          sub: null,
          ...(kind === 'owner' && key !== NO_KEY ? { userId: key } : {}),
        }))
      }
    }
    return out
  }

  function hintStagesOf(detail: ObservationCapabilityDetail): HintStageOf {
    const stages = new Map<string, { label: ObservationLabel; kind: ProcessStageKind }>()
    if (detail.kind === 'workflow')
      for (const stage of detail.stages) stages.set(stage.key, { label: stage.label, kind: stage.kind })
    else if (detail.kind === 'workgroup')
      for (const member of detail.members) stages.set(member.key, { label: member.name ?? member.key, kind: member.role })
    else if (detail.kind === 'digital-employee')
      for (const item of detail.workItems) stages.set(item.key, { label: item.label, kind: item.kind })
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
    return observationBucketsOf(input.from, input.to, input.bucket, input.tzOffset).map(({ start, end }) => {
      const measures = measuresWith(input.result.groups.get(String(start)), input.spec, platform.get(start))
      const values = {} as Record<ObservationTrendMetric, number | null>
      for (const id of OBSERVATION_TREND_METRICS) values[id] = observationMetricValue(measures, id)
      return { start, end, values, tokens: measures.tokens }
    })
  }

  async function resolvedAlertsOf(
    request: ObservationRequest,
    scope: StatisticsScope,
    page: number,
  ): Promise<ObservationSummary['resolvedAlerts']> {
    const pageSize = OBSERVATION_LIVE_PAGE_SIZE
    if (!request.readable) return { items: [], total: 0, page, pageSize }
    const found = await queries.resolvedAlerts(scope, { offset: (page - 1) * pageSize, limit: pageSize })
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
      ? await loader.platformCalls(viewer, window, filter, { breakdown: true, trend: { bucket, tzOffset: query.tzOffset } })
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
      position.capability === null ? null : { type: 'platform', id: position.capability, name: null, deleted: false }
    const candidates: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>> = {}
    for (const row of breakdowns.agent?.rows ?? []) {
      candidates.agent = [...(candidates.agent ?? []), { key: row.key, label: row.label, sub: row.sub }]
    }
    for (const row of breakdowns.model?.rows ?? []) {
      candidates.model = [
        ...(candidates.model ?? []),
        { key: row.key, label: row.label, sub: row.sub, ...(row.model === undefined ? {} : { model: row.model }) },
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
        points: observationBucketsOf(query.from, query.to, bucket, query.tzOffset).map(({ start, end }) => {
          const rows = platform.trend
            .filter((entry) => observationBucketStart(entry.start, bucket, query.tzOffset) === start)
            .flatMap((entry) => entry.rows)
          const measures = platformMeasuresOf(rows)
          const values = {} as Record<ObservationTrendMetric, number | null>
          for (const id of OBSERVATION_TREND_METRICS) values[id] = observationMetricValue(measures, id)
          return { start, end, values, tokens: measures.tokens }
        }),
      },
      breakdowns,
      candidates,
      gates: NO_GATES,
      capability: null,
      invoked: null,
      hints: [],
      resolvedAlerts: { items: [], total: 0, page: query.resolvedPage, pageSize: OBSERVATION_LIVE_PAGE_SIZE },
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
  ): Promise<ObservationSummary | null> {
    const { viewer, people, position, level, part, only } = request
    const target = scopeTargetOf(position)
    const types: readonly UnitType[] = !request.readable ? [] : target.type === null ? UNIT_TYPES : [target.type]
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
      else if (coverage.coveredFrom === null || before.from < coverage.coveredFrom) unavailable = 'not-covered'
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
        const seenNames =
          type === 'digital-employee'
            ? newest === null
              ? []
              : [((await sources.employees.casesByIds([newest.unitId]))[0]?.employeeName ?? null)]
            : units.map((unit) => (type === 'workflow' ? null : unit.subjectNameFrozen))
        capability = await loader.capabilityRef(viewer, type, position.capability, seenNames)
      } else capability = bareCapabilityOf(position)
      if (capability === null) return null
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
        ? await loader.platformCalls(viewer, { from: baseline.from, to: baseline.to }, filter, { breakdown: false })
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
    const kindInput: KindInput | null =
      kindOf === null || capability === null || groupKey === null
        ? null
        : {
            queries,
            sources,
            scope: current,
            baseline,
            unfiltered,
            asOf,
            capability,
            newest,
            people,
            frame,
            hintsCached: cachedHintsOf(request, groupKey, frame, current, asOf),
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

    const [totalsResult, baselineResult] = await Promise.all([
      queries.samples({ scope: current, parts, spec, grouping: { kind: 'none' }, asOf }),
      baseline === null
        ? Promise.resolve(null)
        : queries.samples({ scope: baseline, parts, spec, grouping: { kind: 'none' }, asOf }),
    ])
    const totals = measuresWith(totalsResult.groups.get(''), spec, platform?.calls.byKind)
    let baselineMeasures: ObservationMeasures | null = null
    if (baselineResult !== null) {
      const measures = measuresWith(baselineResult.groups.get(''), spec, basePlatform?.calls.byKind)
      baselineMeasures = measures.units === 0 && measures.calls === 0 ? null : measures
    }

    // Breakdowns: stage and cause always (where offered), the others as asked (design §8.4).
    const narrowed = narrowsPlatform(part)
    const offered = observationDimensionsOf(position, only, request.viewerScope)
    const wanted = new Set<ObservationDimension>(query.breakdowns ?? offered)
    wanted.add('stage')
    wanted.add('cause')
    const extras =
      level === 'type' && type !== null && deps.kinds[type].capabilityExtras !== undefined
        ? await deps.kinds[type].capabilityExtras!(queries, current, asOf)
        : null
    const breakdowns: Partial<Record<ObservationDimension, ObservationBreakdown>> = {}
    await Promise.all(
      offered
        .filter((dimension) => wanted.has(dimension))
        .map(async (dimension) => {
          let rows: ObservationBreakdownRow[]
          if (PART_DIMENSIONS.has(dimension)) {
            rows = await partRows({
              scope: current,
              baseline: groupKey === null ? null : baseline,
              parts,
              dimension: dimension as 'stage' | 'agent' | 'model' | 'cause' | 'system',
              stages,
              filtered: only !== null,
              platform: platform !== null && !narrowed ? platform.calls : null,
              asOf,
            })
          } else {
            rows = await unitRows({
              scope: current,
              parts,
              spec,
              dimension: dimension as 'type' | 'capability' | 'origin' | 'owner' | 'version',
              filtered: only !== null,
              platform: platform !== null && !narrowed ? platform.calls : null,
              asOf,
              extras,
            })
          }
          if (dimension !== 'stage' && dimension !== 'cause') rows.sort(costOrder)
          let breakdown: ObservationBreakdown = { dimension, rows, countsAdditive: dimension !== 'model' }
          if (platform !== null && narrowed)
            breakdown = withPlatformRows({
              breakdown,
              dimension,
              platform: platform.calls,
              runsAre: spec.runsAre,
              filtered: only !== null,
            })
          breakdowns[dimension] = breakdown
        }),
    )

    // What the units of the part hold: their gates, what they started (design §8.3).
    const units = totals.units
    const [gates, invoked, trendResult, detailOut, candidates, resolvedAlerts, revisions] = await Promise.all([
      queries.gateDetails({ scope: current, parts, asOf, people, units }),
      groupKey === null
        ? Promise.resolve(null)
        : queries.invoked({
            scope: current,
            stageKeys: parts[0]?.kind === 'stage' ? (parts[0].stageKeys ?? [parts[0].key]) : parts.length === 0 ? null : [],
            excludeScopeUnits: true,
          }),
      queries.samples({
        scope: current,
        parts,
        spec,
        grouping: { kind: 'bucket', bucket, tzOffset: query.tzOffset },
        asOf,
      }),
      kindInput === null ? Promise.resolve(null) : kindOf!.detail(kindInput, stages),
      candidatesOf({ request, scope: current, parts, stages, platform: platform?.calls ?? null, asOf }),
      resolvedAlertsOf(request, current, query.resolvedPage),
      groupKey !== null && (type === 'workflow' || type === 'digital-employee')
        ? queries.revisions(split !== null && baseline !== null ? [current, baseline] : [current])
        : Promise.resolve([]),
    ])

    let detail: ObservationCapabilityDetail | null = null
    let hints: ObservationHint[]
    if (detailOut !== null) {
      detail = detailOut.detail
      const stageOf = hintStagesOf(detailOut.detail)
      hints = detailOut.hints.map((hint) => observationHintOf(hint, null, stageOf))
    } else {
      hints = await hintsAcross(current, asOf, people, frame)
    }

    const notApplicable: Partial<Record<ObservationAspect, ObservationNotApplicable>> = spec.gates
      ? {}
      : { human: 'no-gates' }
    const note = await queries.note(current)
    const identities = await identitiesOf(sources, request, [
      ...(breakdowns.owner?.rows.map((row) => row.userId) ?? []),
      ...(candidates.owner?.map((row) => row.userId) ?? []),
      ...(gates.people?.map((row) => row.userId) ?? []),
      ...detailPeople(detail),
      only?.kind === 'owner' ? only.key : null,
    ])
    const label = onlyLabelOf(only, {
      stages,
      platform: platform?.calls ?? null,
      identities,
    }) ?? labelFromCandidates(only, candidates)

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
        baselineUnits: baselineResult?.groups.get('')?.units ?? 0,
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
  ): Promise<ObservationHint[]> {
    const groups = (await queries.capabilityGroups(scope)).filter(
      (group) => group.units >= HINT_THRESHOLDS.minUnits,
    )
    const refs = await capabilityRefs(groups)
    const perCapability: { capability: ObservationCapabilityRef; hints: readonly ProcessHint[]; stageOf: HintStageOf }[] = []
    for (const group of groups) {
      const key = `${group.newest.type}:${group.newest.capability}`
      const capability = refs.get(key)!
      const kind = deps.kinds[group.newest.type]
      const input: KindInput = {
        queries,
        sources,
        scope: { ...scope, types: [group.newest.type], capability: group.newest.capability },
        baseline: null,
        unfiltered: { ...scope, attribute: null, types: [group.newest.type], capability: group.newest.capability },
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
      const { hints, stages } = await readHints(
        `across|${viewerKeyOf(scope)}|${key}|${windowKeyOf(scope, asOf, HINT_WINDOW_ALIGN_MS)}|${stableJson(scope.attribute)}`,
        `capability:${key}`,
        computeHints,
      )
      // The stages a hint may name are those its capability's own summary lists
      // (`hintStagesOf`): every catalogue stage of a workflow; a workgroup's members and a digital
      // employee's work items only — never their platform work or what nothing could place.
      const named =
        group.newest.type === 'workgroup' || group.newest.type === 'digital-employee'
          ? stages.filter((stage) => !stage.key.startsWith('system:') && stage.kind !== 'unattributed')
          : stages
      perCapability.push({
        capability,
        hints,
        stageOf: (stageKey) => {
          const stage = named.find((item) => item.key === stageKey)
          return stage === undefined ? null : { label: stage.label, kind: stage.kind }
        },
      })
    }
    return hintsAcrossCapabilities(perCapability)
  }

  return async function summary(
    actor: Actor,
    query: ObservationSummaryQuery,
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
    if (request.position.type === 'platform') return await platformSummary(request, query, asOf, bucket, coverage)
    // A window the history backfill has not reached is answered without numbers (design §6); one
    // that starts before the retention period is cut at its start.
    const { from } = coveredWindow(query, coverage, asOf)
    const deferred = deps.defer === undefined ? null : await deps.defer(actor, query, request)
    if (deferred !== null) return deferred
    return await unitSummary(request, query, asOf, bucket, coverage, from)
  }
}

/** Accounts a capability's own summary names (its review and question people). */
function detailPeople(detail: ObservationCapabilityDetail | null): string[] {
  if (detail === null || detail.kind === 'agent') return []
  const ids: string[] = []
  if (detail.kind !== 'workgroup') for (const row of detail.review?.people ?? []) ids.push(row.userId)
  if (detail.kind !== 'digital-employee') for (const row of detail.clarify?.people ?? []) ids.push(row.userId)
  return ids
}

/** An agent's or a model's label when only the projection knows it (no facts are loaded now). */
function labelFromCandidates(
  only: ObservationRequest['only'],
  candidates: Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>>,
): ObservationLabel | null {
  if (only === null) return null
  const found = candidates[only.kind]?.find((candidate) => candidate.key === only.key)
  if (found === undefined) return null
  if (only.kind === 'model' && found.label !== null && found.sub !== null) return `${found.label} (${found.sub})`
  return found.label
}

export { platformRowsOf, measuresWith }
