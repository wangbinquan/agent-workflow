// RFC-476 — collaboration's entry into the per-task review mutation queue (the FIFO that review writes
// and task cancellation share). The queue is task-execution's, offered through the closed interface
// `TaskReviewMutationQueue`; collaboration keeps the review-scope resolution (which task a
// review node run belongs to) and its not-found error here, in the callback shape its call sites use.
// RFC-711 (RFC-294 S20): the queue is the application's instance, handed over in the participant bindings
// (`taskExecutionParticipants.reviewMutationQueue`).
import type { TaskReviewMutationQueue } from '@/modules/task-execution/public/participants'
import { NotFoundError } from '@/platform/errors/domainErrors'
import type { ReviewNodeMutationLock } from '../application/ports/reviewNodeMutationLock'
import type { TaskReviewMutationLock } from '../application/ports/taskReviewMutationLock'
import { DatabaseReviewMutationScopeResolver } from './reviewMutationScope'

/** Serialize one mutation against review state owned by `taskId`. */
export function withTaskReviewMutationLock<T>(
  queue: TaskReviewMutationQueue,
  taskId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return queue.serialize(taskId, { run: fn })
}

/** RFC-674: the task-keyed entry above as the application's port (the membership use cases take it). */
export function createTaskReviewMutationLock(
  queue: TaskReviewMutationQueue,
): TaskReviewMutationLock {
  return Object.freeze<TaskReviewMutationLock>({
    serialize: (taskId, fn) => withTaskReviewMutationLock(queue, taskId, fn),
  })
}

/** Resolve the immutable task owner, then join that task's mutation queue.
 *
 * RFC-359：两个 provider 都在 async 作用域查询之后进入同一个 per-task FIFO。lookup 发出的同一刻就交给
 * 队列登记为在途解析，于是「先发出者先入队」与 task 键入口同一份规则。
 *
 * RFC-711：队列是 source 所属应用的那一个（`taskExecutionParticipants.reviewMutationQueue`）；此前接受一个现成解析器的分支
 * 没有调用方，删除。 */
export function withReviewNodeMutationLock<T>(
  source: {
    readonly db: ConstructorParameters<typeof DatabaseReviewMutationScopeResolver>[0]
    readonly taskExecutionParticipants: ConstructorParameters<
      typeof DatabaseReviewMutationScopeResolver
    >[1]
  },
  nodeRunId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const resolver = new DatabaseReviewMutationScopeResolver(
    source.db,
    source.taskExecutionParticipants,
  )
  return source.taskExecutionParticipants.reviewMutationQueue.serializeAfterLookup(
    resolver.findTaskId(nodeRunId),
    {
      run: fn,
      missing: () => {
        throw new NotFoundError('review-not-found', `review run ${nodeRunId} not found`)
      },
    },
  )
}

/**
 * RFC-685: the node-keyed entry above as the application's port (the review decision takes it before its first await).
 * Each `serialize` resolves the node run's task on the source's root handle, exactly as `withReviewNodeMutationLock`.
 */
export function createReviewNodeMutationLock(
  source: Parameters<typeof withReviewNodeMutationLock>[0],
): ReviewNodeMutationLock {
  return Object.freeze<ReviewNodeMutationLock>({
    serialize: (nodeRunId, work) => withReviewNodeMutationLock(source, nodeRunId, work),
  })
}
