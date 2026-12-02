// RFC-633 §4 step 2 — workflow and agent tasks, assembled for the projection by `loadWorkflowUnits`
// (the in-memory engine's own loader), with the calls as they had ended at the snapshot.
//
// What depends on more than one unit is not decided here: the stage catalogue a page shows is the
// newest unit's definition completed with what every unit ran (design §2.2 #3, #4), read when the
// page is read from the definitions saved here, one per workflow revision.

import { TERMINAL_TASK_STATUSES } from '@agent-workflow/shared'
import type { ProcessTaskUnitRow } from '@/platform/contracts/processFacts'
import type { ProjectedDefinitionRow } from '../../domain/projection/rows'
import { workflowStageCatalog } from '../../domain/process/stages'
import { loadWorkflowUnits } from '../process/kinds/workflow'
import type { TaskKindAssembler, UnitAssembly } from './assembly'

const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_TASK_STATUSES)

/** task-execution's terminal moment of a task row: its finish, when its status is terminal. */
export const terminalAtOf = (
  row: Pick<ProcessTaskUnitRow, 'status' | 'finishedAt'>,
): number | null => (TERMINAL.has(row.status) ? row.finishedAt : null)

/** The key a workflow revision's definition is saved under (0 stands for "no revision"). */
export const workflowDefinitionKey = (subjectId: string, revision: number | null) =>
  `${subjectId}@${revision ?? 0}`

export const workflowAssembler: TaskKindAssembler = {
  async assemble(sources, rows, snapshotAt) {
    if (rows.length === 0) return []
    const load = await loadWorkflowUnits(sources, rows, 'full', { endedAtOrBefore: snapshotAt })
    // One definition per workflow revision: the frozen definition of one of its tasks.
    // A sourceless workflow task (`subjectId === null`) keeps its own frozen definition under its taskId.
    const definitionOf = new Map<string, ProjectedDefinitionRow>()
    const firstOfRevision = new Map<string, number>()
    rows.forEach((row, index) => {
      if (row.subjectKind !== 'workflow') return
      const key = workflowDefinitionKey(
        row.subjectId ?? row.taskId,
        row.subjectId === null ? 0 : row.subjectRevision,
      )
      if (!firstOfRevision.has(key)) firstOfRevision.set(key, index)
    })
    for (const [key, index] of firstOfRevision) {
      const row = rows[index]!
      const definition = await sources.tasks.definition(row.taskId)
      if (definition === null) continue
      definitionOf.set(key, {
        subjectKind: 'workflow',
        subjectId: row.subjectId ?? row.taskId,
        revision: row.subjectId === null ? 0 : (row.subjectRevision ?? 0),
        catalog: { definition },
      })
    }
    // Mind-map categories by the unit's own revision (the in-memory engine reads the newest
    // unit's; within one revision they are the same).
    const categoriesOf = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>()
    for (const [key, row] of definitionOf) {
      const definition = (row.catalog as { definition: Parameters<typeof workflowStageCatalog>[0] })
        .definition
      categoriesOf.set(key, workflowStageCatalog(definition, []).mindmapCategories)
    }
    return rows.map((row, index): UnitAssembly => {
      const key =
        row.subjectKind === 'workflow'
          ? workflowDefinitionKey(
              row.subjectId ?? row.taskId,
              row.subjectId === null ? 0 : row.subjectRevision,
            )
          : null
      const definition = key === null ? undefined : definitionOf.get(key)
      const categories = key === null ? undefined : categoriesOf.get(key)
      return {
        mindmapCoverage: (gate) => {
          const names = categories?.get(gate.stageKey)
          if (names === undefined || names.size === 0) return null
          const covered = new Set((gate.categories ?? []).filter((name) => names.has(name)))
          return { covered: covered.size, configured: names.size }
        },
        unitId: row.taskId,
        unitKind: 'task',
        facts: load.facts[index]!,
        terminalAt: terminalAtOf(row),
        workgroupMode: null,
        typeJson: null,
        hostTaskIds: [],
        hostPlaces: new Map(),
        followups: load.followups.get(row.taskId) ?? [],
        kindFacts: [],
        // Written with the first unit of its revision in the batch; the store keeps one.
        definitions:
          definition !== undefined && firstOfRevision.get(key!) === index ? [definition] : [],
      }
    })
  },
}
