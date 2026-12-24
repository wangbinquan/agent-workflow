import type { TaskEngineKind, TaskEngineOutcome, TaskEngineSnapshot } from '../../domain/taskEngine'
import type { ResolvedTaskDriveConfig } from '../drive/taskDriveTypes'
import type { TaskExecutionContextRef } from './taskExecutionTopology'

export interface TaskEngineContext {
  readonly task: TaskEngineSnapshot
  readonly execution: TaskExecutionContextRef
  readonly signal: AbortSignal
  readonly runtime: ResolvedTaskDriveConfig
}

export interface TaskEngine {
  readonly kind: TaskEngineKind
  drive(context: TaskEngineContext): Promise<TaskEngineOutcome>
}

export interface DagScopeDriverPort {
  driveTopLevel(context: TaskEngineContext): Promise<TaskEngineOutcome>
}

export interface WorkgroupTurnsDriverPort {
  driveTurns(context: TaskEngineContext): Promise<TaskEngineOutcome>
}

export interface DynamicWorkflowGenerationPort {
  generate(context: TaskEngineContext): Promise<TaskEngineOutcome>
}
