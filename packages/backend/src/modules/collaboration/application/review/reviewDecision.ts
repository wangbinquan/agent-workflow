// RFC-685 (RFC-294 S15 batch 6a) — the review decision (approve / reject / iterate) use case, moved from HEAD 84fe72f50's
// `infrastructure/review.ts` (`submitReviewDecision` and everything only it reaches: the preparation, the admission, the
// compatibility replay, the approve and rerun plans, the legacy gate revision backfill, the one decision transaction and
// the after-commit barrier and publication). The reads and the two transactions are the ports of
// `../ports/reviewDecision.ts`, whose members are HEAD's calls one by one; the callback below is HEAD's transaction body:
// it reads, decides and throws inside the transaction. The node-keyed mutation lock is taken before the first await.
import { ulid } from 'ulid'
import {
  LOCAL_DECIDER,
  REVIEW_APPROVAL_META_PORT,
  REVIEW_APPROVED_PORT_MULTI,
  REVIEW_APPROVED_PORT_SINGLE,
  REVIEW_DECISION_META_PORT,
  acceptedSubsetPaths,
  allDocumentsDecided,
  isMultiMarkdownUpstream,
  joinMarkdownDocs,
  migrateWorkflowDefinitionToLatest,
  reviewInputSource,
  type AgentOutputKind,
  type DocVersion,
  type NodeRunStatus,
  type ReviewAnchorRequest,
  type ReviewBatchSelection,
  type ReviewComment,
  type ReviewCommentAnchor,
  type ReviewDecisionKind,
  type TaskActorRole,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { humanGateNodeProjectionFence } from '@/modules/task-execution/public/participants'
import {
  assertNodeRunSourceTerminationAdmission,
  createRunHistorySnapshot,
  hasTaskRollbackCheckpoint,
  nextRetryIndex,
  parseConsumedJson,
  subsetArchiveJson,
  type NodeRunCheckpointSnapshot,
  type NodeRunFactSnapshot,
  type RerunReach,
  type TaskGateDefinitionContext,
} from '@/modules/task-execution/public/queries'
import { nodeRunMintIdentityForSlot } from '@/modules/task-execution/public/types'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import {
  canonicalHumanGateRequestHash,
  canonicalHumanGateValueJson,
  deriveHumanGateCompatibilityKey,
  type CanonicalHumanGateRequest,
} from '../../domain/canonicalGateRequest'
import { gateDecisionReceipt } from '../../domain/gateReceipt'
import {
  buildReviewAnchorDocument,
  createReviewAnchorBudget,
  resolveReviewAnchor,
} from '../../domain/reviewAnchor'
import {
  anchorResolutionError,
  assertResolvedAnchorConsistent,
  canonicalizeAnchor,
} from '../../domain/reviewCommentAnchor'
import {
  decodeReviewDecisionManifest,
  decodeReviewDecisionReceipt,
  encodeReviewDecisionManifest,
  encodeReviewDecisionReceipt,
  type ReviewDecisionManifest,
  type ReviewDecisionReceiptEnvelope,
} from '../../domain/reviewDecision'
import {
  nodesRunAgainBy,
  REVIEW_DECISION_POLICY,
  type ReviewDecisionPolicy,
  type ReviewRerunPolicy,
} from '../../domain/reviewDecisionPolicy'
import {
  canonicalReviewDecisionPayload,
  isOverWithoutResult,
  readBool,
  renderCommentsForPrompt,
  REVIEW_SUPERSEDE_MARKER_PREFIX,
} from '../../domain/reviewDecisionRules'
import { rowToDocVersion } from '../../domain/reviewDocumentRows'
import { resolveReviewRoundMode } from '../../domain/reviewRounds'
import { type ValidatedWorkspaceRollbackPlan } from '../../domain/workspaceRollbackPlan'
import type { ReviewUpstreamAgentPort } from '../../composition/required-ports'
import type { Actor } from '../ports/actor'
import type { CollaborationTaskRolePolicy } from '../ports/collaborationTaskRolePolicy'
import type { NodeRunWorkspaceRollbackScope } from '../ports/nodeRunWorkspaceRollback'
import type { ReviewDecisionDependencies, ReviewDecisionSession } from '../ports/reviewDecision'
import { prepareWorkspaceRollbackPlan } from '../prepareWorkspaceRollbackPlan'
import { rerunReachOf } from '../questions/rerunReach'

export interface SubmitReviewDecisionArgs {
  nodeRunId: string
  decision: ReviewDecisionKind
  rejectReason?: string
  /** Optimistic-lock guard against the iteration the client saw. */
  expectedReviewIteration: number
  /** RFC-333 optional official-client lifecycle fence; legacy callers snapshot it at prepare. */
  expectedTaskRevision?: number
  /** RFC-333 optional official-client gate fence; legacy callers snapshot the current revision. */
  expectedGateRevision?: number
  /** RFC-333 explicit header value; absent callers use the canonical compatibility key. */
  idempotencyKey?: string
  author?: string
  /** RFC-099 (D7) — task-relationship role snapshot of the decider. */
  authorRole?: TaskActorRole
  /**
   * RFC-326 P16 — the acting user. When present, task membership is re-verified
   * before the external (worktree rollback) phase and again inside the commit
   * transaction, linearised with `updateTaskMembers` by the shared task lock.
   * Absent = trusted internal caller (tests, system paths); the HTTP route ALWAYS
   * passes it (locked by rfc326-mcp-review-tools.test.ts).
   */
  actor?: Actor
  /** RFC-326 — comments written in the same transaction as the decision. */
  comments?: ReadonlyArray<ReviewBatchComment>
  /** RFC-326 — per-document selections applied before a multi-document decision. */
  selections?: ReadonlyArray<ReviewBatchSelection>
}

/** One batched comment: exactly one of `anchor` / `anchorRequest`, like `addReviewComment`. */
export interface ReviewBatchComment {
  commentText: string
  docVersionId?: string
  anchor?: ReviewCommentAnchor
  anchorRequest?: ReviewAnchorRequest
}

export interface SubmitReviewDecisionResult {
  taskId: string
  reviewIteration: number
  /**
   * For reject/iterate the caller should re-enter the scheduler by calling
   * resumeTask(taskId); approve completes inline.
   */
  resumeRequired: boolean
  /** Durable command identity; route facades expose the narrow receipt, never the intent id. */
  receipt: ReviewDecisionReceiptEnvelope['decision']
  /** Opaque hand-off used only by the composition root to wake the committed intent. */
  continuationRef: string
  /** RFC-326 — present only when the request carried a batch. */
  batch?: {
    commentsAdded: number
    commentsSkippedAsDuplicate: number
    selectionsApplied: number
  }
}

export async function submitReviewDecision(
  dependencies: ReviewDecisionDependencies,
  args: SubmitReviewDecisionArgs,
): Promise<SubmitReviewDecisionResult> {
  return dependencies.lock.serialize(args.nodeRunId, () =>
    submitReviewDecisionUnlocked(dependencies, args),
  )
}

// ---------------------------------------------------------------------------
// RFC-326 D6 — the decision is four phases (design §6.1):
//
//   prepare   reads, pure computation and file reads only; every validation the
//             request can fail (state, iteration, membership, fence, every batch
//             anchor, every selection target, snapshot parsing, accepted bodies)
//             runs HERE, so a refusal leaves nothing behind — not even a worktree
//             rollback.
//   external  the worktree rollback (reject / iterate with the rollback flag),
//             idempotent, before the transaction (its outcome is a persisted fact
//             on the retired row — see design §6.3 for the residual form).
//   commit    ONE transaction (RFC-359: DatabaseSession, both engines): re-check, batch
//             selections, batch comments, archive,
//             outputs / status / re-run mints / sibling cascade.
//   after     WS events and the best-effort distill enqueue (N10 / P14).
//
// Before this, archiving (the first write) preceded snapshot parsing and
// accepted-body reads, so a corrupt snapshot or a GC'd body left "document
// decided, run still awaiting" — a state no later request could repair.
// ---------------------------------------------------------------------------

interface PreparedSelection {
  docVersionId: string
  selection: 'accepted' | 'not_accepted'
}

interface PreparedComment {
  docVersion: DocVersion
  anchor: ReviewCommentAnchor
  commentText: string
}

interface PreparedOutput {
  portName: string
  content: string
  kind: string | null
  archiveJson: string | null
}

interface PreparedRerunUpstream {
  nodeId: string
  latest: NodeRunCheckpointSnapshot
  nextRetry: number
  /** Preallocated so the decision manifest and the committed projection are exact. */
  rerunNodeRunId: string
  /** True when the external phase actually rolled at least one worktree back. */
  rolledBack: boolean
}

interface PreparedSibling {
  run: NodeRunFactSnapshot
  runId: string
  reviewIteration: number
  pendingDocVersionIds: string[]
}

interface PreparedRerun {
  rerunPolicy: ReviewRerunPolicy
  rollbackFlag: boolean
  rollbackTarget: NodeRunWorkspaceRollbackScope | null
  upstreams: PreparedRerunUpstream[]
  cascadeReason: 'rejected' | 'iterated' | null
  siblings: PreparedSibling[]
}

/**
 * Returns the actor's task role as of the rows just read (null for a trusted
 * internal caller without an actor). RFC-326 impl-gate P1: the commit point
 * must RECORD this fresh role — an owner whose task was transferred while the
 * decision queued is a collaborator by the time it commits, and the archived
 * `decidedByRole` / batch `authorRole` say so, not the route's snapshot.
 */
function assertActingMember(
  taskRolePolicy: CollaborationTaskRolePolicy,
  actor: Actor | undefined,
  taskId: string,
  ownerUserId: string | null,
  isMember: boolean,
): TaskActorRole | null {
  if (actor === undefined) return null
  // RFC-466: the task role comes from collaboration's own port (resource-catalog implements it with the same
  // resolveTaskRole), not from the retired services/resourceAcl facade.
  const role = taskRolePolicy.resolveTaskRole(actor, ownerUserId, isMember)
  if (role !== null) return role
  throw new ForbiddenError(
    'not-task-member',
    `only task members or an actor with the required global task authority can decide review gates of task ${taskId}`,
  )
}

/**
 * The validations that must hold at three points: prepare (fast fail), before
 * the external phase (nothing destructive on a stale view), and inside the
 * transaction (the commit point). One function, called with the row just read.
 */
function assertReviewTaskOpen(run: { taskId: string }, task: { status: string }): void {
  // RFC-202's hard seal is deliberately the UNREVIVABLE pair only.
  if (task.status === 'done' || task.status === 'canceled') {
    throw new ConflictError(
      'task-terminal',
      `task ${run.taskId} is '${task.status}'; this review round is closed and no longer accepts decisions`,
    )
  }
}

function assertDecisionAdmissible(
  taskRolePolicy: CollaborationTaskRolePolicy,
  args: SubmitReviewDecisionArgs,
  run: { status: string; reviewIteration: number; taskId: string },
  task: {
    status: string
    ownerUserId: string | null
    sourceTerminationFence: 'closed' | 'merged' | null
  },
  isMember: boolean,
  targetSelfStatus: NodeRunStatus,
): TaskActorRole | null {
  assertReviewTaskOpen(run, task)
  if (run.status !== 'awaiting_review') {
    throw new ConflictError(
      'review-not-awaiting',
      `review ${args.nodeRunId} not awaiting_review (status=${run.status})`,
    )
  }
  if (run.reviewIteration !== args.expectedReviewIteration) {
    throw new ConflictError(
      'review-iteration-mismatch',
      `review_iteration changed under you (server=${run.reviewIteration}, client=${args.expectedReviewIteration})`,
    )
  }
  const role = assertActingMember(
    taskRolePolicy,
    args.actor,
    run.taskId,
    task.ownerUserId,
    isMember,
  )
  // RFC-303: the review row itself moves to `done` (approve) or back to `pending`
  // (reject / iterate); a fenced task refuses the latter — checked before any
  // worktree is touched, with the SAME predicate the Tx helpers apply.
  assertNodeRunSourceTerminationAdmission(run.taskId, task.sourceTerminationFence, targetSelfStatus)
  return role
}

function resultFromReviewDecisionReceipt(
  envelope: ReviewDecisionReceiptEnvelope,
  hasBatch: boolean,
): SubmitReviewDecisionResult {
  return {
    taskId: envelope.result.taskId,
    reviewIteration: envelope.result.reviewIteration,
    resumeRequired: true,
    receipt: gateDecisionReceipt({ ...envelope.decision, replayed: true }),
    continuationRef: envelope.result.continuationRef,
    ...(hasBatch
      ? {
          batch: {
            commentsAdded: envelope.result.commentsAdded,
            commentsSkippedAsDuplicate: envelope.result.commentsSkippedAsDuplicate,
            selectionsApplied: envelope.result.selectionsApplied,
          },
        }
      : {}),
  }
}

/**
 * A compatibility retry arrives after the review row has already closed, so it
 * must be recognized before the ordinary `awaiting_review` admission check.
 * Explicit keys match their one row; keyless web/MCP callers match the latest
 * canonical payload/actor and reuse that row's captured revisions.
 */
async function replayCommittedReviewDecision(
  dependencies: ReviewDecisionDependencies,
  args: SubmitReviewDecisionArgs,
  taskId: string,
): Promise<SubmitReviewDecisionResult | null> {
  const gateRef = `review:${args.nodeRunId}`
  const payload = canonicalReviewDecisionPayload(args)
  const actorUserId = args.actor?.user.id ?? null
  const rows = await dependencies.reads.decisionOperations({ taskId, gateRef })
  const explicit = args.idempotencyKey
  const candidate = rows.find((row) => {
    if (explicit !== undefined && row.idempotencyKey !== explicit) return false
    if (row.receiptJson === null || row.actorUserId !== actorUserId) return false
    let manifest: ReviewDecisionManifest
    try {
      manifest = decodeReviewDecisionManifest(row.manifestJson)
    } catch {
      return false
    }
    const request: CanonicalHumanGateRequest = {
      schemaVersion: 1,
      taskId,
      gateKind: 'review',
      operationKind: 'decide',
      gateRef,
      actorUserId,
      expectedTaskRevision: args.expectedTaskRevision ?? row.expectedTaskRevision,
      expectedGateRevision: args.expectedGateRevision ?? row.expectedGateRevision,
      payload,
    }
    return (
      canonicalHumanGateRequestHash(request) === row.requestHash &&
      canonicalHumanGateRequestHash(manifest.request) === row.requestHash
    )
  })
  if (candidate === undefined) {
    if (explicit !== undefined && rows.some((row) => row.idempotencyKey === explicit)) {
      throw new ConflictError(
        'human-gate-idempotency-conflict',
        `review decision idempotency key is already bound to another request`,
      )
    }
    return null
  }
  return resultFromReviewDecisionReceipt(
    decodeReviewDecisionReceipt(candidate.receiptJson!),
    args.comments !== undefined || args.selections !== undefined,
  )
}

async function ensureLegacyReviewGateRevisionTx(input: {
  session: ReviewDecisionSession
  taskId: string
  nodeRunId: string
  expectedTaskRevision: number
  reviewIteration: number
  now: number
}): Promise<number> {
  const gateRef = `review:${input.nodeRunId}`
  const current = await input.session.latestGateRevision(gateRef)
  if (current !== 0) return current
  const request: CanonicalHumanGateRequest = {
    schemaVersion: 1,
    taskId: input.taskId,
    gateKind: 'review',
    operationKind: 'legacy-seed',
    gateRef,
    actorUserId: null,
    expectedTaskRevision: input.expectedTaskRevision,
    expectedGateRevision: 0,
    payload: {
      kind: 'legacy-seed',
      factDigest: sha256Hex(
        canonicalHumanGateValueJson({
          taskId: input.taskId,
          nodeRunId: input.nodeRunId,
          reviewIteration: input.reviewIteration,
        }),
      ),
    },
  }
  const operationId = ulid(input.now)
  const begun = await input.session.beginOperation({
    operationId,
    request,
    idempotencyKey: `legacy:review:${input.nodeRunId}:1`,
    now: input.now,
  })
  await input.session.commitOperation({
    operationId: begun.operation.id,
    expectedClaimEpoch: begun.operation.claimEpoch,
    receiptJson: canonicalHumanGateValueJson({
      schemaVersion: 1,
      kind: 'legacy-seed',
      gateRef,
      gateRevision: 1,
    }),
    now: input.now,
  })
  await input.session.completeOperation({
    operationId: begun.operation.id,
    expectedClaimEpoch: begun.operation.claimEpoch,
    now: input.now,
  })
  return 1
}

async function submitReviewDecisionUnlocked(
  dependencies: ReviewDecisionDependencies,
  args: SubmitReviewDecisionArgs,
): Promise<SubmitReviewDecisionResult> {
  const { reads } = dependencies
  // ── prepare A: rows + admission ────────────────────────────────────────────
  const run = (await reads.reviewRuns(args.nodeRunId))[0]
  if (run === undefined) {
    throw new NotFoundError('review-not-found', `review run ${args.nodeRunId} not found`)
  }
  const taskRow = (await reads.taskDefinitionContexts(run.taskId))[0]
  if (taskRow === undefined) {
    throw new NotFoundError('task-not-found', `task ${run.taskId} not found`)
  }
  if (args.idempotencyKey !== undefined && args.idempotencyKey.trim().length === 0) {
    throw new ValidationError(
      'review-decision-invalid',
      'review decision idempotency key must not be empty',
    )
  }
  const replay = await replayCommittedReviewDecision(dependencies, args, run.taskId)
  if (replay !== null) return replay
  // Terminal admission must precede parsing any legacy workflow snapshot.
  assertReviewTaskOpen(run, taskRow)
  // Widened to the lookup view (RFC-149): `rerun` is absent on approve and the
  // full re-run policy on reject / iterate — the ONE place the path forks.
  const policy: ReviewDecisionPolicy = REVIEW_DECISION_POLICY[args.decision]
  const reviewDefinition = readReviewWorkflowSnapshot(taskRow)
  const reviewConfiguration = reviewDefinition.nodes.find((node) => node.id === run.nodeId)
  const returnDecision =
    (reviewConfiguration as Record<string, unknown> | undefined)?.decisionHandling ===
    'return-decision'
  // The review row closes (`done`) when the decision carries no re-run slot and
  // re-opens (`pending`) otherwise — read off the policy table (RFC-149), not a
  // second decision comparison.
  const targetSelfStatus: NodeRunStatus =
    returnDecision || policy.rerun === undefined ? 'done' : 'pending'
  const memberBefore =
    args.actor === undefined ? false : await reads.isActingMember(run.taskId, args.actor.user.id)
  assertDecisionAdmissible(
    dependencies.taskRolePolicy,
    args,
    run,
    taskRow,
    memberBefore,
    targetSelfStatus,
  )

  // RFC-079: a multi-document round has N pending doc_versions (one per list
  // item, item_index set); single-document has exactly one (item_index NULL).
  const dvRows = await reads.pendingDocuments(args.nodeRunId)
  if (dvRows.length === 0) {
    throw new ConflictError(
      'review-doc-version-missing',
      `no pending doc_version for review ${args.nodeRunId}`,
    )
  }
  const dvs = dvRows.map(rowToDocVersion)
  // Representative row — taskId / sourceNodeId / reviewNodeId / sourcePortName
  // are identical across every item of a round (one shared upstream port).
  const dv = dvs[0]!
  const isMultiDoc = resolveReviewRoundMode(dvs) !== 'single'

  // ── prepare B: batch selections → effective view ──────────────────────────
  const selections: PreparedSelection[] = []
  for (const s of args.selections ?? []) {
    const target = dvs.find((d) => d.id === s.docVersionId)
    if (target === undefined) {
      throw new NotFoundError(
        'doc-version-not-found',
        `doc_version ${s.docVersionId} is not a pending document of review ${args.nodeRunId}`,
      )
    }
    if (target.itemIndex === null || target.itemIndex === undefined) {
      throw new ConflictError(
        'review-not-multi-doc',
        `doc_version ${s.docVersionId} is not a multi-document item`,
      )
    }
    selections.push({ docVersionId: s.docVersionId, selection: s.selection })
  }
  const selectionById = new Map(selections.map((s) => [s.docVersionId, s.selection] as const))
  // Every approve computation below reads THIS view (design §6.1: completeness,
  // accepted subset, bodies, paths, archive, meta), never the pre-batch rows.
  const effectiveDvs: DocVersion[] = dvs.map((d) => {
    const overlay = selectionById.get(d.id)
    return overlay === undefined ? d : { ...d, selection: overlay, selectionStale: false }
  })

  // ── prepare C: batch comments → resolved anchors ──────────────────────────
  const bodyCache = new Map<string, string>(
    await Promise.all(
      effectiveDvs.map(
        async (document) => [document.id, await dependencies.bodies.read(document)] as const,
      ),
    ),
  )
  const readBody = (d: DocVersion): string => {
    const body = bodyCache.get(d.id)
    if (body === undefined) throw new Error(`review body was not prefetched: ${d.id}`)
    return body
  }
  const docModelCache = new Map<string, ReturnType<typeof buildReviewAnchorDocument>>()
  const budget = createReviewAnchorBudget()
  const comments: PreparedComment[] = []
  const batchComments = args.comments ?? []
  for (let index = 0; index < batchComments.length; index++) {
    const c = batchComments[index]!
    let target: DocVersion
    if (c.docVersionId !== undefined) {
      const found = dvs.find((d) => d.id === c.docVersionId)
      if (found === undefined) {
        throw new NotFoundError(
          'doc-version-not-found',
          `doc_version ${c.docVersionId} is not a pending document of review ${args.nodeRunId}`,
          { index },
        )
      }
      target = found
    } else if (isMultiDoc) {
      throw new ValidationError(
        'review-doc-version-required',
        `review ${args.nodeRunId} is a multi-document round; comments[${index}] must name its document via docVersionId`,
        { index },
      )
    } else {
      target = dv
    }
    const body = readBody(target)
    try {
      if ((c.anchor === undefined) === (c.anchorRequest === undefined)) {
        throw new ValidationError(
          'review-comment-invalid',
          `comments[${index}]: pass exactly one of anchor / quote-occurrence-section`,
          { index },
        )
      }
      let anchor: ReviewCommentAnchor
      if (c.anchorRequest !== undefined) {
        let model = docModelCache.get(target.id)
        if (model === undefined) {
          model = buildReviewAnchorDocument(body)
          docModelCache.set(target.id, model)
        }
        const resolution = resolveReviewAnchor(model, c.anchorRequest, budget)
        if (!resolution.ok) throw anchorResolutionError(resolution)
        assertResolvedAnchorConsistent(body, resolution.anchor)
        anchor = resolution.anchor
      } else {
        anchor = canonicalizeAnchor(body, c.anchor!)
      }
      comments.push({ docVersion: target, anchor, commentText: c.commentText })
    } catch (err) {
      // Name the offending entry so a 200-comment batch is actionable.
      if (err instanceof DomainError) {
        const details = (err.details ?? {}) as Record<string, unknown>
        throw new ValidationError(err.code, `comments[${index}]: ${err.message}`, {
          ...details,
          index,
        })
      }
      throw err
    }
  }

  // ── prepare D: decision preconditions on the effective view ──────────────
  if (isMultiDoc && args.decision === 'approved' && !allDocumentsDecided(effectiveDvs)) {
    throw new ConflictError(
      'review-selection-incomplete',
      `review ${args.nodeRunId} has undecided documents; decide every document before approving`,
    )
  }

  // ── prepare E: approve payload ────────────────────────────────────────────
  const decidedAt = Date.now()
  let outputs: PreparedOutput[] | null = returnDecision ? [] : null
  let distillSourceEventId = dv.id
  if (args.decision === 'approved' && !returnDecision) {
    outputs = isMultiDoc
      ? await planMultiDocApprove(dependencies, run, effectiveDvs, readBody, decidedAt)
      : await planSingleDocApprove(dependencies, run, dv, readBody, decidedAt)
    distillSourceEventId = isMultiDoc ? effectiveDvs[0]!.id : dv.id
  }

  // ── prepare F: re-run plan (reject / iterate) ─────────────────────────────
  let rerun: PreparedRerun | null = null
  if (policy.rerun !== undefined && !returnDecision) {
    rerun = await planRerun(dependencies, args, taskRow, dv)
  }

  // ── prepare G: durable rollback plan; canonical worktree is untouched ─────
  let workspaceRollbackPlan: ValidatedWorkspaceRollbackPlan | null = null
  if (rerun !== null && rerun.rollbackFlag && rerun.rollbackTarget !== null) {
    const candidates = rerun.upstreams.map((up) => ({
      sourceNodeRunId: up.latest.id,
      targets: rerun!.rollbackTarget!.plan(up.latest.rollback),
    }))
    if (candidates.some((candidate) => candidate.targets.length > 0)) {
      workspaceRollbackPlan = await prepareWorkspaceRollbackPlan({
        inspector: dependencies.rollbackSnapshots,
        taskId: taskRow.id,
        candidates,
      })
    }
  }

  const operationId = ulid(decidedAt)
  const gateRef = `review:${args.nodeRunId}`
  const capturedTaskRevision = args.expectedTaskRevision ?? taskRow.lifecycleEventRevision
  const latestGateRevision = (await reads.latestGateRevisions(gateRef))[0]?.revision ?? 0
  // A legacy gate is seeded to revision 1 in the final transaction before the
  // decision operation begins. New RFC-333 gates already have open revision 1.
  const capturedGateRevision =
    args.expectedGateRevision ?? (latestGateRevision === 0 ? 1 : latestGateRevision)
  const request: CanonicalHumanGateRequest = {
    schemaVersion: 1,
    taskId: taskRow.id,
    gateKind: 'review',
    operationKind: 'decide',
    gateRef,
    actorUserId: args.actor?.user.id ?? null,
    expectedTaskRevision: capturedTaskRevision,
    expectedGateRevision: capturedGateRevision,
    payload: canonicalReviewDecisionPayload(args),
  }
  const idempotencyKey = args.idempotencyKey ?? deriveHumanGateCompatibilityKey(request)
  const sourceNodeRunIds = rerun?.upstreams.map((up) => up.latest.id) ?? []
  const rerunNodeRunIds = rerun?.upstreams.map((up) => up.rerunNodeRunId) ?? []
  const decisionManifest: ReviewDecisionManifest = {
    schemaVersion: 1,
    kind: 'review-decision',
    request,
    sourceNodeRunIds,
    rerunNodeRunIds,
    workspaceRollbackPlan,
  }
  const decisionManifestJson = encodeReviewDecisionManifest(decisionManifest)

  // ── commit: one transaction ───────────────────────────────────────────────
  const nextIter =
    policy.bumpsIteration && !returnDecision ? run.reviewIteration + 1 : run.reviewIteration
  const committed = await dependencies.transactions.transaction(async (session) => {
    // RFC-359：PostgreSQL READ COMMITTED 下同任务的并发决定 / 取消靠任务聚合根行锁串行
    // （SQLite 的 BEGIN IMMEDIATE 本就全库独占，no-op）。
    await session.lockTask(run.taskId)
    // 0. Re-check at the commit point: a concurrent cancel / decision / member
    //    removal that slipped past the lock-free prepare loses here.
    const liveRun = (await session.liveRuns(args.nodeRunId))[0]
    const liveTask = (await session.liveTasks(run.taskId))[0]
    if (liveRun === undefined || liveTask === undefined) {
      throw new NotFoundError('review-not-found', `review run ${args.nodeRunId} not found`)
    }
    const memberNow =
      args.actor === undefined
        ? false
        : await session.isActingMember(run.taskId, args.actor.user.id)
    const freshRole = assertDecisionAdmissible(
      dependencies.taskRolePolicy,
      args,
      liveRun,
      liveTask,
      memberNow,
      targetSelfStatus,
    )
    // The role written to every row of this decision: the one just re-resolved
    // when an actor is known, the caller's snapshot otherwise (internal paths).
    const effectiveRole: TaskActorRole | null =
      args.actor !== undefined ? freshRole : (args.authorRole ?? null)

    const currentGateRevision = await ensureLegacyReviewGateRevisionTx({
      session,
      taskId: taskRow.id,
      nodeRunId: args.nodeRunId,
      expectedTaskRevision: capturedTaskRevision,
      reviewIteration: run.reviewIteration,
      now: decidedAt,
    })
    if (currentGateRevision !== capturedGateRevision) {
      throw new ConflictError(
        'human-gate-operation-stale',
        `review gate revision changed (expected ${capturedGateRevision}, current ${currentGateRevision})`,
      )
    }
    const begun = await session.beginOperation({
      operationId,
      request,
      idempotencyKey,
      now: decidedAt,
    })
    if (begun.replayed) {
      if (begun.operation.receiptJson === null) {
        throw new ConflictError(
          'human-gate-operation-conflict',
          `review decision operation '${begun.operation.id}' has not committed`,
        )
      }
      return {
        kind: 'replayed' as const,
        receipt: decodeReviewDecisionReceipt(begun.operation.receiptJson),
      }
    }
    await session.markOperationPrepared({
      operationId: begun.operation.id,
      expectedClaimEpoch: begun.operation.claimEpoch,
      manifestJson: decisionManifestJson,
      now: decidedAt,
    })

    // 1. Batch selections (RFC-129: judging the current content clears stale).
    let selectionsApplied = 0
    for (const s of selections) {
      const changed = await session.applySelection(args.nodeRunId, s)
      if (changed.length === 0) {
        throw new ConflictError(
          'review-doc-decided',
          `doc_version ${s.docVersionId} already decided`,
        )
      }
      selectionsApplied += 1
    }

    // 2. Batch comments — deduplicated on (document, range, text) so a retry after
    //    a rolled-back attempt cannot double-post.
    const inserted: Array<{ docVersion: DocVersion; comment: ReviewComment }> = []
    let skipped = 0
    for (const c of comments) {
      const candidates = await session.commentCandidates(c.docVersion.id, c.anchor)
      const matches = await Promise.all(
        candidates.map(async (row) => (await session.commentText(row)) === c.commentText),
      )
      if (matches.some(Boolean)) {
        skipped += 1
        continue
      }
      const id = ulid()
      const createdAt = Date.now()
      const author = args.author ?? LOCAL_DECIDER
      const authorRole = effectiveRole
      await session.insertComment({
        id,
        docVersionId: c.docVersion.id,
        taskId: c.docVersion.taskId,
        anchor: c.anchor,
        commentText: c.commentText,
        author,
        authorRole,
        createdAt,
      })
      inserted.push({
        docVersion: c.docVersion,
        comment: {
          id,
          docVersionId: c.docVersion.id,
          anchor: c.anchor,
          commentText: c.commentText,
          author,
          authorRole,
          createdAt,
        },
      })
    }

    // 3. Archive each pending doc_version's comments (batch included) into its
    //    snapshot + drop the row-side comments. For iterate, each document's own
    //    comments render into its decisionReason (carried, with a File header,
    //    into the aggregated re-run prompt by buildReviewPromptContext).
    for (const d of dvs) {
      const commentRows = await session.documentComments(d.id)
      const commentsArr = await Promise.all(commentRows.map((row) => session.reviewComment(row)))
      const claimed = await session.archiveDocument({
        docVersionId: d.id,
        decision: args.decision,
        decisionReason:
          policy.decisionReason === 'reject-reason'
            ? (args.rejectReason ?? null)
            : policy.decisionReason === 'render-comments'
              ? renderCommentsForPrompt(commentsArr, {
                  ...(d.sourceFilePath ? { sourceFilePath: d.sourceFilePath } : {}),
                })
              : null,
        decidedAt,
        decidedBy: args.author ?? LOCAL_DECIDER,
        decidedByRole: effectiveRole,
        commentsJson: JSON.stringify(commentsArr),
      })
      if (claimed.length === 0) {
        throw new ConflictError(
          'review-decision-conflict',
          `doc_version ${d.id} was decided concurrently; review ${args.nodeRunId} decision claim lost`,
        )
      }
      await session.releaseComments(commentRows, decidedAt)
      await session.deleteDocumentComments(d.id)
    }

    // Replay: SQLite replays the whole callback on writer contention, so the attempt writes the planned outputs
    // plus its own decision meta port — appended to the outer list, a replayed attempt wrote the meta port once
    // per attempt (2026-12-11).
    const attemptOutputs = outputs === null ? null : [...outputs]
    if (returnDecision && attemptOutputs !== null) {
      const decidedDocuments = await session.decidedDocuments(dvs.map((document) => document.id))
      attemptOutputs.push({
        portName: REVIEW_DECISION_META_PORT,
        kind: null,
        archiveJson: null,
        content: JSON.stringify({
          schemaVersion: 1,
          receiptId: begun.operation.id,
          taskId: run.taskId,
          nodeRunId: run.id,
          decision: args.decision,
          decidedAt,
          reviewIteration: run.reviewIteration,
          reason: decidedDocuments
            .map((document) => document.decisionReason)
            .filter(Boolean)
            .join('\n\n'),
          documents: effectiveDvs.map((document) => ({
            docVersionId: document.id,
            sourceNodeId: document.sourceNodeId,
            sourcePortName: document.sourcePortName,
            contentDigest: sha256Hex(readBody(document)),
          })),
        }),
      })
    }
    if (attemptOutputs !== null) {
      // 4a. approve — publish the declared output ports into node_run_outputs so
      //     downstream bindings + the task-detail Outputs tab can resolve them.
      //     Upsert (RFC-052): defense-in-depth against a re-entered approve.
      for (const out of attemptOutputs) {
        await session.writeReviewOutput({
          nodeRunId: args.nodeRunId,
          portName: out.portName,
          content: out.content,
          kind: out.kind,
          archiveJson: out.archiveJson,
        })
      }
      // RFC-053: approve-review enforces awaiting_review → done at the helper.
      await session.transitionNodeRunStatus({
        nodeRunId: args.nodeRunId,
        event: { kind: returnDecision ? 'return-review-decision' : policy.lifecycleEvent },
        extra: {
          identity: {
            finishedAt: decidedAt,
          },
        },
      })
    } else if (rerun !== null) {
      // 4b. reject / iterate — retire the superseded upstream rows, mint their
      //     re-runs, cascade to sibling reviews, and re-open this review row.
      for (const up of rerun.upstreams) {
        // RFC-145: the marker string is HUMAN BREADCRUMBS only — the machine
        // facts land on superseded_by_review / rolled_back in the same write.
        // RFC-095: the prefix is a LOAD-BEARING dispatch contract (isDispatchable
        // keeps canceled rows carrying it parked).
        const supersedeMarker = `${REVIEW_SUPERSEDE_MARKER_PREFIX}${rerun.rerunPolicy.supersededByReview}${up.rolledBack ? '-rollback' : ''}`
        // RFC-053: supersede must be able to cancel BOTH live rows AND a `done`
        // row (typical — the agent finished before the decision). allowTerminal
        // documents the intentional terminal-rewrite.
        if (!isOverWithoutResult(up.latest)) {
          await session.setNodeRunStatus({
            nodeRunId: up.latest.id,
            to: 'canceled',
            allowedFrom: ['pending', 'running', 'awaiting_review', 'awaiting_human', 'done'],
            allowTerminal: true,
            reason: supersedeMarker,
            extra: {
              identity: {
                finishedAt: up.latest.finishedAt ?? Date.now(),
                errorMessage: `${supersedeMarker}: Replaced by retry_index ${up.nextRetry} due to review ${rerun.rerunPolicy.supersededByReview} of ${dv.reviewNodeId}`,
              },
              result: {
                supersededByReview: rerun.rerunPolicy.supersededByReview,
                rolledBack: up.rolledBack,
              },
            },
          })
        }
        // RFC-011: a fresh node_run row at retry_index+1 keeps the old row's
        // promptText / outputs for the Prompt tab attempts switcher. No
        // inheritFrom: only preSnapshot and the slot lineage are carried, plus an explicit
        // top-level parent; startedAt null = "no timing until it actually runs"
        // (RFC-074 PR-C: no clarifyIteration inherit, see
        // review-iterate-inherits-clarify-iteration.test.ts).
        await session.mintNodeRun({
          ...nodeRunMintIdentityForSlot(up.latest.slot, {
            kind: 'operation',
            cause: 'review-rerun',
            operationRef: begun.operation.id,
          }),
          id: up.rerunNodeRunId,
          taskId: dv.taskId,
          nodeId: up.nodeId,
          status: 'pending',
          cause: rerun.rerunPolicy.mintCause,
          retryIndex: up.nextRetry,
          // RFC-354: the rerun stays in the frame of the row it replaces.
          containerRunId: up.latest.containerRunId,
          iteration: up.latest.iteration,
          overrides: {
            identity: {
              parentNodeRunId: null,
              startedAt: null,
              // RFC-398 §11: like every other rerun (scheduler, clarify and retry inherit it),
              // the replacement keeps the replaced run's continuation slot and lineage, so its
              // effects continue that run's operation family. A converted v0.18.x PostgreSQL
              // run carries the bare task path its effects recorded; deriving a node path here
              // opened a second family whose generation 0 collided with them.
              continuationSlotKey: up.latest.continuationSlotKey,
              lineageSlotPathJson: up.latest.lineageSlotPathJson,
            },
            checkpoint: {
              checkpoints: up.latest.checkpointInheritance,
            },
          },
        })
      }
      // Sibling cascade (RFC-005 A2 reject: always; RFC-014 iterate: only when the
      // upstream agent syncs ≥ 2 markdown outputs — decided in prepare).
      for (const sibling of rerun.siblings) {
        for (const pendingId of sibling.pendingDocVersionIds) {
          await session.rejectSiblingDocument(pendingId, Date.now())
        }
        await session.setNodeRunStatus({
          nodeRunId: sibling.runId,
          to: 'pending',
          allowedFrom: ['pending', 'running', 'awaiting_review', 'awaiting_human', 'done'],
          allowTerminal: true,
          reason: 'review-sibling-cascade',
          extra: {
            identity: {
              reviewIteration: sibling.reviewIteration + 1,
            },
          },
        })
      }
      // Bump this review's reviewIteration + status=pending so the scheduler
      // re-runs it (RFC-053: iterate-review / reject-review enforce
      // awaiting_review → pending).
      await session.transitionNodeRunStatus({
        nodeRunId: args.nodeRunId,
        event: { kind: policy.lifecycleEvent },
        extra: {
          identity: {
            reviewIteration: nextIter,
          },
        },
      })
    }

    const lineageIds = [...sourceNodeRunIds, ...rerunNodeRunIds]
    const projectionRows =
      lineageIds.length === 0 ? [] : await session.humanGateProjection(lineageIds)
    const expectedNodeProjection = humanGateNodeProjectionFence(projectionRows)
    const accepted = await session.acceptGateDecision({
      taskId: taskRow.id,
      gate: { kind: 'review', ref: gateRef },
      expectedTaskRevision: capturedTaskRevision,
      expectedNodeProjection,
      continuationLineage: { sourceNodeRunIds, rerunNodeRunIds },
      ...(workspaceRollbackPlan === null
        ? {}
        : {
            workspaceRollbackPlan: {
              operationId: begun.operation.id,
              planDigest: workspaceRollbackPlan.digest,
            },
          }),
      operationId: begun.operation.id,
      now: decidedAt,
      nodeChanges: [
        {
          nodeRunId: args.nodeRunId,
          nodeId: run.nodeId,
          status: targetSelfStatus,
          cause: `review-${args.decision}`,
        },
      ],
    })
    const receipt: ReviewDecisionReceiptEnvelope = {
      schemaVersion: 1,
      kind: 'review-decision',
      decision: gateDecisionReceipt({
        operationId: begun.operation.id,
        gate: { kind: 'review', ref: gateRef },
        gateRevision: capturedGateRevision + 1,
        taskRevision: accepted.taskRevision,
        acceptedAt: decidedAt,
        replayed: false,
      }),
      result: {
        taskId: taskRow.id,
        reviewIteration: nextIter,
        continuationRef: accepted.continuationRef,
        commentsAdded: inserted.length,
        commentsSkippedAsDuplicate: skipped,
        selectionsApplied,
      },
    }
    await session.commitOperation({
      operationId: begun.operation.id,
      expectedClaimEpoch: begun.operation.claimEpoch,
      receiptJson: encodeReviewDecisionReceipt(receipt),
      now: decidedAt,
    })
    await session.completeOperation({
      operationId: begun.operation.id,
      expectedClaimEpoch: begun.operation.claimEpoch,
      now: decidedAt,
    })

    const collaborationEventRef = await session.appendDecisionEvent({
      family: 'review',
      gate: {
        taskId: taskRow.id,
        nodeRunId: args.nodeRunId,
        gateKind: 'review',
        gateId: gateRef,
        roundId: args.nodeRunId,
      },
      decision: { gateKind: 'review', kind: args.decision },
      gateStatus: 'committed',
      continuationRef: accepted.continuationRef,
      distillSourceEventId,
      occurredAt: decidedAt,
      projectionFrames: [
        ...selections.map((selection) => ({
          id: -1,
          type: 'review.selection_changed' as const,
          nodeRunId: args.nodeRunId,
          docVersionId: selection.docVersionId,
          selection: selection.selection,
        })),
        ...inserted.map(({ docVersion, comment }) => ({
          id: -1,
          type: 'review.comment_added' as const,
          nodeRunId: args.nodeRunId,
          docVersionId: docVersion.id,
          comment,
        })),
        {
          id: -1,
          type: 'review.decision_made',
          nodeRunId: args.nodeRunId,
          decision: args.decision,
          reviewIteration: nextIter,
          docVersionDecision: args.decision,
        },
      ],
      identity: {
        operationRef: begun.operation.id,
        eventGroupOrdinal: 1,
      },
    })

    return {
      kind: 'committed' as const,
      inserted,
      skipped,
      selectionsApplied,
      receipt,
      eventRefs:
        collaborationEventRef === null
          ? accepted.eventRefs
          : [...accepted.eventRefs, collaborationEventRef],
    }
  })

  if (committed.kind === 'replayed') {
    return resultFromReviewDecisionReceipt(
      committed.receipt,
      args.comments !== undefined || args.selections !== undefined,
    )
  }

  await dependencies.waitAtHumanGateDecisionCommitBarrier({
    kind: 'review',
    taskId: dv.taskId,
    operationId: committed.receipt.decision.operationId,
  })
  await dependencies.publishAfterCommit(committed.eventRefs)

  const hasBatch = args.comments !== undefined || args.selections !== undefined
  return {
    taskId: dv.taskId,
    reviewIteration: nextIter,
    resumeRequired: true,
    receipt: committed.receipt.decision,
    continuationRef: committed.receipt.result.continuationRef,
    ...(hasBatch
      ? {
          batch: {
            commentsAdded: committed.inserted.length,
            commentsSkippedAsDuplicate: committed.skipped,
            selectionsApplied: committed.selectionsApplied,
          },
        }
      : {}),
  }
}

/**
 * RFC-193 D16 — the upstream port row's archive reference for a review run,
 * located via the run's RFC-074 provenance (consumed_upstream_runs_json). The
 * decision products (approved_doc / accepted) project that port's paths, so
 * they inherit the matching archive slice through subsetArchiveJson. Null
 * provenance (legacy rows) → null (readers use the fallback chain).
 */
async function upstreamPortArchiveJson(
  dependencies: ReviewDecisionDependencies,
  reviewRun: NodeRunFactSnapshot,
  sourceNodeId: string,
  sourcePortName: string,
): Promise<string | null> {
  const upstreamRunId = parseConsumedJson(reviewRun.consumedUpstreamRunsJson)[sourceNodeId]
  if (upstreamRunId === undefined) return null

  const rows = await dependencies.reads
    .upstreamPort(upstreamRunId, sourcePortName)
    .then((output) => (output === null ? [] : [output]))
    .then((rows) => rows.map((row) => ({ archiveJson: row.archiveJson })))
  return rows[0]?.archiveJson ?? null
}

/**
 * Single-document approve payload: `approved_doc` mirrors the SHAPE upstream
 * emitted (a worktree-relative path for markdown_file ports, so downstream
 * re-reads the file; the body verbatim for inline markdown)
 * plus the `approval_meta` blob. RFC-072: a path-shaped doc persists kind
 * 'path<md>' (canonical, never the legacy alias) so the Outputs tab offers a
 * Download; RFC-193 D16: it also carries the upstream port's archive slice.
 * RFC-099 prompt isolation: no decider identity in the port payload.
 */
async function planSingleDocApprove(
  dependencies: ReviewDecisionDependencies,
  run: NodeRunFactSnapshot,
  dv: DocVersion,
  readBody: (d: DocVersion) => string,
  decidedAt: number,
): Promise<PreparedOutput[]> {
  const sourcePath = dv.sourceFilePath ?? null
  const hasSourcePath = sourcePath !== null && sourcePath.trim().length > 0
  const approvedDocContent = hasSourcePath ? (sourcePath as string) : readBody(dv)
  const approvedDocKind = hasSourcePath ? 'path<md>' : null
  const approvedArchiveJson = hasSourcePath
    ? subsetArchiveJson(
        await upstreamPortArchiveJson(dependencies, run, dv.sourceNodeId, dv.sourcePortName),
        [sourcePath as string],
      )
    : null
  const meta = JSON.stringify({
    decision: 'approved',
    decidedAt,
    reviewIteration: run.reviewIteration,
    versionIndex: dv.versionIndex,
    sourceNodeId: dv.sourceNodeId,
    sourcePortName: dv.sourcePortName,
  })
  return [
    {
      portName: REVIEW_APPROVED_PORT_SINGLE,
      content: approvedDocContent,
      kind: approvedDocKind,
      archiveJson: approvedArchiveJson,
    },
    { portName: REVIEW_APPROVAL_META_PORT, content: meta, kind: null, archiveJson: null },
  ]
}

/**
 * RFC-079: multi-document approve payload — the curated subset (accepted items,
 * in item_index order) on the `accepted` port. RFC-081: a list<markdown> round
 * archives items inline, so the subset is the accepted bodies joined by
 * MARKDOWN_DOC_BOUNDARY (kind list<markdown>); a list<path<md>> round joins the
 * accepted worktree paths by newline (kind list<path<md>>). Empty subset →
 * empty content → downstream wrapper-fanout completes immediately. RFC-193 D16:
 * a path-list subset carries the matching slice of the upstream archive so it
 * stays artifact-readable after worktree GC. Reads the EFFECTIVE (batch-applied)
 * view — RFC-326 design §6.1.
 */
async function planMultiDocApprove(
  dependencies: ReviewDecisionDependencies,
  run: NodeRunFactSnapshot,
  effectiveDvs: DocVersion[],
  readBody: (d: DocVersion) => string,
  decidedAt: number,
): Promise<PreparedOutput[]> {
  const acceptedItemIndices = effectiveDvs
    .filter((d) => d.selection === 'accepted')
    .map((d) => d.itemIndex)
    .filter((i): i is number => i !== null && i !== undefined)
    .sort((a, b) => a - b)
  const itemsInline = resolveReviewRoundMode(effectiveDvs) === 'multi-inline'
  let acceptedContent: string
  let acceptedKind: string
  if (itemsInline) {
    const acceptedBodies = effectiveDvs
      .filter((d) => d.selection === 'accepted')
      .slice()
      .sort((a, b) => (a.itemIndex ?? 0) - (b.itemIndex ?? 0))
      .map((d) => readBody(d))
    acceptedContent = joinMarkdownDocs(acceptedBodies)
    acceptedKind = 'list<markdown>'
  } else {
    acceptedContent = acceptedSubsetPaths(effectiveDvs).join('\n')
    acceptedKind = 'list<path<md>>'
  }
  const rep = effectiveDvs[0]!
  // RFC-099 prompt isolation: approval_meta is a downstream-consumable PORT, so
  // it must NOT carry the decider's identity.
  const meta = JSON.stringify({
    decision: 'approved',
    decidedAt,
    reviewIteration: run.reviewIteration,
    sourceNodeId: rep.sourceNodeId,
    sourcePortName: rep.sourcePortName,
    itemCount: effectiveDvs.length,
    acceptedCount: acceptedItemIndices.length,
    acceptedItemIndices,
  })
  const acceptedArchiveJson = itemsInline
    ? null
    : subsetArchiveJson(
        await upstreamPortArchiveJson(dependencies, run, rep.sourceNodeId, rep.sourcePortName),
        acceptedSubsetPaths(effectiveDvs),
      )
  return [
    {
      portName: REVIEW_APPROVED_PORT_MULTI,
      content: acceptedContent,
      kind: acceptedKind,
      archiveJson: acceptedArchiveJson,
    },
    { portName: REVIEW_APPROVAL_META_PORT, content: meta, kind: null, archiveJson: null },
  ]
}

/**
 * Everything a reject / iterate needs to know BEFORE it writes: the parsed
 * snapshot, the re-run set, the freshest row per upstream, the rollback target
 * and the sibling cascade. Every deterministic failure of the old path
 * (`workflow-snapshot-corrupt`, `review-node-missing-from-snapshot`) now happens
 * here, ahead of the external phase and the transaction.
 */
function readReviewWorkflowSnapshot(taskRow: TaskGateDefinitionContext): WorkflowDefinition {
  try {
    return migrateWorkflowDefinitionToLatest(
      JSON.parse(taskRow.workflowSnapshot) as WorkflowDefinition,
    )
  } catch {
    throw new ValidationError(
      'workflow-snapshot-corrupt',
      `task ${taskRow.id} workflowSnapshot is invalid JSON`,
    )
  }
}

async function planRerun(
  dependencies: ReviewDecisionDependencies,
  args: SubmitReviewDecisionArgs,
  taskRow: TaskGateDefinitionContext,
  dv: DocVersion,
): Promise<PreparedRerun> {
  const definition = readReviewWorkflowSnapshot(taskRow)
  const reviewNode = definition.nodes.find((n) => n.id === dv.reviewNodeId)
  if (reviewNode === undefined) {
    throw new ValidationError(
      'review-node-missing-from-snapshot',
      `review node ${dv.reviewNodeId} not in task workflow snapshot`,
    )
  }
  // RFC-149: the rerun half of the policy row. approved never reaches here.
  const rerunPolicy = (REVIEW_DECISION_POLICY[args.decision] as ReviewDecisionPolicy).rerun
  if (rerunPolicy === undefined) {
    throw new Error(
      `review decision '${args.decision}' carries no rerun policy — ` +
        'approve must early-return before the rerun block',
    )
  }
  const rerunSet = nodesRunAgainBy(reviewNode, rerunPolicy, dv.sourceNodeId)
  const rollbackFlag = readBool(reviewNode, rerunPolicy.rollbackKey, rerunPolicy.rollbackDefault)

  // A rerun waits where the scheduler comes next, like one that the question board asks for: in the round that is open
  // around the node now, or in the last one of a wrapper that has finished. The round of the review does not tell: the node
  // may be in a loop of its own, or before the loop that the review is in.
  const reach = await rerunReachOf(dependencies.reads, dv.taskId, definition)
  const upstreams: PreparedRerunUpstream[] = []
  for (const nodeId of rerunSet) {
    const frame = reach.openFrameAround(nodeId)
    // The wrapper around it has not come to it in this round, or starts anew when the task goes on: no rerun would wait
    // anywhere, and what the node has done elsewhere stays as it is.
    if (frame === null) continue
    const latest = await dependencies.transactions.snapshotRead(async (session) => {
      const upRuns = (
        await session.upstreamRuns({ taskId: dv.taskId, nodeId, iteration: frame.iteration })
      ).filter((row) => row.containerRunId === frame.containerRunId)
      const history = await session.familyHistory(
        dv.taskId,
        { nodeId, runIds: upRuns.map((row) => row.id) },
        { topLevelOnly: true },
      )
      return upRuns.find((row) => row.id === history.at(-1)?.id)
    })
    // One that has not run there yet gets there by itself. So does one whose branch was not taken, if a node before it
    // chooses anew; if not, its rerun would be skipped like the run before.
    if (latest === undefined || latest.status === 'skipped') continue
    // RFC-284 T21：latest 单行口径 = 单元素集特例，收编 nextRetryIndex。
    upstreams.push({
      nodeId,
      latest,
      nextRetry: nextRetryIndex([latest]),
      rerunNodeRunId: ulid(),
      rolledBack: false,
    })
  }
  const needsRollback =
    rollbackFlag && upstreams.some((u) => hasTaskRollbackCheckpoint(u.latest.rollback))
  // RFC-477: the rollback target comes from task-execution through collaboration's own port.
  const rollbackTarget = needsRollback
    ? await dependencies.reads.workspaceRollback(taskRow.id)
    : null

  let cascadeReason: 'rejected' | 'iterated' | null = null
  if (rerunPolicy.cascade === 'always') {
    cascadeReason = rerunPolicy.supersededByReview
  } else if (rerunPolicy.cascade === 'sibling-sync-conditional') {
    const triggered = await iterateSiblingCascadeApplies({
      upstreamAgents: dependencies.upstreamAgents,
      upstreamNodeId: dv.sourceNodeId,
      definition,
    })
    if (triggered) cascadeReason = rerunPolicy.supersededByReview
  }
  const siblings: PreparedSibling[] = []
  if (cascadeReason !== null) {
    for (const n of definition.nodes) {
      if (n.kind !== 'review') continue
      if (n.id === dv.reviewNodeId) continue
      const inputSource = reviewInputSource(definition, n.id)
      if (inputSource === null || inputSource.nodeId !== dv.sourceNodeId) continue
      const sibling = await runThatAsksAgain(dependencies, reach, dv.taskId, n.id, rerunSet)
      if (sibling === null) continue
      const pending = await dependencies.reads.pendingDocumentIds(sibling.id)
      siblings.push({
        run: sibling,
        runId: sibling.id,
        reviewIteration: sibling.reviewIteration,
        pendingDocVersionIds: pending.map((p) => p.id),
      })
    }
  }
  return { rerunPolicy, rollbackFlag, rollbackTarget, upstreams, cascadeReason, siblings }
}

/**
 * The run in which another review of the document asks again: its newest one where the scheduler comes to it next. What was
 * decided before that stays as it is. Null when it has none there, or one that is over without a decision; and when a
 * wrapper around it starts anew because these nodes run again: the review is asked in the new body then.
 */
async function runThatAsksAgain(
  dependencies: ReviewDecisionDependencies,
  reach: RerunReach,
  taskId: string,
  reviewNodeId: string,
  runAgain: ReadonlySet<string>,
): Promise<NodeRunFactSnapshot | null> {
  const frame = reach.openFrameAround(reviewNodeId)
  if (frame === null || reach.isInANewBodyAfter(reviewNodeId, runAgain)) return null
  const runs = (
    await dependencies.reads.siblingRuns({
      taskId,
      nodeId: reviewNodeId,
      iteration: frame.iteration,
    })
  ).filter((run) => run.containerRunId === frame.containerRunId)
  const history = await createRunHistorySnapshot(taskId, runs).familyHistory(
    taskId,
    {},
    { topLevelOnly: true },
  )
  const newest = history.at(-1)
  return newest === undefined || newest.status === 'skipped' || isOverWithoutResult(newest)
    ? null
    : newest
}

async function iterateSiblingCascadeApplies(args: {
  upstreamAgents: ReviewUpstreamAgentPort
  upstreamNodeId: string
  definition: WorkflowDefinition
}): Promise<boolean> {
  const upstreamNode = args.definition.nodes.find((n) => n.id === args.upstreamNodeId)
  if (upstreamNode === undefined) return false
  // RFC-223 (PR-3a): resolve the upstream agent by the frozen CANONICAL id first
  // (rename/ABA-safe); fall back to name only for legacy / unstamped snapshots.
  const agentId = (upstreamNode as { agentId?: unknown }).agentId
  if (typeof agentId !== 'string' || agentId.length === 0) return false
  const agentRow = await args.upstreamAgents.outputProfile(agentId)
  if (agentRow === null) return false
  if (!agentRow.syncOutputsOnIterate) return false
  let outputKinds: Record<string, AgentOutputKind> = {}
  try {
    const fmExtra = JSON.parse(agentRow.frontmatterExtra) as Record<string, unknown>
    const raw = fmExtra.outputKinds
    if (raw !== null && raw !== undefined && typeof raw === 'object') {
      for (const [port, kind] of Object.entries(raw as Record<string, unknown>)) {
        // RFC-081: surface every declared (string) kind; isMultiMarkdownUpstream
        // now decides which are markdown-bodied via isReviewableBodyKind, so a
        // path<md> sibling is no longer silently dropped here.
        if (typeof kind === 'string') {
          outputKinds[port] = kind
        }
      }
    }
  } catch {
    outputKinds = {}
  }
  let outputNames: string[] = []
  try {
    outputNames = JSON.parse(agentRow.outputs) as string[]
  } catch {
    return false
  }
  const { trigger } = isMultiMarkdownUpstream({
    outputs: outputNames.map((name) => {
      const kind = outputKinds[name]
      return kind !== undefined ? { name, kind } : { name }
    }),
    syncOutputsOnIterate: agentRow.syncOutputsOnIterate,
  })
  return trigger
}
