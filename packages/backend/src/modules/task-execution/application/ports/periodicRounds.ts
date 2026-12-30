/** RFC-747: a round could not deal with this task and went on with the others. */
export type TaskRoundFailure = (taskId: string, error: unknown) => void

/**
 * The same, and it answers whether that is news: the first failure in a row, or another reason than the last time. A round
 * that comes back to the task again and again writes only the news to the log.
 */
export type TaskRoundFailureNews = (taskId: string, error: unknown) => boolean

/** RFC-737: the periodic work of this module, one round at a time; the daemon's lifecycle program says when. */
export interface TaskPeriodicRounds {
  /** Repairs what the switched-on rules find. */
  autoRepair(): Promise<void>
  /** Ends the children that have shown no sign of life for too long. */
  heartbeatKill(): Promise<void>
  /**
   * From the first call on counts the period of the orphan reconciliation. Every start of the job calls it: a job that
   * starts again after a refused database switch must not wait a whole period anew.
   */
  startReconcilePeriod(): void
  /**
   * Ends the runs that belong to nobody any more, once per configured period. `not-due`: the period is still running. With
   * the reconciliation switched off the round just ends.
   */
  orphanReconcile(taskFailed: TaskRoundFailure): Promise<'not-due' | void>
}
