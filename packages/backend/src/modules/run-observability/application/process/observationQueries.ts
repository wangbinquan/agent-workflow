// RFC-630 design §7 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the read
// use cases of the observation page behind `ObservationQueries`: one scope (everything, one
// capability type, one capability, one task or case), one optional "only" filter, one window.
//
//   scopes     — unit counts per type and capability, for the scope picker (here);
//   summary    — observationSummary.ts;   units      — unitList.ts;
//   calls,
//   unitCalls  — callRows.ts;             unit       — unitDetail.ts;
//   live       — liveState.ts;            actual     — actualSpend.ts (delegated).
//
// They share one scope loader (scopeLoader.ts) and one reading of the request (observationScope.ts).
// What a caller may see follows its scope: an account that may read every task sees every unit;
// any other account sees the units it owns or takes part in and no per-person detail; an account
// that may read no task gets empty answers.

import {
  OBSERVATION_NO_CAPABILITY,
  OBSERVATION_RECENT_UNITS,
  OBSERVATION_TYPES,
  processSystemWorkOfCall,
  type ObservationCapabilityRef,
  type ObservationCoverage,
  type ObservationScopes,
  type ObservationScopesQuery,
  type ObservationType,
  type ObservationUnitType,
} from '@agent-workflow/shared'
import type { Actor } from '../ports/actor'
import type { ActualSpend } from './actualSpend'
import { createCallTables } from './callRows'
import { createLiveState } from './liveState'
import type { ObservationQueries } from './observationApi'
import { createSummaryQuery } from './observationSummary'
import { requestOf, scopeTargetOf } from './observationScope'
import {
  MEMORY_ENGINE_COVERAGE,
  MEMORY_ENGINE_UNIT_LIMIT,
  createScopeLoader,
  scopeRowAttributes,
  scopeRowCapability,
  scopeRowId,
  scopeRowName,
  scopeRowStart,
  scopeRowStatus,
  scopeRowSubjectName,
  scopeRowType,
  tasklessScopeOf,
  type ScopeLoader,
} from './scopeLoader'
import { workflowNamesOf, type ProcessSources } from './sources'
import { createUnitDetail } from './unitDetail'
import { createUnitList } from './unitList'

export function createObservationQueries(deps: {
  readonly sources: ProcessSources
  readonly actual: ActualSpend
  readonly clock?: () => number
  /** RFC-633: the statistics' coverage one unit's detail reports (complete by default). */
  readonly coverage?: (now: number) => Promise<ObservationCoverage>
}): ObservationQueries {
  const clock = deps.clock ?? Date.now
  const loader = createScopeLoader(deps.sources)
  const context = { sources: deps.sources, loader, clock }
  const unitContext =
    deps.coverage === undefined ? context : { ...context, coverage: deps.coverage }
  const tables = createCallTables(context)
  return {
    scopes: createScopeList(context),
    summary: createSummaryQuery(context),
    units: createUnitList(context),
    calls: (actor, query) => tables.calls(actor, query),
    unit: createUnitDetail(unitContext),
    unitCalls: (actor, params, query) => tables.unitCalls(actor, params, query),
    live: createLiveState(context),
    actual: (actor, query) => deps.actual.actual(actor, query),
  }
}

interface CapabilityCount {
  readonly type: ObservationUnitType
  readonly id: string
  /** The names the units know it by, newest first. */
  readonly names: (string | null)[]
  units: number
}

/**
 * design §7 `scopes` — what the scope picker offers in the window: each type with its unit count
 * and its capabilities (with names, the deleted ones flagged); calls for the platform type, by
 * system kind. With a capability: its newest units, and the revisions seen (workflows and
 * digital employees). Counts cover the newest units up to the summary's limit.
 */
function createScopeList(deps: {
  readonly sources: ProcessSources
  readonly loader: ScopeLoader
  readonly clock: () => number
}): (actor: Actor, query: ObservationScopesQuery) => Promise<ObservationScopes> {
  const { sources, loader } = deps
  return async function scopes(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    const { viewer, position } = request
    const window = { from: query.from, to: query.to }
    const oneCapability = position.type !== null && position.capability !== null
    const versioned = position.type === 'workflow' || position.type === 'digital-employee'
    const empty: ObservationScopes = {
      asOf,
      from: query.from,
      to: query.to,
      viewerScope: request.viewerScope,
      coverage: MEMORY_ENGINE_COVERAGE,
      types: OBSERVATION_TYPES.map((type) => ({ type, units: 0, capabilities: [] })),
      recentUnits: oneCapability && position.type !== 'platform' ? [] : null,
      revisions: oneCapability && versioned ? [] : null,
    }
    if (!request.readable) return empty

    const [found, platform] = await Promise.all([
      loader.windowRows(viewer, { type: null, capability: null }, window, MEMORY_ENGINE_UNIT_LIMIT),
      sources.calls.aggregate({ scope: tasklessScopeOf(viewer), ...window }, 'kind'),
    ])
    const counts = new Map<string, CapabilityCount>()
    for (const row of found.rows) {
      const type = scopeRowType(row)
      const id = scopeRowCapability(row)
      const key = `${type}:${id}`
      const entry = counts.get(key) ?? { type, id, names: [], units: 0 }
      entry.units++
      entry.names.push(scopeRowSubjectName(row))
      counts.set(key, entry)
    }
    // A workflow's name is read live; the others travel with their units.
    const workflowNames = await workflowNamesOf(
      sources,
      [...counts.values()].filter((entry) => entry.type === 'workflow').map((entry) => entry.id),
    )
    const refOf = (entry: CapabilityCount): ObservationCapabilityRef => {
      const sourceless = entry.id === OBSERVATION_NO_CAPABILITY
      const frozen = entry.type === 'agent' && entry.id.startsWith('~') ? entry.id.slice(1) : null
      const name =
        entry.type === 'workflow'
          ? sourceless
            ? null
            : (workflowNames.get(entry.id) ?? null)
          : sourceless
            ? null
            : (frozen ?? entry.names.find((value) => value !== null && value !== '') ?? null)
      return {
        type: entry.type,
        id: entry.id,
        name,
        deleted: !sourceless && frozen === null && name === null,
      }
    }
    const byUnits = (
      a: ObservationCapabilityRef & { readonly units: number },
      b: ObservationCapabilityRef & { readonly units: number },
    ) => b.units - a.units || (a.name ?? '').localeCompare(b.name ?? '') || a.id.localeCompare(b.id)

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
      const capabilities = [...counts.values()]
        .filter((entry) => entry.type === type)
        .map((entry) => ({ ...refOf(entry), units: entry.units }))
        .sort(byUnits)
      return {
        type,
        units: capabilities.reduce((sum, entry) => sum + entry.units, 0),
        capabilities,
      }
    })

    let recentUnits: ObservationScopes['recentUnits'] = empty.recentUnits
    let revisions: ObservationScopes['revisions'] = empty.revisions
    if (oneCapability && position.type !== 'platform') {
      // The capability's own units, newest first: the picker and the revision split read them.
      const own = await loader.windowRows(
        viewer,
        scopeTargetOf(position),
        window,
        MEMORY_ENGINE_UNIT_LIMIT,
      )
      recentUnits = own.rows.slice(0, OBSERVATION_RECENT_UNITS).map((row) => ({
        id: scopeRowId(row),
        name: scopeRowName(row),
        startedAt: scopeRowStart(row),
        status: scopeRowStatus(row),
      }))
      if (versioned) {
        const seen = new Map<number, number>()
        for (const row of own.rows) {
          const revision = scopeRowAttributes(row).subjectRevision
          if (revision !== null) seen.set(revision, (seen.get(revision) ?? 0) + 1)
        }
        revisions = [...seen]
          .map(([revision, units]) => ({ revision, units }))
          .sort((a, b) => b.revision - a.revision)
      }
    }
    return { ...empty, types, recentUnits, revisions }
  }
}
