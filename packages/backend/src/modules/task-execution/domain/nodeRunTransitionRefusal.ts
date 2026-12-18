// RFC-721 (RFC-294 W9-C2 step 1) — task-execution's answer to the shared state machine's refusal.
//
// `nextNodeRunStatus` (`@agent-workflow/shared`) refuses an illegal event with a plain `IllegalNodeRunTransition`, so
// the shared package stays free of the backend's error family. Task-execution is its only caller and translates the
// refusal where the two meet: a validation error with the same code and message — what the HTTP layer has always
// answered (422, no details) — so `platform/http` needs no special case for it. Anything else is rethrown unchanged.
import {
  IllegalNodeRunTransition,
  nextNodeRunStatus,
  type NodeRunStatus,
  type NodeRunTransitionEvent,
} from '@agent-workflow/shared'
import { ValidationError } from '@/platform/errors/domainErrors'

/** The status `event` moves a node run in `from` to; an illegal event is refused with `illegal-node-run-transition`. */
export function nodeRunTransitionTarget(
  from: NodeRunStatus,
  event: NodeRunTransitionEvent,
): NodeRunStatus {
  try {
    return nextNodeRunStatus(from, event)
  } catch (error) {
    if (error instanceof IllegalNodeRunTransition)
      throw new ValidationError('illegal-node-run-transition', error.message)
    throw error
  }
}
