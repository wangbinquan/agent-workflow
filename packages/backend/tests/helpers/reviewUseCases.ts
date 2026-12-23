// RFC-685 (RFC-294 S15 batch 6a) — the review use cases that moved to collaboration's application layer, under the
// signatures the suites called at HEAD 84fe72f50 (`infrastructure/review.ts`): each wrapper builds the production
// dependencies with the production factory (`infrastructure/review/reviewDecisionSession.ts`) for the call, then runs the
// use case. RFC-686 / RFC-687 add their wrappers here.
//
// RFC-686 (RFC-294 S15 batch 6b): the review reads, comments, selection and rerun prompt context, under HEAD 302cefa's
// signatures, over the route store's factories (`infrastructure/review/reviewRouteStore.ts`) — the factories the route
// adapter's and the runtime mechanics' entries call. HEAD's reads that took no participant bindings (`getDocVersionDetail`,
// `listReviewRounds`) reach no task-execution read; their wrappers build the reads with the test bindings.
//
// RFC-687 (RFC-294 S15 batch 6c): the review dispatch under HEAD 2dbd602's signature (`dispatchReviewNode(args)`, the
// handles and ports in the same object as the business input), over the dispatch store's factory
// (`infrastructure/review/reviewDispatchStore.ts`) — the factory the runtime mechanics' entry calls; the two pure helpers
// (`pickFreshestReviewRun`, `loadUpstreamPortKind`) keep their signatures and are handed through.
import { storedWorkspaceRef } from '@/modules/source-control/public/types'
import type { ContentStore } from '@/platform/content/contentStore'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CollaborationTaskRolePolicy } from '@/modules/collaboration/application/ports/collaborationTaskRolePolicy'
import type { CommittedReviewArtifactReader } from '@/modules/collaboration/application/ports/committedReviewArtifactReader'
import type { WorkspaceRollbackSnapshotInspector } from '@/modules/collaboration/application/prepareWorkspaceRollbackPlan'
import {
  submitReviewDecision as submitReviewDecisionUseCase,
  type SubmitReviewDecisionArgs as SubmitReviewDecisionInput,
  type SubmitReviewDecisionResult,
} from '@/modules/collaboration/application/review/reviewDecision'
import type {
  HumanGateTaskLockPort,
  ReviewUpstreamAgentPort,
} from '@/modules/collaboration/composition/required-ports'
import { createReviewDecisionDependencies } from '@/modules/collaboration/infrastructure/review/reviewDecisionSession'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { ListReviewSummariesInput } from '@/modules/collaboration/application/ports/collaborationRouteOperations'
import type { ReviewCommentWriteAuthority } from '@/modules/collaboration/application/ports/collaborationRouteOperations'
import {
  addReviewComment as addReviewCommentUseCase,
  deleteReviewComment as deleteReviewCommentUseCase,
  setDocumentSelection as setDocumentSelectionUseCase,
  updateReviewCommentText as updateReviewCommentTextUseCase,
  type AddReviewCommentArgs as AddReviewCommentInput,
  type AddReviewCommentResult,
} from '@/modules/collaboration/application/review/reviewComments'
import {
  buildReviewPromptContext as buildReviewPromptContextUseCase,
  buildSiblingOutputsBlock as buildSiblingOutputsBlockUseCase,
} from '@/modules/collaboration/application/review/reviewPromptContext'
import {
  getDocVersionDetail as getDocVersionDetailUseCase,
  getReviewDetail as getReviewDetailUseCase,
  listReviewRounds as listReviewRoundsUseCase,
  listReviewSummaries as listReviewSummariesUseCase,
} from '@/modules/collaboration/application/review/reviewQueries'
import {
  createReviewPromptContextDependencies,
  createReviewRouteBodies,
  createReviewRouteDependencies,
  createReviewRouteReads,
} from '@/modules/collaboration/infrastructure/review/reviewRouteStore'
import type { ReviewArtifactSelection } from '@/modules/collaboration/application/ports/reviewArtifactSelection'
import {
  dispatchReviewNode as dispatchReviewNodeUseCase,
  type DispatchReviewArgs as DispatchReviewInput,
  type DispatchReviewResult,
} from '@/modules/collaboration/application/review/reviewDispatch'
import { createReviewDispatchDependencies } from '@/modules/collaboration/infrastructure/review/reviewDispatchStore'
import type { PortArtifactReader } from '@/modules/task-execution/public/queries'
import { taskExecutionParticipants as testTaskExecutionParticipants } from './taskExecutionParticipantBindings'

export type {
  ReviewBatchComment,
  SubmitReviewDecisionResult,
} from '@/modules/collaboration/application/review/reviewDecision'
export {
  loadUpstreamPortKind,
  pickFreshestReviewRun,
  type DispatchReviewResult,
  type ReviewRunsPicked,
} from '@/modules/collaboration/application/review/reviewDispatch'

/** HEAD's `SubmitReviewDecisionArgs`: the decision's business input plus the handles and ports it was given. */
export interface SubmitReviewDecisionArgs extends SubmitReviewDecisionInput {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  upstreamAgents: ReviewUpstreamAgentPort
  taskRolePolicy: CollaborationTaskRolePolicy
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
  content?: ContentStore
  reviewReader?: CommittedReviewArtifactReader
  rollbackSnapshots?: WorkspaceRollbackSnapshotInspector
  db: PersistenceDb
  appHome: string
}

/** HEAD's `submitReviewDecision(args)`: the node-keyed lock is taken in the call, before any await. */
export function submitReviewDecision(
  args: SubmitReviewDecisionArgs,
): Promise<SubmitReviewDecisionResult> {
  const {
    taskExecutionParticipants,
    upstreamAgents,
    taskRolePolicy,
    taskLock,
    historyRestrictions,
    content,
    reviewReader,
    rollbackSnapshots,
    db,
    appHome,
    ...input
  } = args
  return submitReviewDecisionUseCase(
    createReviewDecisionDependencies({
      db,
      appHome,
      taskExecutionParticipants,
      taskRolePolicy,
      taskLock,
      historyRestrictions,
      upstreamAgents,
      ...(content === undefined ? {} : { content }),
      ...(reviewReader === undefined ? {} : { reviewReader }),
      ...(rollbackSnapshots === undefined ? {} : { rollbackSnapshots }),
    }),
    input,
  )
}

/** HEAD's `listReviewSummaries(db, taskExecutionParticipants, filter)`. */
export function listReviewSummaries(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  filter: ListReviewSummariesInput = {},
) {
  return listReviewSummariesUseCase(
    { reads: createReviewRouteReads({ db, taskExecutionParticipants }) },
    filter,
  )
}

/** The reads and the document bodies of `appHome` (the reader given, else the body read's default reader). */
function documentReads(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  appHome: string,
  reviewReader: CommittedReviewArtifactReader | undefined,
) {
  return {
    reads: createReviewRouteReads({ db, taskExecutionParticipants }),
    ...createReviewRouteBodies({
      db,
      appHome,
      ...(reviewReader === undefined ? {} : { reviewReader }),
    }),
  }
}

/** HEAD's `getReviewDetail(db, taskExecutionParticipants, appHome, nodeRunId, reader?)`. */
export function getReviewDetail(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  appHome: string,
  nodeRunId: string,
  reader?: CommittedReviewArtifactReader,
) {
  return getReviewDetailUseCase(
    documentReads(db, taskExecutionParticipants, appHome, reader),
    nodeRunId,
  )
}

/** HEAD's `getDocVersionDetail(db, appHome, nodeRunId, versionId, reader?)` (no task-execution read). */
export function getDocVersionDetail(
  db: PersistenceDb,
  appHome: string,
  nodeRunId: string,
  versionId: string,
  reader?: CommittedReviewArtifactReader,
) {
  return getDocVersionDetailUseCase(
    documentReads(db, testTaskExecutionParticipants, appHome, reader),
    nodeRunId,
    versionId,
  )
}

/** HEAD's `listReviewRounds(db, appHome, nodeRunId, reader?)` (no task-execution read). */
export function listReviewRounds(
  db: PersistenceDb,
  appHome: string,
  nodeRunId: string,
  reader?: CommittedReviewArtifactReader,
) {
  return listReviewRoundsUseCase(
    documentReads(db, testTaskExecutionParticipants, appHome, reader),
    nodeRunId,
  )
}

/** HEAD's `AddReviewCommentArgs`: the comment's business input plus the handles and the reader it was given. */
export interface AddReviewCommentArgs extends AddReviewCommentInput {
  reviewReader?: CommittedReviewArtifactReader
  db: PersistenceDb
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  appHome: string
}

/** HEAD's `addReviewComment(args)`: the node-keyed lock is taken in the call, before any await. */
export function addReviewComment(args: AddReviewCommentArgs): Promise<AddReviewCommentResult> {
  const { reviewReader, db, taskExecutionParticipants, appHome, ...input } = args
  return addReviewCommentUseCase(
    {
      ...createReviewRouteDependencies({ db, taskExecutionParticipants }),
      ...createReviewRouteBodies({
        db,
        appHome,
        ...(reviewReader === undefined ? {} : { reviewReader }),
      }),
    },
    input,
  )
}

/** HEAD's `updateReviewCommentText(db, taskExecutionParticipants, nodeRunId, commentId, commentText, authz)`. */
export function updateReviewCommentText(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  nodeRunId: string,
  commentId: string,
  commentText: string,
  authz: ReviewCommentWriteAuthority,
) {
  return updateReviewCommentTextUseCase(
    createReviewRouteDependencies({ db, taskExecutionParticipants }),
    nodeRunId,
    commentId,
    commentText,
    authz,
  )
}

/** HEAD's `deleteReviewComment(db, taskExecutionParticipants, nodeRunId, commentId, authz)`. */
export function deleteReviewComment(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  nodeRunId: string,
  commentId: string,
  authz: ReviewCommentWriteAuthority,
) {
  return deleteReviewCommentUseCase(
    createReviewRouteDependencies({ db, taskExecutionParticipants }),
    nodeRunId,
    commentId,
    authz,
  )
}

/** HEAD's `setDocumentSelection({ db, taskExecutionParticipants, nodeRunId, docVersionId, selection })`. */
export function setDocumentSelection(args: {
  db: PersistenceDb
  taskExecutionParticipants: TaskExecutionParticipantBindings
  nodeRunId: string
  docVersionId: string
  selection: 'accepted' | 'not_accepted'
}) {
  return setDocumentSelectionUseCase(
    createReviewRouteDependencies({
      db: args.db,
      taskExecutionParticipants: args.taskExecutionParticipants,
    }),
    { nodeRunId: args.nodeRunId, docVersionId: args.docVersionId, selection: args.selection },
  )
}

/**
 * HEAD's `buildReviewPromptContext(db, taskExecutionParticipants, appHome, upstreamNodeId, taskId, iteration,
 * upstreamAgents)` (the app home was never read).
 */
export function buildReviewPromptContext(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  appHome: string,
  upstreamNodeId: string,
  taskId: string,
  iteration: number,
  upstreamAgents: ReviewUpstreamAgentPort,
) {
  void appHome
  return buildReviewPromptContextUseCase(
    createReviewPromptContextDependencies({ db, taskExecutionParticipants, upstreamAgents }),
    { upstreamNodeId, taskId, iteration },
  )
}

/** HEAD's `buildSiblingOutputsBlock({ ..., appHome, taskId, upstreamNodeId, targetPortName })` (the app home was never read). */
export function buildSiblingOutputsBlock(args: {
  upstreamAgents: ReviewUpstreamAgentPort
  db: PersistenceDb
  taskExecutionParticipants: TaskExecutionParticipantBindings
  appHome: string
  taskId: string
  upstreamNodeId: string
  targetPortName: string
}) {
  return buildSiblingOutputsBlockUseCase(
    createReviewPromptContextDependencies({
      db: args.db,
      taskExecutionParticipants: args.taskExecutionParticipants,
      upstreamAgents: args.upstreamAgents,
    }),
    {
      taskId: args.taskId,
      upstreamNodeId: args.upstreamNodeId,
      targetPortName: args.targetPortName,
    },
  )
}

/** HEAD's `DispatchReviewArgs`: the dispatch's business input plus the handles and ports it was given. */
export interface DispatchReviewArgs extends Omit<DispatchReviewInput, 'scopeRoot'> {
  /** The scope root as the literal path the suites hold; the wrapper hands it on as Source Control's reference. */
  readonly scopeRoot: string
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  taskRolePolicy: CollaborationTaskRolePolicy
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
  content?: ContentStore
  upstreamAgents: ReviewUpstreamAgentPort
  reviewArtifacts?: ReviewArtifactSelection
  /** Selected by the collaboration factory, outside the public dispatch business input (RFC-526: required). */
  portArtifactReader: PortArtifactReader
  db: PersistenceDb
}

/** HEAD's `dispatchReviewNode(args)`: the task-keyed lock is requested in the call, before any await. */
export function dispatchReviewNode(args: DispatchReviewArgs): Promise<DispatchReviewResult> {
  const {
    taskExecutionParticipants,
    taskRolePolicy,
    taskLock,
    historyRestrictions,
    content,
    upstreamAgents,
    reviewArtifacts,
    portArtifactReader,
    db,
    ...input
  } = args
  return dispatchReviewNodeUseCase(
    createReviewDispatchDependencies({
      db,
      appHome: input.appHome,
      taskExecutionParticipants,
      taskRolePolicy,
      taskLock,
      historyRestrictions,
      ...(content === undefined ? {} : { content }),
      upstreamAgents,
      ...(reviewArtifacts === undefined ? {} : { reviewArtifacts }),
      portArtifactReader,
    }),
    { ...input, scopeRoot: storedWorkspaceRef(input.scopeRoot) },
  )
}
