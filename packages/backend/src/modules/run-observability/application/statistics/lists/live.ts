// RFC-633 §8.6 (proposal §4.5) — "right now" (当前) read from the projection: the units of a scope
// that have not ended, whenever they started, and are not archived — counted exactly — the gate
// rounds still waiting for a person, oldest first, and the unresolved alerts, newest first, each a
// page at a time. It answers what `application/process/liveState.ts` (RFC-630) answers for the
// same request, without its limits:
//
//   - a unit counts once: waiting when its status says a person has to act or one of its own
//     rounds is open, running otherwise (queued ones included); interrupted ones on their own;
//   - a waiting round is the unit's own; rounds that opened at the same moment are ordered by unit
//     and instance (`localeCompare`, as before), so the pages never overlap; its stage is named
//     from the catalogue of the page's units; who handles it is the member a workgroup delivery is
//     assigned to, of any other round the unit's owner — nobody for a viewer who may not see people;
//   - alerts are those of the scope's units (a task that is no unit has none here, as before);
//   - "how long the oldest has waited" is computed now; "right now" has no window: it gives numbers
//     once every unit that has not ended has been projected (design §6, `unfinishedProjected`).
//
// A filter of whole runs (origin, owner, version) narrows the units; a part of each run has no
// "right now" (422).

import {
  OBSERVATION_LIVE_PAGE_SIZE,
  type ObservationAlert,
  type ObservationCapabilityRef,
  type ObservationLive,
  type ObservationLiveQuery,
  type ObservationWaitingRow,
} from '@agent-workflow/shared'
import type { Actor } from '../../ports/actor'
import { observationUnsupported } from '../../process/observationApi'
import {
  assertOnlyOffered,
  bareCapabilityOf,
  echoOf,
  identitiesOf,
  onlyLabelOf,
  requestOf,
  scopeTargetOf,
} from '../../process/observationScope'
import type { ScopeLoader } from '../../process/scopeLoader'
import { chunked, type ProcessSources } from '../../process/sources'
import { observationNotCovered, scopeKeyOf } from '../coverage'
import {
  capabilityRefOfUnit,
  listScopeOf,
  offsetOf,
  seenNamesOf,
  unitNamesOf,
  variantOf,
} from './listCommon'
import type { ListCoverage, ListOpenRound, ListUnitRef, LiveQueries } from './ports'
import { catalogueOf, type StageCatalogues } from './stageCatalogues'

/** Who an open workgroup delivery waits on, by `${taskId}\u0000${assignmentId}`. */
export interface DeliveryHandlers {
  handlersOf(taskIds: readonly string[]): Promise<ReadonlyMap<string, string | null>>
}

/**
 * The member each open delivery is assigned to, by the delivery's assignment, read through the
 * workgroup facts (`liveState.ts` `deliveryHandlersOf`): "right now" lists no archived unit, so
 * the facts of every unit it shows are there.
 */
export function createDeliveryHandlers(
  sources: Pick<ProcessSources, 'workgroups'>,
): DeliveryHandlers {
  return {
    async handlersOf(taskIds) {
      const handlers = new Map<string, string | null>()
      const unique = [...new Set(taskIds)]
      if (unique.length === 0) return handlers
      const [assignments, rosters] = await Promise.all([
        chunked(unique, async (chunk) => [...(await sources.workgroups.assignments(chunk))]),
        chunked(unique, async (chunk) => [...(await sources.workgroups.rosters(chunk))]),
      ])
      const members = new Map<string, string | null>()
      for (const roster of rosters)
        for (const member of roster.members)
          members.set(`${roster.taskId}\u0000${member.id}`, member.userId)
      for (const assignment of assignments)
        handlers.set(
          `${assignment.taskId}\u0000${assignment.assignmentId}`,
          assignment.assigneeMemberId === null
            ? null
            : (members.get(`${assignment.taskId}\u0000${assignment.assigneeMemberId}`) ?? null),
        )
      return handlers
    },
  }
}

/** Oldest first; ties by unit, then by instance (`liveState.ts` `openRoundsOf`). */
export const roundOrder = (a: ListOpenRound, b: ListOpenRound): number =>
  a.openedAt - b.openedAt ||
  a.unit.unitId.localeCompare(b.unit.unitId) ||
  a.instanceKey.localeCompare(b.instanceKey)

export interface ProjectedLiveDeps {
  readonly sources: Pick<ProcessSources, 'identities' | 'workflowNames' | 'employees'>
  readonly loader: Pick<ScopeLoader, 'capabilityRef'>
  readonly queries: LiveQueries
  readonly catalogues: StageCatalogues
  readonly handlers: DeliveryHandlers
  readonly coverage: ListCoverage
  readonly clock: () => number
}

export function createProjectedLive(
  deps: ProjectedLiveDeps,
): (actor: Actor, query: ObservationLiveQuery) => Promise<ObservationLive | null> {
  const { sources, queries } = deps
  return async function live(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    assertOnlyOffered(request)
    // design §7 (RFC-630): "right now" is not shown for a part of each run.
    if (request.part !== null) throw observationUnsupported('live-part')
    const { viewer, people, position } = request
    const pageSize = OBSERVATION_LIVE_PAGE_SIZE
    const waitingPage = query.waitingPage
    const alertsPage = query.alertsPage
    const coverage = await deps.coverage(asOf, scopeKeyOf(position))
    // Design §6: until every unit that has not ended was projected, "right now" would miss some.
    if (!coverage.unfinishedProjected) throw observationNotCovered(coverage, 'unfinished')

    const zeros = async (capability: ObservationCapabilityRef | null): Promise<ObservationLive> => {
      const identities = await identitiesOf(sources, request, [
        request.only?.kind === 'owner' ? request.only.key : null,
      ])
      return {
        asOf,
        scope: echoOf(request, capability, null, onlyLabelOf(request.only, { identities })),
        viewerScope: request.viewerScope,
        identities,
        coverage,
        counts: { running: 0, waiting: 0, interrupted: 0, openAlerts: 0 },
        longestWaitMs: null,
        waiting: { items: [], total: 0, page: waitingPage, pageSize },
        alerts: { items: [], total: 0, page: alertsPage, pageSize },
      }
    }
    // Calls that belong to no task have no units and no alerts.
    if (position.type === 'platform')
      return await zeros(
        position.capability === null
          ? null
          : { type: 'platform', id: position.capability, name: null, deleted: false },
      )
    if (!request.readable) return await zeros(bareCapabilityOf(position))

    const scope = listScopeOf(request)
    const target = scopeTargetOf(position)
    let capability: ObservationCapabilityRef | null = null
    if (target.type !== null && position.capability !== null) {
      // The open units, then the interrupted ones: by them the capability exists and is named.
      const unfiltered = { ...scope, attribute: null }
      const [open, interrupted] = await Promise.all([
        queries.seen(unfiltered, { kind: 'open' }),
        queries.seen(unfiltered, { kind: 'interrupted' }),
      ])
      capability = await deps.loader.capabilityRef(
        viewer,
        target.type,
        position.capability,
        await seenNamesOf(sources, target.type, [open, interrupted]),
      )
      if (capability === null) return null
    }

    const variant = variantOf(people)
    const waitingOffset = offsetOf(waitingPage, pageSize)
    const [counts, oldest, rounds, alertRows] = await Promise.all([
      queries.counts(scope),
      queries.oldestOpenRound(scope, variant),
      queries.openRounds(scope, variant, { offset: waitingOffset, limit: pageSize }),
      queries.openAlerts(scope, { offset: offsetOf(alertsPage, pageSize), limit: pageSize }),
    ])
    // The adapter returns every round tied with the ends of the page: order them, then cut.
    const start = Math.max(0, waitingOffset - rounds.before)
    const shown = [...rounds.rows].sort(roundOrder).slice(start, start + pageSize)

    const units = new Map<string, ListUnitRef>()
    for (const round of shown) units.set(round.unit.unitId, round.unit)
    const named = new Map(units)
    for (const row of alertRows) named.set(row.unit.unitId, row.unit)
    const deliveries = shown.filter(
      (round) => round.kind === 'delivery' && round.unit.unitKind === 'task',
    )
    const [names, catalogue, handlers] = await Promise.all([
      unitNamesOf(sources, [...named.values()]),
      units.size === 0
        ? Promise.resolve(catalogueOf(new Map()))
        : deps.catalogues.of([...units.values()], { people }),
      people && deliveries.length > 0
        ? deps.handlers.handlersOf(deliveries.map((round) => round.unit.unitId))
        : Promise.resolve(new Map<string, string | null>()),
    ])
    const waiting: ObservationWaitingRow[] = shown.map((round) => {
      const unit = round.unit
      return {
        unit: { type: unit.type, id: unit.unitId, name: unit.name },
        capability: capabilityRefOfUnit(unit, names.nameOf(unit)),
        stageKey: round.stageKey,
        stageLabel: catalogue.label(unit, round.stageKey) ?? round.stageKey,
        kind: round.kind,
        ordinal: round.ordinal,
        since: round.openedAt,
        handlerUserId: !people
          ? null
          : round.kind === 'delivery' && unit.unitKind === 'task'
            ? (handlers.get(`${unit.unitId}\u0000${round.instanceKey}`) ?? null)
            : unit.ownerUserId,
      }
    })
    const alerts: ObservationAlert[] = alertRows.map((row) => ({
      id: row.id,
      rule: row.rule,
      severity: row.severity,
      detectedAt: row.detectedAt,
      resolvedAt: row.resolvedAt,
      unit: { type: row.unit.type, id: row.unit.unitId, name: row.unit.name },
      capabilityName: names.nameOf(row.unit),
    }))
    const identities = await identitiesOf(sources, request, [
      ...waiting.map((row) => row.handlerUserId),
      request.only?.kind === 'owner' ? request.only.key : null,
    ])
    return {
      asOf,
      scope: echoOf(request, capability, null, onlyLabelOf(request.only, { identities })),
      viewerScope: request.viewerScope,
      identities,
      coverage,
      counts,
      longestWaitMs: oldest === null ? null : Math.max(0, asOf - oldest),
      waiting: { items: waiting, total: rounds.total, page: waitingPage, pageSize },
      alerts: { items: alerts, total: counts.openAlerts, page: alertsPage, pageSize },
    }
  }
}
