import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import type { CollaborationTaskRolePolicy } from '../application/ports/collaborationTaskRolePolicy'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from '../composition/required-ports'
// RFC-359 W7 —— 协作路由持久化面（`CollaborationRoutePersistenceOperations`）：
// **一份实现，两个 provider 共用**。
//
// 合一前这里是一对适配器：`sqliteCollaborationRouteOperations.ts`（116 行纯转发，逐方法打到
// `legacySqlite*` 的实现上）与 `postgresqlCollaborationRouteOperations.ts`（2269 行把同一批
// 语义用原生 drizzle 重写了一遍）。20 个方法一一对应、**没有能力缺口**，但重写就是漂移的前提
// ——2026-09-07 的双引擎对拍当场照出两处真实分叉：
//
//   · `reviews.setSelection` 与 `clarify.saveDraft` 在 PG 那份里跑在裸 `db.transaction`
//     （`serializable()` 帮手）上，因此**不可重入**：在外层显式事务里调用它们会另开一条连接、
//     独立提交，外层回滚**带不走**它的写（实测：SQLite 回滚后 'unselected' / 无草稿，
//     PG 回滚后 'accepted' / 草稿仍在）。SQLite 侧走 `databaseSessionFor` 则两边都正确。
//
// 正典是被转发的那批实现——评审（RFC-686 起是 application 的 `review/reviewQueries.ts` 与 `review/reviewComments.ts`，
// 经 `review/reviewRouteEntry.ts` 载入）/ 提问看板（RFC-688 起是 application 的
// `questions/taskQuestionBoard.ts`，经 `questions/taskQuestionBoardEntry.ts` 载入）/
// `clarifyRounds.ts` / 作答落定（RFC-683 起是 application 的 `clarify/sealRound.ts` 与
// `clarify/sealStore.ts` 的事务运行器，RFC-689 起经 `clarify/clarifySealEntry.ts` 载入）。它们的写事务已经全部跑在
// `databaseSessionFor(db).transaction` 上（RFC-359 W1-T2a/b/c 把同一批文件里的决定 / 派发 /
// 快速澄清三条命令链路合一时就是这么做的，PostgreSQL daemon 今天就在用它们），本刀只补上
// 剩下的四处 `dbTxSync`（reassign ×3、saveDraft ×1）。
// RFC-359 W12：这些正典文件与消费路径已统一使用中立名称。

import type { CommittedReviewArtifactReader } from '../application/ports/committedReviewArtifactReader'
import type { ClarifyFollowupActivity } from '../application/ports/clarifyFollowup'
import type { HumanGateBadgeReadModel } from '../application/ports/humanGateBadgeReadModel'
import { countAwaitingClarifyBadge, countPendingReviewBadge } from '../application/humanGateBadges'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  CollaborationClarifyDraftEventPublisher,
  CollaborationRoutePersistenceOperations,
} from '../application/ports/collaborationRouteOperations'

// 保留原路由调用时才载入评审实现的惰性时机。RFC-686: the review reads, comments and selection are application's use
// cases; the one entry this adapter loads for them binds them to the dependency factories statically (one deferred
// import, as HEAD's `import('./review')`; RFC-685 implementation gate N1). The badge count is a read model statement of
// its own file, loaded alone (as HEAD's badge loaded `review.ts`).
const loadReviewOperations = () => import('./review/reviewRouteEntry')
const loadPendingReviewCount = () => import('./review/pendingReviewCount')
// RFC-688: the board's use cases are application's; the one entry this adapter loads binds them to the dependency
// factory statically (one deferred import, as HEAD's `import('./taskQuestions')`; RFC-685 implementation gate N1).
const loadQuestionOperations = () => import('./questions/taskQuestionBoardEntry')
const loadClarifyOperations = () => import('./clarifyRounds')
// RFC-693: the draft save is application's; the one entry this adapter loads for it binds the use case to the draft
// store's dependency factory statically (one deferred import, as HEAD's `import('./clarifyRounds')`; RFC-685
// implementation gate N1). The list, the detail and the badge still load `clarifyRounds.ts`.
const loadClarifyDraft = () => import('./clarify/clarifyDraftEntry')
// RFC-683: the seal use case is application's; its store (the transaction runner and session) is built on this handle.
// RFC-689: the one entry this adapter loads for it binds the use case to the store factory statically (one deferred
// import, as before RFC-683's two; RFC-685 implementation gate N1).
const loadClarifySeal = () => import('./clarify/clarifySealEntry')

export interface CreateCollaborationRouteOperationsInput {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  readonly taskRolePolicy: CollaborationTaskRolePolicy
  readonly historyRestrictions: HistoryRestrictionPort
  readonly taskLock: HumanGateTaskLockPort
  readonly reviewReader?: CommittedReviewArtifactReader
  readonly db: PersistenceDb
  /** 草稿提交后的实时投影：装配点注入，持久化实现不直接够全局广播器。 */
  readonly clarifyDraftEvents: CollaborationClarifyDraftEventPublisher
  /** RFC-697: the application's follow-up registry; the seal refuses while a generation runs for the round. */
  readonly clarifyFollowups: ClarifyFollowupActivity
}

export function createCollaborationRouteOperations(
  input: CreateCollaborationRouteOperationsInput,
): CollaborationRoutePersistenceOperations {
  const db = input.db
  // RFC-483: the human-gate badge read model — two single-statement counts over collaboration's gate rows that compose
  // task-execution's task scope conditions from the bindings; the badge use cases (application) pick the viewer.
  const badges = Object.freeze<HumanGateBadgeReadModel>({
    countPendingReviews: async (viewer) =>
      await (
        await loadPendingReviewCount()
      ).countPendingReviews(db, input.taskExecutionParticipants, viewer),
    countAwaitingClarifyRounds: async (viewer) =>
      await (
        await loadClarifyOperations()
      ).countAwaitingClarifyRounds(db, input.taskExecutionParticipants, viewer),
  })
  // RFC-686: the reviews' dependencies are built per call, on this handle, by the entry.
  const review = {
    db,
    taskExecutionParticipants: input.taskExecutionParticipants,
    ...(input.reviewReader === undefined ? {} : { reviewReader: input.reviewReader }),
  }
  const reviews: CollaborationRoutePersistenceOperations['reviews'] = Object.freeze({
    list: async (filter) => await (await loadReviewOperations()).listReviews(review, filter),
    countPending: async (actor) => await countPendingReviewBadge(badges, actor),
    detail: async (request) =>
      await (
        await loadReviewOperations()
      ).reviewDetail(review, { appHome: request.appHome, nodeRunId: request.nodeRunId }),
    listVersions: async (nodeRunId) =>
      await (await loadReviewOperations()).reviewVersions(review, nodeRunId),
    versionDetail: async (request) =>
      await (
        await loadReviewOperations()
      ).reviewVersionDetail(review, {
        appHome: request.appHome,
        nodeRunId: request.nodeRunId,
        versionId: request.versionId,
      }),
    listRounds: async (request) =>
      await (
        await loadReviewOperations()
      ).reviewRounds(review, { appHome: request.appHome, nodeRunId: request.nodeRunId }),
    setSelection: async (request) =>
      await (
        await loadReviewOperations()
      ).selectReviewDocument(review, {
        nodeRunId: request.nodeRunId,
        docVersionId: request.docVersionId,
        selection: request.selection,
      }),
    addComment: async (request) =>
      await (
        await loadReviewOperations()
      ).addComment(review, request.appHome, {
        nodeRunId: request.nodeRunId,
        commentText: request.commentText,
        author: request.author,
        authorRole: request.authorRole,
        ...(request.anchor === undefined ? {} : { anchor: request.anchor }),
        ...(request.anchorRequest === undefined ? {} : { anchorRequest: request.anchorRequest }),
        ...(request.docVersionId === undefined ? {} : { docVersionId: request.docVersionId }),
      }),
    updateComment: async (request) =>
      await (
        await loadReviewOperations()
      ).updateComment(review, {
        nodeRunId: request.nodeRunId,
        commentId: request.commentId,
        commentText: request.commentText,
        authority: request.authority,
      }),
    deleteComment: async (request) =>
      await (
        await loadReviewOperations()
      ).deleteComment(review, {
        nodeRunId: request.nodeRunId,
        commentId: request.commentId,
        authority: request.authority,
      }),
  })
  // RFC-688: the board's dependencies are built per call, on this handle, by the entry.
  const board = {
    db,
    taskExecutionParticipants: input.taskExecutionParticipants,
    taskLock: input.taskLock,
    historyRestrictions: input.historyRestrictions,
    taskRolePolicy: input.taskRolePolicy,
  }
  const questions: CollaborationRoutePersistenceOperations['questions'] = Object.freeze({
    list: async (request) =>
      await (
        await loadQuestionOperations()
      ).listQuestions(board, request.taskId, {
        ...(request.sourceNodeId === undefined ? {} : { sourceNodeId: request.sourceNodeId }),
        ...(request.phase === undefined ? {} : { phase: request.phase }),
      }),
    createManual: async (request) =>
      await (
        await loadQuestionOperations()
      ).createManualQuestion(
        board,
        request.taskId,
        {
          title: request.title,
          body: request.body,
          targetNodeId: request.targetNodeId,
        },
        request.actor,
      ),
    confirm: async (request) =>
      await (await loadQuestionOperations()).confirmQuestion(board, request.entryId, request.actor),
    reassign: async (request) =>
      await (
        await loadQuestionOperations()
      ).reassignQuestion(board, request.entryId, request.targetNodeId, request.actor),
    stage: async (request) =>
      await (
        await loadQuestionOperations()
      ).stageQuestion(board, request.entryId, request.staged, request.actor),
  })
  const clarify: CollaborationRoutePersistenceOperations['clarify'] = Object.freeze({
    list: async (request) =>
      await (
        await loadClarifyOperations()
      ).listClarifyRoundSummaries(db, input.taskExecutionParticipants, request),
    countPending: async (actor) => await countAwaitingClarifyBadge(badges, actor),
    detail: async (intermediaryNodeRunId) =>
      await (
        await loadClarifyOperations()
      ).getClarifyRoundDetail(db, input.taskExecutionParticipants, intermediaryNodeRunId),
    seal: async (request) =>
      await (
        await loadClarifySeal()
      ).sealClarifyRoundQuestions(
        {
          db,
          taskExecutionParticipants: input.taskExecutionParticipants,
          clarifyFollowups: input.clarifyFollowups,
        },
        {
          originNodeRunId: request.originNodeRunId,
          answers: [...request.answers],
          ...(request.sealedBy === undefined ? {} : { sealedBy: request.sealedBy }),
          ...(request.sealedByRole === undefined ? {} : { sealedByRole: request.sealedByRole }),
          ...(request.directive === undefined ? {} : { directive: request.directive }),
          ...(request.autoStage === undefined ? {} : { autoStage: request.autoStage }),
          ...(request.allowResealFor === undefined
            ? {}
            : { allowResealFor: request.allowResealFor }),
        },
      ),
    saveDraft: async (request) =>
      await (
        await loadClarifyDraft()
      ).saveClarifyDraftCommand({ db, draftEvents: input.clarifyDraftEvents }, request),
  })
  return Object.freeze({ reviews, questions, clarify })
}
