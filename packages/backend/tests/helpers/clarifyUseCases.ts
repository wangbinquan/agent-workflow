// RFC-683 (RFC-294 S15 batch 5a) — the clarify answer chain's use cases with the signatures they had in HEAD da32c89e7's
// infrastructure files (`clarify/seal.ts`, `clarify/autoDispatch.ts`), for the suites written against those entry points.
// Each wrapper builds the production adapters on the caller's handle (`createClarifySealStore`,
// `createClarifyAutoDispatchDependencies`, `createClarifyDeferredDispatchDependencies` — the factories the four
// collaboration adapters use) and hands the rest of the arguments to the application use case unchanged.
import {
  autoDispatchClarifyRound as autoDispatchClarifyRoundUseCase,
  autoDispatchClarifyRoundWithDecision as autoDispatchClarifyRoundWithDecisionUseCase,
  autoDispatchDeferredQuestions as autoDispatchDeferredQuestionsUseCase,
  finishCommittedClarifyAutoDispatch as finishCommittedClarifyAutoDispatchUseCase,
  type AutoDispatchClarifyDecisionResult,
  type AutoDispatchClarifyRoundArgs as AutoDispatchUseCaseArgs,
  type AutoDispatchClarifyRoundResult,
} from '@/modules/collaboration/application/clarify/autoDispatch'
import {
  sealRoundQuestions as sealRoundQuestionsUseCase,
  type SealRoundQuestionsArgs as SealUseCaseArgs,
  type SealRoundQuestionsResult,
} from '@/modules/collaboration/application/clarify/sealRound'
import type { ClarifyDecisionArgs } from '@/modules/collaboration/application/ports/clarifyAutoDispatch'
import type { CollaborationMemoryDistillPort } from '@/modules/collaboration/application/ports/taskFeedbackMemoryDistill'
import type { HumanGateTaskLockPort } from '@/modules/collaboration/composition/required-ports'
import {
  createClarifyAutoDispatchDependencies,
  createClarifyDeferredDispatchDependencies,
} from '@/modules/collaboration/infrastructure/clarify/autoDispatchStore'
import { createClarifySealStore } from '@/modules/collaboration/infrastructure/clarify/sealStore'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export type {
  AutoDispatchClarifyDecisionResult,
  AutoDispatchClarifyRoundResult,
  SealRoundQuestionsResult,
}

interface Handle {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  db: PersistenceDb
}

export type SealRoundQuestionsArgs = SealUseCaseArgs & Handle

/** HEAD's `sealRoundQuestions(args)`: the seal store on `args.db`, the rest of the arguments as given. */
export function sealRoundQuestions(
  args: SealRoundQuestionsArgs,
): Promise<SealRoundQuestionsResult> {
  const { taskExecutionParticipants, db, ...rest } = args
  return sealRoundQuestionsUseCase(createClarifySealStore({ db, taskExecutionParticipants }), rest)
}

export type AutoDispatchClarifyRoundArgs = AutoDispatchUseCaseArgs &
  Handle & {
    /** Provider-selected, bootstrap-owned post-commit memory participant. */
    memoryDistillEnqueuer: CollaborationMemoryDistillPort
  }

function dependenciesOf(args: Handle & { memoryDistillEnqueuer: CollaborationMemoryDistillPort }) {
  return createClarifyAutoDispatchDependencies({
    db: args.db,
    taskExecutionParticipants: args.taskExecutionParticipants,
    memoryDistillEnqueuer: args.memoryDistillEnqueuer,
  })
}

/** HEAD's `autoDispatchClarifyRound(args)`. */
export function autoDispatchClarifyRound(
  args: AutoDispatchClarifyRoundArgs,
): Promise<AutoDispatchClarifyRoundResult> {
  const { taskExecutionParticipants: _p, db: _db, memoryDistillEnqueuer: _m, ...rest } = args
  return autoDispatchClarifyRoundUseCase(dependenciesOf(args), rest)
}

/** HEAD's `autoDispatchClarifyRoundWithDecision(args)`. */
export function autoDispatchClarifyRoundWithDecision(
  args: AutoDispatchClarifyRoundArgs & {
    readonly taskLock: HumanGateTaskLockPort
    readonly historyRestrictions: HistoryRestrictionPort
    readonly decision?: ClarifyDecisionArgs
  },
): Promise<AutoDispatchClarifyDecisionResult> {
  const { taskExecutionParticipants: _p, db: _db, memoryDistillEnqueuer: _m, ...rest } = args
  return autoDispatchClarifyRoundWithDecisionUseCase(dependenciesOf(args), rest)
}

/** HEAD's `finishCommittedClarifyAutoDispatch(input)`. */
export function finishCommittedClarifyAutoDispatch(
  input: Handle & {
    readonly memoryDistillEnqueuer: CollaborationMemoryDistillPort
    readonly operationId: string
    readonly expectedTaskId?: string
    readonly expectedOriginNodeRunId?: string
    readonly expectedContinuationRef?: string
  },
): Promise<AutoDispatchClarifyRoundResult> {
  const { taskExecutionParticipants: _p, db: _db, memoryDistillEnqueuer: _m, ...rest } = input
  return finishCommittedClarifyAutoDispatchUseCase(dependenciesOf(input), rest)
}

/** HEAD's `autoDispatchDeferredQuestions(db, taskExecutionParticipants, taskId)`. */
export function autoDispatchDeferredQuestions(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
): Promise<void> {
  return autoDispatchDeferredQuestionsUseCase(
    createClarifyDeferredDispatchDependencies({ db, taskExecutionParticipants }),
    taskId,
  )
}
