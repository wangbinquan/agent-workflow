// node_run 状态写的两件共用之物：源头终止（MR/PR 关闭或合并）之后还能不能动这一行的判据，和 CAS 没抢到时的错误。
//
// 判据有两类读者，所以不能各写一份（RFC-326）：task-execution 写状态的两处
//（`infrastructure/nodeRunLifecycleTransition.ts` 与 `infrastructure/nodeRunLifecyclePersistence.ts`；后者到 RFC-734 为止
// 自带一份相同的判据），以及协作侧评审决定在回滚工作树之前的预检（`application/review/reviewDecision.ts`）。
//
// 本文件是叶子：只依赖 `@agent-workflow/shared` 与 `@/platform/errors/domainErrors`。

import type { NodeRunStatus } from '@agent-workflow/shared'

import { ConflictError } from '@/platform/errors/domainErrors'

const SOURCE_TERMINATION_BLOCKED_NODE_STATUSES: ReadonlySet<NodeRunStatus> = new Set([
  'pending',
  'running',
  'awaiting_review',
  'awaiting_human',
])

/**
 * RFC-303 admission under a source-termination fence. RFC-326 exports it so the
 * review decision's pre-check (before any worktree rollback) and the transactional
 * helpers apply ONE predicate instead of two copies that could drift.
 */
export function assertNodeRunSourceTerminationAdmission(
  taskId: string,
  fence: 'closed' | 'merged' | null,
  to: NodeRunStatus,
): void {
  if (fence === null || !SOURCE_TERMINATION_BLOCKED_NODE_STATUSES.has(to)) return
  throw new ConflictError(
    fence === 'closed' ? 'task-source-terminal-closed' : 'task-source-terminal-merged',
    `task ${taskId} is fenced by an MR/PR ${fence} event; cannot move a node run to ${to}`,
  )
}

/**
 * Raised when CAS UPDATE affected 0 rows — the row's status is no longer
 * the value we read a moment ago (someone else wrote it concurrently), or
 * the row was deleted. Mapped to HTTP 409 by `platform/errors/domainErrors`.
 */
export class ConcurrentNodeRunTransition extends ConflictError {
  constructor(nodeRunId: string, expectedFrom: NodeRunStatus, eventKind: string) {
    super(
      'concurrent-node-run-transition',
      `node_run ${nodeRunId} status changed concurrently (expected '${expectedFrom}', event '${eventKind}')`,
    )
  }
}
