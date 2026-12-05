// RFC-630 design §7 (units/:type/:unitId) and proposal §5.4
// (design/RFC-630-observability-scope-aspect-navigation) — one task or case, with no window:
// its row, one set of measures, the same breakdowns the summary has (by stage, agent, model,
// cause and system kind), its stages, its whole course, every gate round (those of the tasks it
// started marked as such), the people's operations, its alerts and recovery events, and what the
// tasks it started spent.
//
// Not found (null, the route's 404): a unit that does not exist, that the caller may not see, of
// another type than the one asked for, or the host task of a digital employee's agent or script
// action (no unit, and part of none). The internal host task of a case's round redirects to the
// case (409). A workflow a digital employee runs as a tool is a workflow unit like any other.
//
// The "only" filters here are the five parts of a run; the measures, the course, the stages and
// the gate rounds are then those of the part.

import {
  observationDimensionsOf,
  observationGrain,
  type ObservationBreakdown,
  type ObservationCoverage,
  type ObservationOperationRow,
  type ObservationPartKind,
  type ObservationRecoveryRow,
  type ObservationUnitDetail,
  type ObservationUnitParams,
  type ObservationUnitQuery,
} from '@agent-workflow/shared'
import type { Actor } from '../ports/actor'
import { breakdownOf } from '../../domain/process/breakdown'
import { capabilityGroupKey, capabilityRefOf } from '../../domain/process/model'
import { partMeasuresOf, restrictToPart, specOfParts } from '../../domain/process/parts'
import {
  unitGateRoundsOf,
  unitInvokedOf,
  unitTimelineOf,
  type ChildRefOf,
} from '../../domain/process/unitView'
import { unitStageRows } from './kinds/workflow'
import type { ObservationRedirect } from './observationApi'
import { assertOnlyOffered, echoOf, identitiesOf, onlyLabelOf, requestOf } from './observationScope'
import { MEMORY_ENGINE_COVERAGE, type ScopeLoader } from './scopeLoader'
import { chunked, type ProcessSources } from './sources'
import { dataNoteOf } from './summaryBase'
import { alertTasksOf, observationAlertOf } from './unitAlerts'
import { unitRowOf } from './unitList'

export interface UnitDetailDeps {
  readonly sources: ProcessSources
  readonly loader: ScopeLoader
  readonly clock: () => number
  /** RFC-633: the statistics' coverage the envelope reports (lag, failed units); complete by default. */
  readonly coverage?: (now: number) => Promise<ObservationCoverage>
}

export function createUnitDetail(
  deps: UnitDetailDeps,
): (
  actor: Actor,
  params: ObservationUnitParams,
  query: ObservationUnitQuery,
) => Promise<ObservationUnitDetail | ObservationRedirect | null> {
  const { sources, loader } = deps
  return async function unit(actor, params, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, { type: params.type, ...query }, params.unitId)
    // At one unit only the parts of a run are offered (a stage not for an agent task).
    assertOnlyOffered(request)
    if (!request.readable) return null
    const { viewer, people, part, only } = request
    const found = await loader.unitRow(viewer, params.type, params.unitId)
    if (found === null) return null
    if ('redirect' in found) return { redirect: found.redirect }

    const load = await loader.assemble([found.row], 'full', asOf, { people })
    const item = load.items[0]
    if (item === undefined) return null
    const { facts } = item
    const unit = facts.unit
    const stages = load.stagesOf(capabilityGroupKey(unit))
    const parts = part === null ? [] : [part]
    const spec = specOfParts(parts, stages)
    const own = part === null ? facts : restrictToPart(facts, part, stages)
    const totals = partMeasuresOf([item], parts, stages, asOf)

    const breakdowns: Partial<Record<ObservationPartKind, ObservationBreakdown>> = {}
    const context = { units: [item], part, filtered: only !== null, stages, now: asOf }
    for (const dimension of observationDimensionsOf(request.position, only, request.viewerScope))
      breakdowns[dimension as ObservationPartKind] = breakdownOf(context, dimension)

    // The tasks it started: by reference, when the viewer may see them and they are units.
    const children = await loader.taskReferences(viewer, [
      ...facts.invoked.map((task) => task.taskId),
      ...facts.gates.flatMap((gate) => (gate.childTaskId === undefined ? [] : [gate.childTaskId])),
    ])
    const childRef: ChildRefOf = (taskId) => children.get(taskId)?.ref ?? null

    const taskIds = [...alertTasksOf([item]).keys()]
    const [alertRows, recoveryRows] = await Promise.all([
      chunked(taskIds, (chunk) => sources.alerts.alerts(chunk)),
      chunked(taskIds, (chunk) => sources.alerts.recoveryEvents(chunk)),
    ])
    const alerts = alertRows
      .sort(
        (a, b) =>
          Number(a.resolvedAt !== null) - Number(b.resolvedAt !== null) ||
          b.detectedAt - a.detectedAt ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      )
      .map((row) => observationAlertOf(row, unit))
    const recovery: ObservationRecoveryRow[] = recoveryRows
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((row) => ({ kind: row.kind, at: row.at }))
    const operations: ObservationOperationRow[] = [...facts.operations]
      .sort((a, b) => a.firstAt - b.firstAt || a.action.localeCompare(b.action))
      .map((operation) => ({
        action: operation.action,
        actorUserId: people ? operation.actorUserId : null,
        firstAt: operation.firstAt,
        lastAt: operation.lastAt,
      }))
    const gateRounds = unitGateRoundsOf({ facts: own, stages, childRef, people })

    const identities = await identitiesOf(sources, request, [
      unit.ownerUserId,
      ...gateRounds.map((round) => round.deciderUserId),
      ...operations.map((operation) => operation.actorUserId),
    ])
    return {
      asOf,
      scope: echoOf(
        request,
        capabilityRefOf(unit),
        { type: unit.type, id: params.unitId, name: unit.name, taskId: unit.taskId },
        onlyLabelOf(only, { stages, facts: [facts], identities }),
      ),
      viewerScope: request.viewerScope,
      identities,
      // One unit is read from its live facts: nothing of it waits for the projection.
      coverage: (await deps.coverage?.(asOf)) ?? MEMORY_ENGINE_COVERAGE,
      unit: unitRowOf(item, load, people),
      note: {
        ...dataNoteOf([item]),
        usageLowerBound: totals.incompleteCalls > 0,
        unpriced: totals.unpricedCalls > 0,
      },
      grain: observationGrain(request.position, only),
      runsAre: spec.runsAre,
      totals,
      invoked: unitInvokedOf(own, (taskId) => children.get(taskId) ?? null),
      breakdowns,
      stages: unitStageRows(stages, own, asOf),
      timeline: unitTimelineOf({ facts: own, stages, childRef }),
      gateRounds,
      operations,
      alerts,
      recovery,
    }
  }
}
