import { ConflictError } from '@/platform/errors/domainErrors'
import type {
  ClarifyFollowupActivity,
  ClarifyFollowupInFlight,
} from '../application/ports/clarifyFollowup'

/**
 * RFC-697 (RFC-294 S20, collaboration): the registry is the application's — bootstrap builds one per application and
 * hands it to the follow-up operations and the round seal. Native generators are process-owned and abort with this
 * process. The round seal reads this same registry, so it owns no answers and keeps one entry per round.
 */
export function createClarifyFollowupActivity(): ClarifyFollowupActivity {
  const active = new Map<string, ClarifyFollowupInFlight>()
  return Object.freeze<ClarifyFollowupActivity>({
    current: (nodeRunId: string) => active.get(nodeRunId),
    begin(nodeRunId: string, inFlight: ClarifyFollowupInFlight) {
      if (active.has(nodeRunId))
        throw new ConflictError(
          'clarify-followup-busy',
          'A follow-up is already being generated for this round.',
        )
      active.set(nodeRunId, inFlight)
      return () => {
        if (active.get(nodeRunId) === inFlight) active.delete(nodeRunId)
      }
    },
  })
}

/** A canceled generation no longer blocks submission while it settles. */
export function assertClarifyFollowupIdle(
  activity: ClarifyFollowupActivity,
  nodeRunId: string,
): void {
  const inFlight = activity.current(nodeRunId)
  if (inFlight && !inFlight.abort.signal.aborted)
    throw new ConflictError(
      'clarify-followup-busy',
      'A follow-up is being generated. Wait for it or cancel it before submitting.',
    )
}
