import type { TaskExecutionDriveParticipant } from '../ports/taskExecutionRuntimeParticipants'
import type { SchedulerRuntimeTopology, TaskDriveRequest } from '../ports/taskExecutionTopology'
import type { BoundTaskRunFamilies } from '../ports/taskRunSelection'

/** One drive of a task: the families its runs come from are bound first, and the engine starts with them. */
export function createTaskDrive(parts: {
  bind(request: TaskDriveRequest): Promise<BoundTaskRunFamilies>
  run(
    request: TaskDriveRequest,
    families: BoundTaskRunFamilies,
    topology: SchedulerRuntimeTopology,
  ): Promise<void>
}): TaskExecutionDriveParticipant {
  return Object.freeze({
    async drive(request: TaskDriveRequest, topology: SchedulerRuntimeTopology) {
      const families = await parts.bind(request)
      await parts.run(request, families, topology)
    },
  })
}
