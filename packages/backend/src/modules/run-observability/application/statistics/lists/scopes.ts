// RFC-633 §8.8 — the scope picker read from the projection: each type with the units that started
// in the window and its capabilities (named, the deleted ones flagged), counted over every unit;
// calls for the platform type, by system kind; with one capability its newest units and the
// revisions its units ran. It answers what `observationQueries.ts` `createScopeList` (RFC-630)
// answers, without its limit. Whether a capability exists and what it is called now is read live
// (design §2.2 #10): a workflow's and an employee's names through their directories and facts,
// a workgroup's and an agent's frozen on their newest task.

import {
  OBSERVATION_NO_CAPABILITY,
  OBSERVATION_RECENT_UNITS,
  OBSERVATION_TYPES,
  processSystemWorkOfCall,
  type ObservationCapabilityRef,
  type ObservationScopes,
  type ObservationScopesQuery,
  type ObservationType,
} from '@agent-workflow/shared'
import type { Actor } from '../../ports/actor'
import { requestOf } from '../../process/observationScope'
import { tasklessScopeOf } from '../../process/scopeLoader'
import { chunked, workflowNamesOf, type ProcessSources } from '../../process/sources'
import { coveredWindow, scopeKeyOf } from '../coverage'
import { LIST_UNIT_TYPES, windowPhase } from './listCommon'
import type { ListCapabilityCount, ListCoverage, ListScope, ScopeListQueries } from './ports'

export interface ProjectedScopesDeps {
  readonly sources: Pick<ProcessSources, 'workflowNames' | 'employees' | 'calls'>
  readonly queries: ScopeListQueries
  readonly coverage: ListCoverage
  readonly clock: () => number
}

type CountedRef = ObservationCapabilityRef & { readonly units: number }

/** Most units first, then by name, then by id (`observationQueries.ts` `byUnits`). */
export const byUnits = (a: CountedRef, b: CountedRef): number =>
  b.units - a.units || (a.name ?? '').localeCompare(b.name ?? '') || a.id.localeCompare(b.id)

export function createProjectedScopes(
  deps: ProjectedScopesDeps,
): (actor: Actor, query: ObservationScopesQuery) => Promise<ObservationScopes> {
  const { sources, queries } = deps
  return async function scopes(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    const { viewer, position } = request
    const coverage = await deps.coverage(asOf, scopeKeyOf(position))
    const covered = coveredWindow({ from: query.from, to: query.to }, coverage, asOf)
    const window = { from: covered.from, to: covered.to }
    const unitType = position.type === null || position.type === 'platform' ? null : position.type
    const oneCapability = position.type !== null && position.capability !== null
    const versioned = position.type === 'workflow' || position.type === 'digital-employee'
    const empty: ObservationScopes = {
      asOf,
      from: query.from,
      to: query.to,
      viewerScope: request.viewerScope,
      coverage,
      types: OBSERVATION_TYPES.map((type) => ({ type, units: 0, capabilities: [] })),
      recentUnits: oneCapability && position.type !== 'platform' ? [] : null,
      revisions: oneCapability && versioned ? [] : null,
    }
    if (!request.readable) return empty

    const everything: ListScope = {
      types: LIST_UNIT_TYPES,
      capability: null,
      attribute: null,
      viewer,
    }
    const [groups, platform] = await Promise.all([
      queries.capabilities(everything, window),
      // Calls that belong to no task are not projected: the call ledger counts them in the window.
      sources.calls.aggregate(
        { scope: tasklessScopeOf(viewer), from: window.from, to: window.to },
        'kind',
      ),
    ])
    // A workflow's name is read live; an employee's is its current one; the others are frozen.
    const [workflowNames, cases] = await Promise.all([
      workflowNamesOf(
        sources,
        groups.filter((group) => group.type === 'workflow').map((group) => group.capability),
      ),
      chunked(
        groups
          .filter((group) => group.type === 'digital-employee')
          .map((group) => group.newest.unitId),
        async (chunk) => [...(await sources.employees.casesByIds(chunk))],
      ),
    ])
    const employeeNames = new Map(cases.map((row) => [row.caseId, row.employeeName]))
    const refOf = (group: ListCapabilityCount): ObservationCapabilityRef => {
      const sourceless = group.capability === OBSERVATION_NO_CAPABILITY
      const frozen =
        group.type === 'agent' && group.capability.startsWith('~')
          ? group.capability.slice(1)
          : null
      const employeeName =
        group.type === 'digital-employee' ? (employeeNames.get(group.newest.unitId) ?? null) : null
      const known =
        group.type === 'digital-employee'
          ? employeeName !== null && employeeName !== ''
            ? employeeName
            : null
          : group.newestFrozenName
      const name =
        group.type === 'workflow'
          ? sourceless
            ? null
            : (workflowNames.get(group.capability) ?? null)
          : sourceless
            ? null
            : (frozen ?? known)
      return {
        type: group.type,
        id: group.capability,
        name,
        deleted: !sourceless && frozen === null && name === null,
      }
    }

    const kinds = new Map<string, number>()
    for (const row of platform) {
      const kind = processSystemWorkOfCall(row.key)
      kinds.set(kind, (kinds.get(kind) ?? 0) + row.calls)
    }
    const types = OBSERVATION_TYPES.map((type: ObservationType) => {
      if (type === 'platform') {
        const capabilities = [...kinds].map(([id, calls]) => ({
          type,
          id,
          name: null,
          deleted: false,
          units: calls,
        }))
        return {
          type,
          units: capabilities.reduce((sum, entry) => sum + entry.units, 0),
          capabilities: capabilities.sort(byUnits),
        }
      }
      const capabilities = groups
        .filter((group) => group.type === type)
        .map((group) => ({ ...refOf(group), units: group.units }))
        .sort(byUnits)
      return {
        type,
        units: capabilities.reduce((sum, entry) => sum + entry.units, 0),
        capabilities,
      }
    })

    let recentUnits: ObservationScopes['recentUnits'] = empty.recentUnits
    let revisions: ObservationScopes['revisions'] = empty.revisions
    if (unitType !== null && position.capability !== null) {
      // The capability's own units, newest first: the picker and the revision split read them.
      const own: ListScope = {
        types: [unitType],
        capability: position.capability,
        attribute: null,
        viewer,
      }
      const [recent, seen] = await Promise.all([
        queries.newest(own, windowPhase(window), OBSERVATION_RECENT_UNITS),
        versioned ? queries.revisions(own, window) : Promise.resolve(null),
      ])
      recentUnits = recent.map((unit) => ({
        id: unit.unitId,
        name: unit.name,
        startedAt: unit.startedAt,
        status: unit.status,
        ...(unit.archived ? { archived: true } : {}),
      }))
      if (seen !== null) revisions = [...seen].sort((a, b) => b.revision - a.revision)
    }
    return { ...empty, types, recentUnits, revisions }
  }
}
