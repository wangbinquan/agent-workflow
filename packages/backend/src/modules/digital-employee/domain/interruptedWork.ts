// A Case has one pointer to the step that comes next. News that takes the place of a due step takes the pointer over as
// well, so the round it starts keeps the name of that step: after the news the type package can go on with it.
import type { EmployeeTypePackageDescriptor } from './model'

type ReactionRule = Pick<
  EmployeeTypePackageDescriptor['reactionRules'][number],
  'workItemRef' | 'preemptsContinuation' | 'resumesBlocked'
>

/** What the round that starts now remembers; undefined when nothing was pushed aside. */
export function interruptedWorkItem(input: {
  /** The step that was due, if any. */
  readonly due: string | null
  readonly starting: string
  /** The rule of the event that starts the round; null when the due step itself starts. */
  readonly rule: ReactionRule | null
  readonly rules: readonly ReactionRule[]
  /** What the round before remembered. */
  readonly remembered: string | undefined
}): string | undefined {
  const { due, starting, rule, rules, remembered } = input
  // A person asked for something: that replaces whatever was under way.
  if (rule?.resumesBlocked) return undefined
  // A look at earlier news that was due itself is no work to come back to: it happens again now, and what it had pushed
  // aside is still owed.
  const onlyLooked = rules.some(
    (other) => other.preemptsContinuation && !other.resumesBlocked && other.workItemRef === due,
  )
  const interrupted = rule !== null && due !== null && !onlyLooked ? due : remembered
  return interrupted === starting ? undefined : interrupted
}
