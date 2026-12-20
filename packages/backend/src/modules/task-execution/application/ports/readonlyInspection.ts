// RFC-412 — the ports of the read-only member inspection (engine/task/readonlyInspection.ts).
import type { TaskEngineMount } from './taskEngineMount'
import type { SchedulerCompletionPersistence } from './schedulerCompletionPersistence'
import type { TaskExecutionContextRef } from './taskExecutionTopology'

export interface ReadonlyInspectionPorts {
  readonly taskId: string
  readonly repos: readonly TaskEngineMount[]
  readonly execution: TaskExecutionContextRef | undefined
  statusPorcelain(repo: TaskEngineMount): Promise<{ stdout: string }>
  recordReadonlyDirty: SchedulerCompletionPersistence['recordReadonlyDirty']
}
