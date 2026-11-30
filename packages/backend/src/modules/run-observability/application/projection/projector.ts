// RFC-633 §4 — project the units a slice claimed: find what each id is, assemble its facts with
// the in-memory engine, flatten them into rows, and hand the store what to write.
//
//   task id → a unit (workflow, agent, workgroup task): projected
//           → a digital employee's host task: its case is marked; the task itself is a non-unit
//           → a task of a retired kind: a non-unit (actual spend still attributes its calls)
//           → no task row any more: a tombstone
//   case id → projected, judged by its own type revision; a tombstone when it is gone
//
// A unit that cannot be assembled fails alone: the batch is retried unit by unit.

import { sha256Hex } from '@/platform/contracts/hash'
import type {
  ProcessEmployeeCaseRow,
  ProcessTaskProjectionLookup,
  ProcessTaskUnitRow,
  ProcessUnitViewerRow,
} from '@/platform/contracts/processFacts'
import { callPlacesOf, type UnitAssembly } from './assembly'
import { flattenUnit, nonUnitRow, type AlertInput } from '../../domain/projection/flatten'
import { stableJson } from '../../domain/projection/rowDiff'
import type { ProjectedFactRow, ProjectedUnit, ProjectedViewerRow } from '../../domain/projection/rows'
import { unitEnded } from '../../domain/process/model'
import { unitNumbers } from '../../domain/process/unitSummary'
import type { CallIndexRow } from '../ports/callStore'
import { chunked, type ProcessSources } from '../process/sources'
import type { CaseKindAssembler, TaskKindAssembler } from './assembly'
import type {
  ClaimedUnit,
  ProjectionOutcome,
  ProjectionStore,
  ProjectionWriteResult,
  UnitMark,
} from './ports'

export interface ProjectorDeps {
  readonly sources: ProcessSources
  readonly store: ProjectionStore
  readonly assemblers: {
    /** Workflow and agent tasks. */
    readonly workflow: TaskKindAssembler
    readonly workgroup: TaskKindAssembler
    readonly employee: CaseKindAssembler
  }
  readonly clock: () => number
}

export interface ProjectionRun extends ProjectionWriteResult {
  /** Marks the projection found it must add: the cases of host tasks it met. */
  readonly marks: readonly UnitMark[]
}

const viewersOf = (
  unitId: string,
  rows: readonly ProcessUnitViewerRow[] | undefined,
): ProjectedViewerRow[] =>
  (rows ?? []).map((row) => ({ unitId, userId: row.userId, role: row.role }))

const groupByUnit = <T extends { readonly unitId: string }>(rows: readonly T[]) => {
  const out = new Map<string, T[]>()
  for (const row of rows) {
    const list = out.get(row.unitId)
    if (list) list.push(row)
    else out.set(row.unitId, [row])
  }
  return out
}

/** Sum of the usage columns of kept call slices (a case's archived hosts, design §7.3). */
function addKeptUsage(projected: ProjectedUnit, kept: readonly ProjectedFactRow[]): ProjectedUnit {
  if (kept.length === 0) return projected
  let calls = 0
  let ended = 0
  let failed = 0
  let incomplete = 0
  let unpriced = 0
  let input = 0
  let cacheRead = 0
  let cacheWrite = 0
  let output = 0
  let cost = 0
  for (const row of kept) {
    if (row.kind !== 'call-slice') continue
    calls += row.nCalls ?? 0
    ended += row.nEnded ?? 0
    failed += row.nFailed ?? 0
    incomplete += row.nIncomplete ?? 0
    unpriced += row.nUnpriced ?? 0
    input += row.nTokInput ?? 0
    cacheRead += row.nTokCacheRead ?? 0
    cacheWrite += row.nTokCacheWrite ?? 0
    output += row.nTokOutput ?? 0
    cost += row.nCostNano ?? 0
  }
  const unit = projected.unit
  return {
    ...projected,
    unit: {
      ...unit,
      calls: unit.calls + calls,
      callsEnded: unit.callsEnded + ended,
      callsFailed: unit.callsFailed + failed,
      callsIncomplete: unit.callsIncomplete + incomplete,
      callsUnpriced: unit.callsUnpriced + unpriced,
      tokInput: unit.tokInput + input,
      tokCacheRead: unit.tokCacheRead + cacheRead,
      tokCacheWrite: unit.tokCacheWrite + cacheWrite,
      tokOutput: unit.tokOutput + output,
      costNano: unit.costNano + cost,
    },
  }
}

export function createProjector(deps: ProjectorDeps) {
  const { sources, store } = deps

  async function assembleTasks(
    rows: readonly ProcessTaskUnitRow[],
    snapshotAt: number,
  ): Promise<{ assemblies: UnitAssembly[]; failed: Map<string, string> }> {
    const assemblies: UnitAssembly[] = []
    const failed = new Map<string, string>()
    const byKind = {
      workflow: rows.filter((row) => row.subjectKind === 'workflow' || row.subjectKind === 'agent'),
      workgroup: rows.filter((row) => row.subjectKind === 'workgroup'),
    }
    for (const [kind, kindRows] of Object.entries(byKind) as [
      'workflow' | 'workgroup',
      ProcessTaskUnitRow[],
    ][]) {
      if (kindRows.length === 0) continue
      const assembler = deps.assemblers[kind]
      try {
        assemblies.push(...(await assembler.assemble(sources, kindRows, snapshotAt)))
      } catch {
        // One unit's facts broke the batch: find it by assembling them one by one.
        for (const row of kindRows) {
          try {
            assemblies.push(...(await assembler.assemble(sources, [row], snapshotAt)))
          } catch (error) {
            failed.set(row.taskId, String(error))
          }
        }
      }
    }
    return { assemblies, failed }
  }

  async function assembleCases(
    rows: readonly ProcessEmployeeCaseRow[],
    snapshotAt: number,
  ): Promise<{ assemblies: UnitAssembly[]; failed: Map<string, string> }> {
    const failed = new Map<string, string>()
    if (rows.length === 0) return { assemblies: [], failed }
    try {
      return { assemblies: [...(await deps.assemblers.employee.assemble(sources, rows, snapshotAt))], failed }
    } catch {
      const assemblies: UnitAssembly[] = []
      for (const row of rows) {
        try {
          assemblies.push(...(await deps.assemblers.employee.assemble(sources, [row], snapshotAt)))
        } catch (error) {
          failed.set(row.caseId, String(error))
        }
      }
      return { assemblies, failed }
    }
  }

  return {
    async project(claimed: readonly ClaimedUnit[]): Promise<ProjectionRun> {
      // The snapshot is taken before anything is read: a call ending later is added live.
      const snapshotAt = deps.clock()
      const outcomes: ProjectionOutcome[] = []
      const marks: UnitMark[] = []
      const byId = new Map(claimed.map((unit) => [unit.unitId, unit]))
      const active = claimed.filter((unit) => {
        // An archived unit's rows are its only record; a deleted one's are gone (design §7).
        if (unit.archivedAt !== null || unit.deletedAt !== null || unit.rowState === 'tombstone') {
          outcomes.push({ kind: 'skip', claimed: unit })
          return false
        }
        return true
      })
      const taskIds = active.filter((unit) => unit.unitKind === 'task').map((unit) => unit.unitId)
      const caseIds = active.filter((unit) => unit.unitKind === 'case').map((unit) => unit.unitId)

      // What each id is.
      const lookups = new Map<string, ProcessTaskProjectionLookup>(
        (await chunked(taskIds, (chunk) => sources.tasks.projectionLookup(chunk))).map((row) => [
          row.taskId,
          row,
        ]),
      )
      const caseRows = new Map(
        (await chunked(caseIds, (chunk) => sources.employees.casesByIds(chunk))).map((row) => [
          row.caseId,
          row,
        ]),
      )
      const unitRows: ProcessTaskUnitRow[] = []
      const nonUnits: Exclude<ProcessTaskProjectionLookup, { readonly kind: 'unit' }>[] = []
      for (const taskId of taskIds) {
        const lookup = lookups.get(taskId)
        if (lookup === undefined) {
          outcomes.push({ kind: 'tombstone', claimed: byId.get(taskId)! })
          continue
        }
        if (lookup.kind === 'unit') unitRows.push(lookup.unit)
        else {
          nonUnits.push(lookup)
          // A host task's facts are its case's: the case is projected (design §4 step 2).
          if (lookup.kind === 'employee-host' && lookup.caseId !== null) {
            marks.push({
              unitId: lookup.caseId,
              unitKind: 'case',
              reason: byId.get(taskId)!.reason ?? 'live',
            })
          }
        }
      }
      for (const caseId of caseIds) {
        if (!caseRows.has(caseId)) outcomes.push({ kind: 'tombstone', claimed: byId.get(caseId)! })
      }

      // Facts.
      const [tasks, cases] = await Promise.all([
        assembleTasks(unitRows, snapshotAt),
        assembleCases([...caseRows.values()], snapshotAt),
      ])
      for (const [unitId, error] of [...tasks.failed, ...cases.failed])
        outcomes.push({ kind: 'failed', claimed: byId.get(unitId)!, error })
      const assemblies = [...tasks.assemblies, ...cases.assemblies]

      // Who may see them, their alerts, their calls one by one.
      const viewerTaskIds = [
        ...assemblies.filter((item) => item.unitKind === 'task').map((item) => item.unitId),
        ...nonUnits.map((item) => item.taskId),
      ]
      const viewerCaseIds = assemblies
        .filter((item) => item.unitKind === 'case')
        .map((item) => item.unitId)
      const usageTasks = new Map<string, string>()
      for (const item of assemblies) {
        if (item.unitKind === 'task') usageTasks.set(item.unitId, item.unitId)
        for (const taskId of item.facts.usageTaskIds) usageTasks.set(taskId, item.unitId)
      }
      const [taskViewers, caseViewers, alertRows, callRows, pending] = await Promise.all([
        chunked(viewerTaskIds, (chunk) => sources.tasks.viewers(chunk)),
        chunked(viewerCaseIds, (chunk) => sources.employees.caseViewers(chunk)),
        chunked([...usageTasks.keys()], (chunk) => sources.alerts.alerts(chunk)),
        chunked([...usageTasks.keys()], (chunk) => sources.calls.callIndex(chunk)),
        viewerCaseIds.length === 0
          ? Promise.resolve(new Set<string>())
          : (async () => {
              const out = new Set<string>()
              for (let index = 0; index < viewerCaseIds.length; index += 500)
                for (const id of await sources.employees.outboxPending(
                  viewerCaseIds.slice(index, index + 500),
                ))
                  out.add(id)
              return out
            })(),
      ])
      const viewers = groupByUnit([...taskViewers, ...caseViewers])
      const alertsOfUnit = new Map<string, AlertInput[]>()
      for (const row of alertRows) {
        const unitId = usageTasks.get(row.taskId)
        if (unitId === undefined) continue
        const list = alertsOfUnit.get(unitId) ?? []
        list.push({
          id: row.id,
          taskId: row.taskId,
          openedAt: row.detectedAt,
          resolvedAt: row.resolvedAt,
          payload: { rule: row.rule, severity: row.severity },
        })
        alertsOfUnit.set(unitId, list)
      }
      const callsOfUnit = new Map<string, CallIndexRow[]>()
      for (const row of callRows) {
        const unitId = usageTasks.get(row.taskId)
        if (unitId === undefined) continue
        const list = callsOfUnit.get(unitId) ?? []
        list.push(row)
        callsOfUnit.set(unitId, list)
      }

      // Cases with archived hosts keep those hosts' rows (design §7.3).
      const archivedHostCases = assemblies
        .filter((item) => byId.get(item.unitId)?.hasArchivedHosts === true)
        .map((item) => item.unitId)
      const existing =
        archivedHostCases.length === 0 ? new Map() : await store.existing(archivedHostCases)

      for (const assembly of assemblies) {
        const unit = byId.get(assembly.unitId)!
        const now = deps.clock()
        const numbers = unitNumbers(assembly.facts, now)
        const keep = new Set<string>()
        const before = existing.get(assembly.unitId)
        for (const [taskId, state] of before?.hosts ?? []) if (state === 'archived') keep.add(taskId)
        const calls = callsOfUnit.get(assembly.unitId) ?? []
        let projected = flattenUnit({
          unitKind: assembly.unitKind,
          facts: assembly.facts,
          numbers,
          terminalAt: assembly.terminalAt,
          viewers: viewersOf(assembly.unitId, viewers.get(assembly.unitId)),
          workgroupMode: assembly.workgroupMode,
          typeJson: assembly.typeJson,
          hostTaskIds: assembly.hostTaskIds,
          callPlaces: callPlacesOf(assembly, calls),
          followups: assembly.followups,
          alerts: alertsOfUnit.get(assembly.unitId) ?? [],
          kindFacts: assembly.kindFacts,
          definitions: assembly.definitions,
          ...(assembly.mindmapCoverage === undefined
            ? {}
            : { mindmapCoverage: assembly.mindmapCoverage }),
          ...(assembly.folded === undefined
            ? {}
            : {
                folded: {
                  facts: assembly.folded.facts,
                  numbers: unitNumbers(assembly.folded.facts, now),
                  callPlaces: callPlacesOf(
                    { facts: assembly.folded.facts, hostPlaces: assembly.hostPlaces },
                    calls,
                  ),
                  kindFacts: assembly.folded.kindFacts,
                },
              }),
          now,
        })
        const sourceTaskOfRow = assembly.sourceTaskOfRow
        if (sourceTaskOfRow !== undefined)
          projected = {
            ...projected,
            facts: projected.facts.map((row) => {
              const source = sourceTaskOfRow(row)
              return source === null ? row : { ...row, kSourceTask: source }
            }),
          }
        if (keep.size > 0 && before !== undefined) {
          projected = addKeptUsage(
            projected,
            before.facts.filter(
              (row: ProjectedFactRow) =>
                row.kSourceTask !== undefined && row.kSourceTask !== null && keep.has(row.kSourceTask),
            ),
          )
        }
        const ended = unitEnded(assembly.facts.unit)
        const final = ended && !(assembly.unitKind === 'case' && pending.has(assembly.unitId))
        outcomes.push({
          kind: 'projected',
          claimed: unit,
          projected,
          snapshotAt,
          final,
          fingerprint: sha256Hex(stableJson({ unit: projected.unit, facts: projected.facts })),
          keepSourceTasks: keep,
        })
      }
      for (const lookup of nonUnits) {
        outcomes.push({
          kind: 'non-unit',
          claimed: byId.get(lookup.taskId)!,
          row: nonUnitRow({
            taskId: lookup.taskId,
            ownerUserId: lookup.ownerUserId,
            startedAt: lookup.startedAt,
            terminalAt: ['done', 'failed', 'canceled', 'interrupted'].includes(lookup.status)
              ? lookup.finishedAt
              : null,
          }),
          viewers: viewersOf(lookup.taskId, viewers.get(lookup.taskId)),
        })
      }

      const result = await store.write(outcomes, deps.clock())
      return { ...result, marks }
    },
  }
}

export type Projector = ReturnType<typeof createProjector>
