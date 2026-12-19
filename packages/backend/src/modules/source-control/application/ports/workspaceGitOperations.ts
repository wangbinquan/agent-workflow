// RFC-725 (RFC-294 W5 step two, upper half) — the three git operations other contexts ask of a task workspace: the
// node-run snapshot rollback (task-execution's resume and retry, collaboration's review gate through the assembly root),
// the canonical change count behind the zero-delta warning and the pre-rollback snapshot check. The deployment selects
// the implementation (`bootstrap/standalone.ts`: the local git; the hosted root: an explicit refusal — the daemon of a
// hosted deployment runs no git); callers hold references, never paths.

import type { WorkspaceRef } from '../../domain/workspaceRef'

/** Git operations on one workspace reference, as the selected deployment performs them. */
export interface WorkspaceGitOperations {
  /** Reset the workspace to a recorded pre-snapshot (`''`: the clean tree); fails closed when the snapshot is gone. */
  rollbackToSnapshot(workspaceRef: WorkspaceRef, snapshot: string): Promise<void>
  /** Files changed against `fromCommit`, untracked files included. */
  filesChanged(workspaceRef: WorkspaceRef, fromCommit: string): Promise<number>
  /** Whether `sha` still names a commit in the workspace's object database. */
  commitExists(workspaceRef: WorkspaceRef, sha: string): Promise<boolean>
}
