import type { ChildTaskLifecycleParticipant } from '../ports/taskExecutionRuntimeParticipants'
import type { ChildResumeRuntime, SchedulerRuntimeTopology } from '../ports/taskExecutionTopology'

/** Continuing a task without a person asking for it: with the configuration as it stands at that moment. */
export function createServiceTaskResume(parts: {
  readonly children: Pick<ChildTaskLifecycleParticipant, 'resume'>
  readonly topology: SchedulerRuntimeTopology
  runtimeOf(taskId: string): ChildResumeRuntime | Promise<ChildResumeRuntime>
}) {
  return Object.freeze({
    async resume(taskId: string): Promise<void> {
      await parts.children.resume(
        { taskId, runtime: await parts.runtimeOf(taskId) },
        parts.topology,
      )
    },
  })
}
