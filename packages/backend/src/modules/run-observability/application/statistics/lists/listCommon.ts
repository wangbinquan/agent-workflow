// RFC-633 §8.5–§8.9 — what the list use cases share: the scope a request reads, the names a page
// shows (a workflow's and an employee's read live, the others frozen on the task — design
// §2.2 #2c, #10), the names the capability echo is looked up with, and the order rows are
// listed in.

import type { ObservationCapabilityRef, ObservationUnitType } from '@agent-workflow/shared'
import { PROJECTION_UNIT_TYPES } from '../../../domain/projection/vocabulary'
import type { ProjectedUnitType } from '../../../domain/projection/rows'
import { scopeTargetOf, type ObservationRequest } from '../../process/observationScope'
import { chunked, workflowNamesOf, type ProcessSources } from '../../process/sources'
import type { ListPhase, ListScope, ListSeen, ListUnitRef, ListVariant, ListWindow } from './ports'

/** The four unit types, in the projection's order. */
export const LIST_UNIT_TYPES: readonly ProjectedUnitType[] = PROJECTION_UNIT_TYPES

/** The units a request reads: its position, its run attribute, its viewer. */
export function listScopeOf(request: ObservationRequest): ListScope {
  const target = scopeTargetOf(request.position)
  return {
    types: !request.readable ? [] : target.type === null ? LIST_UNIT_TYPES : [target.type],
    capability: target.capability,
    attribute: request.attribute,
    viewer: request.viewer,
  }
}

/** The units that started in a window, of any status. */
export const windowPhase = (window: ListWindow): ListPhase => ({ kind: 'window', window })

/** Rows keyed by member: the raw ones for a viewer who may see people, the folded ones otherwise. */
export const variantOf = (people: boolean): ListVariant => (people ? 'raw' : 'folded')

/** Newest first: start, then id (`scopeLoader.ts` `newestFirst`). */
export function newestFirst(
  a: Pick<ListUnitRef, 'startedAt' | 'unitId'>,
  b: Pick<ListUnitRef, 'startedAt' | 'unitId'>,
): number {
  const delta = b.startedAt - a.startedAt
  if (delta !== 0) return delta
  return a.unitId < b.unitId ? 1 : a.unitId > b.unitId ? -1 : 0
}

/** The capability names of units, as the page shows them. */
export interface UnitNames {
  nameOf(
    unit: Pick<ListUnitRef, 'unitId' | 'type' | 'subjectId' | 'subjectNameFrozen'>,
  ): string | null
}

/**
 * Names of the units' capabilities: a workflow's current name, an employee's current name (null
 * when the workflow or the employee no longer exists), the name frozen on a workgroup or agent task.
 */
export async function unitNamesOf(
  sources: Pick<ProcessSources, 'workflowNames' | 'employees'>,
  units: readonly ListUnitRef[],
): Promise<UnitNames> {
  const workflowIds = units.flatMap((unit) =>
    unit.type === 'workflow' && unit.subjectId !== null ? [unit.subjectId] : [],
  )
  const caseIds = units.flatMap((unit) => (unit.type === 'digital-employee' ? [unit.unitId] : []))
  const [workflows, cases] = await Promise.all([
    workflowNamesOf(sources, workflowIds),
    chunked(caseIds, async (chunk) => [...(await sources.employees.casesByIds(chunk))]),
  ])
  const employees = new Map(cases.map((row) => [row.caseId, row.employeeName]))
  return {
    nameOf(unit) {
      if (unit.type === 'workflow')
        return unit.subjectId === null ? null : (workflows.get(unit.subjectId) ?? null)
      if (unit.type === 'digital-employee') return employees.get(unit.unitId) ?? null
      return unit.subjectNameFrozen
    },
  }
}

/** `capabilityRefOf`: a unit whose source id names nothing known any more ran a deleted capability. */
export function capabilityRefOfUnit(
  unit: Pick<ListUnitRef, 'type' | 'capability' | 'subjectId'>,
  name: string | null,
): ObservationCapabilityRef {
  return {
    type: unit.type,
    id: unit.capability,
    name,
    deleted: unit.subjectId !== null && unit.subjectId !== '' && name === null,
  }
}

/**
 * The names the units read so far know a capability by, newest first, as `capabilityRef` takes
 * them (`scopeLoader.ts`): none when no unit was read; a case's employee by its current name; a
 * workgroup or agent by the newest name frozen on its tasks. A workflow's is read live there.
 */
export async function seenNamesOf(
  sources: Pick<ProcessSources, 'employees'>,
  type: ObservationUnitType,
  seen: readonly ListSeen[],
): Promise<(string | null)[]> {
  if (seen.every((entry) => entry.units === 0)) return []
  if (type === 'digital-employee') {
    const newest = seen.find((entry) => entry.newest !== null)?.newest ?? null
    if (newest === null) return [null]
    const [row] = await sources.employees.casesByIds([newest.unitId])
    return [row?.employeeName ?? null]
  }
  // The first list read wins (`[...open.rows, ...interrupted.rows]`), then the next.
  return [seen.find((entry) => entry.newestNamed !== null)?.newestNamed?.name ?? null]
}

/** The whole of time, as a list phase: the units a capability ever had. */
export const EVER_PHASE: ListPhase = {
  kind: 'window',
  window: { from: 0, to: Number.MAX_SAFE_INTEGER },
}

/**
 * The units a capability is known by: those the read is about, or — when it has none there —
 * those it ever had. A capability whose units all lie outside the window is still a capability
 * (archived units count: their tasks are gone and the projection is their only record, design
 * §7.3): its list is empty, not "not found" — as its summary is.
 */
export async function seenOfCapability(
  seen: (phase: ListPhase) => Promise<ListSeen>,
  phase: ListPhase,
): Promise<ListSeen> {
  const found = await seen(phase)
  return found.units > 0 ? found : await seen(EVER_PHASE)
}

/**
 * A page of `pageSize` rows starting at the one-based `page`. A page number far past the end (the
 * query accepts any integer) is an offset past the end, never one the engines cannot take: such a
 * page is empty, not an error.
 */
export const offsetOf = (page: number, pageSize: number): number =>
  Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, (Math.trunc(page) - 1) * pageSize))
