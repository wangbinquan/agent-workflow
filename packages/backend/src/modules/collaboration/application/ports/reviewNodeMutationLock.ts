/**
 * RFC-685 (RFC-294 S15 batch 6a): the review-node-keyed entry into the per-task review mutation FIFO
 * (`infrastructure/reviewMutationLock.ts#withReviewNodeMutationLock`). `serialize` issues the node run's task lookup when
 * it is called and joins that task's queue once the lookup resolves (a node run nobody has → `review-not-found`, built by
 * the implementation). The work's place in the queue is taken at the call, so a use case calls it before any await of
 * its own. RFC-686 / RFC-687 reuse it.
 */
export interface ReviewNodeMutationLock {
  serialize<T>(nodeRunId: string, work: () => Promise<T>): Promise<T>
}
