// RFC-633 §4 step 2 — digital employees' cases, assembled for the projection by `loadEmployeeUnits`
// (the in-memory engine's own loader), with the host tasks' calls as they had ended at the
// snapshot.
//
// Each case is judged by its own type revision (design §2.2 #1, #2a, #2b): the in-memory engine
// classifies every case of an employee by the newest case's manifest, so the loader is run once per
// type revision of the batch, over that revision's cases only. First pass, rework and the boundary
// point are then the case's own; what is decided when a page is read — the work items a page lists,
// their names, order and regions, the type and revision it names — is the newest case's revision,
// whose manifest is saved here (`observation_definitions`, one per revision).
//
// A case is also what its host and tool tasks (and what they started) did: their ids are kept
// (`host-ref`, design §2.2 #14), and every row built from one of them says which
// (`k_source_task`), so the rows of a host task archived later are kept as they are (§4 step 4,
// §7.3). The rows' layout is `employeeQueriesPort.ts`.

import type {
  ProcessEmployeeCaseRow,
  ProcessEmployeeManifest,
} from '@/platform/contracts/processFacts'
import type { KindFactInput } from '../../domain/projection/flatten'
import type { ProjectedDefinitionRow, ProjectedFactRow } from '../../domain/projection/rows'
import type { ProcessUnitFacts } from '../../domain/process/model'
import { loadEmployeeUnits, type EmployeeUnitExtras } from '../process/kinds/employee'
import { chunked, groupBy } from '../process/sources'
import {
  DE_APPROVAL,
  DE_BLOCK,
  DE_BLOCK_CURRENT,
  DE_BLOCK_OPERATIONS,
  DE_BLOCK_SPAN,
  DE_CASE,
  DE_CASE_ROW,
  DE_ROUND,
} from '../statistics/employeeQueriesPort'
import type { CaseKindAssembler, HostPlace, UnitAssembly } from './assembly'
import { cachedSources } from './workgroupAssembly'

/** The key a case's type revision is grouped and saved by (`kinds/employee.ts` `typeKeyOf`). */
export const employeeTypeKeyOf = (row: {
  readonly typeId: string
  readonly typeRevision: number
}): string => `${row.typeId}@${row.typeRevision}`

/** What the summary reads of a type revision's manifest, saved with the cases judged by it. */
export interface EmployeeTypeCatalog {
  readonly manifest: ProcessEmployeeManifest
}

export function employeeDefinitionOf(manifest: ProcessEmployeeManifest): ProjectedDefinitionRow {
  const catalog: EmployeeTypeCatalog = { manifest }
  return {
    subjectKind: 'employee-type',
    subjectId: manifest.typeId,
    revision: manifest.typeRevision,
    catalog,
  }
}

/** The task a gate round of a case happened in: the prefix of its instance key (`pushGate`). */
function gateTaskOf(instanceKey: string | null | undefined): string | null {
  if (instanceKey === null || instanceKey === undefined) return null
  const cut = instanceKey.indexOf('\u001f')
  return cut > 0 ? instanceKey.slice(0, cut) : null
}

/** The task of the calls of a slice recorded without a node run (`withoutRun`). */
function withoutRunTaskOf(extra: unknown): string | null {
  if (extra === null || typeof extra !== 'object') return null
  const withoutRun = (extra as { readonly withoutRun?: unknown }).withoutRun
  if (withoutRun === null || typeof withoutRun !== 'object') return null
  const taskId = (withoutRun as { readonly taskId?: unknown }).taskId
  return typeof taskId === 'string' ? taskId : null
}

/** The case's own rows: its rounds, its blocks, its approvals, and the case as a whole. */
function caseFacts(
  facts: ProcessUnitFacts,
  extra: EmployeeUnitExtras,
  manifest: ProcessEmployeeManifest | null,
): KindFactInput[] {
  const rows: KindFactInput[] = []
  // `facts.runs` are the case's rounds, obsolete ones left out (`loadEmployeeUnits`).
  for (const run of facts.runs) {
    rows.push({
      kind: 'de-round',
      rowKey: run.id,
      values: {
        kStage: run.stageKey,
        [DE_ROUND.workItem]: run.stageKey,
        [DE_ROUND.state]: run.status,
        [DE_ROUND.createdAt]: run.startedAt,
        [DE_ROUND.settledAt]: run.endedAt,
        [DE_ROUND.durationMs]:
          run.startedAt === null || run.endedAt === null
            ? null
            : Math.max(0, run.endedAt - run.startedAt),
      },
    })
  }
  rows.push({
    kind: 'de-round',
    rowKey: DE_CASE_ROW,
    values: {
      [DE_CASE.bucket]: extra.bucket,
      [DE_CASE.boundaryAt]: extra.boundaryAt,
      [DE_CASE.feedback]: extra.feedback,
      [DE_CASE.reworkDeclared]: (manifest?.reworkWorkItemRefs ?? null) !== null,
    },
  })
  for (const gate of facts.gates) {
    if (gate.inherited === true) continue
    const waitMs = gate.closedAt === null ? null : Math.max(0, gate.closedAt - gate.openedAt)
    if (gate.kind === 'blocked') {
      rows.push({
        kind: 'de-block',
        rowKey: gate.instanceKey,
        values: {
          [DE_BLOCK.row]: DE_BLOCK_SPAN,
          [DE_BLOCK.void]: gate.void,
          [DE_BLOCK.openedAt]: gate.openedAt,
          [DE_BLOCK.closedAt]: gate.closedAt,
          [DE_BLOCK.waitMs]: waitMs,
          [DE_BLOCK.outcome]: gate.outcome,
        },
      })
    } else if (gate.kind === 'approval') {
      rows.push({
        kind: 'de-approval',
        rowKey: gate.instanceKey,
        values: {
          [DE_APPROVAL.status]: gate.outcome,
          [DE_APPROVAL.submittedAt]: gate.openedAt,
          [DE_APPROVAL.settledAt]: gate.closedAt,
          [DE_APPROVAL.waitMs]: waitMs,
        },
      })
    }
  }
  // Only a case blocked right now has a reason (`blockReason`); an empty one names nothing.
  if (extra.blockReason) {
    rows.push({
      kind: 'de-block',
      rowKey: DE_BLOCK_CURRENT,
      values: { [DE_BLOCK.row]: DE_BLOCK_CURRENT, [DE_BLOCK.reason]: extra.blockReason },
    })
  }
  const resumes = facts.operations.filter(
    (operation) => operation.action === 'employee-case.resume',
  ).length
  const terminations = facts.operations.filter(
    (operation) => operation.action === 'employee-case.terminate',
  ).length
  if (resumes > 0 || terminations > 0) {
    rows.push({
      kind: 'de-block',
      rowKey: DE_BLOCK_OPERATIONS,
      values: {
        [DE_BLOCK.row]: DE_BLOCK_OPERATIONS,
        [DE_BLOCK.resumes]: resumes,
        [DE_BLOCK.terminations]: terminations,
      },
    })
  }
  return rows
}

/** What the unit list reads of a case (`rowExtrasOf`), and the case's own type revision. */
function typeJsonOf(row: ProcessEmployeeCaseRow, extra: EmployeeUnitExtras) {
  return {
    rounds: null,
    assignments: null,
    completionRejections: null,
    capped: false,
    rework: extra.rework,
    typeId: row.typeId,
    typeRevision: row.typeRevision,
    bucket: extra.bucket,
    boundaryAt: extra.boundaryAt,
    feedback: extra.feedback,
    blockReason: extra.blockReason,
  }
}

export const employeeAssembler: CaseKindAssembler = {
  async assemble(sources, rows, snapshotAt) {
    if (rows.length === 0) return []
    const cached = cachedSources(sources)
    const options = { endedAtOrBefore: snapshotAt }
    const byRevision = groupBy(rows, employeeTypeKeyOf)
    const out = new Map<string, UnitAssembly>()
    for (const [typeKey, revisionRows] of byRevision) {
      // The newest case of these rows has this revision too: every case is judged by its own.
      const load = await loadEmployeeUnits(cached, revisionRows, 'full', options)
      const manifest = load.manifests.get(typeKey) ?? null
      // The rounds' host tasks and their calls, as the loader read them (answered from its reads).
      const roundRows = await chunked(
        revisionRows.map((row) => row.caseId),
        (chunk) => cached.employees.rounds(chunk),
      )
      const hostRows = await chunked(
        roundRows.map((round) => round.roundId),
        (chunk) => cached.tasks.reactionHostTasks(chunk),
      )
      const hostsOfRound = groupBy(hostRows, (row) => row.roundId)
      const slices = await chunked(
        hostRows.map((row) => row.taskId),
        (chunk) => cached.calls.callSlices(chunk, options),
      )
      const taskOfNodeRun = new Map<string, string>()
      for (const slice of slices)
        if (slice.nodeRunId !== null) taskOfNodeRun.set(slice.nodeRunId, slice.taskId)
      const sourceTaskOfRow = (row: ProjectedFactRow): string | null => {
        switch (row.kind) {
          case 'call-slice':
          case 'model-slice':
            return row.kNodeRun !== undefined && row.kNodeRun !== null
              ? (taskOfNodeRun.get(row.kNodeRun) ?? null)
              : withoutRunTaskOf(row.jExtra)
          case 'gate-round':
          case 'gate-person':
            return gateTaskOf(row.kInstance)
          case 'invoked':
            return row.kRef ?? null
          default:
            // `call-place` and `alert` rows name their task already; the rest are the case's own.
            return null
        }
      }
      revisionRows.forEach((row, index) => {
        const facts = load.facts[index]!
        const extra = load.extras.get(row.caseId)!
        // Where each internal host's calls belong: its round's work item, the attempt's cause.
        const internal = new Set(facts.usageTaskIds)
        const hostPlaces = new Map<string, HostPlace>()
        for (const run of facts.runs) {
          ;(hostsOfRound.get(run.id) ?? []).forEach((host, attempt) => {
            if (!internal.has(host.taskId)) return
            hostPlaces.set(host.taskId, {
              stageKey: run.stageKey,
              cause: attempt === 0 ? 'first' : 'auto-retry',
              runId: run.id,
            })
          })
        }
        out.set(row.caseId, {
          unitId: row.caseId,
          unitKind: 'case',
          facts,
          terminalAt: row.state === 'terminal' ? (row.terminalAt ?? row.createdAt) : null,
          workgroupMode: null,
          typeJson: typeJsonOf(row, extra),
          // Host and tool tasks with what they started (design §2.2 #14).
          hostTaskIds: [
            ...new Set([...facts.usageTaskIds, ...facts.invoked.map((item) => item.taskId)]),
          ],
          hostPlaces,
          followups: [],
          kindFacts: caseFacts(facts, extra, manifest),
          // Saved with the first case of its revision in the batch; the store keeps one.
          definitions: index === 0 && manifest !== null ? [employeeDefinitionOf(manifest)] : [],
          sourceTaskOfRow,
        })
      })
    }
    return rows.map((row) => out.get(row.caseId)!)
  },
}
