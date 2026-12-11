// RFC-689 (RFC-294 S15 batch 7b; RFC-685 implementation gate N1) — the one module the route adapter
// (`../collaborationRouteOperations.ts`) loads for `clarify.seal`. RFC-683 left that site with two sequential deferred
// imports (the use case, then the store factory), so the use case started a few microtask turns after the single
// `import('./clarify/seal')` the adapter awaited before RFC-683. This module binds the use case
// (`application/clarify/sealRound.ts`) to the store the factory builds (`./sealStore.ts`), statically: the adapter awaits
// one import and the use case starts in the call. It holds no statement and decides nothing.
import {
  sealRoundQuestions,
  type SealRoundQuestionsArgs,
  type SealRoundQuestionsResult,
} from '../../application/clarify/sealRound'
import { createClarifySealStore } from './sealStore'

/** The route's seal of a clarify round's questions, with this call's store. */
export function sealClarifyRoundQuestions(
  input: Parameters<typeof createClarifySealStore>[0],
  args: SealRoundQuestionsArgs,
): Promise<SealRoundQuestionsResult> {
  return sealRoundQuestions(createClarifySealStore(input), args)
}
