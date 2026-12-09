/**
 * RFC-674 (RFC-294 S15 batch 1): the per-task FIFO that review writes, task cancellation and membership changes share
 * (task-execution's review mutation queue, entered through `infrastructure/reviewMutationLock.ts`). The work's place in
 * the queue is taken when `serialize` is called, so a caller that wants first-issued-first-served calls it before any
 * await of its own.
 */
export interface TaskReviewMutationLock {
  serialize<T>(taskId: string, work: () => Promise<T>): Promise<T>
}
