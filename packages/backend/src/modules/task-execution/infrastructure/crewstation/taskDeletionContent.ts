import {
  TASK_RETENTION_PREFIX as PREFIX,
  taskRetentionReference,
  parseTaskRetention,
} from '@/platform/content/locations/taskRetention'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import type { TaskDeletionContentEffects } from '../../application/ports/taskDeletionContentEffects'
import type { WorkspaceLocations } from '@/modules/source-control/public/participants'
import { storedWorkspaceRef } from '@/modules/source-control/public/types'
import { hostedVolumeLocation } from './hostedVolumeLocation'

/** The deletion journal captures physical ownership before its task rows are
 * removed. Replaying a child cleanup can never close its parent's volume. */
export function createHostedTaskDeletionContent(input: {
  readonly helper: WorkspaceHelper
  /** RFC-725: Source Control's last-hop interpretation (replacing the `locate` closure bootstrap handed over). */
  readonly locations: WorkspaceLocations
  readonly workspaces: {
    find(taskId: string): Promise<{ readonly businessTaskId: string } | null>
    close(taskId: string): Promise<boolean>
  }
}): TaskDeletionContentEffects {
  const available = async (owner: string) => {
    if (await input.workspaces.find(owner)) return true
    if (!(await input.workspaces.close(owner))) throw new Error('hosted-workspace-release-pending')
    return false
  }
  return {
    directories(taskId, workspaceReference) {
      const owner = workspaceReference
        ? hostedVolumeLocation(input.locations, workspaceReference).taskId
        : taskId
      const ref = (kind: string) => taskRetentionReference(owner, taskId, kind)
      return [ref('runs'), ref('logs'), ref('scratch')]
    },
    async removeIfPresent(reference) {
      if (!reference.startsWith(PREFIX)) {
        // RFC-728: a non-retention reference is a cleanup plan's worktree (a workspace reference; `directories` above
        // answers retention references only) — decoded here, in its stored spelling.
        const location = hostedVolumeLocation(input.locations, storedWorkspaceRef(reference))
        if (!(await available(location.taskId))) return
        await input.helper.call(location.taskId, 'delete-task-content', { path: location.path })
        return
      }
      const { owner, taskId, kind } = parseTaskRetention(reference)
      if (kind === 'scratch' && taskId === owner) {
        // Close acknowledgement alone is insufficient: leave the original
        // deletion claim pending until the platform reports physical release.
        if (!(await input.workspaces.close(owner)))
          throw new Error('hosted-workspace-release-pending')
        return
      }
      if (!(await available(owner))) return
      await input.helper.call(owner, 'delete-task-content', { path: `/work/${kind}/${taskId}` })
    },
  }
}
