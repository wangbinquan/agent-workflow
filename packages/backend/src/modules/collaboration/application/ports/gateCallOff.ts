// What taking a question back from the people needs (`application/callOffGates.ts`), implemented in
// `infrastructure/gateCallOff.ts`: one transaction with the statements below. The members decide nothing.
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import type { ReviewCommentRow } from '../../domain/reviewDocumentRows'

export interface GateCallOffSession {
  /** The owner fence of the drive that gives the body up. */
  fence(input: Readonly<{ taskId: string; context?: TaskExecutionContextRef }>): Promise<void>
  /** Takes the task's lock: a decision or an answer comes before this transaction, or after it. */
  lockTask(taskId: string): Promise<void>
  /** The documents of these review runs that wait for a decision. */
  waitingDocuments(gateRunIds: readonly string[]): PromiseLike<readonly Readonly<{ id: string }>[]>
  documentComments(docVersionIds: readonly string[]): PromiseLike<readonly ReviewCommentRow[]>
  /** Releases the content publications of the given comment rows. */
  releaseComments(rows: readonly ReviewCommentRow[], now: number): Promise<void>
  /** Drops the documents' comments and retires the documents, for the given reason. */
  retireDocuments(
    input: Readonly<{
      taskId: string
      docVersionIds: readonly string[]
      reason: string
      retiredAt: number
    }>,
  ): Promise<void>
  /** The question rounds of these gate runs that wait for answers. */
  waitingRounds(
    gateRunIds: readonly string[],
  ): PromiseLike<
    readonly Readonly<{ id: string; kind: 'self' | 'cross'; intermediaryNodeRunId: string }>[]
  >
  /** The answer write port's round transition (`cancel` / `abandon`) on this transaction. */
  closeRound(
    input: Readonly<{ roundId: string; kind: 'cancel' | 'abandon'; now: number }>,
  ): Promise<boolean>
  /** Takes the questions of a round that nobody has sent yet off the board. */
  dropUnsentQuestions(gateRunId: string): PromiseLike<unknown>
}

export interface GateCallOffDependencies {
  /** Opens the one transaction with its session. A throw in the body rolls back. */
  transaction<T>(body: (session: GateCallOffSession) => Promise<T>): Promise<T>
}
