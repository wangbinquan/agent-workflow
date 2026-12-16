// RFC-384: daemon queued recovery enters Intent through its composition boundary.
import {
  resumeQueuedIntentWorkingSets as resumeWorkingSets,
  type IntentDispatchDeps,
} from '../application/dispatcher'

export type { IntentDispatchDeps }
// RFC-699 (RFC-294 S20, intent): the application's turn activity; bootstrap builds one per application.
export { createIntentTurnActivity } from '../application/turnEngine'

// RFC-503: no empty-list guard here — application's resume treats an empty list as a no-op (no listing, no loop, no events).
// RFC-713: resolves with the sessions a closed application work admission deferred (the queued resumption retries them).
export async function resumeQueuedIntentWorkingSets(
  dependencies: IntentDispatchDeps,
  sessionIds: readonly string[],
): Promise<readonly string[]> {
  return (await resumeWorkingSets(dependencies, sessionIds)).deferred
}
