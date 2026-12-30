// RFC-714 — the `development-wake` handle's tick: mission recovery (when due), then the wake sweep, as the application's
// admitted, abortable work. A provider switch's freeze (or the daemon's shutdown) closes the admission: the tick's drives
// are aborted together with the route drives — each stops between steps and records a wake hint before it settles — so
// the drain never waits behind a sweep (design gate N4). Refused (the admission is closed: the session is still starting,
// or frozen), the tick does nothing and answers `false`; the handle tries again on its next tick, recovery still due.
// A recovery that failed (for some missions: each pass keeps going past a failing mission) does not skip the sweep; the
// tick then throws, so the handle logs it and recovery stays due — it is idempotent, and the next tick retries it.

import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'

/** The admitted work the tick runs as (counted in the freeze's drain, aborted when the admission closes). */
export const MISSION_WAKE_SWEEP_WORK_KIND = 'mission-wake-sweep'

export function createMissionWakeTick(deps: {
  readonly work: Pick<ApplicationWork, 'launch'>
  readonly recover: (options: { readonly signal: AbortSignal }) => Promise<unknown>
  readonly sweepWakes: (options: { readonly signal: AbortSignal }) => Promise<unknown>
}): (options: { readonly recover: boolean }) => Promise<boolean> {
  return async (options) => {
    const launched = deps.work.launch(
      MISSION_WAKE_SWEEP_WORK_KIND,
      async (signal) => {
        const recovery = options.recover
          ? await deps.recover({ signal }).then(
              () => null,
              (error: unknown) => ({ error }),
            )
          : null
        try {
          await deps.sweepWakes({ signal })
        } catch (error) {
          if (recovery === null) throw error
          const both = [recovery.error, error]
          // RFC-747: as in a pass over many missions, what the database said and not the statement that failed.
          throw new AggregateError(
            both,
            both.map((failure) => recordedFailure(failure, 'job-failed').message).join('; '),
          )
        }
        if (recovery !== null) throw recovery.error
      },
      { abortOnClose: true },
    )
    if (!launched.admitted) return false
    await launched.settled
    return true
  }
}
