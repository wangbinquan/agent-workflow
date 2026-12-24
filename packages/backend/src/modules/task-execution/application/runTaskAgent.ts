import type { AgentRunRequest } from './ports/agentNodeExecution'
import type { RunResult, TaskAgentRunPolicy } from './ports/taskAgentRun'
import type { TaskAgentRunFamily, TaskAgentRunScope } from './ports/taskAgentRunFamily'
import { runNode } from './taskAgentRun'

/** What every agent run of a task works with besides its own request: the same for each of them. */
type TaskRunFacilities = Pick<
  TaskAgentRunPolicy,
  | 'observationInvocations'
  | 'memorySnapshots'
  | 'memoryInjectionQueries'
  | 'runtimeSessionLeases'
  | 'runtimeRegistry'
  | 'persistence'
>

/** The merge agent's and the commit agent's runs: their request says everything else, the stop signal included. */
export function withTaskRunFacilities<Request extends object>(
  task: TaskRunFacilities,
  request: Request,
): Request & TaskRunFacilities {
  return {
    ...request,
    observationInvocations: task.observationInvocations,
    memorySnapshots: task.memorySnapshots,
    memoryInjectionQueries: task.memoryInjectionQueries,
    runtimeSessionLeases: task.runtimeSessionLeases,
    runtimeRegistry: task.runtimeRegistry,
    persistence: task.persistence,
  }
}

/** RFC-405 — a node's run also stops with its task, and is watched while it runs the way the configuration says. */
export function withTaskRunFields(
  task: TaskRunFacilities & Pick<TaskAgentRunPolicy, 'signal' | 'subagentLiveCapture'>,
  request: AgentRunRequest,
): TaskAgentRunPolicy {
  return {
    ...withTaskRunFacilities(task, request),
    ...(task.signal ? { signal: task.signal } : {}),
    ...(task.subagentLiveCapture !== undefined
      ? { subagentLiveCapture: task.subagentLiveCapture }
      : {}),
  }
}

/** Normal production entry: open one selected purpose, then run the complete
 * common Task policy. Missing family members have no compatibility fallback. */
export function runTaskAgentWithFamily(
  family: TaskAgentRunFamily,
  policy: TaskAgentRunPolicy,
  scope: Omit<TaskAgentRunScope, 'taskId' | 'nodeRunId' | 'taskMountRefs'>,
): Promise<RunResult> {
  return runNode(
    policy,
    family.open({
      ...scope,
      taskId: policy.taskId,
      nodeRunId: policy.nodeRunId,
      taskMountRefs: () => (policy.templateMeta.repos ?? []).map((repo) => repo.worktreePath),
    }),
  )
}
