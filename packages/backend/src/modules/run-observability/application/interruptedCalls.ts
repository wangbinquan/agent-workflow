import type { Logger } from '@/platform/logging/logger'
import type { CallObservationLifecycle } from './callObservations'

/** RFC-739: calls an earlier daemon left running ended with it; the start marks them and says how many there were. */
export async function interruptEarlierCallsAtBoot(
  calls: CallObservationLifecycle,
  log: Pick<Logger, 'info'>,
): Promise<void> {
  const count = await calls.repairInterrupted(Date.now())
  if (count > 0) log.info('observation calls interrupted', { count })
}
