// RFC-689 (RFC-294 S15 batch 7b) — the one module the runtime mechanics adapter (`../collaborationRuntimeMechanics.ts`)
// loads for the borrow resolution. HEAD fdde7a191's adapter awaited a single `import('./taskQuestionDispatch')` and called
// `resolveBorrowForNode`; this module binds the use case (`application/questions/questionDispatch.ts`) to the read port the
// factory builds (`./questionDispatchStore.ts`), statically: the adapter still awaits one import and the resolution starts
// in the call (RFC-685 implementation gate N1). It holds no statement and decides nothing.
import type { WorkflowDefinition } from '@agent-workflow/shared'
import { resolveBorrowForNode } from '../../application/questions/questionDispatch'
import {
  createQuestionDispatchReads,
  type QuestionDispatchDependencyInput,
} from './questionDispatchStore'

/** The node's borrowed agent (null = its own) on this call's read port; refuses an ambiguous borrow. */
export function resolveQuestionBorrowForNode(
  input: QuestionDispatchDependencyInput,
  taskId: string,
  nodeId: string,
  iteration: number,
  definition: WorkflowDefinition,
): Promise<string | null> {
  return resolveBorrowForNode(
    createQuestionDispatchReads(input),
    taskId,
    nodeId,
    iteration,
    definition,
  )
}
