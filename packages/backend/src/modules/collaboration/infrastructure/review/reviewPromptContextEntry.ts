// RFC-686 (RFC-294 S15 batch 6b) — the one module the runtime mechanics adapter (`../collaborationRuntimeMechanics.ts`)
// loads for `buildReviewPromptContext`. HEAD 302cefa's adapter awaited a single `import('./review')` and called the
// builder; this module binds the use case (`application/review/reviewPromptContext.ts`) to the reads the factory builds
// (`./reviewRouteStore.ts`), statically, so the adapter still awaits one import and the use case starts in the call
// (RFC-685 implementation gate N1). It holds no statement and decides nothing.
import type { ReviewPromptContext } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  buildReviewPromptContext,
  type ReviewPromptContextArgs,
} from '../../application/review/reviewPromptContext'
import type { ReviewUpstreamAgentPort } from '../../composition/required-ports'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import { createReviewPromptContextDependencies } from './reviewRouteStore'

/** The rerun prompt context of an upstream, with this call's reads. */
export function reviewPromptContext(
  input: Readonly<{
    db: PersistenceDb
    taskExecutionParticipants: TaskExecutionParticipantBindings
    upstreamAgents: ReviewUpstreamAgentPort
  }>,
  args: ReviewPromptContextArgs,
): Promise<ReviewPromptContext | undefined> {
  return buildReviewPromptContext(createReviewPromptContextDependencies(input), args)
}
