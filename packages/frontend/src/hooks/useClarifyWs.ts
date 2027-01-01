// RFC-023 PR-C T24 — focused WS subscription for the clarify detail page.
//
// useTaskSync already invalidates the clarify queries when the task-detail
// canvas is mounted; that handles the "task page tab + clarify list" case.
// But the dedicated `/clarify/$nodeRunId` page is not under /tasks and
// usually doesn't have a task subscription. This hook fills that gap: it
// subscribes to /ws/tasks/{taskId}. The clarify.* event types and the
// node.status of the round's own run invalidate the three clarify query keys,
// task.status the task and its question board.
//
// `taskId` is read from the session payload — pass `null` until the page
// has loaded the session, then the hook lazily upgrades to the live
// subscription. This way the hook never opens a WS before we know which
// task to subscribe to.
//
// RFC-152 — thin wrapper over the useWsInvalidation rules table. When this
// mounts next to useTaskSync on the same task, the shared-socket layer (D5)
// keeps a single physical connection. The onDraftUpdated callback rides the
// rule's side-effect slot.

import { CLARIFY_QUERY_KEYS, TASK_QUERY_KEYS } from '@/lib/query-keys'
import type { QueryKey } from '@tanstack/react-query'
import type { TaskActorRole, TaskWsMessage } from '@agent-workflow/shared'
import { WS_PATHS } from '@agent-workflow/shared'
import { NO_REFRESH, useWsInvalidation, type WsInvalidationRules } from './useWsInvalidation'

export interface UseClarifyWsOpts {
  /** Task id of the currently-loaded clarify round, or null while pending. */
  taskId: string | null
  /** Intermediary node_run id currently focused — used to scope the detail
   *  invalidation. RFC-058 renamed from `clarifyNodeRunId`. */
  intermediaryNodeRunId: string | null
  /** RFC-099 (D14) — fired when another member saves a draft on the focused
   *  round (frames for other node_runs are ignored). */
  onDraftUpdated?: (frame: {
    questionId: string
    editor: { userId: string; displayName: string; role: TaskActorRole }
  }) => void
}

/** Refetch the focused round detail (if any) + the list + the badge count. */
function clarifySurface(ctx: UseClarifyWsOpts): QueryKey[] {
  const keys: QueryKey[] = []
  if (ctx.intermediaryNodeRunId !== null) {
    keys.push(CLARIFY_QUERY_KEYS.detail(ctx.intermediaryNodeRunId))
  }
  keys.push(CLARIFY_QUERY_KEYS.list(), CLARIFY_QUERY_KEYS.pendingCount())
  return keys
}

// RFC-056 — cross-clarify events invalidate the same surface as the
// self-clarify pair (mixed list + focused detail + badge).
const RULES: WsInvalidationRules<TaskWsMessage, UseClarifyWsOpts> = {
  // RFC-099 (D14): collaborative draft frames — refetch the focused round
  // (brings the latest draftAnswers + per-question attribution) and let
  // the page show "X just edited question N". Another round is not refetched before it is
  // opened: a round left right after typing would go on naming the last editor before that.
  'clarify.draft.updated': (msg, ctx) => {
    if (msg.nodeRunId === ctx.intermediaryNodeRunId) {
      ctx.onDraftUpdated?.({ questionId: msg.questionId, editor: msg.editor })
    }
    return [CLARIFY_QUERY_KEYS.detail(msg.nodeRunId)]
  },
  // RFC-372 O8: a follow-up started or settled; the round reports its state.
  'clarify.followup.updated': (msg, ctx) =>
    ctx.intermediaryNodeRunId !== null && msg.nodeRunId === ctx.intermediaryNodeRunId
      ? [CLARIFY_QUERY_KEYS.detail(ctx.intermediaryNodeRunId)]
      : undefined,
  'clarify.created': (_msg, ctx) => clarifySurface(ctx),
  'clarify.answered': (_msg, ctx) => clarifySurface(ctx),
  'cross-clarify.created': (_msg, ctx) => clarifySurface(ctx),
  'cross-clarify.answered': (_msg, ctx) => clarifySurface(ctx),
  'cross-clarify.rejected': (_msg, ctx) => clarifySurface(ctx),
  // Under the picker of each question the page says what sending it does to the wrappers of the
  // workflow. A workflow sync changes that, and the nodes that can be picked; it starts no node, so
  // these frames are all that comes of it.
  'task.status': (_msg, { taskId }) => [
    TASK_QUERY_KEYS.detail(taskId),
    TASK_QUERY_KEYS.questions(taskId),
  ],
  // RFC-740: apart from that the page shows clarify rounds only; none of the other frames of the
  // task channel refreshes it.
  // The workgroup room is not on this page.
  'wg.message.created': NO_REFRESH,
  'wg.assignment.updated': NO_REFRESH,
  'wg.gate.updated': NO_REFRESH,
  // The only frame when somebody submits the whole round in the answer dialog of the task page, and
  // when a round still open is closed because the task is done.
  'node.status': (msg, ctx) =>
    ctx.intermediaryNodeRunId !== null && msg.nodeRunId === ctx.intermediaryNodeRunId
      ? clarifySurface(ctx)
      : undefined,
  // Known gap: no frame follows when a round still open is closed because the task is canceled,
  // because the last human member is taken out of the workgroup, or because the wrapper around it
  // starts over, and none tells of single questions that are submitted in the answer dialog. The
  // page keeps showing them as waiting for an answer until something else refreshes it
  // (docs/audit-backlog.md, "澄清页：任务结束或工作组关闭澄清后，页面仍显示这一轮在等回答").
  // Reading the round again on task.status or task.done would not help: they are sent before it is
  // closed.
  'task.done': NO_REFRESH,
  // The output of a running node is not on this page.
  'node.event': NO_REFRESH,
  // Reviews are not on this page.
  'review.created': NO_REFRESH,
  'review.decision_made': NO_REFRESH,
  'review.comment_added': NO_REFRESH,
  'review.comment_deleted': NO_REFRESH,
  'review.comment_updated': NO_REFRESH,
  'review.selection_changed': NO_REFRESH,
}

export function useClarifyWs(opts: UseClarifyWsOpts): void {
  useWsInvalidation<TaskWsMessage, UseClarifyWsOpts>(
    opts.taskId === null ? null : WS_PATHS.task(opts.taskId),
    RULES,
    opts,
    { reconcileOnOpen: (ctx) => (ctx === undefined ? [] : clarifySurface(ctx)) },
  )
}
