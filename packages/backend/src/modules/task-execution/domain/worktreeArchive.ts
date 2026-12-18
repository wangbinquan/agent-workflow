// RFC-717 — the pure decisions of Task Execution's worktree archive member (RFC-213 G4a capture / reconstruction).
//
// A restore's verification rebuilds every captured worktree that is missing on disk and records the ones it creates in
// the restore operation's work directory: `<taskId>.started` before `git worktree add`, `<taskId>.done` once the
// captured overlay is complete. These decisions read those records (no I/O here):
//
//   D2  a resumed restore redoes a worktree it left half-built (started, not done, present): the half-built tree is
//       removed, its registration pruned, and the worktree created again — it used to be skipped as "already present"
//       and verified with part of the overlay missing;
//   D3  a rollback parks the worktrees this operation created (started, present) — never one that existed before the
//       restore (no record) — out of their original place and out of their mirror's worktree list.

/** What one captured worktree's reconstruction does. */
export type WorktreeReconstructionAction =
  /** Missing on disk: create it (`git worktree add` + overlay), recording it first. */
  | 'create'
  /** This operation created it in an earlier attempt and the attempt did not finish: remove, prune, create again. */
  | 'redo'
  /** This operation created it completely in an earlier attempt: counted as reconstructed, nothing done again. */
  | 'reconstructed'
  /** It existed before this restore: never overwritten. */
  | 'present'

export function decideWorktreeReconstruction(input: {
  /** The operation recorded that it started creating this worktree. */
  readonly started: boolean
  /** The operation recorded that it finished this worktree (overlay complete). */
  readonly done: boolean
  /** A directory exists at the worktree path. */
  readonly present: boolean
}): WorktreeReconstructionAction {
  if (!input.present) return 'create'
  if (!input.started) return 'present'
  return input.done ? 'reconstructed' : 'redo'
}

/** Rollback: only a worktree this operation started creating, and only while it is still on disk, is parked. */
export function worktreeParkedOnRollback(input: {
  readonly started: boolean
  readonly present: boolean
}): boolean {
  return input.started && input.present
}
