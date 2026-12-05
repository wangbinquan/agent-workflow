// RFC-633 §8.5 (proposal §4.5) — the unit list (明细) read from the projection: every unit of the
// scope, filtered, searched, sorted and paged in SQL, with the exact total. It answers what
// `application/process/unitList.ts` (RFC-630) answers for the same request, without its limits:
//
//   - `all`, `succeeded`, `failed`, `canceled`: the units that started in the window (cut at the
//     retention floor; a window the history backfill has not reached is not covered), archived
//     ones included and marked;
//   - `running`, `waiting`: the units that have not ended, whenever they started, told apart by
//     "a person has to act"; `interrupted`: the interrupted ones — none of the three archived,
//     and none of them reads the window (they echo the coverage, they never fail on it);
//   - the search matches a part of the name (`toLocaleLowerCase`, folded when projected) or of
//     the id; sorting by start, lead time, cost or interventions, ties newest first, then by id;
//   - what depends on "now" — the lead time and the time split of a unit that has not ended — is
//     computed for the rows of the page only, by `splitUnitTime` from their gate rounds (design
//     §2.2); a unit's tokens and cost include the calls its projection has not taken in yet.
//
// A filter of whole runs (origin, owner, version) narrows the rows; a part of each run has no
// unit list (422).

import {
  OBSERVATION_UNIT_PAGE_SIZE,
  PROCESS_GATE_KINDS,
  type ObservationCapabilityRef,
  type ObservationLabel,
  type ObservationUnitPage,
  type ObservationUnitRow,
  type ObservationUnitsQuery,
  type ProcessGateKind,
  type ProcessOrigin,
} from '@agent-workflow/shared'
import type { Actor } from '../../ports/actor'
import { splitUnitTime } from '../../../domain/process/timeline'
import { NO_ROW_EXTRAS, type ProcessUnitRowExtras } from '../../../domain/process/unitSummary'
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
import type { ProcessSources } from '../../process/sources'
import { coveredWindow, observationNotCovered, scopeKeyOf } from '../coverage'
import {
  capabilityRefOfUnit,
  listScopeOf,
  newestFirst,
  offsetOf,
  seenNamesOf,
  seenOfCapability,
  unitNamesOf,
  variantOf,
  type UnitNames,
} from './listCommon'
import type {
  ListCoverage,
  ListGateRow,
  ListPhase,
  ListUnitRow,
  ListWaitRow,
  UnitListQueries,
} from './ports'
import type { StageCatalogues } from './stageCatalogues'

export interface ProjectedUnitsDeps {
  readonly sources: Pick<ProcessSources, 'identities' | 'workflowNames' | 'employees'>
  /** The capability echo: its name, and whether it exists at all (`scopeLoader.ts`). */
  readonly loader: Pick<ScopeLoader, 'capabilityRef'>
  readonly queries: UnitListQueries
  /** The work items the rework column names (digital employees). */
  readonly catalogues: StageCatalogues
  readonly coverage: ListCoverage
  readonly clock: () => number
}

const ENDED: ReadonlySet<string> = new Set(['succeeded', 'failed', 'canceled'])

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/**
 * The listing extras of a unit, as its kind projected them (`type_json`): workgroup rounds,
 * assignments and completion rejections, whether it hit its round limit, a digital employee's
 * rework rounds by work item. Units of the other kinds have none (`NO_ROW_EXTRAS`).
 */
export function rowExtrasOf(typeJson: unknown): ProcessUnitRowExtras {
  if (typeJson === null || typeof typeJson !== 'object' || Array.isArray(typeJson))
    return NO_ROW_EXTRAS
  const value = typeJson as Readonly<Record<string, unknown>>
  const rework = Array.isArray(value.rework)
    ? value.rework.flatMap((item: unknown) => {
        if (item === null || typeof item !== 'object') return []
        const { key, rounds } = item as { readonly key?: unknown; readonly rounds?: unknown }
        return typeof key === 'string' && typeof rounds === 'number' ? [{ key, rounds }] : []
      })
    : []
  return {
    rounds: finiteOrNull(value.rounds),
    assignments: finiteOrNull(value.assignments),
    completionRejections: finiteOrNull(value.completionRejections),
    capped: value.capped === true,
    rework,
  }
}

const kindOrder = (kind: ProcessGateKind) => PROCESS_GATE_KINDS.indexOf(kind)

/**
 * The time split of a row (`splitUnitTime`): an ended unit's as projected, one that has not ended
 * up to now, from every gate round it waited on (void and inherited ones included).
 */
export function unitTimeOf(
  row: ListUnitRow,
  gates: readonly ListGateRow[],
  waits: readonly ListWaitRow[],
  now: number,
): Pick<ObservationUnitRow, 'leadMs' | 'autoMs' | 'waits' | 'otherMs'> {
  const ended = ENDED.has(row.status)
  if (ended && row.leadMs !== null)
    return {
      leadMs: row.leadMs,
      autoMs: row.autoMs,
      waits: waits
        .filter((wait) => wait.ms > 0)
        .sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind))
        .map((wait) => ({ kind: wait.kind, ms: wait.ms })),
      otherMs: row.otherMs,
    }
  const time = splitUnitTime(
    { startedAt: row.startedAt, endedAt: ended ? row.endedAt : null, autoMs: row.autoRecordMs },
    gates.map((gate) => ({ kind: gate.kind, openedAt: gate.openedAt, closedAt: gate.closedAt })),
    now,
  )
  return { leadMs: time.leadMs, autoMs: time.autoMs, waits: time.waits, otherMs: time.otherMs }
}

/** Closed, non-void gate rounds of the unit's own, by kind (`unitNumbers` `gateRounds`). */
export function gateRoundsOf(gates: readonly ListGateRow[]): ObservationUnitRow['gateRounds'] {
  const counts = new Map<ProcessGateKind, number>()
  for (const gate of gates)
    if (!gate.void && gate.closedAt !== null && !gate.inherited)
      counts.set(gate.kind, (counts.get(gate.kind) ?? 0) + 1)
  return PROCESS_GATE_KINDS.map((kind) => ({ kind, rounds: counts.get(kind) ?? 0 })).filter(
    (gate) => gate.rounds > 0,
  )
}

/** One row of the list (`observationUnitRowOf`); who started it only for a viewer who may see people. */
export function unitItemOf(input: {
  readonly row: ListUnitRow
  readonly gates: readonly ListGateRow[]
  readonly waits: readonly ListWaitRow[]
  readonly names: UnitNames
  readonly people: boolean
  readonly now: number
}): ObservationUnitRow {
  const { row } = input
  const extras = rowExtrasOf(row.typeJson)
  const tokens =
    row.tokenClasses.input +
    row.tokenClasses.cacheRead +
    row.tokenClasses.cacheWrite +
    row.tokenClasses.output
  return {
    unitId: row.unitId,
    taskId: row.unitKind === 'task' ? row.unitId : null,
    name: row.name,
    status: row.status,
    outcome: row.outcome,
    origin: row.origin as ProcessOrigin,
    ownerUserId: input.people ? row.ownerUserId : null,
    revision: row.subjectRevision,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    ...unitTimeOf(row, input.gates, input.waits, input.now),
    tokens,
    costNano: row.costNano,
    usageLowerBound: row.incompleteCalls > 0,
    unpriced: row.unpricedCalls > 0,
    gateRounds: gateRoundsOf(input.gates),
    autoRetries: row.autoRetries,
    manualRetries: row.manualRetries,
    firstPass: row.firstPass,
    rounds: extras.rounds,
    assignments: extras.assignments,
    completionRejections: extras.completionRejections,
    capped: extras.capped,
    rework: extras.rework,
    type: row.type,
    capability: capabilityRefOfUnit(row, input.names.nameOf(row)),
    waiting: row.waiting,
    calls: row.calls,
    tokenClasses: row.tokenClasses,
    interventions: row.interventions,
    archived: row.archived,
  }
}

function byUnit<T extends { readonly unitId: string }>(rows: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const row of rows) {
    const list = out.get(row.unitId)
    if (list) list.push(row)
    else out.set(row.unitId, [row])
  }
  return out
}

/** The phase a status reads (`unitList.ts`: the window, the open units, the interrupted ones). */
function phaseOf(
  status: ObservationUnitsQuery['status'],
  window: { readonly from: number; readonly to: number } | null,
): ListPhase {
  if (status === 'running' || status === 'waiting')
    return { kind: 'open', waiting: status === 'waiting' }
  if (status === 'interrupted') return { kind: 'interrupted' }
  const range = window ?? { from: 0, to: 0 }
  return status === 'all'
    ? { kind: 'window', window: range }
    : { kind: 'window', window: range, status }
}

export function createProjectedUnits(
  deps: ProjectedUnitsDeps,
): (actor: Actor, query: ObservationUnitsQuery) => Promise<ObservationUnitPage | null> {
  const { sources, queries } = deps

  /** Labels of the rework work items the rows refer to, from their employees' newest cases. */
  async function reworkLabelsOf(
    rows: readonly ListUnitRow[],
    items: readonly ObservationUnitRow[],
    people: boolean,
  ): Promise<Record<string, ObservationLabel>> {
    const used = new Set(items.flatMap((row) => row.rework.map((item) => item.key)))
    if (used.size === 0) return {}
    const cases = rows.filter((row) => row.type === 'digital-employee').sort(newestFirst)
    if (cases.length === 0) return {}
    const catalogue = await deps.catalogues.of(cases, { people })
    const labels: Record<string, ObservationLabel> = {}
    const employees = new Set<string>()
    for (const row of cases) {
      if (employees.has(row.capability)) continue
      employees.add(row.capability)
      for (const [key, label] of catalogue.labels(row))
        if (used.has(key) && !(key in labels)) labels[key] = label
    }
    return labels
  }

  return async function units(actor, query) {
    const asOf = deps.clock()
    const request = requestOf(actor, query)
    assertOnlyOffered(request)
    // A part of each run has no list of units: the calls are its records.
    if (request.part !== null) throw observationUnsupported('only-not-allowed')
    const { viewer, people, position } = request
    const pageSize = OBSERVATION_UNIT_PAGE_SIZE
    const page = query.page
    const coverage = await deps.coverage(asOf, scopeKeyOf(position))
    const answer = async (input: {
      readonly capability: ObservationCapabilityRef | null
      readonly items: readonly ObservationUnitRow[]
      readonly total: number
      readonly stageLabels: Readonly<Record<string, ObservationLabel>>
    }): Promise<ObservationUnitPage> => {
      const identities = await identitiesOf(sources, request, [
        ...input.items.map((row) => row.ownerUserId),
        request.only?.kind === 'owner' ? request.only.key : null,
      ])
      return {
        asOf,
        scope: echoOf(request, input.capability, null, onlyLabelOf(request.only, { identities })),
        viewerScope: request.viewerScope,
        identities,
        coverage,
        from: query.from,
        to: query.to,
        items: input.items,
        total: input.total,
        page,
        pageSize,
        stageLabels: input.stageLabels,
      }
    }
    const nothing = { items: [], total: 0, stageLabels: {} } as const

    // Calls that belong to no task have no units.
    if (position.type === 'platform')
      return await answer({
        capability:
          position.capability === null
            ? null
            : { type: 'platform', id: position.capability, name: null, deleted: false },
        ...nothing,
      })

    const status = query.status
    // Running, waiting and interrupted units are listed whenever they started: no window to cover.
    const windowed = status !== 'running' && status !== 'waiting' && status !== 'interrupted'
    const covered = windowed
      ? coveredWindow({ from: query.from, to: query.to }, coverage, asOf)
      : null
    // Design §6: the unfinished units have no window to cover, but right after an upgrade not all
    // of them are projected yet. Until they are, such a list would silently hold only some of
    // them — it is refused like "right now" (`live.ts`), which reads the same units.
    if (!windowed && request.readable && !coverage.unfinishedProjected)
      throw observationNotCovered(coverage, 'unfinished')
    if (!request.readable)
      return await answer({ capability: bareCapabilityOf(position), ...nothing })

    const scope = listScopeOf(request)
    const phase = phaseOf(status, covered === null ? null : { from: covered.from, to: covered.to })
    const target = scopeTargetOf(position)
    let capability: ObservationCapabilityRef | null = null
    if (target.type !== null && position.capability !== null) {
      // The units the list reads before any filter: by them a capability exists and is named.
      const seenPhase: ListPhase =
        phase.kind === 'window'
          ? { kind: 'window', window: phase.window }
          : phase.kind === 'open'
            ? { kind: 'open' }
            : phase
      const seen = await seenOfCapability(
        (asked) => queries.seen({ ...scope, attribute: null }, asked),
        seenPhase,
      )
      capability = await deps.loader.capabilityRef(
        viewer,
        target.type,
        position.capability,
        await seenNamesOf(sources, target.type, [seen]),
      )
      if (capability === null) return null
    }

    const found = await queries.page({
      scope,
      phase,
      search: query.q === undefined ? null : query.q.toLocaleLowerCase(),
      sort: query.sort,
      direction: query.direction,
      offset: offsetOf(page, pageSize),
      limit: pageSize,
      asOf,
    })
    const ids = found.rows.map((row) => row.unitId)
    const variant = variantOf(people)
    const [gates, waits, names] = await Promise.all([
      ids.length === 0 ? Promise.resolve([]) : queries.gates(ids, variant),
      ids.length === 0 ? Promise.resolve([]) : queries.waits(ids, variant),
      unitNamesOf(sources, found.rows),
    ])
    const gatesOf = byUnit(gates)
    const waitsOf = byUnit(waits)
    const items = found.rows.map((row) =>
      unitItemOf({
        row,
        gates: gatesOf.get(row.unitId) ?? [],
        waits: waitsOf.get(row.unitId) ?? [],
        names,
        people,
        now: asOf,
      }),
    )
    return await answer({
      capability,
      items,
      total: found.total,
      stageLabels: await reworkLabelsOf(found.rows, items, people),
    })
  }
}
