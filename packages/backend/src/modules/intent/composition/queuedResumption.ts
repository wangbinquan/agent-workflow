import {
  createQueuedIntentResumption,
  type QueuedIntentResumptionDependencies,
} from '../application/queuedResumption'

export { reportFailedResumption } from '../application/queuedResumption'

/** The daemon selects the reader; Intent owns the queued admission lifetime. */
export function composeIntentQueuedResumption(
  input: Omit<QueuedIntentResumptionDependencies, 'readConfiguration'> & {
    readonly configuration: { read: QueuedIntentResumptionDependencies['readConfiguration'] }
  },
) {
  const resumption = createQueuedIntentResumption({
    readConfiguration: () => input.configuration.read(),
    resume: (sessionIds, config) => input.resume(sessionIds, config),
    ...(input.relist === undefined ? {} : { relist: input.relist }),
    onError: (error) => input.onError(error),
    ...(input.retryMs === undefined ? {} : { retryMs: input.retryMs }),
  })
  return Object.freeze({
    enqueue: resumption.enqueue,
    runtimeFactory: Object.freeze({
      id: 'intent-queued-resumption',
      start: resumption.start,
    }),
  })
}
