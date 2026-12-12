// RFC-693 (RFC-294 S15 batch 11) — the ports of the clarify draft save (`application/clarify/clarifyDraft.ts`),
// implemented in `infrastructure/clarify/draftStore.ts`: the transaction runner (one member, forwarding inline to HEAD
// fccd590's `databaseSessionFor(db).transaction`) with its session — the round hold, the round read and the draft write
// (the answer write port's `saveDraft`, from the question-key advisory lock on: the write protocol, its clock and its
// RFC-633 hint stay in infrastructure) — and the draft frame publisher the route composition injects.
import type { ClarifySealRound } from './clarifySeal'
import type { ClarifyAnswerWritePort } from './clarifyAnswerWrite'
import type { CollaborationClarifyDraftEventPublisher } from './collaborationRouteOperations'

/** The draft's write input (the answer write port's). */
export type ClarifyDraftWrite = Parameters<ClarifyAnswerWritePort['saveDraft']>[2]

/** The draft save's statements inside its one transaction: each member is one HEAD call. The members decide nothing. */
export interface ClarifyDraftSession {
  /** The shared round hold against sealing (PostgreSQL `FOR KEY SHARE`). */
  holdRound(roundId: string): Promise<void>
  /** The round by id (the whole row; no `LIMIT`). */
  round(roundId: string): PromiseLike<readonly ClarifySealRound[]>
  /** The answer write port's draft write on this transaction (advisory locks, clock, rows, hint). */
  writeDraft(
    round: ClarifySealRound,
    input: ClarifyDraftWrite,
  ): Promise<{ taskId: string; updatedAt: number }>
}

/** Everything the draft save takes: its transaction runner and the draft frame publisher. */
export interface ClarifyDraftDependencies {
  /** Opens the draft's transaction with its session. A throw in the body rolls back. */
  transaction<T>(body: (session: ClarifyDraftSession) => Promise<T>): Promise<T>
  /** The live draft frame, after the commit (RFC-359 W7: injected by the route composition). */
  readonly draftEvents: CollaborationClarifyDraftEventPublisher
}
