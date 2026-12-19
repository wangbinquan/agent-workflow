// RFC-414 — the canonical delta behind the zero-delta-done warning (RFC-187 §4), moved verbatim from the node execution
// hooks in composition/nodeExecution.ts. RFC-725: the per-repository count is the deployment's workspace git operation
// (standalone: the local git, as before; hosted: the explicit refusal — the warning swallows it, as it swallowed the
// local git's failure on a hosted reference).
import type { WorkspaceGitOperations } from '@/modules/source-control/public/participants'
import { boundWorkspaceRef } from '@/modules/source-control/public/types'

/**
 * RFC-187 §4 — canonical delta for the zero-delta-done warn. Throws (engine swallows) when there's no base commit to
 * diff against.
 *
 * RFC-187 §4 (Codex impl-gate P1) — sum the delta over EVERY canonical repo at its own worktree/base. The old form
 * diffed `task.worktreePath`, which for a multi-repo task is a NON-git parent container: git threw,
 * `warnIfZeroDeltaDone` swallowed it, and the zero-delta warning silently never fired for multi-repo tasks at all.
 * Single-repo is unchanged (repos[0].worktreePath === task.worktreePath).
 */
export async function countCanonicalFilesChanged(
  repos: ReadonlyArray<{ readonly worktreePath: string; readonly baseCommit: string | null }>,
  git: WorkspaceGitOperations,
): Promise<number> {
  const diffable = repos.filter((r) => r.baseCommit !== null)
  if (diffable.length === 0) {
    throw new Error('no base commit on any repo — cannot compute canonical delta')
  }
  // RFC-726: the engine's mounts do not carry the brand yet; a running task's mounts are bound.
  const perRepo = await Promise.all(
    diffable.map((r) =>
      git.filesChanged(boundWorkspaceRef(r.worktreePath), r.baseCommit as string),
    ),
  )
  return perRepo.reduce((sum, n) => sum + n, 0)
}
