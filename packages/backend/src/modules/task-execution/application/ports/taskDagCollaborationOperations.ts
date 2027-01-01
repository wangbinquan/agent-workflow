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

/** The nodes that somebody has a question or an answer for, by what has become of it. */
export interface TaskDagQuestionTargets {
  /** It can be sent and was not: the node is held back. */
  readonly parked: ReadonlySet<string>
  /** Of these, the nodes for which nobody has anything to do: all of it goes by itself, once what it waits for is through. */
  readonly queued: ReadonlySet<string>
  /** It was sent, and the node has not come to the end of a run with it yet. */
  readonly owed: ReadonlySet<string>
  /** Of these, the nodes that have not started such a run. */
  readonly untold: ReadonlySet<string>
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
  /** Leaves those that are still held back to a person, when nothing runs any more that they could wait for. */
  handBackDeferredQuestions(taskId: string): Promise<void>
  /**
   * Gives a run to those of these nodes that have not run since they were sent something. They were to hear it behind another
   * node, and nothing runs in front of them any more. Tells whether one of them has a run to start now.
   */
  dispatchQuestionsLeftBehind(taskId: string, nodeIds: ReadonlySet<string>): Promise<boolean>
  loadOpenClarifyEvidence(taskId: string): Promise<TaskDagOpenClarifyEvidence>
  /** The runs that have asked and have not been told yet, whether the answer is missing or only on its way. */
  loadRunsWaitingForAnswers(taskId: string): Promise<ReadonlySet<string>>
  loadQuestionTargets(taskId: string): Promise<TaskDagQuestionTargets>
  loadUnsentQuestions(taskId: string): Promise<readonly TaskDagUnsentQuestion[]>
}
