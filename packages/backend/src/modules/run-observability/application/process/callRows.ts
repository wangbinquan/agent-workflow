// RFC-630 design §7 detail 3 (design/RFC-630-observability-scope-aspect-navigation/design.md;
// proposal §5.4 调用表, §5.7) — the call tables: the calls of a scope (a part of each run, or
// calls that belong to no task) and the calls of one unit.
//
// Every table is one `callsOf` read (two in the scope "everything": the units' calls and the
// calls that belong to no task, merged newest first): filter first, then keep the newest
// matching calls up to the cap. The conditions of a part of each run are read off the unit facts
// restricted to that part (`restrictToPart`), so where a call is placed is decided once, by the
// facts, and the table lists the calls the summary counts for the same scope (below the cap):
//   - an agent, a model: the store's own filters;
//   - a stage, a cause other than system work: the node runs of the call slices kept, the calls
//     without a node run that the slices kept were recorded as (system work beside a task's
//     graph, any such call of a case's internal host task: `ProcessCallPlace.withoutRun`), and
//     the follow-up calls placed on a question stage by time;
//   - system work: every call recorded as system work (those without a node run too), and the
//     calls of the system executions kept;
//   - a system kind: calls recorded with the kind, those of its executions, and the calls
//     without a node run that count as it although recorded otherwise (no kind is "other").
// Commit and push and conflict resolution record their calls as system work of their kind on the
// session's node run (`TE/application/taskAgentRun.ts`, `observationSystemKind`), so the kind
// alone finds them. Their executions are added all the same: the facts count any call made for a
// system execution as that execution's work, whatever it was recorded as (`kinds/taskUnits.ts`).
//
// The stage, the cause and which execution of its stage a call belongs to come from the facts
// of the call's unit; only the units on the page are read at full depth for that.

import {
  OBSERVATION_CALL_PAGE_SIZE,
  PROCESS_CAUSE_GROUP_OF,
  PROCESS_UNATTRIBUTED_STAGE,
  observationBuiltinRuntimeId,
  parseObservationModelKey,
  type ObservationCallPage,
  type ObservationCallRow,
  type ObservationCallsQuery,
  type ObservationCapabilityRef,
  type ObservationLabel,
  type ObservationUnitCallsQuery,
  type ObservationUnitParams,
  type ObservationUnitRef,
  type ProcessCause,
  type ProcessCauseGroup,
} from '@agent-workflow/shared'
import type { Actor } from '../ports/actor'
import type { ProcessViewer } from '@/platform/contracts/processFacts'
import {
  capabilityGroupKey,
  capabilityRefOf,
  type ProcessStage,
  type ProcessUnitFacts,
} from '../../domain/process/model'
import { restrictToPart, type ProcessPart } from '../../domain/process/parts'
import type {
  CallList,
  CallListFilter,
  CallModelKey,
  CallModelRow,
  CallRow,
} from '../ports/callStore'
import type { ObservationRedirect } from './observationApi'
import {
  assertOnlyOffered,
  bareCapabilityOf,
  echoOf,
  identitiesOf,
  onlyLabelOf,
  platformInScope,
  requestOf,
  scopeTargetOf,
  withAttribute,
  type ObservationRequest,
} from './observationScope'
import {
  MEMORY_ENGINE_COVERAGE,
  MEMORY_ENGINE_UNIT_LIMIT,
  scopeRowId,
  scopeRowSubjectName,
  type ScopeLoad,
  type ScopeLoader,
} from './scopeLoader'

/** RFC-633: the in-memory engine reads every call it is asked for (it is the oracle and one unit's view). */
const MEMORY_ENGINE_CALL_LIMIT = 1_000_000
import { chunked, type ProcessSources } from './sources'

export interface CallTablesDeps {
  readonly sources: ProcessSources
  readonly loader: ScopeLoader
  readonly clock: () => number
}

export interface CallTables {
  calls(actor: Actor, query: ObservationCallsQuery): Promise<ObservationCallPage | null>
  unitCalls(
    actor: Actor,
    params: ObservationUnitParams,
    query: ObservationUnitCallsQuery,
  ): Promise<ObservationCallPage | ObservationRedirect | null>
}

/** The conditions of a call list besides its scope. */
type CallConditions = Pick<CallListFilter, 'agentKey' | 'model' | 'any'>

/** The stage system work beside a task's graph is placed on (`taskUnits.ts`). */
const SYSTEM_OTHER_STAGE = 'system:other'

/** One group of calls without a node run, as one string. */
const withoutRunKey = (group: {
  readonly taskId: string
  readonly purpose: string
  readonly systemKind: string | null
}) => JSON.stringify([group.taskId, group.purpose, group.systemKind])

/**
 * The calls of the units that are in a part of each run. Node runs and the calls without one come
 * from the part's call slices, the system executions from the part's executions.
 */
export function callConditionsOf(
  facts: readonly ProcessUnitFacts[],
  part: ProcessPart | null,
  stages: readonly ProcessStage[],
): CallConditions {
  if (part === null) return {}
  switch (part.kind) {
    case 'agent':
      return { agentKey: part.key }
    case 'model': {
      const model = parseObservationModelKey(part.key)
      // An "any" without a condition matches nothing.
      return model === null ? { any: {} } : { model }
    }
    default: {
      const restricted = facts.map((unit) => restrictToPart(unit, part, stages))
      const slices = restricted.flatMap((unit) => unit.usage)
      const sliceRuns = [
        ...new Set(slices.flatMap((slice) => (slice.nodeRunId === null ? [] : [slice.nodeRunId]))),
      ]
      // The calls the kept slices hold that no node run leads to, once per group.
      const withoutRun = [
        ...new Map(
          slices.flatMap((slice) =>
            slice.withoutRun === undefined
              ? []
              : [[withoutRunKey(slice.withoutRun), slice.withoutRun] as const],
          ),
        ).values(),
      ]
      // A task's system executions are node runs; a case's executions are its rounds.
      const sessions = restricted.flatMap((unit) =>
        unit.unit.taskId === null ? [] : unit.runs.map((run) => run.id),
      )
      if (part.kind === 'stage')
        return {
          any: {
            nodeRunIds: sliceRuns,
            callIds: restricted.flatMap((unit) => unit.attributedCalls.map((call) => call.callId)),
            withoutRun,
          },
        }
      if (part.kind === 'cause')
        // Every call without a node run that is system work was recorded as system work.
        return part.key === 'system'
          ? { any: { system: true, nodeRunIds: sessions } }
          : { any: { nodeRunIds: sliceRuns, withoutRun } }
      // Those recorded with the kind are found by it already.
      return {
        any: {
          systemKind: part.key,
          nodeRunIds: sessions,
          withoutRun: withoutRun.filter((group) => group.systemKind !== part.key),
        },
      }
    }
  }
}

/** The conditions a part puts on calls that belong to no task (they are all system work). */
function platformConditionsOf(part: ProcessPart | null): CallConditions {
  if (part === null) return {}
  switch (part.kind) {
    case 'agent':
      return { agentKey: part.key }
    case 'model': {
      const model: CallModelKey | null = parseObservationModelKey(part.key)
      return model === null ? { any: {} } : { model }
    }
    case 'system':
      return { any: { systemKind: part.key } }
    default:
      return {}
  }
}

/** Task-less calls of a window the viewer may see: every owner's, or its own. */
function tasklessListScope(
  viewer: ProcessViewer,
  window: { readonly from: number; readonly to: number },
): CallListFilter['scope'] {
  return viewer.canReadAll
    ? { kind: 'detached', ...window }
    : { kind: 'owner', userId: viewer.userId, ...window }
}

const newestFirst = (a: CallRow, b: CallRow) =>
  b.startedAt - a.startedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)

/** Lists read from offset 0, merged newest first: the newest `cap` of them, paged. */
function mergedPage(
  lists: readonly CallList[],
  offset: number,
  limit: number,
  cap: number,
): CallList {
  const matched = lists.reduce((sum, list) => sum + list.total, 0)
  const total = Math.min(cap, matched)
  const calls = lists
    .flatMap((list) => list.calls)
    .sort(newestFirst)
    .slice(0, total)
    .slice(offset, offset + limit)
  const ids = new Set(calls.map((call) => call.id))
  return {
    calls,
    models: lists.flatMap((list) => list.models).filter((row) => ids.has(row.callId)),
    total,
    truncated: lists.some((list) => list.truncated) || matched > cap,
  }
}

/** Where a call sits in its unit, as the table shows it. */
interface CallPlace {
  readonly unit: ObservationUnitRef | null
  readonly capabilityName: string | null
  readonly stageKey: string | null
  readonly stageLabel: ObservationLabel | null
  readonly cause: ProcessCauseGroup | null
  readonly nodeId: string | null
  readonly attempt: number | null
}

const PLATFORM_PLACE: CallPlace = {
  unit: null,
  capabilityName: null,
  stageKey: null,
  stageLabel: null,
  // A call that belongs to no task is system work.
  cause: 'system',
  nodeId: null,
  attempt: null,
}

function callRowOf(
  call: CallRow,
  models: readonly CallModelRow[],
  place: CallPlace,
): ObservationCallRow {
  return {
    id: call.id,
    purpose: call.purpose,
    taskId: call.taskId,
    systemKind: call.systemKind,
    systemLabel: call.systemLabel,
    nodeRunId: call.nodeRunId,
    nodeId: place.nodeId,
    attempt: place.attempt,
    agentId: call.agentId,
    agentName: call.agentName,
    runtimeId: call.runtimeId ?? observationBuiltinRuntimeId(call.protocol),
    runtimeName: call.runtimeName,
    protocol: call.protocol,
    status: call.status,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    usageState: call.usageState,
    costState: call.costState,
    input: call.input,
    cacheRead: call.cacheRead,
    cacheWrite: call.cacheWrite,
    output: call.output,
    reasoning: call.reasoning,
    costNano: call.costNano,
    models: models.map((row) => ({
      model: row.model,
      input: row.input,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      output: row.output,
      reasoning: row.reasoning,
      costNano: row.costNano,
    })),
    unit: place.unit,
    capabilityName: place.capabilityName,
    stageKey: place.stageKey,
    stageLabel: place.stageLabel,
    cause: place.cause,
  }
}

/** Places of the calls of some units, from their facts at full depth. */
function placesOf(load: ScopeLoad) {
  const unitOfTask = new Map<string, ProcessUnitFacts>()
  const byRun = new Map<string, { stageKey: string; cause: ProcessCause }>()
  const bySlice = new Map<string, { stageKey: string; cause: ProcessCause }>()
  // Calls without a node run that are placed together, by what they were recorded with.
  const byGroup = new Map<string, { stageKey: string; cause: ProcessCause }>()
  const attributed = new Map<string, string>()
  for (const { facts } of load.items) {
    for (const taskId of [facts.unit.taskId, ...facts.usageTaskIds])
      if (taskId !== null) unitOfTask.set(taskId, facts)
    // A task's executions are node runs; a case's are its rounds, which no call names.
    if (facts.unit.taskId !== null)
      for (const run of facts.runs) byRun.set(run.id, { stageKey: run.stageKey, cause: run.cause })
    for (const slice of facts.usage) {
      if (slice.withoutRun !== undefined) {
        const key = withoutRunKey(slice.withoutRun)
        if (!byGroup.has(key)) byGroup.set(key, { stageKey: slice.stageKey, cause: slice.cause })
      }
      if (slice.nodeRunId === null) continue
      const key = `${slice.nodeRunId}|${slice.cause === 'system' ? 'system' : 'task'}`
      if (!bySlice.has(key)) bySlice.set(key, { stageKey: slice.stageKey, cause: slice.cause })
    }
    for (const call of facts.attributedCalls) attributed.set(call.callId, call.stageKey)
  }
  const labels = new Map<string, ReadonlyMap<string, ObservationLabel>>()
  const labelOf = (facts: ProcessUnitFacts, stageKey: string): ObservationLabel => {
    const groupKey = capabilityGroupKey(facts.unit)
    let catalogue = labels.get(groupKey)
    if (catalogue === undefined) {
      catalogue = new Map(load.stagesOf(groupKey).map((stage) => [stage.key, stage.label]))
      labels.set(groupKey, catalogue)
    }
    return catalogue.get(stageKey) ?? stageKey
  }
  return (
    call: CallRow,
    attempts: ReadonlyMap<string, { readonly nodeId: string; readonly attempt: number | null }>,
  ): CallPlace => {
    const facts = call.taskId === null ? undefined : unitOfTask.get(call.taskId)
    if (facts === undefined) return { ...PLATFORM_PLACE, cause: null }
    const run = call.nodeRunId === null ? undefined : byRun.get(call.nodeRunId)
    const group =
      call.nodeRunId === null && call.taskId !== null
        ? byGroup.get(
            withoutRunKey({
              taskId: call.taskId,
              purpose: call.purpose,
              systemKind: call.systemKind,
            }),
          )
        : undefined
    const isTask = facts.unit.taskId !== null
    let stageKey: string | null
    let cause: ProcessCauseGroup | null
    if (call.purpose === 'system') {
      cause = 'system'
      stageKey =
        attributed.get(call.id) ??
        run?.stageKey ??
        (call.nodeRunId === null ? undefined : bySlice.get(`${call.nodeRunId}|system`)?.stageKey) ??
        group?.stageKey ??
        // Placed by none of the facts: system work beside the graph of a task, nowhere in a case.
        (isTask ? SYSTEM_OTHER_STAGE : null)
    } else {
      const placed =
        run ??
        (call.nodeRunId === null ? undefined : bySlice.get(`${call.nodeRunId}|task`)) ??
        group
      stageKey = placed?.stageKey ?? (isTask ? PROCESS_UNATTRIBUTED_STAGE : null)
      cause =
        placed === undefined ? (isTask ? 'first' : null) : PROCESS_CAUSE_GROUP_OF[placed.cause]
    }
    const attempt = call.nodeRunId === null ? undefined : attempts.get(call.nodeRunId)
    const unit = facts.unit
    return {
      unit: { type: unit.type, id: unit.id, name: unit.name },
      capabilityName: unit.subjectName,
      stageKey,
      stageLabel: stageKey === null ? null : labelOf(facts, stageKey),
      cause,
      nodeId: attempt?.nodeId ?? null,
      attempt: attempt?.attempt ?? null,
    }
  }
}

export function createCallTables(deps: CallTablesDeps): CallTables {
  const { sources, loader } = deps

  /**
   * Which execution of its node each node run is, as the node-run records say (proposal §5.4):
   * the recorded retry index plus one. A run with no recorded index has no number.
   */
  async function attemptsOf(
    taskIds: readonly string[],
  ): Promise<Map<string, { nodeId: string; attempt: number | null }>> {
    const rows = await chunked(taskIds, (chunk) => sources.tasks.attempts(chunk))
    return new Map(
      rows.map((row) => [
        row.nodeRunId,
        { nodeId: row.nodeId, attempt: row.retryIndex === null ? null : row.retryIndex + 1 },
      ]),
    )
  }

  /**
   * The table's rows: each call placed in its unit. `load` holds the units; unless it was read at
   * full depth (`full`), the units on the page are read again at full depth.
   */
  async function rowsOf(
    request: ObservationRequest,
    list: CallList,
    load: ScopeLoad | null,
    asOf: number,
    full: boolean,
  ): Promise<ObservationCallRow[]> {
    const models = new Map<string, CallModelRow[]>()
    for (const row of list.models) {
      const entry = models.get(row.callId)
      if (entry) entry.push(row)
      else models.set(row.callId, [row])
    }
    const taskIds = [
      ...new Set(list.calls.flatMap((call) => (call.taskId === null ? [] : [call.taskId]))),
    ]
    if (load === null || taskIds.length === 0)
      return list.calls.map((call) => callRowOf(call, models.get(call.id) ?? [], PLATFORM_PLACE))
    const onPage = new Set(taskIds)
    const unitIds = new Set(
      load.items
        .filter((item) => item.facts.usageTaskIds.some((taskId) => onPage.has(taskId)))
        .map((item) => item.facts.unit.id),
    )
    const placed = full
      ? load
      : await loader.assemble(
          load.rows.filter((row) => unitIds.has(scopeRowId(row))),
          'full',
          asOf,
          { people: request.people },
        )
    const placeOf = placesOf(placed)
    const attempts = await attemptsOf(taskIds)
    return list.calls.map((call) =>
      callRowOf(
        call,
        models.get(call.id) ?? [],
        call.taskId === null ? PLATFORM_PLACE : placeOf(call, attempts),
      ),
    )
  }

  async function pageOf(
    request: ObservationRequest,
    input: {
      readonly asOf: number
      readonly page: number
      readonly capability: ObservationCapabilityRef | null
      readonly unit: (ObservationUnitRef & { readonly taskId: string | null }) | null
      readonly list: CallList
      readonly rows: readonly ObservationCallRow[]
      readonly facts: readonly ProcessUnitFacts[]
      readonly stages: readonly ProcessStage[]
      /** RFC-633: the statistics' coverage (a unit's own calls are read live: complete). */
      readonly coverage?: ObservationCallPage['coverage']
    },
  ): Promise<ObservationCallPage> {
    const identities = await identitiesOf(sources, request, [
      request.only?.kind === 'owner' ? request.only.key : null,
    ])
    return {
      asOf: input.asOf,
      scope: echoOf(
        request,
        input.capability,
        input.unit,
        onlyLabelOf(request.only, {
          stages: input.stages,
          facts: input.facts,
          calls: input.list.calls,
          identities,
        }),
      ),
      viewerScope: request.viewerScope,
      identities,
      coverage: input.coverage ?? MEMORY_ENGINE_COVERAGE,
      items: input.rows,
      total: input.list.total,
      page: input.page,
      pageSize: OBSERVATION_CALL_PAGE_SIZE,
    }
  }

  const NO_CALLS: CallList = { calls: [], models: [], total: 0, truncated: false }

  return {
    async calls(actor, query) {
      const asOf = deps.clock()
      const request = requestOf(actor, query)
      assertOnlyOffered(request)
      const { viewer, position, part } = request
      const pageSize = OBSERVATION_CALL_PAGE_SIZE
      const offset = (query.page - 1) * pageSize
      const cap = MEMORY_ENGINE_CALL_LIMIT
      const window = { from: query.from, to: query.to }
      const empty = (capability: ObservationCapabilityRef | null) =>
        pageOf(request, {
          asOf,
          page: query.page,
          capability,
          unit: null,
          list: NO_CALLS,
          rows: [],
          facts: [],
          stages: [],
        })

      if (position.type === 'platform') {
        const capability: ObservationCapabilityRef | null =
          position.capability === null
            ? null
            : { type: 'platform', id: position.capability, name: null, deleted: false }
        if (!request.readable) return empty(capability)
        // Under platform calls a capability is the kind the calls were recorded with; the only
        // filters offered there are an agent and a model.
        const list = await sources.calls.callsOf(
          {
            scope: tasklessListScope(viewer, window),
            ...platformConditionsOf(part),
            ...(position.capability === null ? {} : { any: { systemKind: position.capability } }),
            order: 'desc',
          },
          { offset, limit: pageSize, cap },
        )
        return pageOf(request, {
          asOf,
          page: query.page,
          capability,
          unit: null,
          list,
          rows: await rowsOf(request, list, null, asOf, false),
          facts: [],
          stages: [],
        })
      }
      if (!request.readable) return empty(bareCapabilityOf(position))

      // The conditions of a stage, a cause or a system kind are node runs: those need full depth.
      const needsRuns = part !== null && part.kind !== 'agent' && part.kind !== 'model'
      const target = scopeTargetOf(position)
      const load = await loader.load(viewer, target, window, needsRuns ? 'full' : 'list', asOf, {
        people: request.people,
        limit: MEMORY_ENGINE_UNIT_LIMIT,
      })
      let capability: ObservationCapabilityRef | null = null
      if (target.type !== null && position.capability !== null) {
        capability = await loader.capabilityRef(
          viewer,
          target.type,
          position.capability,
          load.rows.map(scopeRowSubjectName),
        )
        if (capability === null) return null
      }
      const items = withAttribute(load.items, request.attribute, (item) => item.facts.unit)
      const facts = items.map((item) => item.facts)
      const groupKey = capability === null ? null : `${capability.type}:${capability.id}`
      const stages = groupKey === null ? [] : load.stagesOf(groupKey)
      const taskIds = [...new Set(facts.flatMap((unit) => unit.usageTaskIds))]
      const conditions = callConditionsOf(facts, part, stages)
      const withPlatform = platformInScope(request)
      const end = offset + pageSize
      const taskList = await sources.calls.callsOf(
        { scope: { kind: 'tasks', taskIds }, ...conditions, order: 'desc' },
        withPlatform ? { offset: 0, limit: end, cap } : { offset, limit: pageSize, cap },
      )
      const list = withPlatform
        ? mergedPage(
            [
              taskList,
              await sources.calls.callsOf(
                {
                  scope: tasklessListScope(viewer, window),
                  ...platformConditionsOf(part),
                  order: 'desc',
                },
                { offset: 0, limit: end, cap },
              ),
            ],
            offset,
            pageSize,
            cap,
          )
        : taskList
      return pageOf(request, {
        asOf,
        page: query.page,
        capability,
        unit: null,
        list,
        rows: await rowsOf(request, list, load, asOf, needsRuns),
        facts,
        stages,
      })
    },

    async unitCalls(actor, params, query) {
      const asOf = deps.clock()
      const request = requestOf(actor, { type: params.type, ...query }, params.unitId)
      assertOnlyOffered(request)
      if (!request.readable) return null
      const found = await loader.unitRow(request.viewer, params.type, params.unitId)
      if (found === null) return null
      if ('redirect' in found) return { redirect: found.redirect }
      const load = await loader.assemble([found.row], 'full', asOf, { people: request.people })
      const item = load.items[0]
      if (item === undefined) return null
      const unit = item.facts.unit
      const stages = load.stagesOf(capabilityGroupKey(unit))
      const pageSize = OBSERVATION_CALL_PAGE_SIZE
      // A unit's own calls in the order they ran; a case's are those of its internal host tasks.
      const list = await sources.calls.callsOf(
        {
          scope: { kind: 'tasks', taskIds: item.facts.usageTaskIds },
          ...callConditionsOf([item.facts], request.part, stages),
          order: 'asc',
        },
        // RFC-633: every call of the unit, paged (no cap).
        { offset: (query.page - 1) * pageSize, limit: pageSize, cap: MEMORY_ENGINE_CALL_LIMIT },
      )
      return pageOf(request, {
        asOf,
        page: query.page,
        capability: capabilityRefOf(unit),
        unit: { type: unit.type, id: params.unitId, name: unit.name, taskId: unit.taskId },
        list,
        rows: await rowsOf(request, list, load, asOf, true),
        facts: [item.facts],
        stages,
      })
    },
  }
}
