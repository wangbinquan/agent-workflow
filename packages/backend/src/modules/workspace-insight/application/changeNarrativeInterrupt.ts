// RFC-731 — the start-up step of the change narrative: a generation still running in the record belongs to a process
// that is gone, so it is recorded as interrupted before this one accepts another.
import type { Logger } from '@/platform/logging/logger'
import type { ChangeNarrativeRecords } from './ports/changeNarrativeRecords'

export async function interruptChangeNarrativesAtBoot(
  records: Pick<ChangeNarrativeRecords, 'interruptRunning'>,
  log: Pick<Logger, 'info'>,
  now: () => number,
): Promise<void> {
  const count = await records.interruptRunning(now())
  if (count > 0) log.info('change narratives interrupted', { count })
}
