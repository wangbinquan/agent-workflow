// RFC-731 — one generation of a task's change narrative: the closed set of its states, and what a viewer is told.
import type {
  ChangeNarrative,
  ChangeNarrativeFailureCode,
  ChangeNarrativeStatus,
} from '@agent-workflow/shared'

export const CHANGE_NARRATIVE_ATTEMPT_STATES = [
  'running',
  'done',
  'failed',
  'interrupted',
  'canceled',
] as const

/** The code of a failure that has no more specific one. */
export const GENERAL_FAILURE_CODE: ChangeNarrativeFailureCode = 'narrative-failed'

export interface ChangeNarrativeFailure {
  /** A `ChangeNarrativeFailureCode`, or the code a failed runtime selection came with. */
  readonly code: string
  readonly message: string
}

export type ChangeNarrativeAttempt =
  | { readonly state: 'running'; readonly startedAt: number }
  | {
      readonly state: 'done' | 'interrupted' | 'canceled'
      readonly startedAt: number
      readonly finishedAt: number
    }
  | {
      readonly state: 'failed'
      readonly startedAt: number
      readonly finishedAt: number
      readonly failure: ChangeNarrativeFailure
    }

export interface ChangeNarrativeRecord {
  /** The last successful narrative; null before the first one, or when the stored text no longer parses. */
  readonly narrative: ChangeNarrative | null
  readonly attempt: ChangeNarrativeAttempt
}

/** How a generation ends by itself. `canceled` is not here: only the cancel command writes it. */
export type ChangeNarrativeOutcome =
  | { readonly state: 'done'; readonly narrative: ChangeNarrative }
  | { readonly state: 'failed'; readonly failure: ChangeNarrativeFailure }
  | { readonly state: 'interrupted' }

/** `narrative`: the row's, or the one an earlier version stored. null: nothing was ever generated. */
export function changeNarrativeStatusOf(
  attempt: ChangeNarrativeAttempt | null,
  narrative: ChangeNarrative | null,
): ChangeNarrativeStatus | null {
  if (attempt === null) return narrative === null ? null : { status: 'ready', narrative }
  switch (attempt.state) {
    case 'running':
      return {
        status: 'generating',
        startedAt: attempt.startedAt,
        ...(narrative === null ? {} : { narrative }),
      }
    case 'done':
      return narrative === null ? null : { status: 'ready', narrative }
    case 'failed': {
      const last = { ...attempt.failure, at: attempt.finishedAt }
      return narrative === null
        ? { status: 'failed', ...last }
        : { status: 'ready', narrative, lastAttempt: { outcome: 'failed', ...last } }
    }
    case 'interrupted':
    case 'canceled':
      return narrative === null
        ? { status: attempt.state, at: attempt.finishedAt }
        : {
            status: 'ready',
            narrative,
            lastAttempt: { outcome: attempt.state, at: attempt.finishedAt },
          }
    default: {
      const unhandled: never = attempt
      return unhandled
    }
  }
}
