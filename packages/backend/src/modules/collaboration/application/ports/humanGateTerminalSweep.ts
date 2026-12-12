// RFC-693 (RFC-294 S15 batch 11): the terminal gate sweep is application's (`application/humanGateTerminalSweep.ts`);
// its one transaction is the runner below (forwarding inline to HEAD fccd590's `databaseSessionFor(db).transaction`),
// whose session members are HEAD's calls one by one (implemented in `infrastructure/humanGateTerminalSweep.ts`, with the
// command's binding factory). The command contract the task-lifecycle consumer runs is unchanged.
import type {
  HumanGatePersistenceParticipantInTx,
  HumanGateTaskNodeStatusesRequest,
  TaskExecutionPostCommitEventRef,
} from '@/modules/task-execution/public/participants'
import type { CommittedEventRef } from '@/platform/events/committed/types'

export interface HumanGateTerminalSweepResult {
  readonly sealedSelfRounds: number
  readonly abandonedCrossRounds: number
  readonly canceledRuns: readonly { readonly nodeRunId: string; readonly nodeId: string }[]
}

export interface HumanGateTerminalSweepCommand {
  run(input: {
    readonly taskId: string
    readonly cause: string
    readonly now?: number
  }): Promise<HumanGateTerminalSweepResult>
}

/** task-execution's human-gate participant on the sweep's transaction: the two cancels the sweep runs. */
export type HumanGateTerminalSweepGate = Pick<
  HumanGatePersistenceParticipantInTx,
  'cancelClarifyRun' | 'cancelTaskGateRuns'
>

/**
 * The sweep's statements inside its one transaction: each member is one call of HEAD's transaction callback, verbatim.
 * The read hands back the pending query itself. The members decide nothing.
 */
export interface HumanGateTerminalSweepSession {
  /** The task's rounds still awaiting a human (no `ORDER BY`). */
  openRounds(taskId: string): PromiseLike<
    readonly Readonly<{
      id: string
      kind: 'self' | 'cross'
      intermediaryNodeId: string
      intermediaryNodeRunId: string
    }>[]
  >
  /** task-execution's human-gate participant on this transaction (built once per sweep, after the read, as HEAD built it). */
  humanGate(): HumanGateTerminalSweepGate
  /** The answer write port's round transition (`cancel` / `abandon`) on this transaction. */
  transitionRound(
    input: Readonly<{
      roundId: string
      kind: 'cancel' | 'abandon'
      expectedStatus: 'awaiting_human'
      now: number
    }>,
  ): Promise<boolean>
  /** task-execution appends the canceled runs' node-status event on this transaction. */
  appendNodeStatusEvent(
    input: HumanGateTaskNodeStatusesRequest,
  ): Promise<TaskExecutionPostCommitEventRef | null>
}

/** Everything the sweep takes: its transaction runner and the after-commit publication. */
export interface HumanGateTerminalSweepDependencies {
  /** Opens the sweep's transaction with its session. A throw in the body rolls back. */
  transaction<T>(body: (session: HumanGateTerminalSweepSession) => Promise<T>): Promise<T>
  /** Hands committed events to the after-commit pump of the database the sweep committed on (always called). */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}
