// RFC-686 (RFC-294 S15 batch 6b) — the review comment writes (add / edit / delete) and the multi-document selection of
// the route operations, moved from HEAD 302cefa's `infrastructure/review.ts` with the writability check and the helpers
// only they reach. Each takes the node-keyed mutation lock (RFC-685's port) in the call, before its first await; its
// reads are members of the read port and its one transaction is an inline callback of the runner, whose session members
// are HEAD's transaction statements one by one (`../ports/reviewRouteOperations.ts`). Every error is built where HEAD
// built it, the clock and the ids are drawn where HEAD drew them, and the committed events are published after commit.
import { ulid } from 'ulid'
import {
  LOCAL_DECIDER,
  type DocVersion,
  type ReviewAnchorRequest,
  type ReviewAnchorWarning,
  type ReviewAuthorRole,
  type ReviewComment,
  type ReviewCommentAnchor,
} from '@agent-workflow/shared'
import type { NodeRunFactSnapshot } from '@/modules/task-execution/public/queries'
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import { resolveCommentAnchor } from '../../domain/reviewCommentAnchor'
import { rowToDocVersion } from '../../domain/reviewDocumentRows'
import { resolveReviewRoundMode } from '../../domain/reviewRounds'
import type { ReviewCommentWriteAuthority } from '../ports/collaborationRouteOperations'
import type {
  ReviewDocumentBodyDependencies,
  ReviewRouteDependencies,
  ReviewRouteReads,
} from '../ports/reviewRouteOperations'

export interface AddReviewCommentArgs {
  nodeRunId: string
  /**
   * The web page's DOM-computed composite anchor (canonicalised here). Exactly
   * one of `anchor` / `anchorRequest` must be given.
   */
  anchor?: ReviewCommentAnchor
  /**
   * RFC-326: the simplified locator (`quote` / `occurrence` / `section`; all
   * absent = document-level) resolved server-side against the pending body.
   */
  anchorRequest?: ReviewAnchorRequest
  commentText: string
  author?: string
  /** RFC-099 (D7) — task-relationship role snapshot; UI/audit only. */
  authorRole?: ReviewAuthorRole
  /**
   * RFC-079: in a multi-document round several doc_versions are pending at once;
   * the caller passes the specific document the comment anchors to. Single-doc
   * callers omit it and the (one) pending doc_version is used.
   */
  docVersionId?: string
}

/** RFC-326: the created comment plus the resolver's warnings (empty on the web path). */
export interface AddReviewCommentResult extends ReviewComment {
  warnings: ReviewAnchorWarning[]
}

async function assertReviewRoundWritable(
  reads: ReviewRouteReads,
  nodeRunId: string,
): Promise<NodeRunFactSnapshot> {
  const run = (await reads.reviewRuns(nodeRunId))[0]
  if (run === undefined) {
    throw new NotFoundError('review-not-found', `review run ${nodeRunId} not found`)
  }
  const task = (await reads.taskStatuses(run.taskId))[0]
  if (task === undefined) {
    throw new NotFoundError('task-not-found', `task ${run.taskId} not found`)
  }
  // RFC-202's hard seal is deliberately the UNREVIVABLE pair only. failed /
  // interrupted tasks can be resumed and their still-awaiting review remains
  // writable; treating all four lifecycle-terminal values alike here would
  // make the review impossible to prepare before recovery.
  if (task.status === 'done' || task.status === 'canceled') {
    throw new ConflictError(
      'task-terminal',
      `task ${run.taskId} is '${task.status}'; this review round is closed`,
    )
  }
  if (run.status !== 'awaiting_review') {
    throw new ConflictError(
      'review-not-awaiting',
      `review ${nodeRunId} is not awaiting_review (status=${run.status})`,
    )
  }
  return run
}

export async function addReviewComment(
  dependencies: ReviewRouteDependencies & ReviewDocumentBodyDependencies,
  args: AddReviewCommentArgs,
): Promise<AddReviewCommentResult> {
  return dependencies.lock.serialize(args.nodeRunId, () =>
    addReviewCommentUnlocked(dependencies, args),
  )
}

/**
 * RFC-326 P3 — pick the pending doc_version a comment / selection targets.
 *
 * Multi-document mode is decided by `resolveReviewRoundMode` (any member with an
 * `itemIndex`), NOT by counting pending rows: a `list<path<md>>` round with one
 * item is still multi-document, and silently attaching a comment to "the" row
 * was exactly the data error this closes. Callers must name the document.
 * (HEAD exported it from `infrastructure/review.ts` with no caller outside that file; RFC-686 keeps it private.)
 */
async function selectPendingDocVersion(
  reads: ReviewRouteReads,
  nodeRunId: string,
  docVersionId: string | undefined,
): Promise<DocVersion> {
  const pendingRows = await reads.pendingRunDocuments(nodeRunId)
  if (pendingRows.length === 0) {
    throw new ConflictError('review-not-awaiting', `review ${nodeRunId} has no pending doc_version`)
  }
  if (docVersionId !== undefined) {
    const row = pendingRows.find((r) => r.id === docVersionId)
    if (row === undefined) {
      throw new NotFoundError(
        'doc-version-not-found',
        `doc_version ${docVersionId} is not a pending document of review ${nodeRunId}`,
      )
    }
    return rowToDocVersion(row)
  }
  if (resolveReviewRoundMode(pendingRows) !== 'single') {
    throw new ValidationError(
      'review-doc-version-required',
      `review ${nodeRunId} is a multi-document round; pass docVersionId to name the document the comment belongs to`,
    )
  }
  return rowToDocVersion(pendingRows[0]!)
}

async function addReviewCommentUnlocked(
  dependencies: ReviewRouteDependencies & ReviewDocumentBodyDependencies,
  args: AddReviewCommentArgs,
): Promise<AddReviewCommentResult> {
  await assertReviewRoundWritable(dependencies.reads, args.nodeRunId)
  const dv = await selectPendingDocVersion(dependencies.reads, args.nodeRunId, args.docVersionId)
  const body = await dependencies.bodies.read(dv)
  const { anchor: canonical, warnings } = resolveCommentAnchor(body, args)

  const id = ulid()
  const now = Date.now()
  const comment: ReviewComment = {
    id,
    docVersionId: dv.id,
    anchor: canonical,
    commentText: args.commentText,
    author: args.author ?? LOCAL_DECIDER,
    authorRole: args.authorRole ?? null,
    createdAt: now,
  }
  const eventRefs = await dependencies.transactions.transaction(async (session) => {
    await session.insertComment({
      id,
      docVersionId: dv.id,
      taskId: dv.taskId,
      anchor: canonical,
      commentText: args.commentText,
      author: args.author ?? LOCAL_DECIDER,
      authorRole: args.authorRole ?? null,
      createdAt: now,
    })
    const eventRef = await session.appendCommentsChanged({
      gate: {
        taskId: dv.taskId,
        nodeRunId: args.nodeRunId,
        gateKind: 'review',
        gateId: `review:${args.nodeRunId}`,
        roundId: args.nodeRunId,
      },
      occurredAt: now,
      projectionFrames: [
        {
          id: -1,
          type: 'review.comment_added',
          nodeRunId: args.nodeRunId,
          docVersionId: dv.id,
          comment,
        },
      ],
      identity: { operationRef: `review-comment:add:${id}` },
    })
    return eventRef === null ? [] : [eventRef]
  })
  await dependencies.publishAfterCommit(eventRefs)
  return { ...comment, warnings }
}

// RFC-009-T1: edit an existing review comment's body. Only allowed while the
// review is still awaiting a decision (pending doc_version exists for this
// nodeRunId AND the comment belongs to that pending doc_version). We do not
// touch the anchor or createdAt — only commentText changes, and a 409 is the
// outcome once the review has been approved/rejected/iterated.
/**
 * RFC-285 B6①（作者校验）—— 评论写权的三层判定：
 * - task owner / 持有 `resource-acl:bypass` 的操作者旁路；
 * - 普通协作者只能改/删**自己**的评论（row.author === actorUserId）；
 * - 历史行 author 为 LOCAL_DECIDER 兜底值（'local'）时永远不等于任何真实
 *   user id ⇒ 自然落入 owner/`resource-acl:bypass` 通道（用户拍板：无法归属作者的行不给
 *   「作者」通道）。
 * 此前 PATCH/DELETE 均无 actor 入参——任何任务成员可改/删他人评论（冒名洞）。
 * (HEAD declared the authority as `ReviewCommentAuthz` in `infrastructure/review.ts`, key for key the route contract's
 * `ReviewCommentWriteAuthority`; RFC-686 takes the contract's.)
 */
function assertCommentWriteAllowed(author: string, authz: ReviewCommentWriteAuthority): void {
  if (authz.role === 'owner' || authz.resourceAclBypass === true) return
  if (author !== authz.actorUserId) {
    throw new ForbiddenError(
      'review-comment-not-author',
      'only the comment author (or the task owner / an actor with resource-acl:bypass) may modify this comment',
    )
  }
}

export async function updateReviewCommentText(
  dependencies: ReviewRouteDependencies,
  nodeRunId: string,
  commentId: string,
  commentText: string,
  authz: ReviewCommentWriteAuthority,
): Promise<ReviewComment> {
  return dependencies.lock.serialize(nodeRunId, () =>
    updateReviewCommentTextUnlocked(dependencies, nodeRunId, commentId, commentText, authz),
  )
}

async function updateReviewCommentTextUnlocked(
  dependencies: ReviewRouteDependencies,
  nodeRunId: string,
  commentId: string,
  commentText: string,
  authz: ReviewCommentWriteAuthority,
): Promise<ReviewComment> {
  const reads = dependencies.reads
  await assertReviewRoundWritable(reads, nodeRunId)
  const rows = await reads.comment(commentId)
  if (rows.length === 0) {
    throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)
  }
  const row = rows[0]!
  // Confirm the comment belongs to a pending doc_version on this nodeRunId.
  const dvRows = await reads.document(row.docVersionId)
  if (dvRows.length === 0) {
    throw new NotFoundError(
      'review-comment-not-found',
      `review_comment ${commentId} has no doc_version`,
    )
  }
  const dv = rowToDocVersion(dvRows[0]!)
  if (dv.reviewNodeRunId !== nodeRunId) {
    throw new NotFoundError(
      'review-comment-not-found',
      `review_comment ${commentId} does not belong to review ${nodeRunId}`,
    )
  }
  if (dv.decision !== 'pending') {
    throw new ConflictError(
      'review-not-awaiting',
      `review ${nodeRunId} is not awaiting a decision; comments are immutable`,
    )
  }
  assertCommentWriteAllowed(row.author, authz)
  const updated: ReviewComment = {
    id: row.id,
    docVersionId: row.docVersionId,
    anchor: {
      sectionPath: row.anchorSectionPath,
      paragraphIdx: row.anchorParagraphIdx,
      offsetStart: row.anchorOffsetStart,
      offsetEnd: row.anchorOffsetEnd,
      selectedText: row.selectedText,
      contextBefore: row.contextBefore,
      contextAfter: row.contextAfter,
      occurrenceIndex: row.occurrenceIndex,
    },
    commentText,
    author: row.author,
    authorRole: (row.authorRole ?? null) as ReviewComment['authorRole'],
    createdAt: row.createdAt,
  }
  const now = Date.now()
  const operationRef = `review-comment:update:${commentId}:${ulid(now)}`
  const eventRefs = await dependencies.transactions.transaction(async (session) => {
    await session.lockTask(dv.taskId)
    await session.lockComment(commentId)
    const [current] = await session.currentComment(commentId)
    if (!current)
      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)
    await session.releaseComments([current], now)
    await session.updateCommentText({
      commentId,
      contentKey: operationRef,
      commentText,
      taskId: dv.taskId,
    })
    const eventRef = await session.appendCommentsChanged({
      gate: {
        taskId: dv.taskId,
        nodeRunId,
        gateKind: 'review',
        gateId: `review:${nodeRunId}`,
        roundId: nodeRunId,
      },
      occurredAt: now,
      projectionFrames: [
        {
          id: -1,
          type: 'review.comment_updated',
          nodeRunId,
          docVersionId: dv.id,
          comment: updated,
        },
      ],
      identity: { operationRef },
    })
    return eventRef === null ? [] : [eventRef]
  })
  await dependencies.publishAfterCommit(eventRefs)
  return updated
}

export async function deleteReviewComment(
  dependencies: ReviewRouteDependencies,
  nodeRunId: string,
  commentId: string,
  authz: ReviewCommentWriteAuthority,
): Promise<void> {
  return dependencies.lock.serialize(nodeRunId, () =>
    deleteReviewCommentUnlocked(dependencies, nodeRunId, commentId, authz),
  )
}

async function deleteReviewCommentUnlocked(
  dependencies: ReviewRouteDependencies,
  nodeRunId: string,
  commentId: string,
  authz: ReviewCommentWriteAuthority,
): Promise<void> {
  const reads = dependencies.reads
  await assertReviewRoundWritable(reads, nodeRunId)
  const rows = await reads.comment(commentId)
  if (rows.length === 0) {
    throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)
  }
  const row = rows[0]!
  const dvRow = await reads.document(row.docVersionId)
  const dv = dvRow[0]
  if (dv === undefined || dv.reviewNodeRunId !== nodeRunId) {
    throw new NotFoundError(
      'review-comment-not-found',
      `review_comment ${commentId} does not belong to review ${nodeRunId}`,
    )
  }
  if (dv.decision !== 'pending') {
    throw new ConflictError(
      'review-not-awaiting',
      `review ${nodeRunId} is not awaiting a decision; comments are immutable`,
    )
  }
  // RFC-340: a node-scoped reviewer may maintain their own pending opinion,
  // but deletion is never part of that relationship. Keep the invariant in
  // the service as well as the HTTP capability gate so future callers cannot
  // accidentally turn authorship into delete authority.
  if (authz.role === 'reviewer' && authz.resourceAclBypass !== true) {
    throw new ForbiddenError(
      'review-comment-delete-not-allowed',
      'review-node reviewers cannot delete comments',
    )
  }
  assertCommentWriteAllowed(row.author, authz)
  const now = Date.now()
  const eventRefs = await dependencies.transactions.transaction(async (session) => {
    await session.lockTask(dv.taskId)
    await session.lockComment(commentId)
    const [current] = await session.currentComment(commentId)
    if (!current)
      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)
    await session.releaseComments([current], now)
    await session.deleteComment(commentId)
    const eventRef = await session.appendCommentsChanged({
      gate: {
        taskId: dv.taskId,
        nodeRunId,
        gateKind: 'review',
        gateId: `review:${nodeRunId}`,
        roundId: nodeRunId,
      },
      occurredAt: now,
      projectionFrames: [
        {
          id: -1,
          type: 'review.comment_deleted',
          nodeRunId,
          docVersionId: row.docVersionId,
          commentId,
        },
      ],
      identity: { operationRef: `review-comment:delete:${commentId}:${ulid(now)}` },
    })
    return eventRef === null ? [] : [eventRef]
  })
  await dependencies.publishAfterCommit(eventRefs)
}

/** The multi-document selection's request. */
export interface SetDocumentSelectionArgs {
  nodeRunId: string
  docVersionId: string
  selection: 'accepted' | 'not_accepted'
}

/**
 * RFC-079: set one multi-document review item's curation choice
 * (accepted / not_accepted). Does NOT advance the workflow or bump
 * reviewIteration — only the round-level decision (approve/reject/iterate)
 * does, so this PATCH never trips the optimistic-lock. Validates the review is
 * still awaiting and the doc_version is a pending multi-document member.
 */
export async function setDocumentSelection(
  dependencies: ReviewRouteDependencies,
  args: SetDocumentSelectionArgs,
): Promise<{ taskId: string; docVersionId: string; selection: 'accepted' | 'not_accepted' }> {
  return dependencies.lock.serialize(args.nodeRunId, () =>
    setDocumentSelectionUnlocked(dependencies, args),
  )
}

async function setDocumentSelectionUnlocked(
  dependencies: ReviewRouteDependencies,
  args: SetDocumentSelectionArgs,
): Promise<{ taskId: string; docVersionId: string; selection: 'accepted' | 'not_accepted' }> {
  await assertReviewRoundWritable(dependencies.reads, args.nodeRunId)
  const dvRows = await dependencies.reads.document(args.docVersionId)
  const dvRow = dvRows[0]
  if (dvRow === undefined || dvRow.reviewNodeRunId !== args.nodeRunId) {
    throw new NotFoundError(
      'doc-version-not-found',
      `doc_version ${args.docVersionId} not found on review ${args.nodeRunId}`,
    )
  }
  if (dvRow.itemIndex === null) {
    throw new ConflictError(
      'review-not-multi-doc',
      `doc_version ${args.docVersionId} is not a multi-document item`,
    )
  }
  if (dvRow.decision !== 'pending') {
    throw new ConflictError(
      'review-doc-decided',
      `doc_version ${args.docVersionId} already decided (${dvRow.decision})`,
    )
  }
  const now = Date.now()
  const eventRefs = await dependencies.transactions.transaction(async (session) => {
    // RFC-129: a human judging the CURRENT content clears the inherited-stale
    // flag (the sole clear path; see loadPriorRoundMembers stale propagation).
    await session.updateSelection(args.docVersionId, args.selection)
    const eventRef = await session.appendSelectionChanged({
      gate: {
        taskId: dvRow.taskId,
        nodeRunId: args.nodeRunId,
        gateKind: 'review',
        gateId: `review:${args.nodeRunId}`,
        roundId: args.nodeRunId,
      },
      occurredAt: now,
      projectionFrames: [
        {
          id: -1,
          type: 'review.selection_changed',
          nodeRunId: args.nodeRunId,
          docVersionId: args.docVersionId,
          selection: args.selection,
        },
      ],
      identity: {
        operationRef: `review-selection:${args.docVersionId}:${ulid(now)}`,
      },
    })
    return eventRef === null ? [] : [eventRef]
  })
  await dependencies.publishAfterCommit(eventRefs)
  return { taskId: dvRow.taskId, docVersionId: args.docVersionId, selection: args.selection }
}
