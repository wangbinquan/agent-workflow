// RFC-481 — the scheduler's required port for collaboration's DAG projection (open clarify evidence, deferred question
// dispatch, undispatched park targets). Declared here, moved from collaboration `application/ports/`; collaboration
// implements it.
export interface TaskDagOpenClarifyEvidence {
  readonly clarifyNodeIds: ReadonlySet<string>
  readonly askingRunIds: ReadonlySet<string>
}

/** A question or an answer on the board that can be sent and was not. */
export interface TaskDagUnsentQuestion {
  /** The node it would go to. */
  readonly nodeId: string
  /** The shard of the run that asked, for an answer that goes back to it. */
  readonly shardKey: string | null
}

/**
 * The scheduler projection collaboration provides. Task Execution consumes only
 * these closed values; question ledgers, clarify rounds and provider transactions
 * stay behind collaboration's selected adapter.
 */
export interface TaskDagCollaborationOperations {
  /**
   * Sends on the questions that were held back. `atWork`: the nodes that are at work in this drive. While there is a
   * question for one of them, nothing is sent on.
   */
  autoDispatchDeferredQuestions(taskId: string, atWork: ReadonlySet<string>): Promise<void>
  loadOpenClarifyEvidence(taskId: string): Promise<TaskDagOpenClarifyEvidence>
  /** The runs that have asked and have not been told yet, whether the answer is missing or only on its way. */
  loadRunsWaitingForAnswers(taskId: string): Promise<ReadonlySet<string>>
  loadUndispatchedParkTargets(taskId: string): Promise<ReadonlySet<string>>
  loadUnsentQuestions(taskId: string): Promise<readonly TaskDagUnsentQuestion[]>
  /** The nodes that were sent a question or an answer and have not come to the end of a run with it yet. */
  loadOwedRerunTargets(taskId: string): Promise<ReadonlySet<string>>
}
