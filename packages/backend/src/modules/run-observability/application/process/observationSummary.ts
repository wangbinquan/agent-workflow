// RFC-630 design §5 / §7 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the
// summary of one scope in one window: one load of the scope at full depth, then everything in
// memory from that load: the measures, the trend, every breakdown the scope offers, the details
// of the human gates, the capability's own summary, what its units started, the hints, the
// resolved alerts and the revisions. A comparison with the previous period loads that period
// once more; a comparison by revision splits the one load.
//
// Calls that belong to no task (platform calls) are part of the scope "everything": they enter
// cost, tokens and call counts and their own rows of the breakdowns, never unit counts. The type
// "platform calls" has no units at all: its summary is read from the call ledger alone.

import {
  OBSERVATION_LIVE_PAGE_SIZE,
  observationDimensionsOf,
  observationGrain,
  observationTrendBucket,
  type ObservationAlert,
  type ObservationAspect,
  type ObservationBreakdown,
  type ObservationBucket,
  type ObservationCapabilityDetail,
  type ObservationCapabilityRef,
  type ObservationDimension,
  type ObservationGateDetails,
  type ObservationHint,
  type ObservationLabel,
  type ObservationMeasures,
  type ObservationNotApplicable,
  type ObservationSummary,
  type ObservationSummaryQuery,
  type ObservationUnitType,
  type ProcessDataNote,
  type ProcessHint,
  type ProcessStageKind,
} from '@agent-workflow/shared'
import type { Actor } from '../ports/actor'
import { breakdownOf, type BreakdownContext } from '../../domain/process/breakdown'
import { trendPointsOf } from '../../domain/process/buckets'
import { previousWindow } from '../../domain/process/compare'
import { gatePeopleOf } from '../../domain/process/gatePeople'
import {
  clarifySummaryOf,
  decisionGateOf,
  mindmapSummaryOf,
  reviewSummaryOf,
} from '../../domain/process/gateSummary'
import {
  HINT_THRESHOLDS,
  hintsAcrossCapabilities,
  observationHintOf,
  type HintStageOf,
} from '../../domain/process/hints'
import {
  PLATFORM_MEASURES,
  addPlatformSamples,
  measuresOf,
  samplesOf,
  type MeasureSpec,
  type PlatformCallTotals,
} from '../../domain/process/measures'
import {
  capabilityGroupKey,
  capabilityRefOf,
  type ProcessUnitFacts,
} from '../../domain/process/model'
import { partNumbersOf, specOfParts } from '../../domain/process/parts'
import {
  emptyBreakdown,
  platformMeasuresOf,
  withPlatformRows,
} from '../../domain/process/platformBreakdown'
import type { ProcessUnitNumbers } from '../../domain/process/unitSummary'
import { invokedOf } from '../../domain/process/unitView'
import { employeeCapabilityExtra, employeeSummary } from './kinds/employee'
import { agentHints, workflowSummary, type WorkflowLoad } from './kinds/workflow'
import { workgroupCapabilityExtra, workgroupSummary } from './kinds/workgroup'
import { observationUnsupported } from './observationApi'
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
  withAttribute,
  type ObservationRequest,
} from './observationScope'
import {
  MEMORY_ENGINE_COVERAGE,
  MEMORY_ENGINE_UNIT_LIMIT,
  scopeRowSubjectName,
  type PlatformFilter,
  type PlatformLoad,
  type ScopeLoad,
  type ScopeLoader,
} from './scopeLoader'
import { chunked, type ProcessSources } from './sources'
import { dataNoteOf, revisionsOf, type SummaryFrame } from './summaryBase'
import { alertTasksOf, newestAlertFirst, observationAlertOf } from './unitAlerts'

export interface SummaryDeps {
  readonly sources: ProcessSources
  readonly loader: ScopeLoader
  readonly clock: () => number
}

const NO_GATES: ObservationGateDetails = {
  review: null,
  clarify: null,
  mindmap: null,
  completion: null,
  planConfirm: null,
  people: null,
}

/** The measures of some units, with the platform calls of the scope added. */
function measuresWith(
  units: readonly ProcessUnitNumbers[],
  spec: MeasureSpec,
  platform: readonly PlatformCallTotals[] | undefined,
): ObservationMeasures {
  const samples = samplesOf(units, spec)
  if (platform !== undefined) addPlatformSamples(samples, platform, spec)
  return measuresOf(samples, spec)
}

/** Split units at a revision: at or above it is the current group, below it (or unknown) the baseline. */
export function atRevision(
  items: readonly ProcessUnitNumbers[],
  split: number,
): { current: ProcessUnitNumbers[]; baseline: ProcessUnitNumbers[] } {
  const current: ProcessUnitNumbers[] = []
  const baseline: ProcessUnitNumbers[] = []
  for (const item of items) {
    const revision = item.facts.unit.subjectRevision
    if (revision !== null && revision >= split) current.push(item)
    else baseline.push(item)
  }
  return { current, baseline }
}

/** The details of the human gates of some units (their own rounds), in RFC-616's shapes. */
function gateDetailsOf(
  facts: readonly ProcessUnitFacts[],
  workflow: WorkflowLoad,
  people: boolean,
): ObservationGateDetails {
  const categories = new Map<string, ReadonlySet<string>>()
  for (const capability of workflow.capabilities.values())
    for (const [stageKey, names] of capability.catalog?.mindmapCategories ?? [])
      if (!categories.has(stageKey)) categories.set(stageKey, names)
  return {
    review: reviewSummaryOf(facts, { people }),
    clarify: clarifySummaryOf(facts, { people }),
    mindmap: mindmapSummaryOf(facts, {
      followups: facts.flatMap((unit) => workflow.followups.get(unit.unit.id) ?? []),
      categories,
    }),
    completion: decisionGateOf(facts, 'completion'),
    planConfirm: decisionGateOf(facts, 'plan-confirm'),
    people: people ? gatePeopleOf(facts) : null,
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

function noteOf(
  items: readonly ProcessUnitNumbers[],
  totals: ObservationMeasures,
): ProcessDataNote {
  return {
    ...dataNoteOf(items),
    // Of what the numbers cover: a part of each run, and calls that belong to no task.
    usageLowerBound: totals.incompleteCalls > 0,
    unpriced: totals.unpricedCalls > 0,
  }
}

export function createSummaryQuery(
  deps: SummaryDeps,
): (actor: Actor, query: ObservationSummaryQuery) => Promise<ObservationSummary | null> {
  const { sources, loader } = deps

  /** The capability's own summary (RFC-616's shape) and its hints. */
  function capabilitySummary(input: {
    readonly type: ObservationUnitType
    readonly groupKey: string
    readonly load: ScopeLoad
    readonly current: readonly ProcessUnitNumbers[]
    readonly baseline: readonly ProcessUnitNumbers[] | null
    readonly baselineLoad: ScopeLoad | null
    readonly frame: SummaryFrame
    readonly people: boolean
    readonly now: number
  }): { readonly detail: ObservationCapabilityDetail; readonly hints: readonly ProcessHint[] } {
    const { load, current, baseline, frame, people, now, groupKey } = input
    switch (input.type) {
      case 'workflow': {
        const summary = workflowSummary({
          frame,
          load: load.workflow,
          current,
          baseline,
          // The origin counts are of the window's units before an origin filter.
          originRows: load.items.map((item) => item.facts.unit),
          people,
          now,
          capability: groupKey,
        })
        return { detail: summary, hints: summary.hints }
      }
      case 'agent':
        return {
          detail: { kind: 'agent' },
          hints: agentHints({ load: load.workflow, current, capability: groupKey, now }),
        }
      case 'workgroup': {
        const summary = workgroupSummary({
          frame,
          load: load.workgroup,
          current,
          baseline,
          baselineExtras: input.baselineLoad?.workgroup.extras ?? null,
          people,
          now,
          capability: groupKey,
        })
        return { detail: summary, hints: summary.hints }
      }
      case 'digital-employee': {
        const summary = employeeSummary({
          frame,
          load: load.employee,
          current,
          baseline,
          baselineExtras: input.baselineLoad?.employee.extras ?? null,
          people,
          now,
        })
        return { detail: summary, hints: summary.hints }
      }
    }
  }

  /** The stages a capability's hints may name: its nodes, its members or its work items. */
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

  /**
   * design §5.7 — the hints of a scope of several capabilities: each capability that reaches the
   * minimum sample is summarized from the same loaded facts as on its own, so its hints are the
   * ones it shows when entered; each gives its most severe hint, at most one per rule, four in all.
   */
  function hintsAcross(
    load: ScopeLoad,
    current: readonly ProcessUnitNumbers[],
    frame: SummaryFrame,
    people: boolean,
    now: number,
  ): ObservationHint[] {
    const groups = new Map<string, ProcessUnitNumbers[]>()
    for (const item of current) {
      const key = capabilityGroupKey(item.facts.unit)
      const list = groups.get(key)
      if (list) list.push(item)
      else groups.set(key, [item])
    }
    const perCapability: {
      capability: ObservationCapabilityRef
      hints: readonly ProcessHint[]
      stageOf: HintStageOf
    }[] = []
    for (const [groupKey, items] of groups) {
      if (items.length < HINT_THRESHOLDS.minUnits) continue
      const unit = items[0]!.facts.unit
      const capability = capabilityRefOf(unit)
      const { detail, hints } = capabilitySummary({
        type: unit.type,
        groupKey,
        load,
        current: items,
        baseline: null,
        baselineLoad: null,
        frame: {
          ...frame,
          subjectId: unit.subjectId,
          subjectName: capability.name,
          compare: { mode: 'off', split: null },
        },
        people,
        now,
      })
      perCapability.push({ capability, hints, stageOf: hintStagesOf(detail) })
    }
    return hintsAcrossCapabilities(perCapability)
  }

  /** RFC-633: every resolved alert of the units, newest first, one page of them. */
  async function resolvedAlertsOf(
    request: ObservationRequest,
    items: readonly ProcessUnitNumbers[],
    page: number,
  ): Promise<ObservationSummary['resolvedAlerts']> {
    const pageSize = OBSERVATION_LIVE_PAGE_SIZE
    if (!request.readable || items.length === 0) return { items: [], total: 0, page, pageSize }
    const units = alertTasksOf(items)
    const rows = (await chunked([...units.keys()], (chunk) => sources.alerts.alerts(chunk)))
      .filter((row) => row.resolvedAt !== null)
      .sort(newestAlertFirst)
    const alerts: ObservationAlert[] = rows
      .slice((page - 1) * pageSize, page * pageSize)
      .map((row) => observationAlertOf(row, units.get(row.taskId)!))
    return { items: alerts, total: rows.length, page, pageSize }
  }

  /** The type "platform calls": no units, the call ledger alone. */
  async function platformSummary(
    request: ObservationRequest,
    query: ObservationSummaryQuery,
    asOf: number,
    bucket: ObservationBucket,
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
    return {
      asOf,
      scope: echoOf(request, capability, null, onlyLabelOf(only, { platform: platform.calls })),
      viewerScope: request.viewerScope,
      identities: [],
      coverage: MEMORY_ENGINE_COVERAGE,
      from: query.from,
      to: query.to,
      note: noteOf([], totals),
      grain: 'part',
      runsAre: 'calls',
      notApplicable: { quality: 'platform', human: 'platform' },
      totals,
      baseline,
      compare: { mode: query.compare, split: null, baselineUnits: 0 },
      trend: {
        bucket,
        points: trendPointsOf({
          units: [],
          spec: PLATFORM_MEASURES,
          from: query.from,
          to: query.to,
          tzOffset: query.tzOffset,
          bucket,
          platform: platform.trend,
        }),
      },
      breakdowns,
      candidates: {},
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

  /** Every scope that holds units. Null: a capability that never had a unit the viewer may see. */
  async function unitSummary(
    request: ObservationRequest,
    query: ObservationSummaryQuery,
    asOf: number,
    bucket: ObservationBucket,
  ): Promise<ObservationSummary | null> {
    const { viewer, people, position, level, part, only } = request
    const target = scopeTargetOf(position)
    const window = { from: query.from, to: query.to }
    const options = { people, limit: MEMORY_ENGINE_UNIT_LIMIT }
    const load = request.readable
      ? await loader.load(viewer, target, window, 'full', asOf, options)
      : { ...loader.empty(), partial: false }

    const type = target.type
    const groupKey = level === 'capability' ? `${type}:${position.capability}` : null
    let capability: ObservationCapabilityRef | null = null
    if (type !== null && position.capability !== null) {
      capability = request.readable
        ? await loader.capabilityRef(
            viewer,
            type,
            position.capability,
            load.rows.map(scopeRowSubjectName),
          )
        : bareCapabilityOf(position)
      if (capability === null) return null
    }

    // Run attributes narrow which units count; a revision split divides them; a period
    // comparison reads the same scope in the window before.
    const items = withAttribute(load.items, request.attribute, (item) => item.facts.unit)
    const split = query.compare === 'version' ? (query.split ?? 0) : null
    let current: readonly ProcessUnitNumbers[] = items
    let baseline: readonly ProcessUnitNumbers[] | null = null
    let baselineLoad: ScopeLoad | null = null
    if (split !== null) ({ current, baseline } = atRevision(items, split))
    const before = query.compare === 'period' ? previousWindow(query.from, query.to) : null
    if (before !== null && request.readable) {
      baselineLoad = await loader.load(viewer, target, before, 'full', asOf, options)
      baseline = withAttribute(baselineLoad.items, request.attribute, (item) => item.facts.unit)
    }

    const withPlatform = request.readable && platformInScope(request)
    const filter = platformFilterOf(part)
    const platform = withPlatform
      ? await loader.platformCalls(viewer, window, filter, {
          breakdown: true,
          trend: { bucket, tzOffset: query.tzOffset },
        })
      : null
    const basePlatform =
      withPlatform && before !== null
        ? await loader.platformCalls(viewer, before, filter, { breakdown: false })
        : null

    const stages = groupKey === null ? [] : load.stagesOf(groupKey)
    const parts = part === null ? [] : [part]
    const spec = specOfParts(parts, stages)
    const restricted = partNumbersOf(current, parts, stages, asOf)
    const totals = measuresWith(restricted, spec, platform?.calls.byKind)
    let baselineMeasures: ObservationMeasures | null = null
    if (baseline !== null) {
      const measures = measuresWith(
        partNumbersOf(baseline, parts, stages, asOf),
        spec,
        basePlatform?.calls.byKind,
      )
      baselineMeasures = measures.units === 0 && measures.calls === 0 ? null : measures
    }

    // Breakdowns. Platform calls narrowed to the "only" part are added row by row afterwards.
    const narrowed = narrowsPlatform(part)
    const extraOf: BreakdownContext['extraOf'] =
      level === 'type' && type === 'workgroup'
        ? (_capability, units) => workgroupCapabilityExtra(units, load.workgroup.extras)
        : level === 'type' && type === 'digital-employee'
          ? (_capability, units) => employeeCapabilityExtra(units, { extras: load.employee.extras })
          : undefined
    const context: BreakdownContext = {
      units: current,
      part,
      filtered: only !== null,
      stages,
      now: asOf,
      platform: platform !== null && !narrowed ? platform.calls : null,
      extraOf,
      baseline: groupKey === null ? null : baseline,
    }
    const breakdowns: Partial<Record<ObservationDimension, ObservationBreakdown>> = {}
    for (const dimension of observationDimensionsOf(position, only, request.viewerScope)) {
      const breakdown = breakdownOf(context, dimension)
      breakdowns[dimension] =
        platform !== null && narrowed
          ? withPlatformRows({
              breakdown,
              dimension,
              platform: platform.calls,
              runsAre: spec.runsAre,
              filtered: only !== null,
            })
          : breakdown
    }

    // What the units of the part hold: their gates, what they started.
    const partFacts = (part === null ? current : restricted).map((item) => item.facts)
    const gates = gateDetailsOf(partFacts, load.workflow, people)

    const frame: SummaryFrame = {
      asOf,
      from: query.from,
      to: query.to,
      tzOffset: query.tzOffset,
      subjectId: null,
      subjectName: null,
      scope: request.viewerScope,
      compare: { mode: query.compare, split },
      identities: [],
    }
    let detail: ObservationCapabilityDetail | null = null
    let hints: ObservationHint[]
    if (groupKey !== null && type !== null && capability !== null) {
      const own = capabilitySummary({
        type,
        groupKey,
        load,
        current,
        baseline,
        baselineLoad,
        frame: {
          ...frame,
          // The capability's source id, as RFC-616's summary shape carries it.
          subjectId:
            type === 'agent' && capability.id.startsWith('~')
              ? null
              : capability.id === '-'
                ? null
                : capability.id,
          subjectName: capability.name,
        },
        people,
        now: asOf,
      })
      detail = own.detail
      const stageOf = hintStagesOf(own.detail)
      hints = own.hints.map((hint) => observationHintOf(hint, null, stageOf))
    } else {
      hints = hintsAcross(load, current, frame, people, asOf)
    }

    const ownTasks = new Set(
      current.flatMap((item) => (item.facts.unit.taskId === null ? [] : [item.facts.unit.taskId])),
    )
    const invoked = groupKey === null ? null : invokedOf(partFacts, ownTasks)
    const revisions =
      groupKey !== null && (type === 'workflow' || type === 'digital-employee')
        ? revisionsOf(split !== null ? [...current, ...(baseline ?? [])] : current)
        : []

    // proposal §5.3 (运行里的一部分): a part with no human gates of its own (a model, a cause,
    // system work) still has its quality — rework and retries, their share of the tokens; only
    // the human aspect has nothing to show there.
    const notApplicable: Partial<Record<ObservationAspect, ObservationNotApplicable>> = spec.gates
      ? {}
      : { human: 'no-gates' }

    const identities = await identitiesOf(sources, request, [
      ...(breakdowns.owner?.rows.map((row) => row.userId) ?? []),
      ...(gates.people?.map((row) => row.userId) ?? []),
      ...detailPeople(detail),
      only?.kind === 'owner' ? only.key : null,
    ])
    const label = onlyLabelOf(only, {
      stages,
      facts: current.map((item) => item.facts),
      platform: platform?.calls ?? null,
      identities,
    })

    return {
      asOf,
      scope: echoOf(request, capability, null, label),
      viewerScope: request.viewerScope,
      identities,
      coverage: MEMORY_ENGINE_COVERAGE,
      from: query.from,
      to: query.to,
      note: noteOf(current, totals),
      grain: observationGrain(position, only),
      runsAre: spec.runsAre,
      notApplicable,
      totals,
      baseline: baselineMeasures,
      compare: { mode: query.compare, split, baselineUnits: baseline?.length ?? 0 },
      trend: {
        bucket,
        points: trendPointsOf({
          units: restricted,
          spec,
          from: query.from,
          to: query.to,
          tzOffset: query.tzOffset,
          bucket,
          platform: platform?.trend ?? [],
        }),
      },
      breakdowns,
      // The oracle has no "only" candidates: the projection's are checked on their own.
      candidates: {},
      gates,
      capability: detail,
      invoked,
      hints,
      resolvedAlerts: await resolvedAlertsOf(request, current, query.resolvedPage),
      revisions,
    }
  }

  return async function summary(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    assertOnlyOffered(request)
    if (query.compare === 'version') {
      const type = request.position.type
      if (request.level !== 'capability' || (type !== 'workflow' && type !== 'digital-employee'))
        throw observationUnsupported('compare-version')
      // A split by revision cannot also keep one revision only.
      if (request.only?.kind === 'version') throw observationUnsupported('only-not-allowed')
    }
    const bucket = observationTrendBucket(query.to - query.from)
    return request.position.type === 'platform'
      ? await platformSummary(request, query, asOf, bucket)
      : await unitSummary(request, query, asOf, bucket)
  }
}
