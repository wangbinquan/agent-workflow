// RFC-683 (RFC-294 S15 batch 5a) — the clarify answer chain's use cases with the signatures they had in HEAD da32c89e7's
// infrastructure files (`clarify/seal.ts`, `clarify/autoDispatch.ts`), for the suites written against those entry points.
// Each wrapper builds the production adapters on the caller's handle (`createClarifySealStore`,
// `createClarifyAutoDispatchDependencies`, `createClarifyDeferredDispatchDependencies` — the factories the four
// collaboration adapters use) and hands the rest of the arguments to the application use case unchanged.
// RFC-684 (RFC-294 S15 batch 5b) — the same for the round open, the designer readiness, the cross-clarify short circuit
// and the workgroup clarify use cases of HEAD 752ef5deb's `clarify/service.ts` / `collaborationWorkgroupClarify.ts`
// (`createClarifyRoundOpenDependencies`, `createClarifyRoundReads`, `createCrossClarifyShortCircuitDependencies`,
// `createWorkgroupClarifyDependencies` — the factories the runtime mechanics adapter and the question dispatch use).
// RFC-693 (RFC-294 S15 batch 11) — the same for the quick decision's preparation of HEAD fccd590's
// `infrastructure/clarifyDecision.ts` (`createClarifyDecisionDependencies`, the factory the automatic dispatch's
// dependencies use) and the draft save of `clarifyRounds.ts` (`createClarifyDraftDependencies`, the factory the route
// adapter's draft entry uses); `writeClarifyDraft` stands for the suites that called the answer write port's old
// self-contained `saveDraft(input)` (its transaction, round hold, round read and refusals are the use case's now).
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
import {
  createClarifyRound as createClarifyRoundUseCase,
  findSelfGateRunForShard as findSelfGateRunForShardUseCase,
  type CreateClarifyRoundArgs as CreateClarifyRoundUseCaseArgs,
  type CreateClarifyRoundResult,
} from '@/modules/collaboration/application/clarify/openRound'
import {
  evaluateDesignerRerunReadiness as evaluateDesignerRerunReadinessUseCase,
  type EvaluateDesignerRerunReadinessArgs as ReadinessUseCaseArgs,
} from '@/modules/collaboration/application/clarify/designerReadiness'
import type { DesignerRerunReadiness } from '@/modules/collaboration/domain/clarifyDesignerRerunReadiness'
import {
  dispatchCrossClarifyNode as dispatchCrossClarifyNodeUseCase,
  resolveCrossNodeStopped as resolveCrossNodeStoppedUseCase,
  type DispatchCrossClarifyResult,
} from '@/modules/collaboration/application/clarify/crossClarifyShortCircuit'
import {
  dismissOpenClarifyParksForAutonomous as dismissOpenClarifyParksForAutonomousUseCase,
  isTaskClarifySuppressed as isTaskClarifySuppressedUseCase,
} from '@/modules/collaboration/application/clarify/workgroupClarify'
import { prepareClarifyDecision as prepareClarifyDecisionUseCase } from '@/modules/collaboration/application/clarify/clarifyDecision'
import { saveClarifyDraft as saveClarifyDraftUseCase } from '@/modules/collaboration/application/clarify/clarifyDraft'
import type {
  ClarifyDecisionArgs,
  ClarifyDecisionRequest,
  PreparedClarifyDecision,
} from '@/modules/collaboration/application/ports/clarifyDecision'
import type {
  CollaborationClarifyDraftEventPublisher,
  SaveClarifyDraftInput,
  SaveClarifyDraftResult,
} from '@/modules/collaboration/application/ports/collaborationRouteOperations'
import type { CollaborationTaskRolePolicy } from '@/modules/collaboration/application/ports/collaborationTaskRolePolicy'
import type { CollaborationMemoryDistillPort } from '@/modules/collaboration/application/ports/taskFeedbackMemoryDistill'
import type { HumanGateTaskLockPort } from '@/modules/collaboration/composition/required-ports'
import {
  createClarifyAutoDispatchDependencies,
  createClarifyDeferredDispatchDependencies,
} from '@/modules/collaboration/infrastructure/clarify/autoDispatchStore'
import {
  createClarifyRoundOpenDependencies,
  createClarifyRoundReads,
  createCrossClarifyShortCircuitDependencies,
  createWorkgroupClarifyDependencies,
} from '@/modules/collaboration/infrastructure/clarify/roundStore'
import { createClarifySealStore } from '@/modules/collaboration/infrastructure/clarify/sealStore'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
import type { ClarifyFollowupActivity } from '@/modules/collaboration/application/ports/clarifyFollowup'
import { createClarifyDecisionDependencies } from '@/modules/collaboration/infrastructure/clarify/clarifyDecisionStore'
import { createClarifyDraftDependencies } from '@/modules/collaboration/infrastructure/clarify/draftStore'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type {
  CollaborationAutonomousDismissalInput,
  CollaborationAutonomousDismissalResult,
  CollaborationClarifySuppressionInput,
} from '@/modules/task-execution/public/types'
import type { NodeRunFactSnapshot } from '@/modules/task-execution/public/queries'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import type { ContentStore } from '@/platform/content/contentStore'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'
import type { TaskWsMessage, WorkflowDefinition } from '@agent-workflow/shared'
import { taskExecutionParticipants as defaultTaskExecutionParticipants } from './taskExecutionParticipantBindings'

export type {
  AutoDispatchClarifyDecisionResult,
  AutoDispatchClarifyRoundResult,
  CreateClarifyRoundResult,
  DesignerRerunReadiness,
  DispatchCrossClarifyResult,
  SealRoundQuestionsResult,
}

interface Handle {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  db: PersistenceDb
}
/**
 * RFC-697: the application's follow-up registry the seal reads. A suite that holds a generation passes the registry its
 * follow-up operations use; without one each call gets a fresh (idle) registry.
 */
interface FollowupRegistry {
  readonly clarifyFollowups?: ClarifyFollowupActivity
}

export type SealRoundQuestionsArgs = SealUseCaseArgs & Handle & FollowupRegistry

/** HEAD's `sealRoundQuestions(args)`: the seal store on `args.db`, the rest of the arguments as given. */
export function sealRoundQuestions(
  args: SealRoundQuestionsArgs,
): Promise<SealRoundQuestionsResult> {
  const { taskExecutionParticipants, db, clarifyFollowups, ...rest } = args
  return sealRoundQuestionsUseCase(
    createClarifySealStore({
      db,
      taskExecutionParticipants,
      clarifyFollowups: clarifyFollowups ?? createClarifyFollowupActivity(),
    }),
    rest,
  )
}

export type AutoDispatchClarifyRoundArgs = AutoDispatchUseCaseArgs &
  Handle &
  FollowupRegistry & {
    /** Provider-selected, bootstrap-owned post-commit memory participant. */
    memoryDistillEnqueuer: CollaborationMemoryDistillPort
  }

function dependenciesOf(
  args: Handle & FollowupRegistry & { memoryDistillEnqueuer: CollaborationMemoryDistillPort },
) {
  return createClarifyAutoDispatchDependencies({
    db: args.db,
    taskExecutionParticipants: args.taskExecutionParticipants,
    memoryDistillEnqueuer: args.memoryDistillEnqueuer,
    clarifyFollowups: args.clarifyFollowups ?? createClarifyFollowupActivity(),
  })
}

/** HEAD's `autoDispatchClarifyRound(args)`. */
export function autoDispatchClarifyRound(
  args: AutoDispatchClarifyRoundArgs,
): Promise<AutoDispatchClarifyRoundResult> {
  const {
    taskExecutionParticipants: _p,
    db: _db,
    memoryDistillEnqueuer: _m,
    clarifyFollowups: _f,
    ...rest
  } = args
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
  const {
    taskExecutionParticipants: _p,
    db: _db,
    memoryDistillEnqueuer: _m,
    clarifyFollowups: _f,
    ...rest
  } = args
  return autoDispatchClarifyRoundWithDecisionUseCase(dependenciesOf(args), rest)
}

/** HEAD's `finishCommittedClarifyAutoDispatch(input)`. */
export function finishCommittedClarifyAutoDispatch(
  input: Handle &
    FollowupRegistry & {
      readonly memoryDistillEnqueuer: CollaborationMemoryDistillPort
      readonly operationId: string
      readonly expectedTaskId?: string
      readonly expectedOriginNodeRunId?: string
      readonly expectedContinuationRef?: string
    },
): Promise<AutoDispatchClarifyRoundResult> {
  const {
    taskExecutionParticipants: _p,
    db: _db,
    memoryDistillEnqueuer: _m,
    clarifyFollowups: _f,
    ...rest
  } = input
  return finishCommittedClarifyAutoDispatchUseCase(dependenciesOf(input), rest)
}

/** HEAD's `autoDispatchDeferredQuestions(db, taskExecutionParticipants, taskId)`. No node is at work meanwhile. */
export function autoDispatchDeferredQuestions(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
): Promise<void> {
  return autoDispatchDeferredQuestionsUseCase(
    createClarifyDeferredDispatchDependencies({ db, taskExecutionParticipants }),
    taskId,
    new Set(),
  )
}

/** HEAD 752ef5deb's `createClarifyRound(args)`: the round open dependencies on `args.db`, the rest as given. */
export type CreateClarifyRoundArgs = CreateClarifyRoundUseCaseArgs &
  Handle & {
    historyRestrictions: HistoryRestrictionPort
    content?: ContentStore
    taskRolePolicy: CollaborationTaskRolePolicy
    taskLock: HumanGateTaskLockPort
  }

export function createClarifyRound(
  args: CreateClarifyRoundArgs,
): Promise<CreateClarifyRoundResult> {
  const {
    taskExecutionParticipants,
    db,
    historyRestrictions,
    content,
    taskRolePolicy,
    taskLock,
    ...rest
  } = args
  return createClarifyRoundUseCase(
    createClarifyRoundOpenDependencies({
      db,
      taskExecutionParticipants,
      historyRestrictions,
      content,
      taskRolePolicy,
      taskLock,
    }),
    rest as CreateClarifyRoundUseCaseArgs,
  )
}

/** HEAD's `findSelfGateRunForShard(db, taskExecutionParticipants, …)`. */
export function findSelfGateRunForShard(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  intermediaryNodeId: string,
  shardKey: string | null,
  iteration: number,
  frame: { readonly containerRunId: string | null; readonly frameIteration: number },
): Promise<NodeRunFactSnapshot | undefined> {
  return findSelfGateRunForShardUseCase(
    createClarifyRoundReads({ db, taskExecutionParticipants }),
    taskId,
    intermediaryNodeId,
    shardKey,
    iteration,
    frame,
  )
}

/**
 * HEAD's `evaluateDesignerRerunReadiness({ db, … })`: the readiness reads only `clarify_rounds` and the answer tables on
 * `db` (no task-execution participant), so the read port is built with the test bindings.
 */
export function evaluateDesignerRerunReadiness(
  args: ReadinessUseCaseArgs & { db: PersistenceDb },
): Promise<DesignerRerunReadiness> {
  const { db, ...rest } = args
  return evaluateDesignerRerunReadinessUseCase(
    createClarifyRoundReads({ db, taskExecutionParticipants: defaultTaskExecutionParticipants }),
    rest,
  )
}

/** HEAD's `dispatchCrossClarifyNode(args)`. */
export function dispatchCrossClarifyNode(
  args: Handle & {
    taskId: string
    crossClarifyNodeId: string
    nodeRunId: string
    definition: WorkflowDefinition
    executionContext?: TaskExecutionContextRef
  },
): Promise<DispatchCrossClarifyResult> {
  const { taskExecutionParticipants, db, ...rest } = args
  return dispatchCrossClarifyNodeUseCase(
    createCrossClarifyShortCircuitDependencies({ db, taskExecutionParticipants }),
    rest,
  )
}

/** HEAD's `resolveCrossNodeStopped(db, taskExecutionParticipants, taskId, questionerNodeId)`. */
export function resolveCrossNodeStopped(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  questionerNodeId: string,
): Promise<boolean> {
  return resolveCrossNodeStoppedUseCase(
    createClarifyRoundReads({ db, taskExecutionParticipants }),
    taskId,
    questionerNodeId,
  )
}

/** HEAD's `isTaskClarifySuppressed(db, taskExecutionParticipants, input)`. */
export function isTaskClarifySuppressed(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  input: CollaborationClarifySuppressionInput,
): Promise<boolean> {
  return isTaskClarifySuppressedUseCase(
    createClarifyRoundReads({ db, taskExecutionParticipants }),
    input,
  )
}

/** HEAD's `dismissOpenClarifyParksForAutonomous(db, taskExecutionParticipants, input, realtime)`. */
export function dismissOpenClarifyParksForAutonomous(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  input: CollaborationAutonomousDismissalInput,
  realtime: RealtimeTopicFamily<TaskWsMessage>,
): Promise<CollaborationAutonomousDismissalResult> {
  return dismissOpenClarifyParksForAutonomousUseCase(
    createWorkgroupClarifyDependencies({ db, taskExecutionParticipants, realtime }),
    input,
  )
}

/** HEAD fccd590's `prepareClarifyDecision(input)`: the decision's dependencies on `input.db`, the rest as given. */
export function prepareClarifyDecision(
  input: Handle &
    ClarifyDecisionRequest & {
      readonly taskLock: HumanGateTaskLockPort
      readonly historyRestrictions: HistoryRestrictionPort
      readonly taskRevision: number
    },
): Promise<PreparedClarifyDecision> {
  const { taskExecutionParticipants, db, ...rest } = input
  return prepareClarifyDecisionUseCase(
    createClarifyDecisionDependencies({ db, taskExecutionParticipants }),
    rest,
  )
}

/** HEAD fccd590's `saveClarifyDraft(args)` (`clarifyRounds.ts`): the draft store on `args.db` with `args.draftEvents`. */
export function saveClarifyDraft(
  args: SaveClarifyDraftInput & {
    readonly db: PersistenceDb
    readonly draftEvents: CollaborationClarifyDraftEventPublisher
  },
): Promise<SaveClarifyDraftResult> {
  const { db, draftEvents, ...rest } = args
  return saveClarifyDraftUseCase(createClarifyDraftDependencies({ db, draftEvents }), rest)
}

/**
 * For the suites that called HEAD fccd590's `createClarifyAnswerWritePort(db).saveDraft(input)` (one transaction: the
 * round hold, the round read, the four refusals and the write): the same transaction is the draft use case's now, so
 * this runs the use case on `db` with a silent frame publisher (the editor's display name is its user id; the values
 * these suites save carry no stale skip status, so the use case's normalization leaves them as they are).
 */
export function writeClarifyDraft(
  db: PersistenceDb,
  input: Omit<SaveClarifyDraftInput, 'editor'> & {
    readonly editor: Readonly<{ userId: string; role: SaveClarifyDraftInput['editor']['role'] }>
  },
): Promise<SaveClarifyDraftResult> {
  return saveClarifyDraftUseCase(
    createClarifyDraftDependencies({ db, draftEvents: { publish: async () => {} } }),
    { ...input, editor: { ...input.editor, displayName: input.editor.userId } },
  )
}
