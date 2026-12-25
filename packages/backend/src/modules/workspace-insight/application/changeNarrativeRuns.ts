/**
 * RFC-731: the abort controllers of the generations this application is running, by attempt. The record decides
 * everything; this table only reaches a model call that is still running here, so it answers no question.
 */
export interface RunningNarratives {
  /** The signal of one attempt: aborted by `abort`, or together with (and for the reason of) the admission's. */
  start(attemptId: string, admission: AbortSignal): AbortSignal
  finish(attemptId: string): void
  /** Nothing happens when the attempt runs elsewhere, or no longer runs. */
  abort(attemptId: string): void
}

/** One per composed application. Keyed by attempt: a canceled run's own end must not disarm the task's next one. */
export function createRunningNarratives(): RunningNarratives {
  const controllers = new Map<string, AbortController>()
  return {
    start(attemptId, admission) {
      const controller = new AbortController()
      controllers.set(attemptId, controller)
      return AbortSignal.any([admission, controller.signal])
    },
    finish(attemptId) {
      controllers.delete(attemptId)
    },
    abort(attemptId) {
      controllers.get(attemptId)?.abort('change-narrative-canceled')
    },
  }
}
