// RFC-688 (RFC-294 S15 batch 7a) — whether a task accepts task questions (a manual question's creation, a question
// dispatch), moved verbatim from HEAD a7c921f7f's `infrastructure/taskQuestions.ts`. The question board
// (`application/questions/taskQuestionBoard.ts`) and the question dispatch (`application/questions/questionDispatch.ts`
// since RFC-689, whose in-transaction re-read checks the closed set itself) take it from here.
import { ConflictError } from '@/platform/errors/domainErrors'

/** RFC-120 §15 (Codex re-gate) — task statuses that will NEVER re-enter scheduling, so a
 *  manual question created / dispatched on them would strand (no scheduler to run the rerun).
 *  `failed`/`interrupted`/`awaiting_*` are resumable/active (resumeTask resumes them), so they
 *  are NOT terminal here. Shared by createManualTaskQuestion + dispatchTaskQuestions (incl.
 *  the in-tx CAS re-read).
 *
 *  flag-audit W0（§3-13）: renamed from `TERMINAL_TASK_STATUSES` — that name collided with
 *  shared/lifecycle.ts's 4-value lifecycle terminal set (this one is a deliberately NARROWER
 *  question-dispatch policy), and the same-name-different-meaning pair was a standing
 *  import-autocomplete trap (structuralDiff/store.ts already had to alias around it). */
export const QUESTION_DISPATCH_CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set([
  'done',
  'canceled',
])

/** Throw a ConflictError when the task is terminal (done/canceled). Used BEFORE any insert /
 *  dispatched_at stamp / node_run mint so nothing is left orphaned on a finished task. */
export function assertTaskAcceptsQuestions(taskId: string, status: string): void {
  if (QUESTION_DISPATCH_CLOSED_TASK_STATUSES.has(status)) {
    throw new ConflictError(
      'task-terminal',
      `task ${taskId} is ${status}; it will not re-enter scheduling, so questions cannot be created or dispatched on it`,
    )
  }
}
