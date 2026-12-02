// RFC-630 design §8 — the use case behind the "actual spend" card (期间实际消耗): what was
// spent inside the window in the scope, by the time each call started, including what units
// that started before the window spent in it (proposal §6.1).
//
// 1. The window's call totals per task, for the tasks the caller may see. A caller who may read
//    every task reads them in one aggregate. Any other caller takes the tasks that have a call in
//    the window, up to RFC-371 v2's read budget (`partial` beyond it), and keeps those it may see.
// 2. The lineage of those tasks, 500 at a time: the unit each belongs to (itself, or the case a
//    digital employee's round serves), whether that is in the scope, whether the unit started
//    before the window, or whether the task belongs to no unit at all.
// 3. Time buckets from the call store's bucket grouping in the request's offset (weeks are read
//    as local days and folded). When every task is in the scope — "everything", no run-attribute
//    filter, a caller who may read every task — that is one aggregate; otherwise 500 task ids at
//    a time. The totals are the sum of the buckets.
// 4. Calls that belong to no task count in the scope "everything": the caller's own, unless it
//    may read every task.
//
// "Only" filters: an agent and a system kind are filters of the call store (every kind: the
// platform's sessions inside a task, commit and push and conflict resolution, record their calls
// with their kind too); a model reads that model's own tokens and cost (`aggregateModels`);
// origin, owner and version are judged from the lineage. A stage or a cause would need every
// call matched to its execution and the execution's cause, which only the assembly by unit does:
// this card does not exist for them. Nor for platform calls: they belong to no task and are
// counted by their own start already, so the cost of that scope is its actual spend.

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
  type ObservationOnlyKind,
  type ObservationPosition,
  type ObservationSpend,
  type ObservationUnitType,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import type {
  ProcessTaskLineageRow,
  ProcessTaskUnitKind,
  ProcessTaskUnitRow,
  ProcessViewer,
} from '@/platform/contracts/processFacts'
import type { CallFilter, CallModelKey, CallScope } from '../ports/callStore'
import {
  actualBucketsOf,
  actualStoreBucketMs,
  detachedInScope,
  detachedOf,
  earlierOf,
  isEmployeeHost,
  placeInScope,
  placeOfTask,
  spendByKey,
  spendOfAggregate,
  spendOfBuckets,
  type ActualCase,
  type ActualHostCase,
  type ActualPlace,
  type ActualScope,
  type ActualUnit,
  type ActualWindow,
} from '../../domain/process/actualSpend'
import { capabilityKeyOf } from '../../domain/process/model'
import {
  canReadTasks,
  observationUnsupported,
  viewerOf,
  type ObservationCaller,
} from './observationApi'
import { MEMORY_ENGINE_COVERAGE } from './scopeLoader'
import { chunked, type ProcessSources } from './sources'

/**
 * RFC-371 v2's read budget, unchanged: the tasks with a call in the window that a caller who may
 * not read every task aggregates. Beyond it the answer covers a subset and says so.
 */
export const ACTUAL_TASK_BUDGET = 20_000

/** Newest tasks read to tell that a capability exists and to find its frozen name. */
const NAME_LOOKUP_UNITS = 20

const EVER = { from: 0, to: Number.MAX_SAFE_INTEGER } as const

export interface ActualSpend {
  actual(actor: ObservationCaller, query: ObservationActualQuery): Promise<ObservationActual | null>
}

/** The part of a request the call store applies to every statement. */
interface CallConditions {
  readonly filter: Pick<CallFilter, 'purpose' | 'systemKind' | 'agentKey'>
  /** Read the model's own part of the calls instead of the call totals. */
  readonly model: CallModelKey | null
}

interface ActualRequest {
  readonly scope: ActualScope
  readonly conditions: CallConditions
  /** The name the scope echo gives the "only" filter, where the key alone carries it. */
  readonly label: ObservationLabel | null
}

interface SpendRow {
  readonly key: string | null
  readonly spend: ObservationSpend
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * What the request asks the card for, or the 422 it cannot offer: platform calls, a stage or a
 * cause, a filter that is not offered at the position (or to this caller), a model key that does
 * not parse.
 */
function requestOf(
  position: ObservationPosition,
  only: ObservationOnly | null,
  viewerScope: ObservationViewerScope,
): ActualRequest {
  // Platform calls are counted by their own start already; a stage and a cause are told apart
  // only through executions, which the call ledger alone cannot do (design §8).
  if (!observationActualOffered(position, only)) throw observationUnsupported('actual-scope')
  const scope: ActualScope = {
    type: position.type,
    capability: position.capability,
    attribute: null,
  }
  if (only === null) return { scope, conditions: { filter: {}, model: null }, label: null }
  const kind: ObservationOnlyKind = only.kind
  if (!observationOnlyAllowed(position, kind, viewerScope))
    throw observationUnsupported('only-not-allowed')
  switch (kind) {
    case 'agent':
      return {
        scope,
        conditions: { filter: { agentKey: only.key }, model: null },
        // A call without an agent id is keyed by its name.
        label: only.key.startsWith('~') && only.key.length > 1 ? only.key.slice(1) : null,
      }
    case 'system':
      return {
        scope,
        conditions: { filter: { purpose: 'system', systemKind: only.key }, model: null },
        label: null,
      }
    case 'model': {
      const model = parseObservationModelKey(only.key)
      if (model === null) throw observationUnsupported('only-invalid')
      return {
        scope,
        conditions: { filter: {}, model },
        label: model.model === '' ? null : model.model,
      }
    }
    case 'origin':
    case 'owner':
    case 'version':
      return {
        scope: { ...scope, attribute: { kind, key: only.key } },
        conditions: { filter: {}, model: null },
        label: null,
      }
    // Refused above; listed so that every kind of filter is accounted for here.
    case 'stage':
    case 'cause':
      throw observationUnsupported('actual-scope')
  }
}

/** Task-less calls the viewer may see: every owner's, or its own. */
function tasklessScopeOf(viewer: ProcessViewer): CallScope {
  return viewer.canReadAll ? { kind: 'detached' } : { kind: 'owner', userId: viewer.userId }
}

/** Store bucket rows as bucket starts; the bucket group always carries a key. */
function bucketRowsOf(rows: readonly SpendRow[]) {
  return rows.flatMap((row) => {
    const start = row.key === null ? Number.NaN : Number(row.key)
    return Number.isFinite(start) ? [{ start, spend: row.spend }] : []
  })
}

const newestName = (units: readonly ActualUnit[]): string | null =>
  [...units]
    .sort((a, b) => b.startedAt - a.startedAt)
    .find((unit) => unit.subjectName !== null && unit.subjectName !== '')?.subjectName ?? null

/** The visible units the places name. */
function seenUnits(places: ReadonlyMap<string, ActualPlace>): ActualUnit[] {
  return [...places.values()].flatMap((place) =>
    place.kind === 'unit' && place.visible ? [place.unit] : [],
  )
}

export function createActualSpend(deps: {
  readonly sources: ProcessSources
  readonly clock?: () => number
}): ActualSpend {
  const { sources } = deps
  const clock = deps.clock ?? Date.now

  const rowOf = (
    row: { readonly key: string | null } & Parameters<typeof spendOfAggregate>[0],
  ): SpendRow => ({ key: row.key, spend: spendOfAggregate(row) })

  /** Calls grouped by task or by store bucket; under a model filter, that model's part only. */
  async function grouped(
    filter: CallFilter,
    conditions: CallConditions,
    group: 'task' | 'bucket',
    window: ActualWindow,
  ): Promise<SpendRow[]> {
    const options =
      group === 'bucket'
        ? { offsetMinutes: window.tzOffset, bucketMs: actualStoreBucketMs(window.bucket) }
        : undefined
    const where: CallFilter = {
      ...conditions.filter,
      ...filter,
      from: window.from,
      to: window.to,
    }
    if (conditions.model === null)
      return (await sources.calls.aggregate(where, group, options)).map(rowOf)
    return (
      await sources.calls.aggregateModels({ ...where, model: conditions.model }, group, options)
    ).map(rowOf)
  }

  /** The same over a set of tasks, 500 ids per statement with a turn of the event loop between. */
  async function groupedOfTasks(
    taskIds: readonly string[],
    conditions: CallConditions,
    group: 'task' | 'bucket',
    window: ActualWindow,
  ): Promise<SpendRow[]> {
    return await chunked(taskIds, (chunk) =>
      grouped({ scope: { kind: 'tasks', taskIds: chunk } }, conditions, group, window),
    )
  }

  /**
   * The case each internal host task serves. The lineage names it (`employeeCaseId`); the round
   * lookup names it when the lineage does not, and gives each case's employee, start, visibility
   * and what a filter on whole runs reads of it (origin, owner, revision). Only a case no round
   * describes is read by id, one at a time (the case facts take no list of case ids).
   */
  async function hostCasesOf(
    viewer: ProcessViewer,
    hosts: readonly ProcessTaskLineageRow[],
  ): Promise<Map<string, ActualHostCase>> {
    const result = new Map<string, ActualHostCase>()
    if (hosts.length === 0) return result
    const roundRows = await chunked(
      hosts.flatMap((row) => (row.employeeRoundId === null ? [] : [row.employeeRoundId])),
      (chunk) => sources.employees.casesOfRounds(viewer, chunk),
    )
    const caseOfRound = new Map(roundRows.map((row) => [row.roundId, row.caseId]))
    const known = new Map<string, ActualCase>()
    for (const row of roundRows)
      if (!known.has(row.caseId))
        known.set(row.caseId, {
          caseId: row.caseId,
          employeeId: row.employeeId,
          startedAt: row.caseStartedAt,
          visible: row.visible,
          attributes: {
            origin: row.origin,
            ownerUserId: row.ownerUserId,
            revision: row.employeeRevision,
          },
        })
    const caseIdOf = new Map<string, string | null>()
    for (const host of hosts)
      caseIdOf.set(
        host.taskId,
        host.employeeCaseId ??
          (host.employeeRoundId === null ? null : (caseOfRound.get(host.employeeRoundId) ?? null)),
      )

    const toRead = new Set<string>()
    for (const caseId of caseIdOf.values()) {
      if (caseId === null) continue
      if (!known.has(caseId)) toRead.add(caseId)
    }
    let index = 0
    for (const caseId of toRead) {
      if (index++ > 0) await yieldToEventLoop()
      const row = await sources.employees.case(viewer, caseId)
      if (row === null) continue
      known.set(caseId, {
        caseId,
        employeeId: row.employeeId,
        startedAt: row.createdAt,
        visible: true,
        attributes: {
          origin: row.origin,
          ownerUserId: row.ownerUserId,
          revision: row.employeeRevision,
        },
      })
    }

    for (const [taskId, caseId] of caseIdOf) {
      const found = caseId === null ? undefined : known.get(caseId)
      result.set(
        taskId,
        caseId === null
          ? { kind: 'none' }
          : found === undefined
            ? { kind: 'unreadable' }
            : { kind: 'case', value: found },
      )
    }
    return result
  }

  /** Where the calls of each task belong, from the lineage read 500 ids at a time. */
  async function placesOf(
    viewer: ProcessViewer,
    taskIds: readonly string[],
  ): Promise<Map<string, ActualPlace>> {
    const lineage = new Map(
      (await chunked(taskIds, (chunk) => sources.tasks.lineage(viewer, chunk))).map((row) => [
        row.taskId,
        row,
      ]),
    )
    const hosts = await hostCasesOf(viewer, [...lineage.values()].filter(isEmployeeHost))
    const places = new Map<string, ActualPlace>()
    for (const taskId of taskIds)
      places.set(
        taskId,
        placeOfTask(lineage.get(taskId), hosts.get(taskId) ?? { kind: 'none' }, viewer.canReadAll),
      )
    return places
  }

  /** The window's spend of the tasks in the scope, and the rows of its buckets. */
  async function taskSpend(viewer: ProcessViewer, request: ActualRequest, window: ActualWindow) {
    const { scope, conditions } = request
    let partial = false
    let candidates: string[]
    let byTask = new Map<string | null, ObservationSpend>()
    if (viewer.canReadAll) {
      // Every task's totals in one statement; the task-less row is counted with the buckets.
      byTask = spendByKey(await grouped({ scope: { kind: 'all' } }, conditions, 'task', window))
      candidates = [...byTask.keys()].filter((key): key is string => key !== null)
    } else {
      const found = await sources.calls.windowTaskIds(
        window.from,
        window.to,
        ACTUAL_TASK_BUDGET + 1,
      )
      partial = found.length > ACTUAL_TASK_BUDGET
      candidates = [...new Set(found.slice(0, ACTUAL_TASK_BUDGET))]
    }

    const places = await placesOf(viewer, candidates)
    const inScope = candidates.filter((taskId) => {
      const place = places.get(taskId)
      return place !== undefined && placeInScope(place, scope)
    })
    if (!viewer.canReadAll)
      byTask = spendByKey(await groupedOfTasks(inScope, conditions, 'task', window))
    const spend = new Map<string, ObservationSpend>()
    for (const taskId of inScope) {
      const value = byTask.get(taskId)
      if (value !== undefined) spend.set(taskId, value)
    }

    const everyTask = viewer.canReadAll && detachedInScope(scope)
    const bucketRows = everyTask
      ? await grouped({ scope: { kind: 'all' } }, conditions, 'bucket', window)
      : [
          ...(await groupedOfTasks(inScope, conditions, 'bucket', window)),
          ...(detachedInScope(scope)
            ? await grouped({ scope: tasklessScopeOf(viewer) }, conditions, 'bucket', window)
            : []),
        ]
    return { partial, places, spend, bucketRows }
  }

  /** The newest visible tasks of one capability, whenever they started (deleted ones are not units). */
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
   * workflow with a live name exists too). `seen` holds the units the window's calls belong to.
   */
  async function capabilityRefOf(
    viewer: ProcessViewer,
    type: ObservationUnitType,
    id: string,
    seen: readonly ActualUnit[],
  ): Promise<ObservationCapabilityRef | null> {
    const own = seen.filter((unit) => unit.type === type && unit.capability === id)
    const sourceless = id === OBSERVATION_NO_CAPABILITY
    if (type === 'digital-employee') {
      // A case always belongs to an employee: "no source" names nothing.
      if (sourceless) return null
      const [newest] = await sources.employees.cases(viewer, {
        employeeId: id,
        ...EVER,
        limit: 1,
      })
      if (newest === undefined && own.length === 0) return null
      const name = newest?.employeeName ?? null
      return { type, id, name, deleted: name === null }
    }
    if (type === 'workflow') {
      // A task does not freeze its workflow's name: it is read live, like the task list does.
      const name = sourceless ? null : ((await sources.workflowNames.names([id])).get(id) ?? null)
      if (
        name === null &&
        own.length === 0 &&
        (await newestTaskUnits(viewer, type, id)).length === 0
      )
        return null
      return { type, id, name, deleted: !sourceless && name === null }
    }
    // A workgroup's and an agent's name are frozen on their tasks.
    const frozen = type === 'agent' && id.startsWith('~') ? id.slice(1) : null
    let name = frozen ?? newestName(own)
    if (own.length === 0 || name === null) {
      const rows = await newestTaskUnits(viewer, type, id)
      if (own.length === 0 && rows.length === 0) return null
      name ??=
        rows.find((row) => row.subjectName !== null && row.subjectName !== '')?.subjectName ?? null
    }
    return { type, id, name, deleted: !sourceless && frozen === null && name === null }
  }

  return {
    async actual(actor, query) {
      const asOf = clock()
      const viewer = viewerOf(actor)
      const viewerScope: ObservationViewerScope = viewer.canReadAll ? 'all' : 'own'
      const type = query.type ?? null
      const capabilityId = query.capability ?? null
      const position: ObservationPosition = { type, capability: capabilityId, unit: null }
      const only: ObservationOnly | null =
        query.onlyKind !== undefined && query.only !== undefined
          ? { kind: query.onlyKind, key: query.only }
          : null
      const request = requestOf(position, only, viewerScope)
      const window: ActualWindow = {
        from: query.from,
        to: query.to,
        tzOffset: query.tzOffset,
        bucket: observationActualBucket(query.to - query.from),
      }

      const answer = (input: {
        readonly capability: ObservationCapabilityRef | null
        readonly partial: boolean
        readonly rows: readonly SpendRow[]
        readonly earlier: ObservationActual['earlier']
        readonly detached: ObservationActual['detached']
      }): ObservationActual => {
        const buckets = actualBucketsOf(bucketRowsOf(input.rows), window)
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
          // The in-memory engine reads the live facts: complete, never behind.
          coverage: MEMORY_ENGINE_COVERAGE,
          from: query.from,
          to: query.to,
          totals: spendOfBuckets(buckets),
          earlier: input.earlier,
          detached: input.detached,
          bucket: window.bucket,
          buckets,
        }
      }
      const noEarlier = { units: 0, tokens: 0, costNano: 0 }

      // Nothing may be read: zeros, with every bucket of the window, never an error.
      if (!canReadTasks(actor))
        return answer({
          capability:
            type === null || capabilityId === null
              ? null
              : { type, id: capabilityId, name: null, deleted: false },
          partial: false,
          rows: [],
          earlier: noEarlier,
          detached: detachedInScope(request.scope) ? { calls: 0, tokens: 0, costNano: 0 } : null,
        })

      const spent = await taskSpend(viewer, request, window)
      let capability: ObservationCapabilityRef | null = null
      // Platform calls never get here (`requestOf`); the test narrows the type to a unit type.
      if (type !== null && type !== 'platform' && capabilityId !== null) {
        // A capability that never had a unit the viewer may see is not found (the route's 404).
        capability = await capabilityRefOf(viewer, type, capabilityId, seenUnits(spent.places))
        if (capability === null) return null
      }
      return answer({
        capability,
        partial: spent.partial,
        rows: spent.bucketRows,
        earlier: earlierOf(spent.spend, spent.places, window.from),
        detached: detachedInScope(request.scope) ? detachedOf(spent.spend, spent.places) : null,
      })
    },
  }
}
