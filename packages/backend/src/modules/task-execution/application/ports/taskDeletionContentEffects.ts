import type { TaskDeletionRepositoryParticipant } from '@/modules/source-control/public/participants'
import type { WorkspaceRef } from '@/modules/source-control/public/types'

type Completion<T> = T | Promise<T>

/** Reference interpretation and cleanup owned by one selected content receiver. */
export interface TaskDeletionContentEffects {
  /** Freeze the owning workspace before task rows disappear; inherited
   * children may share a physical volume while retaining separate content. RFC-728: the member task row's workspace, in
   * the stored spelling (`''` unbound). */
  directories(taskId: string, workspaceReference?: WorkspaceRef | ''): readonly string[]
  /**
   * A cleanup plan's reference: a plan worktree (a workspace reference) or a content directory (`directories`' answer —
   * a native directory or a retention reference). Not a workspace reference type (RFC-728 design §0 item 4); the hosted
   * receiver decodes its non-retention branch.
   */
  removeIfPresent(reference: string): Completion<void>
}

export interface TaskDeletionEffects {
  readonly content: TaskDeletionContentEffects
  readonly repositories: TaskDeletionRepositoryParticipant
}
