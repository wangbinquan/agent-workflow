import type { DoctorTaskLifecyclePort } from '@/modules/system-operations/composition/required-ports'
// RFC-562 / RFC-715: the restore normalization participant Task Execution implements (`infrastructure/restoreNormalization.ts`).
export type { RestoreNormalizationParticipant } from '@/modules/system-operations/composition/required-ports'
import type { TaskLifecycleCounts } from '../ports/taskStatusCounts'

export function composeDoctorTaskLifecyclePort(
  counts: TaskLifecycleCounts,
): DoctorTaskLifecyclePort {
  return {
    countLifecycleStates: (source) => counts.countLifecycleStates(source),
  }
}
