// RFC-747: exactly one round of a job that the daemon's session calls at an interval, through the session's own adapter,
// so that what the round answers is counted as it is in the daemon.
import type { FailingJobKey } from '@agent-workflow/shared'
import {
  createPollingDaemonRuntimeHandleFactory,
  type PollingRound,
} from '@/bootstrap/daemonProviderRuntimeHandles'
import type { BackgroundJobOutcomes, JobOutcomeReporter } from '@/platform/background/jobOutcomes'
import { lifecycle } from './daemonLifecycle'

/** A round that throws is counted, and then fails the case: no case that uses this expects one. */
export function oneJobRound(
  outcomes: BackgroundJobOutcomes<FailingJobKey>,
  id: FailingJobKey,
  run: (pieceFailed: JobOutcomeReporter['pieceFailed']) => Promise<PollingRound>,
): () => Promise<void> {
  const job = createPollingDaemonRuntimeHandleFactory<FailingJobKey>({
    id,
    intervalMs: 60_000,
    runImmediately: true,
    run: (_lifecycle, _signal, pieceFailed) => run(pieceFailed),
    outcomes,
    onError(error) {
      throw error
    },
  })
  return async () => {
    // Told to stop while the first round runs: it finishes that one and begins no other.
    const handle = await job.start(lifecycle)
    await handle.stop('daemon-shutdown')
    await handle.drain?.()
  }
}
