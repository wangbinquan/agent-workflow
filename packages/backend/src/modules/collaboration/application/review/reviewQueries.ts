// RFC-686 (RFC-294 S15 batch 6b) — the review reads of the route operations, moved from HEAD 302cefa's
// `infrastructure/review.ts` (`listReviewSummaries`, `getReviewDetail`, `listDocVersionsForReview`, `getDocVersionDetail`,
// `listReviewRounds` and the helpers only they reach). Every statement and task-execution call is a member of the read
// port (`../ports/reviewRouteOperations.ts`), called in HEAD's order and as often as HEAD called it; a document body is
// read through the body port (RFC-685) with the reader the route operations were given.
import {
  extractDocTitle,
  migrateWorkflowDefinitionToLatest,
  selectCurrentReviewRound,
  TERMINAL_TASK_STATUSES,
  type DocVersion,
  type DocVersionDecision,
  type ReviewComment,
  type ReviewDetail,
  type ReviewDocumentSummary,
  type ReviewRoundMember,
  type ReviewRoundSummary,
  type ReviewSummary,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { NodeRunFactSnapshot, TaskGateContext } from '@/modules/task-execution/public/queries'
import type { TaskSubjectProjection } from '@/modules/task-execution/public/types'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { rowToDocVersion, type ReviewDocumentRow } from '../../domain/reviewDocumentRows'
import { groupDocVersionRounds, resolveReviewRoundMode } from '../../domain/reviewRounds'
import type { ListReviewSummariesInput } from '../ports/collaborationRouteOperations'
import type {
  ReviewDocumentBodyDependencies,
  ReviewRouteDependencies,
  ReviewRouteReads,
} from '../ports/reviewRouteOperations'

const log = createLogger('review')

/** The reads and the document bodies a read of a document's body takes. */
type ReviewReadDependencies = Pick<ReviewRouteDependencies, 'reads'> &
  ReviewDocumentBodyDependencies

/**
 * RFC-158: parse one task's `workflowSnapshot` for its review nodes'
 * editor-set title/description. Corrupt JSON → empty map (callers fall back to
 * nodeId / empty). Extracted so listReviewSummaries and getReviewDetail share
 * one parse.
 */
function parseReviewNodeMeta(
  workflowSnapshot: string,
): Map<string, { title: string; description: string }> {
  const meta = new Map<string, { title: string; description: string }>()
  try {
    const def = migrateWorkflowDefinitionToLatest(
      JSON.parse(workflowSnapshot) as WorkflowDefinition,
    )
    for (const node of def.nodes ?? []) {
      if ((node as { kind?: string }).kind !== 'review') continue
      const n = node as Record<string, unknown>
      const title = typeof n.title === 'string' ? n.title : ''
      const description = typeof n.description === 'string' ? n.description : ''
      meta.set(node.id, { title, description })
    }
  } catch {
    // corrupt snapshot — leave meta empty.
  }
  return meta
}

/**
 * RFC-158: assemble ONE ReviewSummary from an already-selected latest-per-port
 * doc_version + its run / task / workflow / node meta. Extracted so
 * getReviewDetail can build a summary directly by nodeRunId instead of scanning
 * the global `listReviewSummaries(limit)` (which silently 404'd a review whose
 * versions fell out of the newest-500 window — the pre-RFC-158 latent bug).
 */
function assembleReviewSummary(
  dv: ReviewDocumentRow,
  run: Pick<NodeRunFactSnapshot, 'status' | 'reviewIteration' | 'shardKey'>,
  task: Pick<TaskGateContext, 'id' | 'name' | 'workflowId' | 'status'>,
  subject: TaskSubjectProjection & { workflowName: string },
  nodeMeta: { title: string; description: string } | undefined,
): ReviewSummary {
  const awaitingReview = run.status === 'awaiting_review' && dv.decision === 'pending'
  const titleTrimmed = nodeMeta?.title.trim() ?? ''
  return {
    nodeRunId: dv.reviewNodeRunId,
    taskId: dv.taskId,
    // RFC-037: required taskName from tasks.name.
    taskName: task.name,
    workflowId: subject.workflowId,
    workflowName: subject.workflowName,
    reviewNodeId: dv.reviewNodeId,
    title: titleTrimmed !== '' ? nodeMeta!.title : dv.reviewNodeId,
    description: nodeMeta?.description ?? '',
    currentVersionIndex: dv.versionIndex,
    reviewIteration: run.reviewIteration,
    decision: dv.decision as DocVersionDecision,
    awaitingReview,
    shardKey: run.shardKey,
    // RFC-079: a non-NULL item_index marks this review as a multi-document
    // round (the inbox tags it + routes into the document-list view).
    isMultiDoc: resolveReviewRoundMode([dv]) !== 'single',
    createdAt: dv.createdAt,
    decidedAt: dv.decidedAt,
  }
}

export async function listReviewSummaries(
  dependencies: Pick<ReviewRouteDependencies, 'reads'>,
  filter: ListReviewSummariesInput = {},
): Promise<ReviewSummary[]> {
  const reads = dependencies.reads
  // Join doc_versions ↔ nodeRuns ↔ tasks，主体名由 task-execution 投影. We do it manually with
  // separate selects to keep things composable across drizzle limitations on
  // SQLite multi-join.
  //
  // RFC-202 T6: the PENDING (inbox) query must apply its predicates BEFORE
  // any pagination window — the old unconditional `.limit()` on raw
  // doc_versions let a page of terminal-task zombies push actionable rounds
  // out of the window entirely (Codex design-gate P1). For pending we fetch
  // the pending rows via SQL predicate (bounded set), filter, and apply the
  // limit at the very end; historical queries keep the original shape.
  const isPendingQuery = filter.status === 'pending'
  const dvRows = isPendingQuery
    ? await reads.pendingDocuments()
    : filter.unbounded === true
      ? await reads.allDocuments()
      : await reads.newestDocuments(filter.limit ?? 100)

  if (dvRows.length === 0) return []

  // RFC-311: point lookups for exactly the referenced rows. The previous shape
  // pulled node_runs, tasks and workflows COMPLETE (all columns — prompt_text,
  // workflow_snapshot, every *_json) and filtered in JS; on the 15s inbox
  // badge poll that materialized three whole tables per open tab (audit L1-1).
  const nodeRunIds = Array.from(new Set(dvRows.map((r) => r.reviewNodeRunId)))
  const nodeRunRows = await reads.runDispatchFacts(nodeRunIds)
  const runById = new Map(nodeRunRows.map((r) => [r.id, r]))
  const taskIds = Array.from(new Set(dvRows.map((r) => r.taskId)))
  const taskRows = await reads.listTasks(taskIds)
  const taskById = new Map(taskRows.map((r) => [r.id, r]))
  const subjects = await reads.taskSubjects(taskRows.map((task) => task.id))

  // Parse each task's workflowSnapshot once to extract the per-review-node
  // human-readable title/description set in the workflow editor. Falls back
  // to {} on corrupt JSON; the per-row lookup then degrades to nodeId/empty.
  const reviewNodeMetaByTask = new Map<
    string,
    Map<string, { title: string; description: string }>
  >()
  for (const task of taskById.values()) {
    reviewNodeMetaByTask.set(task.id, parseReviewNodeMeta(task.workflowSnapshot))
  }

  // Pick only the latest doc_version per (reviewNodeRunId, sourcePortName);
  // historical pending=false versions live in the history dropdown not the
  // pending inbox.
  const latestPerRun = new Map<string, (typeof dvRows)[number]>()
  for (const dv of dvRows) {
    const key = `${dv.reviewNodeRunId}:${dv.sourcePortName}`
    const prev = latestPerRun.get(key)
    if (prev === undefined || dv.versionIndex > prev.versionIndex) latestPerRun.set(key, dv)
  }

  const out: ReviewSummary[] = []
  for (const dv of latestPerRun.values()) {
    const run = runById.get(dv.reviewNodeRunId)
    if (run === undefined) continue
    const task = taskById.get(dv.taskId)
    if (task === undefined) continue
    const subject = subjects.get(task.id)
    if (subject === undefined || subject.workflowName === null) continue
    const awaitingReview = run.status === 'awaiting_review' && dv.decision === 'pending'
    // RFC-202 T6: dead tasks' rounds leave the pending inbox. done/canceled
    // are hard-sealed by the terminal sweep; failed/interrupted are revivable
    // and only filtered here (they reappear if the task is resumed).
    if (isPendingQuery && (TERMINAL_TASK_STATUSES as readonly string[]).includes(task.status)) {
      continue
    }
    if (filter.status !== undefined && filter.status !== 'all') {
      if (filter.status === 'pending' && !awaitingReview) continue
      if (filter.status === 'approved' && dv.decision !== 'approved') continue
      if (filter.status === 'rejected' && dv.decision !== 'rejected') continue
      if (filter.status === 'iterated' && dv.decision !== 'iterated') continue
    }
    if (filter.taskId !== undefined && filter.taskId !== task.id) continue
    if (filter.workflowId !== undefined && filter.workflowId !== subject.workflowId) continue
    const nodeMeta = reviewNodeMetaByTask.get(task.id)?.get(dv.reviewNodeId)
    out.push(
      assembleReviewSummary(
        dv,
        run,
        task,
        { ...subject, workflowName: subject.workflowName },
        nodeMeta,
      ),
    )
  }
  // RFC-202 T6: pending pagination happens AFTER filtering (see above).
  return isPendingQuery && filter.unbounded !== true ? out.slice(0, filter.limit ?? 100) : out
}

export async function getReviewDetail(
  dependencies: ReviewReadDependencies,
  nodeRunId: string,
): Promise<Omit<ReviewDetail, 'capabilities'>> {
  const reads = dependencies.reads
  const allRows = await reads.runDocuments(nodeRunId)
  if (allRows.length === 0) {
    throw new NotFoundError('review-not-found', `no doc_versions for ${nodeRunId}`)
  }
  // RFC-158: build the summary DIRECTLY by nodeRunId (run → task → workflow →
  // node meta), not by scanning `listReviewSummaries(limit: 500)` — the global
  // newest-500 window silently 404'd any review whose doc_versions aged out of
  // it. Latest-per-port row (max versionIndex) drives the summary, matching the
  // list's `latestPerRun` selection.
  const summaryRunRows = await reads.runHistory(nodeRunId)
  const summaryRun = summaryRunRows[0]
  if (summaryRun === undefined) {
    throw new NotFoundError('review-not-found', `node run ${nodeRunId} not found`)
  }
  const summaryTaskRows = await reads.taskDefinitionContexts(summaryRun.taskId)
  const summaryTask = summaryTaskRows[0]
  if (summaryTask === undefined) {
    throw new NotFoundError('review-not-found', `task ${summaryRun.taskId} not found`)
  }
  const subject = (await reads.taskSubjects([summaryTask.id])).get(summaryTask.id)
  if (subject === undefined || subject.workflowName === null) {
    throw new NotFoundError('review-not-found', `workflow ${summaryTask.workflowId} not found`)
  }
  const summaryDv = allRows.slice().sort((a, b) => b.versionIndex - a.versionIndex)[0]!
  const summaryNodeMeta = parseReviewNodeMeta(summaryTask.workflowSnapshot).get(
    summaryDv.reviewNodeId,
  )
  const summary = assembleReviewSummary(
    summaryDv,
    summaryRun,
    summaryTask,
    { ...subject, workflowName: subject.workflowName },
    summaryNodeMeta,
  )
  // RFC-079: multi-document mode (any member carries item_index). Build the
  // document list and default the rendered "current" document to the first
  // item; the frontend lazy-loads other items via the versions endpoint.
  // RFC-158: ONE current-round selector, shared with the task-detail canvas nav
  // oracle (taskNodeRunsProjection), so "the node is clickable" and "the bare route
  // renders this version" can never diverge. `allRows.length > 0` was just
  // asserted, so the selector is non-null.
  const isMulti = resolveReviewRoundMode(allRows) !== 'single'
  const round = selectCurrentReviewRound(allRows)!
  const dv: DocVersion = rowToDocVersion(round.representative)
  // RFC-158 (R6): tolerate a missing/pruned body file on BOTH branches (the
  // multi-doc path already did) — otherwise a single-doc review with a GC'd
  // body file throws `doc-version-body-missing`, breaking the nav oracle's
  // "has doc_version ⟹ renders" invariant.
  let body: string
  try {
    body = await dependencies.bodies.read(dv)
  } catch {
    body = ''
  }
  let documents: ReviewDocumentSummary[] | undefined
  if (isMulti) {
    // RFC-142 (G4): "newest round" respects RFC-129 round_generation (a refresh
    // leaves two generations at one reviewIteration). selectCurrentReviewRound
    // encapsulates that pending-first-else-newest-gen selection.
    documents = []
    for (const m of round.members) {
      documents.push((await buildRoundMember(dependencies, m)).summary)
    }
  }
  // RFC-142 (Codex impl-gate P2): decided versions must read the FROZEN
  // comment snapshot — the live rows are deleted at decision time, so the old
  // live-only read rendered a decided round's first document (and a decided
  // single-doc current view) with an empty comment pane while the navigator
  // badge counted the archive.
  const comments = await commentsForDocVersion(reads, dv)

  // Reach for the review node's per-node rerunnable configs. (HEAD reads the task's definition context a second time
  // here, by the summary's task id; RFC-686 keeps both reads.)
  const taskRows = await reads.taskDefinitionContexts(summary.taskId)
  const taskRow = taskRows[0]
  let rerunnableOnReject: string[] = []
  let rerunnableOnIterate: string[] = []
  let decisionHandling: 'rerun-upstream' | 'return-decision' = 'rerun-upstream'
  if (taskRow !== undefined) {
    try {
      const def = migrateWorkflowDefinitionToLatest(
        JSON.parse(taskRow.workflowSnapshot) as WorkflowDefinition,
      )
      const node = def.nodes.find((n) => n.id === summary.reviewNodeId)
      if (node !== undefined) {
        if ((node as Record<string, unknown>).decisionHandling === 'return-decision')
          decisionHandling = 'return-decision'
        const cfgReject = (node as Record<string, unknown>).rerunnableOnReject
        const cfgIterate = (node as Record<string, unknown>).rerunnableOnIterate
        if (Array.isArray(cfgReject))
          rerunnableOnReject = cfgReject.filter((s): s is string => typeof s === 'string')
        if (Array.isArray(cfgIterate))
          rerunnableOnIterate = cfgIterate.filter((s): s is string => typeof s === 'string')
      }
    } catch {
      // workflowSnapshot corrupt — leave both as empty; UI will degrade gracefully
    }
  }

  return {
    summary,
    currentVersion: dv,
    currentBody: body,
    comments,
    rerunnableOnReject,
    rerunnableOnIterate,
    decisionHandling,
    ...(documents !== undefined ? { documents } : {}),
  }
}

export async function listDocVersionsForReview(
  dependencies: Pick<ReviewRouteDependencies, 'reads'>,
  nodeRunId: string,
): Promise<DocVersion[]> {
  const rows = await dependencies.reads.runDocumentVersions(nodeRunId)
  return rows.map(rowToDocVersion)
}

/**
 * One document by id (null when there is none). HEAD exported it from `infrastructure/review.ts` with no caller outside
 * that file; RFC-686 keeps it private to its one caller below.
 */
async function getDocVersion(
  reads: ReviewRouteReads,
  versionId: string,
): Promise<DocVersion | null> {
  const rows = await reads.document(versionId)
  return rows.length > 0 ? rowToDocVersion(rows[0]!) : null
}

/**
 * RFC-013: fetch a single doc_version's body + the comments captured
 * against that specific version. The route layer uses this to power the
 * historical-version read-only view in the /reviews UI.
 *
 * Returns null when the version does not exist OR exists but does not belong
 * to `nodeRunId`. The nodeRunId scoping is deliberate — without it, the
 * endpoint would let a caller probe doc_versions across unrelated reviews by
 * brute-forcing ULIDs.
 *
 * Comment source per decision state: see `commentsForDocVersion` (pending →
 * live rows, decided → frozen commentsJson; anchor-sorted; empty when none).
 */
export async function getDocVersionDetail(
  dependencies: ReviewReadDependencies,
  nodeRunId: string,
  versionId: string,
): Promise<(DocVersion & { body: string; comments: ReviewComment[] }) | null> {
  const dv = await getDocVersion(dependencies.reads, versionId)
  if (dv === null) return null
  if (dv.reviewNodeRunId !== nodeRunId) return null
  const body = await dependencies.bodies.read(dv)
  const comments = await commentsForDocVersion(dependencies.reads, dv)
  return { ...dv, body, comments }
}

/**
 * Comment source per decision state — the SINGLE rule shared by
 * getReviewDetail / getDocVersionDetail / buildRoundMember (RFC-142, Codex
 * impl-gate P2 unified the three forks):
 *   - `pending` → live `review_comments` rows (the user is annotating it);
 *   - decided   → parse the frozen `commentsJson` snapshot
 *                 (`submitReviewDecision` deletes the live rows at decision
 *                 time, so the archive is the only remaining source).
 * Sorted by anchor position (paragraph index, then offset) either way.
 */
async function commentsForDocVersion(
  reads: ReviewRouteReads,
  dv: { id: string; decision: string; commentsJson: string },
): Promise<ReviewComment[]> {
  if (dv.decision === 'pending') {
    const rows = await reads.documentComments(dv.id)
    return Promise.all(rows.map((row) => reads.reviewComment(row)))
  }
  const comments = parseArchivedComments(dv.commentsJson)
  comments.sort((a, b) => {
    if (a.anchor.paragraphIdx !== b.anchor.paragraphIdx) {
      return a.anchor.paragraphIdx - b.anchor.paragraphIdx
    }
    return a.anchor.offsetStart - b.anchor.offsetStart
  })
  return comments
}

/**
 * Robust-parse the archived comments blob stored on `doc_versions.commentsJson`.
 *
 * `submitReviewDecision` writes `JSON.stringify(commentsArr)` here at the
 * moment of approve / reject / iterate, so a well-formed row should round-trip
 * via JSON.parse. We still guard against three realistic failure modes that
 * would otherwise crash the read-only view:
 *
 *   1. Empty / null / non-string column (legacy rows written before commentsJson
 *      was always populated) → treat as empty.
 *   2. JSON that doesn't parse (manual DB tampering, partial write) → log
 *      and treat as empty rather than 500ing the whole detail endpoint.
 *   3. JSON that parses to a non-array → treat as empty.
 *
 * Anchor shape mismatches inside individual entries fall through to runtime
 * type errors at the route serializer; we don't filter per-entry because
 * the writer side controls the shape and any drift there is a real bug.
 */
function parseArchivedComments(json: string | null | undefined): ReviewComment[] {
  if (json === null || json === undefined || json.length === 0 || json === '[]') return []
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    return parsed as ReviewComment[]
  } catch (err) {
    log.warn('doc_versions.commentsJson is not valid JSON; returning empty', {
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

// ---------------------------------------------------------------------------
// RFC-142: multi-document review rounds.
// ---------------------------------------------------------------------------

/**
 * RFC-142: build one document's list-entry summary + its member-level
 * decision. Shared by getReviewDetail's current-round `documents` and the
 * /rounds member lists — extracted so the two constructions never fork.
 *
 * commentCount follows `commentsForDocVersion`'s single rule: pending → live
 * review_comments rows; decided → the frozen commentsJson snapshot
 * (submitReviewDecision deletes the live rows, so counting them yielded a
 * constant 0 for every decided round — fixed here).
 */
async function buildRoundMember(
  dependencies: ReviewReadDependencies,
  m: ReviewDocumentRow,
): Promise<{ summary: ReviewDocumentSummary; decision: DocVersionDecision }> {
  const mdv = rowToDocVersion(m)
  let mbody = ''
  try {
    mbody = await dependencies.bodies.read(mdv)
  } catch {
    mbody = ''
  }
  const commentCount = (await commentsForDocVersion(dependencies.reads, m)).length
  return {
    summary: {
      docVersionId: m.id,
      itemIndex: m.itemIndex ?? 0,
      itemPath: m.itemPath ?? '',
      title: extractDocTitle(mbody, m.itemPath ?? m.id),
      selection: (m.selection ?? 'unselected') as 'unselected' | 'accepted' | 'not_accepted',
      commentCount,
      // RFC-129: inherited selection whose content changed since the human
      // last judged it → "已变更" badge (advisory only; approve unaffected).
      stale: m.selectionStale === true,
    },
    decision: m.decision as DocVersionDecision,
  }
}

/**
 * RFC-142: list a multi-document review's rounds (ascending, oldest → newest)
 * for the /reviews list expand and the read-only historical-round view
 * (`?round=<roundKey>`). Returns [] for single-document reviews (no
 * item_index rows). Scoped to one nodeRunId — exactly /versions' scope.
 */
export async function listReviewRounds(
  dependencies: ReviewReadDependencies,
  nodeRunId: string,
): Promise<ReviewRoundSummary[]> {
  const rows = await dependencies.reads.runDocuments(nodeRunId)
  const groups = groupDocVersionRounds(rows)
  const out: ReviewRoundSummary[] = []
  for (const g of groups) {
    if (g.hasMixedDecisions) {
      log.warn('review round members disagree on decision — writer invariant broken', {
        nodeRunId,
        roundKey: g.roundKey,
      })
    }
    const members: ReviewRoundMember[] = []
    for (const m of g.members) {
      const built = await buildRoundMember(dependencies, m)
      members.push({ ...built.summary, decision: built.decision })
    }
    out.push({
      roundKey: g.roundKey,
      reviewIteration: g.reviewIteration,
      roundGeneration: g.roundGeneration,
      decision: g.decision,
      decisionReason: g.decisionReason,
      decidedAt: g.decidedAt,
      decidedBy: g.decidedBy,
      decidedByRole: g.decidedByRole,
      createdAt: g.createdAt,
      isCurrent: g.isCurrent,
      members,
    })
  }
  return out
}
