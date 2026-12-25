// RFC-731 — the record of a task's change narrative: the last successful document and the last generation, one row per
// task. Every write that ends a generation names it; one that was canceled, interrupted, replaced or deleted with its
// task changes nothing.
import type {
  ChangeNarrativeOutcome,
  ChangeNarrativeRecord,
} from '../../domain/changeNarrativeAttempt'

export type ChangeNarrativeClaim =
  | { readonly kind: 'claimed' }
  /** Another generation holds (or held a moment ago) the row; its start. */
  | { readonly kind: 'taken'; readonly startedAt: number }
  | { readonly kind: 'task-missing' }

export interface ChangeNarrativeRecords {
  read(taskId: string): Promise<ChangeNarrativeRecord | null>
  /** Start `attemptId` unless one is running. The stored narrative stays. */
  claim(taskId: string, attemptId: string, at: number): Promise<ChangeNarrativeClaim>
  /** false: the generation no longer runs; nothing changed. */
  finish(
    taskId: string,
    attemptId: string,
    outcome: ChangeNarrativeOutcome,
    at: number,
  ): Promise<boolean>
  /** Cancel whichever generation runs; the one canceled, or null. */
  cancel(taskId: string, at: number): Promise<{ readonly attemptId: string } | null>
  /** Start-up: whatever still runs was left by a process that is gone. How many changed. */
  interruptRunning(at: number): Promise<number>
}
