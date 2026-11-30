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
import type { ListDefinitions, ListUnitRef } from './ports'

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

export function createStageCatalogues(deps: {
  readonly sources: Pick<ProcessSources, 'employees' | 'workgroups'>
  /** Definitions saved with projected units (`observation_definitions`). */
  readonly definitions: ListDefinitions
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

      // Workflows: the newest unit's revision.
      const workflows = newestOf('workflow')
      const keys = workflows.flatMap(([, list]) => {
        const newest = list[0]!
        return newest.subjectId === null
          ? []
          : [
              {
                subjectKind: 'workflow' as const,
                subjectId: newest.subjectId,
                revision: newest.subjectRevision ?? 0,
              },
            ]
      })
      const saved = keys.length === 0 ? [] : await deps.definitions(keys)
      const savedOf = new Map(
        saved
          .filter((row) => row.subjectKind === 'workflow')
          .map((row) => [`${row.subjectId}\u0000${row.revision}`, row]),
      )
      for (const [key, list] of workflows) {
        const newest = list[0]!
        const row =
          newest.subjectId === null
            ? undefined
            : savedOf.get(`${newest.subjectId}\u0000${newest.subjectRevision ?? 0}`)
        stages.set(key, workflowStages(definitionOf(row)))
      }

      // Agent tasks: one stage, named after the agent on the newest task.
      for (const [key, list] of newestOf('agent'))
        stages.set(key, agentStageCatalog(list[0]!.subjectNameFrozen, []).stages)

      // Workgroups: the rosters, newest first; the first name seen wins, a leader's real name
      // replaces a nameless one.
      const workgroups = newestOf('workgroup')
      if (workgroups.length > 0) {
        const taskIds = workgroups.flatMap(([, list]) => list.map((unit) => unit.unitId))
        const rosters = new Map(
          (await chunked(taskIds, (chunk) => sources.workgroups.rosters(chunk))).map((row) => [
            row.taskId,
            row,
          ]),
        )
        for (const [key, list] of workgroups) {
          const named = new Map<string, ObservationLabel>()
          for (const unit of list) {
            const roster = rosters.get(unit.unitId)
            if (roster === undefined) continue
            const led = isLed(roster.mode)
            const humans = new Set(
              roster.members
                .filter((member) => member.memberType === 'human')
                .map((member) => member.id),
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

      // Digital employees: the work items of the newest case's type revision.
      const employees = newestOf('digital-employee')
      if (employees.length > 0) {
        const cases = new Map(
          (
            await chunked(
              employees.map(([, list]) => list[0]!.unitId),
              (chunk) => sources.employees.casesByIds(chunk),
            )
          ).map((row) => [row.caseId, row]),
        )
        const manifests = new Map<string, readonly ProcessStage[]>()
        for (const [key, list] of employees) {
          const row = cases.get(list[0]!.unitId)
          if (row === undefined) continue
          const typeKey = `${row.typeId}@${row.typeRevision}`
          let found = manifests.get(typeKey)
          if (found === undefined) {
            found = employeeStagesOf(await sources.employees.manifest(row.typeId, row.typeRevision))
            manifests.set(typeKey, found)
          }
          stages.set(key, found)
        }
      }
      return catalogueOf(stages)
    },
  }
}
