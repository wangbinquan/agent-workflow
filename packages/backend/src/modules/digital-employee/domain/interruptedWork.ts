// A Case has one pointer to the step that comes next. News that takes the place of a due step takes the pointer over as
// well, so the round it starts keeps the name of that step: after the news the type package can go on with it.
// A person's request takes the place for good, but only of what was under way when it was made.
import type { EmployeeTypePackageDescriptor } from './model'

type ReactionRule = Pick<
  EmployeeTypePackageDescriptor['reactionRules'][number],
  'workItemRef' | 'preemptsContinuation' | 'resumesBlocked'
>

/** Whether a request waits until the due work has come to its end. Two requests can wait together, and the one of the
 * lower rank was made before the work for the other one began: it would leave that work half done. */
export function comesAfterDueWork(input: {
  readonly due: string | null
  readonly starting: string
  readonly askedAt: number
  /** When the last round began that a request had started; null before the first one. */
  readonly requestBeganAt: number | null
}): boolean {
  const { due, starting, askedAt, requestBeganAt } = input
  // The step that is due answers a request for this very step.
  if (due === null || due === starting) return false
  return requestBeganAt !== null && askedAt <= requestBeganAt
}

export interface RoundBefore {
  readonly workItemRef: string
  readonly remembered: string | undefined
}

/** What the round that starts now remembers; undefined when nothing was pushed aside. */
export function interruptedWorkItem(input: {
  /** The step that was due, if any. */
  readonly due: string | null
  readonly starting: string
  /** The rule of the event that starts the round; null when the due step itself starts. */
  readonly rule: ReactionRule | null
  readonly rules: readonly ReactionRule[]
  /** Null for the first round of a Case. */
  readonly before: RoundBefore | null
}): string | undefined {
  const { due, starting, rule, rules, before } = input
  // A person asked for something: that replaces whatever was under way.
  if (rule?.resumesBlocked) return undefined
  const looks = (step: string) =>
    rules.some(
      (other) => other.preemptsContinuation && !other.resumesBlocked && other.workItemRef === step,
    )
  // A look that was due itself is no work to come back to: it happens again now, and what it had pushed aside is still
  // owed.
  if (due !== null && !looks(due)) {
    if (rule !== null) return due === starting ? undefined : due
    // The look before has chosen this step, so whatever it had pushed aside is over: it belonged to code that can be gone.
    if (before !== null && looks(before.workItemRef)) return undefined
  }
  return before?.remembered === starting ? undefined : before?.remembered
}
