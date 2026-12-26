import {
  deriveWorkgroupDispatch,
  workgroupLaunchMode,
  type DynamicWorkflowPhase,
  type TaskWorkgroupConfig,
  type WorkgroupDispatch,
} from '@agent-workflow/shared'
import type { TaskEngineKind } from './taskEngine'
import type { TaskSubject } from './taskSubject'

/** Which engine carries out each way of dispatching a workgroup task. */
const ENGINE_OF_DISPATCH = {
  'turn-engine': 'workgroup-turns',
  'dw-generate': 'dw-generate',
  'dw-execute': 'dag',
} as const satisfies Readonly<Record<WorkgroupDispatch, TaskEngineKind>>

export interface ResolvedTaskEngine {
  readonly engine: TaskEngineKind
  readonly wgDispatch: WorkgroupDispatch | null
}

/**
 * The one rule for which engine drives a task. Creation asks it with no phase and stores the answer
 * (`task_definitions.engine_kind`: the engine the task started with); every drive asks it again with the current
 * phase, so an approved dynamic workflow runs as `dag` while its stored kind stays `dw-generate`.
 */
export function resolveTaskEngineSelection(
  task: {
    readonly subject: TaskSubject
    /** Required: a workgroup task without it would silently run as a turn-based one. */
    readonly workgroupConfig: Pick<TaskWorkgroupConfig, 'launch'> | null
  },
  dwPhase: DynamicWorkflowPhase | null,
): ResolvedTaskEngine {
  switch (task.subject.kind) {
    case 'workflow':
    case 'agent':
    case 'digital-employee':
    case 'code-round':
      return { engine: 'dag', wgDispatch: null }
    case 'workgroup': {
      // An unreadable mode still goes to the turn engine, which fails with its own configuration diagnostics.
      const wgDispatch = deriveWorkgroupDispatch(
        workgroupLaunchMode(task.workgroupConfig?.launch) ?? 'leader_worker',
        dwPhase,
      )
      return { engine: ENGINE_OF_DISPATCH[wgDispatch], wgDispatch }
    }
  }
}
