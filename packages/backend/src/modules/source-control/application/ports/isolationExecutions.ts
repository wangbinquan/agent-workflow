import type { WorkspaceRef } from '../../domain/workspaceRef'
import type { IsolationRestoreInput } from './isolationWorkspace'

/** The isolated workspace a run already has, as the run's row records it. */
export type OpenIsolationScene = Required<
  Pick<IsolationRestoreInput, 'baseSnapshots' | 'submodules'>
> & { readonly workspaceRef: WorkspaceRef }

/**
 * What the owner of the executions knows about processes that outlive this service: a hosted agent or script keeps
 * running on the platform while the service restarts, and the run adopts it afterwards. The workspace such a process
 * works in is opened again as it stands, never made anew, and it is not removed before the process has ended.
 */
export interface IsolationExecutions {
  /** The workspace of a run that will adopt an open execution; `null` when the run starts its own. */
  openScene(taskId: string, nodeRunId: string): Promise<OpenIsolationScene | null>
  /** Whether an execution that has not ended works in this workspace. */
  inUse(taskId: string, workspaceRef: WorkspaceRef): Promise<boolean>
  /**
   * Ends whatever is still at work in a directory of this workspace and waits until it has ended: two processes must not
   * share a directory. `false` when `signal` or the end of this service cut the wait short.
   */
  clear(taskId: string, workspaceRef: WorkspaceRef, signal?: AbortSignal): Promise<boolean>
  /** Ends the open execution of a run that will not adopt it, and waits until it has ended. `false` as above. */
  end(taskId: string, nodeRunId: string, signal?: AbortSignal): Promise<boolean>
}
