// RFC-633 §8.6 / §8.7 — the stage names a list shows, from the catalogue of the units the page
// holds (`callRows.ts:317-326`, `liveState.ts:321-342`): each capability's catalogue is built
// from its newest unit on the page, by the rules of the in-memory engine:
//   - a workflow: its newest unit's definition, saved with the unit's revision (design §2.2 #3);
//   - an agent task: one stage named after the agent frozen on the newest task;
//   - a workgroup: leader and members named from the rosters, the newest roster that lists a
//     member first (`kinds/workgroup.ts` `loadWorkgroupUnits`);
//   - a digital employee: the work items of its newest case's type revision (`kinds/employee.ts`).
// A stage the catalogue does not name (system work, a removed node, an unattributed call) is
// named by its key, as the engine's `completeStages` names it.
//
// A port, so the composition may hand the lists the catalogues the summary builds instead.

import type { ObservationLabel, WorkflowDefinition } from '@agent-workflow/shared'
import type { ProcessStage } from '../../../domain/process/model'
import { stagesUnder } from '../../../domain/process/parts'
import { agentStageCatalog, workflowStageCatalog } from '../../../domain/process/stages'
import type { ProjectedDefinitionRow, ProjectedUnitType } from '../../../domain/projection/rows'
import { employeeStagesOf } from '../../process/kinds/employee'
import { HUMANS_STAGE, LEADER_STAGE, isLed, memberStage } from '../../process/kinds/workgroup'
import { chunked, type ProcessSources } from '../../process/sources'
import { newestFirst } from './listCommon'
import type {
  ListDefinitions,
  ListEmployeeTypes,
  ListUnitRef,
  ListWorkgroupRosterEntry,
  ListWorkgroupRosters,
} from './ports'
import type { ProcessEmployeeManifest } from '@/platform/contracts/processFacts'

export interface CatalogueCapability {
  readonly type: ProjectedUnitType
  readonly capability: string
}

export interface StageCatalogue {
  /** The stages the capability's catalogue names, in catalogue order. */
  labels(capability: CatalogueCapability): ReadonlyMap<string, ObservationLabel>
  /** The catalogue's name of a stage; null when it names nothing by that key. */
  label(capability: CatalogueCapability, stageKey: string): ObservationLabel | null
  /** The stage and, for a wrapper, every stage nested in it at any depth (`stagesUnder`). */
  stagesUnder(capability: CatalogueCapability, stageKey: string): readonly string[]
}

export interface StageCatalogues {
  /** The catalogues of the units' capabilities; units of any capabilities, in any order. */
  of(units: readonly ListUnitRef[], options: { readonly people: boolean }): Promise<StageCatalogue>
}

const groupKeyOf = (capability: CatalogueCapability) =>
  `${capability.type}:${capability.capability}`

/** The definition a workflow revision was saved with (`workflowAssembly.ts`: `{ definition }`). */
function definitionOf(row: ProjectedDefinitionRow | undefined): WorkflowDefinition | null {
  const catalog = row?.catalog as { readonly definition?: unknown } | null | undefined
  const definition = catalog?.definition
  if (definition === null || typeof definition !== 'object') return null
  return Array.isArray((definition as { readonly nodes?: unknown }).nodes)
    ? (definition as WorkflowDefinition)
    : null
}

function workflowStages(definition: WorkflowDefinition | null): readonly ProcessStage[] {
  try {
    return workflowStageCatalog(definition, []).stages
  } catch {
    // A saved definition this build cannot read names nothing: its stages keep their keys.
    return []
  }
}

/** A stage named by a roster or a manifest (only its key, name and parent are read here). */
const namedStage = (key: string, label: ObservationLabel, order: number): ProcessStage => ({
  key,
  label,
  kind: 'unattributed',
  parentKey: null,
  order,
  removed: false,
})

export function catalogueOf(stages: ReadonlyMap<string, readonly ProcessStage[]>): StageCatalogue {
  const labels = new Map<string, ReadonlyMap<string, ObservationLabel>>()
  const labelsOf = (capability: CatalogueCapability) => {
    const key = groupKeyOf(capability)
    let found = labels.get(key)
    if (found === undefined) {
      found = new Map((stages.get(key) ?? []).map((stage) => [stage.key, stage.label]))
      labels.set(key, found)
    }
    return found
  }
  return {
    labels: labelsOf,
    label: (capability, stageKey) => labelsOf(capability).get(stageKey) ?? null,
    stagesUnder: (capability, stageKey) => [
      ...stagesUnder(stages.get(groupKeyOf(capability)) ?? [], stageKey),
    ],
  }
}

/** The manifest a digital-employee type revision was saved with (`employeeAssembly.ts`). */
function employeeManifestOf(
  row: ProjectedDefinitionRow | undefined,
): ProcessEmployeeManifest | null {
  const catalog = row?.catalog as { readonly manifest?: unknown } | null | undefined
  const manifest = catalog?.manifest
  if (manifest === null || typeof manifest !== 'object') return null
  return Array.isArray((manifest as { readonly workItems?: unknown }).workItems)
    ? (manifest as ProcessEmployeeManifest)
    : null
}

export function createStageCatalogues(deps: {
  readonly sources: Pick<ProcessSources, 'employees' | 'workgroups'>
  /** Definitions saved with projected units (`observation_definitions`). */
  readonly definitions: ListDefinitions
  /** Projected workgroup `wg-roster` facts (readable even after workgroup tasks are archived). */
  readonly workgroupRosters?: ListWorkgroupRosters
  /** Projected digital-employee `(typeId, typeRevision)` from `observation_units.type_json`. */
  readonly employeeTypes?: ListEmployeeTypes
}): StageCatalogues {
  const { sources } = deps
  return {
    async of(units, options) {
      const groups = new Map<string, ListUnitRef[]>()
      for (const unit of units) {
        const key = groupKeyOf(unit)
        const list = groups.get(key)
        if (list) {
          if (!list.some((other) => other.unitId === unit.unitId)) list.push(unit)
        } else groups.set(key, [unit])
      }
      for (const list of groups.values()) list.sort(newestFirst)
      const newestOf = (type: ProjectedUnitType) =>
        [...groups].filter(([, list]) => list[0]!.type === type)
      const stages = new Map<string, readonly ProcessStage[]>()

      // Workflows: the newest unit's revision (sourceless tasks keep their definition under unitId).
      const workflows = newestOf('workflow')
      const keys = workflows.map(([, list]) => {
        const newest = list[0]!
        return {
          subjectKind: 'workflow' as const,
          subjectId: newest.subjectId ?? newest.unitId,
          revision: newest.subjectId === null ? 0 : (newest.subjectRevision ?? 0),
        }
      })
      const saved = keys.length === 0 ? [] : await deps.definitions(keys)
      const savedOf = new Map(
        saved
          .filter((row) => row.subjectKind === 'workflow')
          .map((row) => [`${row.subjectId}\u0000${row.revision}`, row]),
      )
      for (const [key, list] of workflows) {
        const newest = list[0]!
        const subjectId = newest.subjectId ?? newest.unitId
        const revision = newest.subjectId === null ? 0 : (newest.subjectRevision ?? 0)
        const row = savedOf.get(`${subjectId}\u0000${revision}`)
        stages.set(key, workflowStages(definitionOf(row)))
      }

      // Agent tasks: one stage, named after the agent on the newest task.
      for (const [key, list] of newestOf('agent'))
        stages.set(key, agentStageCatalog(list[0]!.subjectNameFrozen, []).stages)

      // Workgroups: projected `wg-roster` rows first (survives archive, design §7.2), falling back
      // to live `sources.workgroups.rosters` only for units without projected roster rows.
      const workgroups = newestOf('workgroup')
      if (workgroups.length > 0) {
        const taskIds = workgroups.flatMap(([, list]) => list.map((unit) => unit.unitId))
        const projectedRosters = new Map<string, ListWorkgroupRosterEntry[]>()
        if (deps.workgroupRosters !== undefined) {
          const rows = await deps.workgroupRosters(taskIds, options.people ? 'raw' : 'folded')
          for (const row of rows) {
            const list = projectedRosters.get(row.unitId)
            if (list) list.push(row)
            else projectedRosters.set(row.unitId, [row])
          }
        }
        const missingRosterIds = taskIds.filter((id) => !projectedRosters.has(id))
        const liveRosters =
          missingRosterIds.length === 0
            ? new Map()
            : new Map(
                (await chunked(missingRosterIds, (chunk) => sources.workgroups.rosters(chunk))).map(
                  (row) => [row.taskId, row],
                ),
              )
        for (const [key, list] of workgroups) {
          const named = new Map<string, ObservationLabel>()
          for (const unit of list) {
            const projected = projectedRosters.get(unit.unitId)
            if (projected !== undefined) {
              for (const entry of projected) {
                const stage = entry.stage
                if (stage === LEADER_STAGE) {
                  const existing = named.get(LEADER_STAGE)
                  if (existing === undefined)
                    named.set(LEADER_STAGE, entry.displayName ?? LEADER_STAGE)
                  else if (existing === LEADER_STAGE && entry.displayName)
                    named.set(LEADER_STAGE, entry.displayName)
                  continue
                }
                if (named.has(stage)) continue
                named.set(
                  stage,
                  stage === HUMANS_STAGE
                    ? stage
                    : (entry.displayName ?? entry.agentName ?? entry.memberId ?? stage),
                )
              }
              continue
            }
            const roster = liveRosters.get(unit.unitId)
            if (roster === undefined) continue
            const led = isLed(roster.mode)
            const humans = new Set(
              roster.members
                .filter((member: { readonly memberType: string }) => member.memberType === 'human')
                .map((member: { readonly id: string }) => member.id),
            )
            for (const member of roster.members) {
              const stage =
                led && member.id === roster.leaderMemberId
                  ? LEADER_STAGE
                  : humans.has(member.id) && !options.people
                    ? HUMANS_STAGE
                    : memberStage(member.id)
              if (stage === LEADER_STAGE) {
                const existing = named.get(LEADER_STAGE)
                if (existing === undefined)
                  named.set(LEADER_STAGE, member.displayName ?? LEADER_STAGE)
                else if (existing === LEADER_STAGE && member.displayName)
                  named.set(LEADER_STAGE, member.displayName)
                continue
              }
              if (named.has(stage)) continue
              named.set(
                stage,
                stage === HUMANS_STAGE
                  ? stage
                  : (member.displayName ?? member.agentName ?? member.id),
              )
            }
          }
          stages.set(
            key,
            [...named].map(([stage, label], order) => namedStage(stage, label, order)),
          )
        }
      }

      // Digital employees: projected `(typeId, typeRevision)` + `observation_definitions` first
      // (survives archive), falling back to live `sources.employees` when not projected.
      const employees = newestOf('digital-employee')
      if (employees.length > 0) {
        const newestIds = employees.map(([, list]) => list[0]!.unitId)
        const projectedTypes = new Map(
          (deps.employeeTypes === undefined ? [] : await deps.employeeTypes(newestIds)).map(
            (row) => [row.unitId, row],
          ),
        )
        const missingCaseIds = newestIds.filter((id) => !projectedTypes.has(id))
        const liveCases =
          missingCaseIds.length === 0
            ? new Map()
            : new Map(
                (await chunked(missingCaseIds, (chunk) => sources.employees.casesByIds(chunk))).map(
                  (row) => [row.caseId, row],
                ),
              )
        const refByGroup = new Map<
          string,
          { readonly typeId: string; readonly typeRevision: number }
        >()
        const defKeys: {
          readonly subjectKind: 'employee-type'
          readonly subjectId: string
          readonly revision: number
        }[] = []
        for (const [key, list] of employees) {
          const unitId = list[0]!.unitId
          const ref = projectedTypes.get(unitId) ?? liveCases.get(unitId)
          if (ref === undefined) continue
          refByGroup.set(key, { typeId: ref.typeId, typeRevision: ref.typeRevision })
          defKeys.push({
            subjectKind: 'employee-type',
            subjectId: ref.typeId,
            revision: ref.typeRevision,
          })
        }
        const savedDefs = defKeys.length === 0 ? [] : await deps.definitions(defKeys)
        const savedManifests = new Map<string, ProcessEmployeeManifest>()
        for (const row of savedDefs) {
          if (row.subjectKind !== 'employee-type') continue
          const manifest = employeeManifestOf(row)
          if (manifest !== null) savedManifests.set(`${row.subjectId}@${row.revision}`, manifest)
        }
        const manifests = new Map<string, readonly ProcessStage[]>()
        for (const [key, ref] of refByGroup) {
          const typeKey = `${ref.typeId}@${ref.typeRevision}`
          let found = manifests.get(typeKey)
          if (found === undefined) {
            const manifest =
              savedManifests.get(typeKey) ??
              (await sources.employees.manifest(ref.typeId, ref.typeRevision))
            found = employeeStagesOf(manifest)
            manifests.set(typeKey, found)
          }
          stages.set(key, found)
        }
      }
      return catalogueOf(stages)
    },
  }
}
