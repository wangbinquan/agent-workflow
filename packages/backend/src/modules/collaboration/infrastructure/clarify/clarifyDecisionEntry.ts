// RFC-689 (RFC-294 S15 batch 7b; RFC-685 implementation gate N1) — the one module the clarify decision command adapter
// (`../clarifyDecisionCommand.ts`) loads on submit. RFC-683 left that site with two sequential deferred imports (the use
// case, then the dependency factory), so the use case started a few microtask turns after the single
// `import('./clarify/autoDispatch')` the adapter awaited before RFC-683. This module binds the use case
// (`application/clarify/autoDispatch.ts`) to the dependencies the factory builds (`./autoDispatchStore.ts`), statically:
// the adapter awaits one import and the use case starts in the call. It holds no statement and decides nothing.
import {
  autoDispatchClarifyRoundWithDecision,
  type AutoDispatchClarifyDecisionResult,
} from '../../application/clarify/autoDispatch'
import { createClarifyAutoDispatchDependencies } from './autoDispatchStore'

/** The quick clarify decision with this call's dependencies (seal, decision, dispatch). */
export function submitClarifyDecisionCommand(
  input: Parameters<typeof createClarifyAutoDispatchDependencies>[0],
  args: Parameters<typeof autoDispatchClarifyRoundWithDecision>[1],
): Promise<AutoDispatchClarifyDecisionResult> {
  return autoDispatchClarifyRoundWithDecision(createClarifyAutoDispatchDependencies(input), args)
}
