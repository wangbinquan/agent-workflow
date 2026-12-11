// RFC-689 (RFC-294 S15 batch 7b) — the one module the question dispatch command adapter (`../questionDispatchCommand.ts`)
// loads on dispatch. HEAD fdde7a191's adapter awaited a single `import('./taskQuestionDispatch')` and called the decision
// entry, which requested the question write lock B in that same call. This module binds the use case
// (`application/questions/questionDispatch.ts`) to the dependencies the factory builds (`./questionDispatchStore.ts`),
// statically: the adapter still awaits one import and the use case starts in the call (RFC-685 implementation gate N1).
// It holds no statement and decides nothing.
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import {
  dispatchTaskQuestionsWithDecision,
  type DispatchTaskQuestionsActor,
  type DispatchTaskQuestionsDecisionArgs,
  type DispatchTaskQuestionsDecisionResult,
} from '../../application/questions/questionDispatch'
import type { HumanGateTaskLockPort } from '../../composition/required-ports'
import {
  createQuestionDispatchDependencies,
  type QuestionDispatchDependencyInput,
} from './questionDispatchStore'

/** The route / MCP decision: this call's dependencies, then the decision entry (lock B, one transaction). */
export function dispatchQuestionsWithDecision(
  input: QuestionDispatchDependencyInput,
  taskId: string,
  entryIds: string[],
  actor: DispatchTaskQuestionsActor,
  decision: DispatchTaskQuestionsDecisionArgs,
  taskLock: HumanGateTaskLockPort,
  options: { readonly historyRestrictions: HistoryRestrictionPort },
): Promise<DispatchTaskQuestionsDecisionResult> {
  return dispatchTaskQuestionsWithDecision(
    createQuestionDispatchDependencies(input),
    taskId,
    entryIds,
    actor,
    decision,
    taskLock,
    options,
  )
}
