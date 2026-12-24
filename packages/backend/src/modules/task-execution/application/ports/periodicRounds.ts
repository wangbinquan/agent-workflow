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
  /** Ends the runs that belong to nobody any more, once per configured period. */
  orphanReconcile(): Promise<void>
}
