// RFC-692 (RFC-294 S15 batch 8) — the cleanup plan a task deletion freezes before its first destructive step, moved from
// `infrastructure/taskDeleteRecovery.ts` (the deletion's use case, `application/taskDeletion.ts`, builds it; the boot
// recovery parses it back). Types only.

import type { RepositoryRef, WorkspaceRef } from '@/modules/source-control/public/types'

/** A worktree the deleted task owned — captured BEFORE the row (and its
 *  cascade) vanish, so the post-tx cleanup still knows what to reap. RFC-726: bound references (unbound targets never
 *  enter the plan); the stored plan holds their strings, decoded by the boot recovery. */
export interface DeleteWorktreeTarget {
  readonly repoPath: RepositoryRef
  readonly worktreePath: WorkspaceRef
}

export interface DeleteCleanupPlanV2 {
  readonly v: 2
  readonly taskId: string
  readonly parentTaskId: string | null
  readonly worktrees: readonly DeleteWorktreeTarget[]
  readonly directories: readonly string[]
}
