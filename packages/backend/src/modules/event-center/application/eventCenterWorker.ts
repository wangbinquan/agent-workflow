import type { Logger } from '@/platform/logging/logger'

export interface EventCenterWorkerDependencies {
  runOneDueObserver(): Promise<'completed' | 'failed' | 'obsolete' | 'idle'>
  runOneNotification(): Promise<'completed' | 'retried' | 'dead-letter' | 'idle'>
}

export interface EventCenterCycleResult {
  readonly steps: number
  readonly observerRuns: number
  readonly notificationDeliveries: number
  readonly madeProgress: boolean
  /** RFC-747: the events of the sources that could not be taken in so far and wait for their next try. */
  readonly open: readonly string[]
}

/** Hears of an event that could not be taken in, by the name an administrator knows it by. */
type EventNotReceived = (event: string, error: unknown) => void

/** Where a deployment's own events wait until this process observes them (a hosted platform's deliveries). */
export interface EventCenterSource {
  drain(notReceived: EventNotReceived): Promise<Pick<EventCenterCycleResult, 'open'>>
}

export interface EventCenterCycleDependencies {
  readonly worker: EventCenterWorkerDependencies
  /** Emptied before the cycle's own steps, so that what arrived is delivered in the same cycle. */
  readonly sources: readonly EventCenterSource[]
  readonly notReceived: EventNotReceived
  /** Hears of a cycle that used up its steps: there may be more to do than one cycle can. */
  readonly log: Pick<Logger, 'warn'>
}

/** Global bounded driver; consumers acknowledge independent fan-out deliveries. */
export async function runEventCenterCycle(
  { worker, sources, notReceived, log }: EventCenterCycleDependencies,
  maxSteps = 32,
): Promise<EventCenterCycleResult> {
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) {
    throw new Error('event center worker maxSteps must be a positive integer')
  }
  const open: string[] = []
  for (const source of sources) open.push(...(await source.drain(notReceived)).open)
  let observerRuns = 0
  let notificationDeliveries = 0
  let steps = 0
  for (; steps < maxSteps; steps += 1) {
    let progressed = false
    const observer = await worker.runOneDueObserver()
    if (observer !== 'idle') {
      observerRuns += 1
      progressed = true
    }
    const notification = await worker.runOneNotification()
    if (notification !== 'idle') {
      notificationDeliveries += 1
      progressed = true
    }
    if (!progressed) break
  }
  const result = {
    steps,
    observerRuns,
    notificationDeliveries,
    madeProgress: observerRuns + notificationDeliveries > 0,
  }
  if (steps >= maxSteps) log.warn('event center reached its bounded step budget', result)
  return { ...result, open }
}
