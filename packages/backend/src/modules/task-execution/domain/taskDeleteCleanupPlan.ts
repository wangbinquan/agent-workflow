// RFC-692 (RFC-294 S15 batch 8) — the cleanup plan a task deletion freezes before its first destructive step, moved from
// `infrastructure/taskDeleteRecovery.ts` (the deletion's use case, `application/taskDeletion.ts`, builds it; the boot
// recovery parses it back). Types only.

/** A worktree the deleted task owned — captured BEFORE the row (and its
 *  cascade) vanish, so the post-tx cleanup still knows what to reap. */
export interface DeleteWorktreeTarget {
  readonly repoPath: string
  readonly worktreePath: string
}

export interface DeleteCleanupPlanV2 {
  readonly v: 2
  readonly taskId: string
  readonly parentTaskId: string | null
  readonly worktrees: readonly DeleteWorktreeTarget[]
  readonly directories: readonly string[]
}
