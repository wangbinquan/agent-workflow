// RFC-630 proposal §5.5 / design §7 (design/RFC-630-observability-scope-aspect-navigation) —
// the lifecycle alerts of units. An alert is raised on a task; a unit's alerts are those of its
// own task, or of a case's internal host tasks.

import type { ObservationAlert } from '@agent-workflow/shared'
import type { ProcessAlertRow } from '@/platform/contracts/processFacts'
import type { ProcessUnit } from '../../domain/process/model'
import type { ProcessUnitNumbers } from '../../domain/process/unitSummary'

/** One alert as the page lists it, with the unit it belongs to. */
export function observationAlertOf(
  row: ProcessAlertRow,
  unit: Pick<ProcessUnit, 'type' | 'id' | 'name' | 'subjectName'>,
): ObservationAlert {
  return {
    id: row.id,
    rule: row.rule,
    severity: row.severity,
    detectedAt: row.detectedAt,
    resolvedAt: row.resolvedAt,
    unit: { type: unit.type, id: unit.id, name: unit.name },
    capabilityName: unit.subjectName,
  }
}

/** The tasks whose alerts are a unit's: the task, or a case's internal host tasks. */
export function alertTasksOf(items: readonly ProcessUnitNumbers[]): Map<string, ProcessUnit> {
  const units = new Map<string, ProcessUnit>()
  for (const item of items) {
    const unit = item.facts.unit
    for (const taskId of [unit.taskId, ...item.facts.usageTaskIds])
      if (taskId !== null) units.set(taskId, unit)
  }
  return units
}

/** Newest first, ties by id. */
export const newestAlertFirst = (a: ProcessAlertRow, b: ProcessAlertRow): number =>
  b.detectedAt - a.detectedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
