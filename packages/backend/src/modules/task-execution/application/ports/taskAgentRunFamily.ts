import type {
  AgentMaterialIntent,
  TaskAgentRuntimeBindings,
} from '@/modules/runtime-management/public/participants'
import type {
  TaskAgentMaterialReferences,
  TaskAgentResourceMaterial,
} from '@/modules/resource-catalog/public/participants'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { TaskAgentRunPurpose } from './taskAgentMaterial'

/** One invocation's owner-issued content, with no native process or resource
 * locator. Working/mount references use the selected Source Control dialect (RFC-728: its opaque workspace references —
 * an iso worktree, the task root, a canonical mount worktree or a merge resolve workspace, all bound). */
export interface TaskAgentRunScope {
  readonly taskId: string
  readonly nodeRunId: string
  readonly workspaceRef: WorkspaceRef
  readonly material: TaskAgentResourceMaterial
  readonly runtimeBinding: AgentMaterialIntent['runtimeBinding']
  taskMountRefs(): readonly WorkspaceRef[]
}

/** Bootstrap binds this complete family once per drive, including children.
 * An invocation uses every capability from the same selected family. */
export interface TaskAgentRunFamily {
  readonly runtimeBindings: TaskAgentRuntimeBindings
  readonly materialReferences: TaskAgentMaterialReferences
  open(scope: TaskAgentRunScope): TaskAgentRunPurpose
}
