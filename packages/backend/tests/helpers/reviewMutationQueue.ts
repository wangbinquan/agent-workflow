import { createTaskReviewMutationQueue } from '@/modules/task-execution/infrastructure/reviewMutationQueue'

/**
 * RFC-711 (RFC-294 S20, task-execution): production builds one review mutation queue per application (the task-execution
 * package). Legacy direct fixtures — the ones that compose the cancel, the driver attach, the source termination, the
 * engine and collaboration's bindings by hand — explicitly share this one, as their old module imports did; a case that
 * composes the real daemon reads the application's own (`reviewMutationQueue` on the task-execution bundle).
 */
export const testReviewMutationQueue = createTaskReviewMutationQueue()
