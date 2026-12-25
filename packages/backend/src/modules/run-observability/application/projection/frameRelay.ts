// RFC-633 §10 — the projection's frames on `/ws/observation`.
import type { ObservationWsMessage } from '@agent-workflow/shared'
import type { ObservationFrameSource } from './participants'

/** The application's observation topic, as far as the relay needs it. */
export interface ObservationFrameTopic {
  publish(
    frame: ObservationWsMessage,
    audience?: {
      readonly kind: 'observation.job-watchers'
      readonly userIds: ReadonlySet<string>
    },
  ): void
}

/**
 * Relays every frame until the returned detach. A job frame carries its watchers beside it (never on the wire); the
 * channel registry's frame gate keeps it to them.
 */
export function relayObservationFrames(
  frames: ObservationFrameSource,
  topic: ObservationFrameTopic,
): () => void {
  return frames.subscribe((frame, { jobWatchers }) =>
    topic.publish(
      frame,
      jobWatchers === undefined
        ? undefined
        : { kind: 'observation.job-watchers', userIds: new Set(jobWatchers) },
    ),
  )
}
