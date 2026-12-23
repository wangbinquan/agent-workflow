import type { TaskEngineContext, TaskEngineOutcome } from '../../domain/taskEngine'

export interface DagScopeDriverPort {
  driveTopLevel(context: TaskEngineContext): Promise<TaskEngineOutcome>
}

export interface WorkgroupTurnsDriverPort {
  driveTurns(context: TaskEngineContext): Promise<TaskEngineOutcome>
}

export interface DynamicWorkflowGenerationPort {
  generate(context: TaskEngineContext): Promise<TaskEngineOutcome>
}
