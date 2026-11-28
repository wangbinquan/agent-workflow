// RFC-630 design §7 detail 2 (design/RFC-630-observability-scope-aspect-navigation/design.md;
// proposal §5.7) — the list of the tasks and cases of a scope.
//
// `all`, `succeeded`, `failed` and `canceled` read the units that started in the window (at
// most the summary's limit); `running` and `waiting` read the units that have not ended,
// whenever they started (at most the live limit), and split them by "a person has to act" (the
// task's status says so, or one of its own gate rounds is open); `interrupted` reads the
// interrupted tasks. Search, sorting and paging happen on the rows read: sorting by start or by
// lead time needs no usage and assembles only the page; sorting by cost or by interventions
// assembles every matching row (list depth) first. A filter of whole runs (origin, owner,
// version) filters the rows; a filter on a part of each run has no unit list (422).

import {
  OBSERVATION_LIVE_LIMIT,
  OBSERVATION_UNIT_LIMIT,
  OBSERVATION_UNIT_PAGE_SIZE,
  type ObservationCapabilityRef,
  type ObservationLabel,
  type ObservationUnitPage,
  type ObservationUnitRow,
  type ObservationUnitsQuery,
} from '@agent-workflow/shared'
import type { Actor } from '@/auth/actor'
import { stageLabels } from '../../domain/process/stages'
import type { ProcessUnitNumbers } from '../../domain/process/unitSummary'
import { observationUnitRowOf } from '../../domain/process/unitView'
import { employeeStagesOf } from './kinds/employee'
import { observationUnsupported } from './observationApi'
import {
  assertOnlyOffered,
  bareCapabilityOf,
  echoOf,
  identitiesOf,
  onlyLabelOf,
  requestOf,
  scopeTargetOf,
  withAttribute,
} from './observationScope'
import {
  scopeRowAttributes,
  scopeRowId,
  scopeRowLeadMs,
  scopeRowName,
  scopeRowStart,
  scopeRowStatus,
  scopeRowSubjectName,
  type ScopeLoad,
  type ScopeLoader,
  type ScopeRow,
  type ScopeRows,
} from './scopeLoader'
import type { ProcessSources } from './sources'

export interface UnitListDeps {
  readonly sources: ProcessSources
  readonly loader: ScopeLoader
  readonly clock: () => number
}

/** The row of a unit; who started it only for a viewer who may see per-person detail. */
export function unitRowOf(
  item: ProcessUnitNumbers,
  load: Pick<ScopeLoad, 'extrasOf'>,
  people: boolean,
): ObservationUnitRow {
  const row = observationUnitRowOf(item, load.extrasOf(item.facts.unit.id))
  return people ? row : { ...row, ownerUserId: null }
}

/** Labels of the rework work items the rows refer to (digital employees). */
function reworkLabelsOf(
  load: ScopeLoad,
  rows: readonly ObservationUnitRow[],
): Record<string, ObservationLabel> {
  const used = new Set(rows.flatMap((row) => row.rework.map((item) => item.key)))
  if (used.size === 0) return {}
  const labels: Record<string, ObservationLabel> = {}
  for (const manifest of load.employee.manifests.values())
    for (const [key, label] of Object.entries(stageLabels(employeeStagesOf(manifest))))
      if (used.has(key) && !(key in labels)) labels[key] = label
  return labels
}

export function createUnitList(
  deps: UnitListDeps,
): (actor: Actor, query: ObservationUnitsQuery) => Promise<ObservationUnitPage | null> {
  const { sources, loader } = deps
  return async function units(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    assertOnlyOffered(request)
    // A part of each run has no list of units: the calls are its records.
    if (request.part !== null) throw observationUnsupported('only-not-allowed')
    const { viewer, people, position } = request
    const pageSize = OBSERVATION_UNIT_PAGE_SIZE
    const page = query.page
    const answer = (input: {
      readonly capability: ObservationCapabilityRef | null
      readonly items: readonly ObservationUnitRow[]
      readonly total: number
      readonly truncated: boolean
      readonly stageLabels: Readonly<Record<string, ObservationLabel>>
    }): Promise<ObservationUnitPage> =>
      identitiesOf(sources, request, [
        ...input.items.map((row) => row.ownerUserId),
        request.only?.kind === 'owner' ? request.only.key : null,
      ]).then((identities) => ({
        asOf,
        scope: echoOf(request, input.capability, null, onlyLabelOf(request.only, { identities })),
        viewerScope: request.viewerScope,
        identities,
        from: query.from,
        to: query.to,
        items: input.items,
        total: input.total,
        page,
        pageSize,
        truncated: input.truncated,
        stageLabels: input.stageLabels,
      }))
    const nothing = { items: [], total: 0, truncated: false, stageLabels: {} } as const

    // Calls that belong to no task have no units.
    if (position.type === 'platform')
      return answer({
        capability:
          position.capability === null
            ? null
            : { type: 'platform', id: position.capability, name: null, deleted: false },
        ...nothing,
      })
    if (!request.readable) return answer({ capability: bareCapabilityOf(position), ...nothing })

    const target = scopeTargetOf(position)
    const status = query.status
    const found: ScopeRows =
      status === 'running' || status === 'waiting'
        ? await loader.activeRows(viewer, target, 'open', OBSERVATION_LIVE_LIMIT)
        : status === 'interrupted'
          ? await loader.activeRows(viewer, target, 'interrupted', OBSERVATION_LIVE_LIMIT)
          : await loader.windowRows(
              viewer,
              target,
              { from: query.from, to: query.to },
              OBSERVATION_UNIT_LIMIT,
            )

    let capability: ObservationCapabilityRef | null = null
    if (target.type !== null && position.capability !== null) {
      capability = await loader.capabilityRef(
        viewer,
        target.type,
        position.capability,
        found.rows.map(scopeRowSubjectName),
      )
      if (capability === null) return null
    }

    const q = query.q?.toLocaleLowerCase()
    let rows: ScopeRow[] = withAttribute(found.rows, request.attribute, scopeRowAttributes).filter(
      (row) =>
        (status !== 'succeeded' && status !== 'failed' && status !== 'canceled') ||
        scopeRowStatus(row) === status,
    )
    if (q !== undefined)
      rows = rows.filter(
        (row) =>
          scopeRowName(row).toLocaleLowerCase().includes(q) ||
          scopeRowId(row).toLocaleLowerCase().includes(q),
      )

    // Running and waiting are told apart by the units' own gate rounds; cost and interventions
    // need usage: those assemble every matching row (list depth).
    let assembled: ScopeLoad | null = null
    const needsFacts =
      status === 'running' ||
      status === 'waiting' ||
      query.sort === 'cost' ||
      query.sort === 'interventions'
    if (needsFacts) {
      assembled = await loader.assemble(rows, 'list', asOf, { people })
      if (status === 'running' || status === 'waiting') {
        const waiting = new Set(
          assembled.items
            .filter((item) => item.facts.unit.waiting)
            .map((item) => item.facts.unit.id),
        )
        rows = rows.filter((row) => waiting.has(scopeRowId(row)) === (status === 'waiting'))
      }
    }

    const numbers = new Map<string, ProcessUnitNumbers>(
      (assembled?.items ?? []).map((item) => [item.facts.unit.id, item]),
    )
    const sortValue = (row: ScopeRow): number => {
      switch (query.sort) {
        case 'start':
          return scopeRowStart(row)
        case 'lead':
          return scopeRowLeadMs(row, asOf)
        case 'cost':
          return numbers.get(scopeRowId(row))?.facts.usageTotals.costNano ?? 0
        case 'interventions':
          return numbers.get(scopeRowId(row))?.interventions ?? 0
      }
    }
    const sign = query.direction === 'asc' ? 1 : -1
    const sorted = [...rows].sort((a, b) => {
      const delta = (sortValue(a) - sortValue(b)) * sign
      if (delta !== 0) return delta
      // Ties: newest first, then by id, so pages never overlap.
      const start = scopeRowStart(b) - scopeRowStart(a)
      if (start !== 0) return start
      const left = scopeRowId(a)
      const right = scopeRowId(b)
      return left < right ? 1 : left > right ? -1 : 0
    })

    const pageRows = sorted.slice((page - 1) * pageSize, page * pageSize)
    const pageLoad = assembled ?? (await loader.assemble(pageRows, 'list', asOf, { people }))
    const byId = new Map(pageLoad.items.map((item) => [item.facts.unit.id, item]))
    const items = pageRows.flatMap((row) => {
      const item = byId.get(scopeRowId(row))
      return item === undefined ? [] : [unitRowOf(item, pageLoad, people)]
    })
    return answer({
      capability,
      items,
      total: sorted.length,
      truncated: found.partial,
      stageLabels: reworkLabelsOf(pageLoad, items),
    })
  }
}
