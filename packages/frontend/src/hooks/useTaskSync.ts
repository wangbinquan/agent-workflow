// Subscribe to /ws/tasks/{taskId} for the detail page. Invalidates the
// task / node-runs / diff queries on relevant events. The diff query is
// only invalidated on task.status or task.done because per-event diff
// recomputes would be expensive; tracked separately for future tuning.
//
// RFC-152 — thin wrapper over the useWsInvalidation rules table; the socket
// is shared per path (D5), so mounting this next to useClarifyWs on the
// same task keeps a single physical connection.
//
// The per-frame → query-key mapping lives in the pure `buildTaskSyncRules`
// so it is unit-testable without a socket or a render
// (tests/task-sync-rules.test.ts); the hook is a thin binding over it.

import type { QueryKey } from '@tanstack/react-query'
import type { TaskWsMessage } from '@agent-workflow/shared'
import { WS_PATHS } from '@agent-workflow/shared'
import { CLARIFY_QUERY_KEYS, REVIEW_QUERY_KEYS, TASK_QUERY_KEYS } from '@/lib/query-keys'
import { workgroupRoomKey } from '@/lib/workgroup-room'
import { taskChildrenQueryKey } from './useTaskChildren'
import { NO_REFRESH, useWsInvalidation, type WsInvalidationRules } from './useWsInvalidation'

/**
 * The task-detail WS → react-query invalidation table, as a pure function of
 * the task id. Exported so the frame→key contract is asserted directly
 * (tests/task-sync-rules.test.ts) — the hook below is just `useWsInvalidation`
 * wired to this table on the per-task socket path.
 */
export function buildTaskSyncRules(taskId: string | null): WsInvalidationRules<TaskWsMessage> {
  // task.status / task.done also re-fetch node-runs/outputs on terminal
  // transitions: the per-node status/output events may interleave with
  // task.done in either order (or drop on slower runners), so without this
  // the panel can stay stuck on "pending…" after the task heading shows
  // "done". Caught by the macOS Playwright e2e at main.spec.ts:243.
  const taskTerminal = (): QueryKey[] => [
    TASK_QUERY_KEYS.detail(taskId),
    TASK_QUERY_KEYS.diff(taskId),
    TASK_QUERY_KEYS.nodeRuns(taskId),
    // Before a question is sent, the board says what that does to the wrappers of the
    // workflow. A workflow sync changes the answer and starts no node, so these frames
    // are all that comes of it.
    TASK_QUERY_KEYS.questions(taskId),
    // RFC-167 PR-3: dynamic-workflow phase transitions (generating →
    // awaiting_confirm → executing) always ride a task-status flip, and the
    // dw slot lives in the room aggregate — refresh it alongside the task
    // row. Harmless for non-workgroup tasks (no active query under the key).
    workgroupRoomKey(taskId),
    // RFC-245: a parent reaching a terminal state is also when its children
    // settle (cascade cancel / merge-back), and it is the LAST refresh the
    // children query gets — `useTaskChildren` stops polling once neither the
    // parent nor any child is active.
    taskChildrenQueryKey(taskId ?? ''),
  ]
  // RFC-005: review.* events invalidate the per-review detail (if any tab
  // has that page open) + the list + pending-count so the sidebar badge
  // updates without waiting for the 15s poll. RFC-142: a decision / fresh
  // round also changes the round history (list expand + multi-doc
  // historical view both key off it).
  const reviewKeys = (nodeRunId: string): QueryKey[] => [
    REVIEW_QUERY_KEYS.detail(nodeRunId),
    REVIEW_QUERY_KEYS.list(),
    REVIEW_QUERY_KEYS.pendingCount(),
    REVIEW_QUERY_KEYS.rounds(nodeRunId),
  ]
  // The detail carries the comments of the first document only; a multi-document
  // review reads those of every other document with the version body.
  const reviewCommentKeys = (nodeRunId: string): QueryKey[] => [
    ...reviewKeys(nodeRunId),
    REVIEW_QUERY_KEYS.versionBodies(nodeRunId),
  ]
  // RFC-023: clarify.* events — the task-detail page may have the
  // per-session detail open; the /clarify list + the sidebar badge both
  // want a refetch when a new session is created or sealed. RFC-120: a
  // new/answered clarify round lazily collects new question entries and
  // moves their phase — refresh the board.
  const clarifyKeys = (nodeRunId: string): QueryKey[] => [
    CLARIFY_QUERY_KEYS.detail(nodeRunId),
    CLARIFY_QUERY_KEYS.list(),
    CLARIFY_QUERY_KEYS.pendingCount(),
    TASK_QUERY_KEYS.questions(taskId),
  ]

  const rules: WsInvalidationRules<TaskWsMessage> = {
    'task.status': () => taskTerminal(),
    'task.done': () => taskTerminal(),
    // RFC-164 PR-4 — workgroup room frames ride this same per-task channel
    // (one physical connection). Payloads are id-only by design; the rule is
    // simply "re-fetch the room aggregate" — messages, assignments and the
    // gate all live in the single GET /api/workgroup-tasks/:id/room response,
    // keyed by workgroupRoomKey (single source shared with WorkgroupRoom).
    'wg.message.created': () => [workgroupRoomKey(taskId)],
    'wg.assignment.updated': () => [workgroupRoomKey(taskId)],
    'wg.gate.updated': () => [workgroupRoomKey(taskId)],
    // RFC-120: the question board's phases derive from node_runs (handler
    // pending→running→done) — refresh it on every node status change.
    // RFC-122: reconcile the per-node clarify directive toggles on any node
    // activity (another tab's flip lands here; the acting tab is already
    // optimistic + invalidated).
    // RFC-179: the workgroup room aggregate's memberRuns view (执行中 pills /
    // active-execution rows / 点成员看当前 session) derives from node_run
    // STATUS, which only moves via node.status — NOT the wg.* frames. Without
    // this key the room looks frozen the whole time a leader/member opencode
    // session is thinking (no message posted yet) and only catches up on F5 /
    // the 15s poll. node.event (high-frequency streaming) is deliberately NOT
    // wired here — it would refetch the room on every token. Harmless for
    // non-workgroup tasks (no active query under the key).
    'node.status': () => [
      TASK_QUERY_KEYS.nodeRuns(taskId),
      TASK_QUERY_KEYS.questions(taskId),
      TASK_QUERY_KEYS.clarifyDirectives(taskId),
      workgroupRoomKey(taskId),
      // RFC-245 (design gate P0-2): a call node launching its child stamps
      // `child_task_id` on the call row and flips that row to running, so this
      // frame is exactly when the direct-children list goes stale. The key is
      // ['tasks','children',id] — NOT a prefix of TASK_QUERY_KEYS.detail(taskId), so none of
      // the keys above cover it. Without this the children query (whose polling
      // switches off on an empty result) could stay empty forever, and every
      // consumer that treats "loaded and absent" as proof — the ChildTaskLink
      // placeholder and RFC-245's canvas click affordance — would be wrong for
      // the rest of the page's life.
      taskChildrenQueryKey(taskId ?? ''),
    ],
    // Future: render directly on a node-events feed instead of going
    // through react-query. For now we just keep the node-runs row's
    // token usage etc. up to date.
    'node.event': () => [TASK_QUERY_KEYS.nodeRuns(taskId)],
    'review.created': (msg) => reviewKeys(msg.nodeRunId),
    // The decision flip also moves the host task between statuses
    // (awaiting_review ↔ running ↔ done), so refresh that too.
    'review.decision_made': (msg) => [
      ...reviewKeys(msg.nodeRunId),
      TASK_QUERY_KEYS.detail(taskId),
      TASK_QUERY_KEYS.nodeRuns(taskId),
    ],
    'review.comment_added': (msg) => reviewCommentKeys(msg.nodeRunId),
    'review.comment_deleted': (msg) => reviewCommentKeys(msg.nodeRunId),
    'review.comment_updated': (msg) => reviewCommentKeys(msg.nodeRunId),
    // RFC-079: a multi-document item's accepted/not_accepted choice changed
    // in another tab — refresh the detail so the left-rail chips + the
    // approve gate stay in sync.
    'review.selection_changed': (msg) => reviewKeys(msg.nodeRunId),
    'clarify.created': (msg) => clarifyKeys(msg.nodeRunId),
    // RFC-123: a 'stop' answer writes the per-(task, asking-node) clarify
    // directive (the canvas toggle's single source of truth). Refresh the
    // toggles so an already-mounted canvas reflects 停止反问 immediately, not
    // only after the follow-up node.status from the rerun.
    'clarify.answered': (msg) => [
      ...clarifyKeys(msg.nodeRunId),
      TASK_QUERY_KEYS.detail(taskId),
      TASK_QUERY_KEYS.nodeRuns(taskId),
      TASK_QUERY_KEYS.clarifyDirectives(taskId),
    ],
    // RFC-161: cross-clarify events also invalidate node-runs so the task-detail
    // canvas's clarify-node click target (clarifyNavKind, stamped in
    // taskNodeRunsProjection) stays fresh — cross-clarify parity with the self
    // `clarify.created`/`clarify.answered` refresh above. Keeps the RFC-123
    // directive invalidation (the single-source canvas toggle still needs it on
    // 'stop'). All three carry the intermediary node_run id (ws.ts).
    'cross-clarify.created': (msg) => [
      ...clarifyKeys(msg.nodeRunId),
      TASK_QUERY_KEYS.nodeRuns(taskId),
    ],
    'cross-clarify.answered': (msg) => [
      ...clarifyKeys(msg.nodeRunId),
      TASK_QUERY_KEYS.detail(taskId),
      TASK_QUERY_KEYS.nodeRuns(taskId),
      TASK_QUERY_KEYS.clarifyDirectives(taskId),
    ],
    'cross-clarify.rejected': (msg) => [
      ...clarifyKeys(msg.nodeRunId),
      TASK_QUERY_KEYS.detail(taskId),
      TASK_QUERY_KEYS.nodeRuns(taskId),
      TASK_QUERY_KEYS.clarifyDirectives(taskId),
    ],
    // Known gap: the centralized answer pane of the task page does not pick up a draft
    // someone else saved until something else refreshes it (docs/audit-backlog.md).
    'clarify.draft.updated': NO_REFRESH,
    // The follow-up state is shown on the clarify detail page only; useClarifyWs refreshes it.
    'clarify.followup.updated': NO_REFRESH,
  }
  return rules
}

export function useTaskSync(taskId: string | null): void {
  useWsInvalidation<TaskWsMessage>(
    taskId === null ? null : WS_PATHS.task(taskId),
    buildTaskSyncRules(taskId),
    undefined,
    {
      // Prefix invalidation reconciles task detail + node runs + diff + alerts.
      // The remaining keys cover side surfaces that share this task stream.
      reconcileOnOpen: () => [
        TASK_QUERY_KEYS.detail(taskId),
        REVIEW_QUERY_KEYS.prefix(),
        CLARIFY_QUERY_KEYS.prefix(),
        TASK_QUERY_KEYS.questions(taskId),
        TASK_QUERY_KEYS.clarifyDirectives(taskId),
        workgroupRoomKey(taskId),
      ],
    },
  )
}
