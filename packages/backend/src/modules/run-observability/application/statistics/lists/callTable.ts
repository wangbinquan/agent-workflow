// RFC-633 §8.7 (proposal §4.5) — the call table of a scope, read from the projection: the calls of
// the units that started in the window (made whenever), plus the calls that belong to no task made
// in the window where the scope holds them (`platformInScope`), newest first, paged, with the exact
// total. It answers what `application/process/callRows.ts` (RFC-630) answers for the same request,
// without its caps:
//
//   - where a call sits (its unit, stage and cause) is what its unit's projection recorded for
//     it (`call-place`); its stage is named from the catalogue of the page's units, the execution
//     of its node from the node-run records (`attempts`);
//   - an "only" stage keeps the calls placed on the stage or, for a wrapper, on any stage inside
//     it — the capability's catalogue says which, built from its newest units of the window; a
//     cause or a system kind keeps the calls placed with it; an agent and a model are the call
//     ledger's own filters;
//   - under platform calls a capability is the system kind the calls were recorded with.

import {
  OBSERVATION_CALL_PAGE_SIZE,
  PROCESS_CAUSE_GROUP_OF,
  observationBuiltinRuntimeId,
  parseObservationModelKey,
  type ObservationCallPage,
  type ObservationCallRow,
  type ObservationCallsQuery,
  type ObservationCapabilityRef,
  type ObservationLabel,
  type ObservationUnitRef,
  type ProcessCauseGroup,
} from '@agent-workflow/shared'
import type { Actor } from '../../ports/actor'
import type { ProcessStage } from '../../../domain/process/model'
import type { ProcessPart } from '../../../domain/process/parts'
import type { CallModelRow, CallRow } from '../../ports/callStore'
import {
  assertOnlyOffered,
  bareCapabilityOf,
  echoOf,
  identitiesOf,
  onlyLabelOf,
  platformInScope,
  requestOf,
  scopeTargetOf,
  type ObservationRequest,
} from '../../process/observationScope'
import type { ScopeLoader } from '../../process/scopeLoader'
import { chunked, type ProcessSources } from '../../process/sources'
import { coveredWindow, scopeKeyOf } from '../coverage'
import {
  listScopeOf,
  offsetOf,
  seenNamesOf,
  seenOfCapability,
  unitNamesOf,
  windowPhase,
} from './listCommon'
import type {
  CallTableQueries,
  ListCallPart,
  ListCallRow,
  ListCoverage,
  ListPlatformCalls,
  ListUnitRef,
  ListWindow,
} from './ports'
import { catalogueOf, type StageCatalogue, type StageCatalogues } from './stageCatalogues'

export interface ProjectedCallsDeps {
  readonly sources: Pick<ProcessSources, 'identities' | 'workflowNames' | 'employees' | 'tasks'>
  readonly loader: Pick<ScopeLoader, 'capabilityRef'>
  readonly queries: CallTableQueries
  readonly catalogues: StageCatalogues
  readonly coverage: ListCoverage
  readonly clock: () => number
}

/** The newest units of a capability its catalogue is built from for an "only" stage. */
export const STAGE_CATALOGUE_UNITS = 50

/** Where a call sits, as the table shows it (`callRows.ts` `CallPlace`). */
export interface CallPlace {
  readonly unit: ObservationUnitRef | null
  readonly capabilityName: string | null
  readonly stageKey: string | null
  readonly stageLabel: ObservationLabel | null
  readonly cause: ProcessCauseGroup | null
  readonly nodeId: string | null
  readonly attempt: number | null
}

/** A call that belongs to no task is system work. */
export const PLATFORM_PLACE: CallPlace = {
  unit: null,
  capabilityName: null,
  stageKey: null,
  stageLabel: null,
  cause: 'system',
  nodeId: null,
  attempt: null,
}

export function callRowOf(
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

/** The raw causes of a cause group. */
export const causesOfGroup = (group: string): string[] =>
  Object.entries(PROCESS_CAUSE_GROUP_OF)
    .filter(([, value]) => value === group)
    .map(([cause]) => cause)

/** The group of a raw cause; null for one this build does not know. */
export const causeGroupOf = (cause: string | null): ProcessCauseGroup | null =>
  cause !== null && Object.hasOwn(PROCESS_CAUSE_GROUP_OF, cause)
    ? PROCESS_CAUSE_GROUP_OF[cause as keyof typeof PROCESS_CAUSE_GROUP_OF]
    : null

/** What an "only" part keeps of the units' calls. */
export function callPartOf(
  part: ProcessPart | null,
  stageKeys: (key: string) => readonly string[],
): ListCallPart | null {
  if (part === null) return null
  switch (part.kind) {
    case 'stage':
      return { kind: 'stage', stageKeys: stageKeys(part.key) }
    case 'cause':
      return { kind: 'cause', causes: causesOfGroup(part.key) }
    case 'system':
      return { kind: 'system', key: part.key }
    case 'agent':
      return { kind: 'agent', key: part.key }
    case 'model': {
      const model = parseObservationModelKey(part.key)
      // A key that does not parse keeps nothing (`assertOnlyOffered` refuses it before).
      return model === null ? { kind: 'stage', stageKeys: [] } : { kind: 'model', model }
    }
  }
}

/** What a part asks of calls that belong to no task (`callRows.ts` `platformConditionsOf`). */
function platformCallsOf(
  request: ObservationRequest,
  window: ListWindow,
  systemKind: string | null,
): ListPlatformCalls {
  const part = request.part
  const model = part?.kind === 'model' ? parseObservationModelKey(part.key) : null
  return {
    window,
    viewer: request.viewer,
    agentKey: part?.kind === 'agent' ? part.key : null,
    model,
    systemKind: systemKind ?? (part?.kind === 'system' ? part.key : null),
  }
}

const EMPTY_CATALOGUE: StageCatalogue = catalogueOf(new Map())

export function createProjectedCalls(
  deps: ProjectedCallsDeps,
): (actor: Actor, query: ObservationCallsQuery) => Promise<ObservationCallPage | null> {
  const { sources, queries } = deps

  /** Which execution of its node each node run is: the recorded retry index plus one. */
  async function attemptsOf(
    taskIds: readonly string[],
  ): Promise<Map<string, { nodeId: string; attempt: number | null }>> {
    const found = await chunked(taskIds, async (chunk) => [
      ...(await sources.tasks.attempts(chunk)),
    ])
    return new Map(
      found.map((row) => [
        row.nodeRunId,
        { nodeId: row.nodeId, attempt: row.retryIndex === null ? null : row.retryIndex + 1 },
      ]),
    )
  }

  /** The table's rows: each call with its unit, stage, cause and execution. */
  async function rowsOf(
    found: readonly ListCallRow[],
    people: boolean,
  ): Promise<ObservationCallRow[]> {
    const units = new Map<string, ListUnitRef>()
    for (const row of found)
      if (row.place !== null) units.set(row.place.unit.unitId, row.place.unit)
    if (units.size === 0) return found.map((row) => callRowOf(row.call, row.models, PLATFORM_PLACE))
    const taskIds = [
      ...new Set(found.flatMap((row) => (row.call.taskId === null ? [] : [row.call.taskId]))),
    ]
    const [names, catalogue, attempts] = await Promise.all([
      unitNamesOf(sources, [...units.values()]),
      deps.catalogues.of([...units.values()], { people }),
      attemptsOf(taskIds),
    ])
    return found.map((row) => {
      if (row.place === null) return callRowOf(row.call, row.models, PLATFORM_PLACE)
      const { unit, stageKey } = row.place
      const attempt = row.call.nodeRunId === null ? undefined : attempts.get(row.call.nodeRunId)
      return callRowOf(row.call, row.models, {
        unit: {
          type: unit.type,
          id: unit.unitId,
          name: unit.name,
          ...(unit.archived ? { archived: true } : {}),
        },
        capabilityName: names.nameOf(unit),
        stageKey,
        stageLabel: stageKey === null ? null : (catalogue.label(unit, stageKey) ?? stageKey),
        cause: causeGroupOf(row.place.cause),
        nodeId: attempt?.nodeId ?? null,
        attempt: attempt?.attempt ?? null,
      })
    })
  }

  return async function calls(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    assertOnlyOffered(request)
    const { viewer, people, position, part } = request
    const pageSize = OBSERVATION_CALL_PAGE_SIZE
    const offset = offsetOf(query.page, pageSize)
    const coverage = await deps.coverage(asOf, scopeKeyOf(position))
    const pageOf = async (input: {
      readonly capability: ObservationCapabilityRef | null
      readonly found: readonly ListCallRow[]
      readonly rows: readonly ObservationCallRow[]
      readonly total: number
      readonly stage: ProcessStage | null
    }): Promise<ObservationCallPage> => {
      const identities = await identitiesOf(sources, request, [
        request.only?.kind === 'owner' ? request.only.key : null,
      ])
      return {
        asOf,
        scope: echoOf(
          request,
          input.capability,
          null,
          onlyLabelOf(request.only, {
            stages: input.stage === null ? [] : [input.stage],
            calls: input.found.map((row) => row.call),
            identities,
          }),
        ),
        viewerScope: request.viewerScope,
        identities,
        coverage,
        items: input.rows,
        total: input.total,
        page: query.page,
        pageSize,
      }
    }
    const nothing = { found: [], rows: [], total: 0, stage: null } as const

    if (position.type === 'platform') {
      const capability: ObservationCapabilityRef | null =
        position.capability === null
          ? null
          : { type: 'platform', id: position.capability, name: null, deleted: false }
      if (!request.readable) return await pageOf({ capability, ...nothing })
      // Under platform calls a capability is the kind the calls were recorded with; the only
      // filters offered there are an agent and a model.
      const list = await queries.page({
        units: null,
        platform: platformCallsOf(request, { from: query.from, to: query.to }, position.capability),
        offset,
        limit: pageSize,
      })
      return await pageOf({
        capability,
        found: list.rows,
        rows: list.rows.map((row) => callRowOf(row.call, row.models, PLATFORM_PLACE)),
        total: list.total,
        stage: null,
      })
    }

    const covered = coveredWindow({ from: query.from, to: query.to }, coverage, asOf)
    const window: ListWindow = { from: covered.from, to: covered.to }
    if (!request.readable)
      return await pageOf({ capability: bareCapabilityOf(position), ...nothing })

    const scope = listScopeOf(request)
    const target = scopeTargetOf(position)
    let capability: ObservationCapabilityRef | null = null
    let stage: ProcessStage | null = null
    let stageCatalogue: StageCatalogue = EMPTY_CATALOGUE
    if (target.type !== null && position.capability !== null) {
      const unfiltered = { ...scope, attribute: null }
      const seen = await seenOfCapability(
        (asked) => queries.seen(unfiltered, asked),
        windowPhase(window),
      )
      capability = await deps.loader.capabilityRef(
        viewer,
        target.type,
        position.capability,
        await seenNamesOf(sources, target.type, [seen]),
      )
      if (capability === null) return null
      // An "only" stage holds what its capability's catalogue puts under it.
      if (part?.kind === 'stage') {
        const newest = await queries.newest(unfiltered, windowPhase(window), STAGE_CATALOGUE_UNITS)
        stageCatalogue = await deps.catalogues.of(newest, { people })
        stage = {
          key: part.key,
          label:
            stageCatalogue.label(
              { type: target.type, capability: position.capability },
              part.key,
            ) ?? part.key,
          kind: 'unattributed',
          parentKey: null,
          order: 0,
          removed: false,
        }
      }
    }
    const capabilityKey =
      target.type === null || position.capability === null
        ? null
        : { type: target.type, capability: position.capability }
    const list = await queries.page({
      units: {
        scope,
        window,
        part: callPartOf(part, (key) =>
          capabilityKey === null ? [key] : stageCatalogue.stagesUnder(capabilityKey, key),
        ),
      },
      platform: platformInScope(request) ? platformCallsOf(request, window, null) : null,
      offset,
      limit: pageSize,
    })
    return await pageOf({
      capability,
      found: list.rows,
      rows: await rowsOf(list.rows, people),
      total: list.total,
      stage,
    })
  }
}
