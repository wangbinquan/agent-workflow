// RFC-630 design §7 detail 5 / proposal §5.5 (design/RFC-630-observability-scope-aspect-navigation)
// — "right now": the units of a scope that have not ended, whenever they started; the gate
// rounds still waiting for a person; the unresolved alerts.
//
// Every unfinished unit counts once: waiting when its status says a person has to act or one
// of its own gate rounds is open, running otherwise (queued ones included); interrupted ones on
// their own. RFC-633: this in-memory engine is the oracle of the projection's "right now"; the
// rounds are listed a page at a time, oldest first. A waiting round is listed once: rounds inherited
// from a task the unit started belong to that task. The handler of a delivery is the member it
// is assigned to, of any other round the unit's owner (who may answer for its members); nobody
// for a viewer who may not see people. A filter of whole runs (origin, owner, version) filters
// the rows read, so counts and lists agree; a filter on a part of each run has no "right now".
//
// Alerts: one rule in every scope. The unresolved alerts of the installation are considered; of
// those, the ones on a unit of the scope that the viewer may see are counted, and one page of the
// same set is listed (RFC-633: every one, paged), so the count and the list agree. An alert on a
// task that is no unit (deleted, of a retired kind, the host of an action) is in neither.

import {
  OBSERVATION_LIVE_PAGE_SIZE,
  type ObservationAlert,
  type ObservationCapabilityRef,
  type ObservationLive,
  type ObservationLiveQuery,
  type ObservationWaitingRow,
} from '@agent-workflow/shared'
import type { Actor } from '../ports/actor'
import type {
  ProcessEmployeeCaseRow,
  ProcessTaskUnitKind,
  ProcessViewer,
} from '@/platform/contracts/processFacts'
import {
  capabilityGroupKey,
  capabilityKeyOf,
  capabilityRefOf,
  type ProcessGateRound,
  type ProcessUnit,
} from '../../domain/process/model'
import type { ProcessUnitNumbers } from '../../domain/process/unitSummary'
import { observationUnsupported } from './observationApi'
import {
  assertOnlyOffered,
  bareCapabilityOf,
  echoOf,
  identitiesOf,
  onlyLabelOf,
  requestOf,
  runAttributeKey,
  scopeTargetOf,
  withAttribute,
  type ObservationRequest,
} from './observationScope'
import {
  MEMORY_ENGINE_COVERAGE,
  MEMORY_ENGINE_UNIT_LIMIT,
  scopeRowAttributes,
  scopeRowId,
  scopeRowSubjectName,
  type ScopeLoader,
  type ScopeTarget,
} from './scopeLoader'
import { chunked, groupBy, workflowNamesOf, type ProcessSources } from './sources'
import { observationAlertOf } from './unitAlerts'

export interface LiveStateDeps {
  readonly sources: ProcessSources
  readonly loader: ScopeLoader
  readonly clock: () => number
}

const UNIT_KINDS: ReadonlySet<string> = new Set(['workflow', 'workgroup', 'agent'])

/** A gate round still waiting for a person, of the unit's own. */
const openOwnRound = (gate: ProcessGateRound) =>
  gate.inherited !== true && !gate.void && gate.closedAt === null

interface WaitingRound {
  readonly item: ProcessUnitNumbers
  readonly gate: ProcessGateRound
}

function openRoundsOf(items: readonly ProcessUnitNumbers[]): WaitingRound[] {
  return items
    .flatMap((item) => item.facts.gates.filter(openOwnRound).map((gate) => ({ item, gate })))
    .sort(
      (a, b) =>
        a.gate.openedAt - b.gate.openedAt ||
        a.item.facts.unit.id.localeCompare(b.item.facts.unit.id) ||
        a.gate.instanceKey.localeCompare(b.gate.instanceKey),
    )
}

/** Where the task an alert was raised on belongs, as far as the viewer may see it. */
interface AlertPlace {
  readonly unit: Pick<ProcessUnit, 'type' | 'id' | 'name' | 'subjectName'>
  readonly capability: string
  readonly attributes: Parameters<typeof runAttributeKey>[0]
}

export function createLiveState(
  deps: LiveStateDeps,
): (actor: Actor, query: ObservationLiveQuery) => Promise<ObservationLive | null> {
  const { sources, loader } = deps

  /** The unit of each task: the task itself, or for a round's internal host task its case. */
  async function alertPlacesOf(
    viewer: ProcessViewer,
    taskIds: readonly string[],
  ): Promise<Map<string, AlertPlace>> {
    const lineage = await chunked(taskIds, (chunk) => sources.tasks.lineage(viewer, chunk))
    const places = new Map<string, AlertPlace>()
    const tasks = lineage.filter(
      (row) => row.visible && !row.deleted && UNIT_KINDS.has(row.subjectKind),
    )
    const names = await workflowNamesOf(
      sources,
      tasks.filter((row) => row.subjectKind === 'workflow').map((row) => row.subjectId),
    )
    for (const row of tasks) {
      const type = row.subjectKind as ProcessTaskUnitKind
      places.set(row.taskId, {
        unit: {
          type,
          id: row.taskId,
          name: row.name,
          subjectName:
            type === 'workflow'
              ? row.subjectId === null
                ? null
                : (names.get(row.subjectId) ?? null)
              : row.subjectName,
        },
        capability: capabilityKeyOf({
          type,
          subjectId: row.subjectId,
          subjectName: row.subjectName,
        }),
        attributes: row,
      })
    }

    // Internal host tasks of rounds: their case, named by the launch context or by the round.
    const hosts = lineage.filter(
      (row) => row.visible && !row.deleted && row.subjectKind === 'digital-employee',
    )
    if (hosts.length === 0) return places
    const rounds = new Map(
      (
        await chunked(
          hosts.flatMap((row) =>
            row.employeeCaseId === null && row.employeeRoundId !== null
              ? [row.employeeRoundId]
              : [],
          ),
          (chunk) => sources.employees.casesOfRounds(viewer, chunk),
        )
      ).map((row) => [row.roundId, row.caseId]),
    )
    const caseOf = new Map<string, string>()
    for (const host of hosts) {
      const caseId =
        host.employeeCaseId ??
        (host.employeeRoundId === null ? undefined : rounds.get(host.employeeRoundId))
      if (caseId !== undefined) caseOf.set(host.taskId, caseId)
    }
    // Alerts are mostly on cases that still run: those come in one read, the rest one by one.
    const cases = new Map<string, ProcessEmployeeCaseRow>(
      (await sources.employees.activeCases(viewer, { limit: MEMORY_ENGINE_UNIT_LIMIT })).map(
        (row) => [row.caseId, row],
      ),
    )
    for (const caseId of new Set(caseOf.values())) {
      if (cases.has(caseId)) continue
      const row = await sources.employees.case(viewer, caseId)
      if (row !== null) cases.set(caseId, row)
    }
    for (const [taskId, caseId] of caseOf) {
      const row = cases.get(caseId)
      if (row === undefined) continue
      places.set(taskId, {
        unit: {
          type: 'digital-employee',
          id: row.caseId,
          name: row.name,
          subjectName: row.employeeName,
        },
        capability: row.employeeId,
        attributes: {
          origin: row.origin,
          ownerUserId: row.ownerUserId,
          subjectRevision: row.employeeRevision,
        },
      })
    }
    return places
  }

  async function alertsOf(
    request: ObservationRequest,
    target: ScopeTarget,
    page: number,
  ): Promise<{
    readonly rows: ObservationAlert[]
    readonly count: number
  }> {
    const open = await sources.alerts.openAlerts(MEMORY_ENGINE_UNIT_LIMIT)
    const places = await alertPlacesOf(
      request.viewer,
      open.rows.map((row) => row.taskId),
    )
    const attribute = request.attribute
    const kept = open.rows.flatMap((row) => {
      const place = places.get(row.taskId)
      if (place === undefined) return []
      if (target.type !== null && place.unit.type !== target.type) return []
      if (target.capability !== null && place.capability !== target.capability) return []
      if (attribute !== null && runAttributeKey(place.attributes, attribute.kind) !== attribute.key)
        return []
      return [observationAlertOf(row, place.unit)]
    })
    // RFC-633: every open alert counts; one page of them is listed.
    const size = OBSERVATION_LIVE_PAGE_SIZE
    return { rows: kept.slice((page - 1) * size, page * size), count: kept.length }
  }

  /** The member each open delivery is assigned to, by the delivery's assignment. */
  async function deliveryHandlersOf(
    rounds: readonly WaitingRound[],
  ): Promise<Map<string, string | null>> {
    const taskIds = [
      ...new Set(
        rounds.flatMap((round) =>
          round.gate.kind === 'delivery' && round.item.facts.unit.taskId !== null
            ? [round.item.facts.unit.taskId]
            : [],
        ),
      ),
    ]
    const handlers = new Map<string, string | null>()
    if (taskIds.length === 0) return handlers
    const [assignments, rosters] = await Promise.all([
      chunked(taskIds, (chunk) => sources.workgroups.assignments(chunk)),
      chunked(taskIds, (chunk) => sources.workgroups.rosters(chunk)),
    ])
    const members = new Map<string, string | null>()
    for (const roster of rosters)
      for (const member of roster.members)
        members.set(`${roster.taskId}\u0000${member.id}`, member.userId)
    for (const [taskId, list] of groupBy(assignments, (row) => row.taskId))
      for (const assignment of list)
        handlers.set(
          `${taskId}\u0000${assignment.assignmentId}`,
          assignment.assigneeMemberId === null
            ? null
            : (members.get(`${taskId}\u0000${assignment.assigneeMemberId}`) ?? null),
        )
    return handlers
  }

  return async function live(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    assertOnlyOffered(request)
    // design §7: "right now" is not shown for a part of each run.
    if (request.part !== null) throw observationUnsupported('live-part')
    const { viewer, people, position } = request

    const zeros = async (capability: ObservationCapabilityRef | null): Promise<ObservationLive> => {
      const identities = await identitiesOf(sources, request, [
        request.only?.kind === 'owner' ? request.only.key : null,
      ])
      return {
        asOf,
        scope: echoOf(request, capability, null, onlyLabelOf(request.only, { identities })),
        viewerScope: request.viewerScope,
        identities,
        coverage: MEMORY_ENGINE_COVERAGE,
        counts: { running: 0, waiting: 0, interrupted: 0, openAlerts: 0 },
        longestWaitMs: null,
        waiting: {
          items: [],
          total: 0,
          page: query.waitingPage,
          pageSize: OBSERVATION_LIVE_PAGE_SIZE,
        },
        alerts: {
          items: [],
          total: 0,
          page: query.alertsPage,
          pageSize: OBSERVATION_LIVE_PAGE_SIZE,
        },
      }
    }
    // Calls that belong to no task have no units and no alerts.
    if (position.type === 'platform')
      return zeros(
        position.capability === null
          ? null
          : { type: 'platform', id: position.capability, name: null, deleted: false },
      )
    if (!request.readable) return zeros(bareCapabilityOf(position))

    const target = scopeTargetOf(position)
    const [open, interrupted] = await Promise.all([
      loader.activeRows(viewer, target, 'open', MEMORY_ENGINE_UNIT_LIMIT),
      loader.activeRows(viewer, target, 'interrupted', MEMORY_ENGINE_UNIT_LIMIT),
    ])
    let capability: ObservationCapabilityRef | null = null
    if (target.type !== null && position.capability !== null) {
      capability = await loader.capabilityRef(
        viewer,
        target.type,
        position.capability,
        [...open.rows, ...interrupted.rows].map(scopeRowSubjectName),
      )
      if (capability === null) return null
    }
    const openRows = withAttribute(open.rows, request.attribute, scopeRowAttributes)
    const interruptedRows = withAttribute(interrupted.rows, request.attribute, scopeRowAttributes)

    // List depth tells running from waiting: the units' own gate rounds are read there.
    const listed = await loader.assemble(openRows, 'list', asOf, { people })
    const waitingUnits = listed.items.filter((item) => item.facts.unit.waiting).length
    const rounds = openRoundsOf(listed.items)
    const longestWaitMs = rounds.length === 0 ? null : Math.max(0, asOf - rounds[0]!.gate.openedAt)

    // One page of the rounds, oldest first, listed with their stages' names: their units at full depth.
    const size = OBSERVATION_LIVE_PAGE_SIZE
    const pageRounds = rounds.slice((query.waitingPage - 1) * size, query.waitingPage * size)
    const shown = new Set(pageRounds.map((round) => round.item.facts.unit.id))
    const detailed = await loader.assemble(
      openRows.filter((row) => shown.has(scopeRowId(row))),
      'full',
      asOf,
      { people },
    )
    // The page's rounds again, from the units read at full depth (same rounds, same order).
    const roundKey = (round: WaitingRound) =>
      `${round.item.facts.unit.id}\u0000${round.gate.instanceKey}\u0000${round.gate.openedAt}`
    const pageKeys = new Set(pageRounds.map(roundKey))
    const oldest = openRoundsOf(detailed.items).filter((round) => pageKeys.has(roundKey(round)))
    const handlers = people ? await deliveryHandlersOf(oldest) : new Map<string, string | null>()
    const waiting: ObservationWaitingRow[] = oldest.map(({ item, gate }) => {
      const unit = item.facts.unit
      const stage = detailed
        .stagesOf(capabilityGroupKey(unit))
        .find((entry) => entry.key === gate.stageKey)
      return {
        unit: { type: unit.type, id: unit.id, name: unit.name },
        capability: capabilityRefOf(unit),
        stageKey: gate.stageKey,
        stageLabel: stage?.label ?? gate.stageKey,
        kind: gate.kind,
        ordinal: gate.ordinal,
        since: gate.openedAt,
        handlerUserId: !people
          ? null
          : gate.kind === 'delivery' && unit.taskId !== null
            ? (handlers.get(`${unit.taskId}\u0000${gate.instanceKey}`) ?? null)
            : unit.ownerUserId,
      }
    })

    const alerts = await alertsOf(request, target, query.alertsPage)
    const identities = await identitiesOf(sources, request, [
      ...waiting.map((row) => row.handlerUserId),
      request.only?.kind === 'owner' ? request.only.key : null,
    ])
    return {
      asOf,
      scope: echoOf(request, capability, null, onlyLabelOf(request.only, { identities })),
      viewerScope: request.viewerScope,
      identities,
      coverage: MEMORY_ENGINE_COVERAGE,
      counts: {
        running: listed.items.length - waitingUnits,
        waiting: waitingUnits,
        interrupted: interruptedRows.length,
        openAlerts: alerts.count,
      },
      longestWaitMs,
      waiting: { items: waiting, total: rounds.length, page: query.waitingPage, pageSize: size },
      alerts: {
        items: alerts.rows,
        total: alerts.count,
        page: query.alertsPage,
        pageSize: OBSERVATION_LIVE_PAGE_SIZE,
      },
    }
  }
}
