// RFC-633 §8.8 — actual spend (期间实际消耗) read from the projection: what was spent inside the
// window in the scope, by the time each call started, including what units that started before
// the window spent in it. It answers what `application/process/actualSpend.ts` (RFC-630)
// answers for the same request, without the 20,000-task budget (no `partial` any more):
//
//   - every call of the window is placed through the projection (`actualQueries.ts`): its task's
//     unit, the case a host task serves, or detached (a non-unit task, a tombstone);
//   - the window is covered when it starts inside the backfill's coverage and every call of it is
//     placed; a call of a task the projection has no row for yet asks for that task to be
//     projected first and answers `observation-not-covered` (design §6);
//   - the card does not exist for one unit, for platform calls, nor for a stage or a cause (422).

import {
  OBSERVATION_NO_CAPABILITY,
  observationActualBucket,
  observationActualOffered,
  observationOnlyAllowed,
  parseObservationModelKey,
  type ObservationActual,
  type ObservationActualQuery,
  type ObservationCapabilityRef,
  type ObservationLabel,
  type ObservationOnly,
  type ObservationPosition,
  type ObservationSpend,
  type ObservationUnitType,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import type {
  ProcessTaskUnitKind,
  ProcessTaskUnitRow,
  ProcessViewer,
} from '@/platform/contracts/processFacts'
import {
  actualBucketsOf,
  actualStoreBucketMs,
  detachedInScope,
  spendOfBuckets,
  type ActualWindow,
} from '../../../domain/process/actualSpend'
import { capabilityKeyOf } from '../../../domain/process/model'
import type { CallModelKey } from '../../ports/callStore'
import {
  canReadTasks,
  observationUnsupported,
  viewerOf,
  type ObservationCaller,
} from '../../process/observationApi'
import type { ProcessSources } from '../../process/sources'
import { coveredWindow, observationNotCovered, scopeKeyOf } from '../coverage'
import { LIST_UNIT_TYPES } from './listCommon'
import type { ActualQueries, ListAttribute, ListCoverage, ListScope, ListSeen } from './ports'

export interface ProjectedActualDeps {
  readonly sources: Pick<ProcessSources, 'tasks' | 'employees' | 'workflowNames'>
  readonly queries: ActualQueries
  readonly coverage: ListCoverage
  /**
   * Ask the projection to place these tasks first (design §6: "置 backfill 标记并优先处理").
   * `backfilling`: the history backfill has not finished — they are marked as background work
   * ahead of the backfill's own marks, and do not count as live lag. Otherwise they are units
   * about to be projected anyway, and the mark is a live one.
   */
  readonly markForProjection: (
    taskIds: readonly string[],
    when: 'backfilling' | 'live',
  ) => Promise<void>
  /**
   * The units a capability ever had that the viewer may see (archived ones count): by them a
   * capability with no call in the window is still a capability, as in the other lists.
   */
  readonly seenEver?: (scope: ListScope) => Promise<ListSeen>
  readonly clock: () => number
}

/** Unplaced tasks one request asks to be projected. */
export const ACTUAL_MISSING_LIMIT = 500

/** Newest tasks read to tell that a capability exists and to find its frozen name. */
const NAME_LOOKUP_UNITS = 20
const EVER = { from: 0, to: Number.MAX_SAFE_INTEGER } as const

interface ActualRequest {
  readonly attribute: ListAttribute | null
  readonly agentKey: string | null
  readonly systemKind: string | null
  readonly model: CallModelKey | null
  /** The name the scope echo gives the "only" filter, where the key alone carries it. */
  readonly label: ObservationLabel | null
}

/**
 * What the request asks the card for, or the 422 it cannot offer (`actualSpend.ts` `requestOf`):
 * platform calls, one unit, a stage or a cause; a filter not offered at the position (or to this
 * caller); a model key that does not parse.
 */
export function actualRequestOf(
  position: ObservationPosition,
  only: ObservationOnly | null,
  viewerScope: ObservationViewerScope,
): ActualRequest {
  if (!observationActualOffered(position, only)) throw observationUnsupported('actual-scope')
  const none: ActualRequest = {
    attribute: null,
    agentKey: null,
    systemKind: null,
    model: null,
    label: null,
  }
  if (only === null) return none
  if (!observationOnlyAllowed(position, only.kind, viewerScope))
    throw observationUnsupported('only-not-allowed')
  switch (only.kind) {
    case 'agent':
      return {
        ...none,
        agentKey: only.key,
        // A call without an agent id is keyed by its name.
        label: only.key.startsWith('~') && only.key.length > 1 ? only.key.slice(1) : null,
      }
    case 'system':
      return { ...none, systemKind: only.key }
    case 'model': {
      const model = parseObservationModelKey(only.key)
      if (model === null) throw observationUnsupported('only-invalid')
      return { ...none, model, label: model.model === '' ? null : model.model }
    }
    case 'origin':
    case 'owner':
    case 'version':
      return { ...none, attribute: { kind: only.kind, key: only.key } }
    case 'stage':
    case 'cause':
      throw observationUnsupported('actual-scope')
  }
}

export function createProjectedActual(
  deps: ProjectedActualDeps,
): (actor: ObservationCaller, query: ObservationActualQuery) => Promise<ObservationActual | null> {
  const { sources } = deps

  /** The newest visible tasks of one capability, whenever they started. */
  async function newestTaskUnits(
    viewer: ProcessViewer,
    type: ProcessTaskUnitKind,
    id: string,
  ): Promise<ProcessTaskUnitRow[]> {
    const bySourceId = id !== OBSERVATION_NO_CAPABILITY && !(type === 'agent' && id.startsWith('~'))
    const rows = await sources.tasks.units(viewer, {
      kinds: [type],
      subjectId: bySourceId ? id : null,
      ...EVER,
      limit: NAME_LOOKUP_UNITS,
    })
    return rows.filter(
      (row) =>
        capabilityKeyOf({ type, subjectId: row.subjectId, subjectName: row.subjectName }) === id,
    )
  }

  /**
   * The capability echoed with its name, or null when it has no visible unit at any time (a
   * workflow with a live name exists too) — `actualSpend.ts` `capabilityRefOf`. `seen`: the
   * capability's visible units whose calls are in the window.
   */
  async function capabilityRefOf(
    viewer: ProcessViewer,
    type: ObservationUnitType,
    id: string,
    seen: { readonly units: number; readonly newestFrozenName: string | null },
  ): Promise<ObservationCapabilityRef | null> {
    const sourceless = id === OBSERVATION_NO_CAPABILITY
    if (type === 'digital-employee') {
      // A case always belongs to an employee: "no source" names nothing.
      if (sourceless) return null
      const [newest] = await sources.employees.cases(viewer, { employeeId: id, ...EVER, limit: 1 })
      if (newest === undefined && seen.units === 0) return null
      const name = newest?.employeeName ?? null
      return { type, id, name, deleted: name === null }
    }
    if (type === 'workflow') {
      const name = sourceless ? null : ((await sources.workflowNames.names([id])).get(id) ?? null)
      if (
        name === null &&
        seen.units === 0 &&
        (await newestTaskUnits(viewer, type, id)).length === 0
      )
        return null
      return { type, id, name, deleted: !sourceless && name === null }
    }
    // A workgroup's and an agent's name are frozen on their tasks.
    const frozen = type === 'agent' && id.startsWith('~') ? id.slice(1) : null
    let name = frozen ?? seen.newestFrozenName
    if (seen.units === 0 || name === null) {
      const rows = await newestTaskUnits(viewer, type, id)
      if (seen.units === 0 && rows.length === 0) return null
      name ??=
        rows.find((row) => row.subjectName !== null && row.subjectName !== '')?.subjectName ?? null
    }
    return { type, id, name, deleted: !sourceless && frozen === null && name === null }
  }

  return async function actual(actor, query) {
    const asOf = deps.clock()
    const viewer = viewerOf(actor)
    const viewerScope: ObservationViewerScope = viewer.canReadAll ? 'all' : 'own'
    const type = query.type ?? null
    const capabilityId = query.capability ?? null
    const position: ObservationPosition = { type, capability: capabilityId, unit: null }
    const only: ObservationOnly | null =
      query.onlyKind !== undefined && query.only !== undefined
        ? { kind: query.onlyKind, key: query.only }
        : null
    const request = actualRequestOf(position, only, viewerScope)
    const window: ActualWindow = {
      from: query.from,
      to: query.to,
      tzOffset: query.tzOffset,
      bucket: observationActualBucket(query.to - query.from),
    }
    const everything = detachedInScope({
      type,
      capability: capabilityId,
      attribute: request.attribute,
    })
    const coverage = await deps.coverage(asOf, scopeKeyOf(position))

    const answer = (input: {
      readonly capability: ObservationCapabilityRef | null
      readonly rows: readonly { readonly start: number; readonly spend: ObservationSpend }[]
      readonly earlier: ObservationActual['earlier']
      readonly detached: ObservationActual['detached']
    }): ObservationActual => {
      const buckets = actualBucketsOf(input.rows, window)
      return {
        asOf,
        scope: {
          type,
          capability: input.capability,
          unit: null,
          only: only === null ? null : { ...only, label: request.label },
        },
        viewerScope,
        // The card names nobody.
        identities: [],
        coverage,
        from: query.from,
        to: query.to,
        totals: spendOfBuckets(buckets),
        earlier: input.earlier,
        detached: input.detached,
        bucket: window.bucket,
        buckets,
      }
    }

    const covered = coveredWindow({ from: query.from, to: query.to }, coverage, asOf)
    // Nothing may be read: zeros, with every bucket of the window.
    if (!canReadTasks(actor))
      return answer({
        capability:
          type === null || capabilityId === null
            ? null
            : { type, id: capabilityId, name: null, deleted: false },
        rows: [],
        earlier: { units: 0, tokens: 0, costNano: 0 },
        detached: everything ? { calls: 0, tokens: 0, costNano: 0 } : null,
      })

    // Platform calls never get here (`actualRequestOf`): the type is a unit type or none.
    const unitType = type === null || type === 'platform' ? null : type
    const spend = await deps.queries.spend({
      window: { from: covered.from, to: covered.to },
      earlierThan: query.from,
      storeBucket: { offsetMinutes: query.tzOffset, bucketMs: actualStoreBucketMs(window.bucket) },
      viewer,
      types: unitType === null ? LIST_UNIT_TYPES : [unitType],
      capability: capabilityId,
      attribute: request.attribute,
      everything,
      agentKey: request.agentKey,
      systemKind: request.systemKind,
      model: request.model,
      seenCapability:
        unitType !== null && capabilityId !== null
          ? { type: unitType, capability: capabilityId }
          : null,
      missingLimit: ACTUAL_MISSING_LIMIT,
    })
    if (spend.missingTaskIds.length > 0) {
      // Design §6: calls whose task has no projected unit yet. While the history backfill runs
      // they may be tasks it has not reached, so the window is not covered: the tasks are
      // projected first and the read refuses. Once the backfill is complete they can only be
      // units a moment away from their first projection — their calls count from then on (the
      // page reads again when the scope's version moves), and the read answers with the rest.
      await deps.markForProjection(spend.missingTaskIds, coverage.complete ? 'live' : 'backfilling')
      if (!coverage.complete) throw observationNotCovered(coverage, 'backfill')
    }

    let capability: ObservationCapabilityRef | null = null
    if (unitType !== null && capabilityId !== null) {
      // A capability that never had a unit the viewer may see is not found (the route's 404).
      let seen = spend.seen ?? { units: 0, newestFrozenName: null }
      if (seen.units === 0 && deps.seenEver !== undefined) {
        const ever = await deps.seenEver({
          types: [unitType],
          capability: capabilityId,
          attribute: null,
          viewer: { userId: viewer.userId, canReadAll: viewer.canReadAll },
        })
        seen = { units: ever.units, newestFrozenName: ever.newestNamed?.name ?? null }
      }
      capability = await capabilityRefOf(viewer, unitType, capabilityId, seen)
      if (capability === null) return null
    }
    return answer({
      capability,
      rows: spend.buckets,
      earlier: spend.earlier,
      detached: everything ? spend.detached : null,
    })
  }
}
