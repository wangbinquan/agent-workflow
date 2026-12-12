import type { ClarifyDraftValue, ClarifyRoundStatus, TaskActorRole } from '@agent-workflow/shared'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { sealClarifyAnswers } from '../../domain/clarifyAnswers'
import type { appendClarifyQuestions } from '../../domain/clarifyQuestions'

/** The round columns the draft write uses (the draft use case read the round on the same transaction). */
export type ClarifyDraftWriteRound = Readonly<{
  taskId: string
  questionsRevision: number
  draftsRecorded: boolean
  attributionsRecorded: boolean
}>

/** Target rows use revision CAS; clients retain per-question last-write-wins. */
export interface ClarifyAnswerWritePort {
  /**
   * RFC-693: the draft's write on the caller's transaction, from the question-key advisory lock on (the caller held the
   * round and read it; `application/clarify/clarifyDraft.ts`).
   */
  saveDraft(
    tx: PersistenceTx,
    round: ClarifyDraftWriteRound,
    input: {
      readonly roundId: string
      readonly questionId: string
      readonly value: ClarifyDraftValue
      readonly editor: { userId: string; role: TaskActorRole }
    },
  ): Promise<{ taskId: string; updatedAt: number }>
  seal(
    tx: PersistenceTx,
    roundId: string,
    transition: ReturnType<typeof sealClarifyAnswers>,
  ): Promise<void>
  appendQuestions(
    tx: PersistenceTx,
    roundId: string,
    revision: ReturnType<typeof appendClarifyQuestions>,
  ): Promise<void>
  transition(
    input: {
      readonly roundId: string
      readonly kind: 'reopen' | 'cancel' | 'abandon'
      readonly taskId?: string
      readonly roundKind?: 'self' | 'cross'
      readonly expectedStatus?: ClarifyRoundStatus
      readonly now?: number
    },
    tx?: PersistenceTx,
  ): Promise<boolean>
}
