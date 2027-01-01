import type { ClarifyDraftValue, ClarifyRoundStatus, TaskActorRole } from '@agent-workflow/shared'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { ClarifyStoredAnswer, sealClarifyAnswers } from '../../domain/clarifyAnswers'
import type { appendClarifyQuestions } from '../../domain/clarifyQuestions'

/** The round columns the draft write uses (the draft use case read the round on the same transaction). */
export type ClarifyDraftWriteRound = Readonly<{
  taskId: string
  questionsRevision: number
  draftsRecorded: boolean
  attributionsRecorded: boolean
}>

/** RFC-750: what became of a draft save. A refused one wrote nothing. */
export type ClarifyDraftWriteResult =
  | {
      readonly kind: 'written'
      readonly taskId: string
      readonly updatedAt: number
      /** The stored answer was written again: only its version moved. */
      readonly renewed: boolean
    }
  | { readonly kind: 'refused'; readonly stored: ClarifyStoredAnswer }

/** Target rows use revision CAS; a draft saved without `ifUpdatedAt` keeps per-question last-write-wins. */
export interface ClarifyAnswerWritePort {
  /**
   * RFC-693: the draft's write on the caller's transaction, from the question-key advisory lock on (the caller held the
   * round and read it; `application/clarify/clarifyDraft.ts`). RFC-750: `ifUpdatedAt` is the version the answer was typed
   * on (`null`: there was no draft); a save that no longer fits is refused.
   */
  saveDraft(
    tx: PersistenceTx,
    round: ClarifyDraftWriteRound,
    input: {
      readonly roundId: string
      readonly questionId: string
      readonly value: ClarifyDraftValue
      readonly editor: { userId: string; role: TaskActorRole }
      readonly ifUpdatedAt?: number | null
    },
  ): Promise<ClarifyDraftWriteResult>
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
