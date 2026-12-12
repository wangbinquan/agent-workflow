// RFC-695 (RFC-294 S15 batch 10) — the child task launch and the fusion engine task operations with the signatures they
// had at HEAD 1ac7db6 (one dependency record with the handle), built the way production builds them: the application use
// case over the store's dependency factory (`taskExecutionRuntimeParticipants.ts` and `composition/providerRuntime.ts` do
// the same, without control flow). The unused `persistence` member of the child record is gone (RFC-695 §0.2).
import { createChildExecutionLaunchOperations as createChildLaunch } from '@/modules/task-execution/application/launch/childTaskLaunch'
import { createFusionEngineTaskOperations as createFusionTasks } from '@/modules/task-execution/application/launch/fusionEngineTasks'
import type { ChildExecutionLaunchOperations } from '@/modules/task-execution/application/ports/childExecutionLaunchOperations'
import {
  createChildExecutionLaunchDependencies,
  createFusionEngineTaskDependencies,
  type ChildExecutionLaunchBinding,
  type FusionEngineTaskBinding,
} from '@/modules/task-execution/infrastructure/taskLaunchStore'

export type ChildExecutionLaunchDependencies = ChildExecutionLaunchBinding
export type FusionEngineTaskDependencies = FusionEngineTaskBinding

/** HEAD's `createChildExecutionLaunchOperations(dependencies)`. */
export function createChildExecutionLaunchOperations(
  dependencies: ChildExecutionLaunchDependencies,
): ChildExecutionLaunchOperations {
  return createChildLaunch(createChildExecutionLaunchDependencies(dependencies))
}

/** HEAD's `createFusionEngineTaskOperations(dependencies)`. */
export function createFusionEngineTaskOperations(
  dependencies: FusionEngineTaskDependencies,
): ReturnType<typeof createFusionTasks> {
  return createFusionTasks(createFusionEngineTaskDependencies(dependencies))
}
