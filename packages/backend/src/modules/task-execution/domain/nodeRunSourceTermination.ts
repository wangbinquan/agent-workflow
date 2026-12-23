// RFC-303 — the task's MR/PR was closed or merged: the statuses a node run may no longer be moved to.
//
// RFC-326: the review decision asks before it rolls a worktree back, the status writers ask inside their transaction, and both ask
// this one predicate, so the two answers cannot differ. RFC-734: it stood in `platform/persistence/nodeRunLifecycleCore.ts`, a leaf
// between two copies of the node-run status writes. One copy is left, and the rule is this module's.
import type { NodeRunStatus } from '@agent-workflow/shared'
import { ConflictError } from '@/platform/errors/domainErrors'
import type { SourceTerminationFence } from './sourceTermination'

const SOURCE_TERMINATION_BLOCKED_NODE_STATUSES: ReadonlySet<NodeRunStatus> = new Set([
  'pending',
  'running',
  'awaiting_review',
  'awaiting_human',
])

/** Refuses the move of a node run to a live status while its task is fenced. */
export function assertNodeRunSourceTerminationAdmission(
  taskId: string,
  fence: SourceTerminationFence | null,
  to: NodeRunStatus,
): void {
  if (fence === null || !SOURCE_TERMINATION_BLOCKED_NODE_STATUSES.has(to)) return
  throw new ConflictError(
    fence === 'closed' ? 'task-source-terminal-closed' : 'task-source-terminal-merged',
    `task ${taskId} is fenced by an MR/PR ${fence} event; cannot move a node run to ${to}`,
  )
}
