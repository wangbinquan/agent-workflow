import {
  createTaskReviewMutationQueue,
  type TaskReviewMutationQueueInstance,
} from '@/modules/task-execution/infrastructure/reviewMutationQueue'

/** The production queue, which also tells whether anybody holds or waits for a task's place in it. */
export interface ObservedReviewMutationQueue extends TaskReviewMutationQueueInstance {
  /** True from an entrant's call (a scoped one: from the moment its lookup names the task) until its work settled. */
  hasTask(taskId: string): boolean
}

function observedReviewMutationQueue(): ObservedReviewMutationQueue {
  const queue = createTaskReviewMutationQueue()
  const places = new Map<string, number>()
  const enter = (taskId: string) => void places.set(taskId, (places.get(taskId) ?? 0) + 1)
  // Listens beside the queue and hands the work's own promise on: the queue's turns stay as they are.
  const leaveAfter = <T>(taskId: string, work: Promise<T>): Promise<T> => {
    const leave = () => {
      const left = places.get(taskId)! - 1
      if (left === 0) places.delete(taskId)
      else places.set(taskId, left)
    }
    void work.then(leave, leave)
    return work
  }
  return {
    hasTask: (taskId) => places.has(taskId),
    run(taskId, fn) {
      enter(taskId)
      return queue.run(taskId, () => leaveAfter(taskId, fn()))
    },
    reserve(taskId) {
      enter(taskId)
      const slot = queue.reserve(taskId)
      return (fn) => slot(() => leaveAfter(taskId, fn()))
    },
    serialize(taskId, mutation) {
      enter(taskId)
      return queue.serialize(taskId, { run: () => leaveAfter(taskId, mutation.run()) })
    },
    serializeAfterLookup(lookup, mutation) {
      let located: string | null = null
      void lookup.then(
        (taskId) => {
          located = taskId
          if (taskId !== null) enter(taskId)
        },
        () => {},
      )
      return queue.serializeAfterLookup(lookup, {
        run: () => leaveAfter(located!, mutation.run()),
        missing: () => mutation.missing(),
      })
    },
  }
}

/**
 * RFC-711 (RFC-294 S20, task-execution): production builds one review mutation queue per application (the task-execution
 * package). Legacy direct fixtures — the ones that compose the cancel, the driver attach, the source termination, the
 * engine and collaboration's bindings by hand — explicitly share this one, as their old module imports did; a case that
 * composes the real daemon reads the application's own (`reviewMutationQueue` on the task-execution bundle).
 */
export const testReviewMutationQueue = observedReviewMutationQueue()
