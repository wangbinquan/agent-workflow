import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import { createCollaborationCommandContext } from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import { parkPreparedHumanGate } from '@/modules/task-execution/public/commands'
import { createHumanGateOpenParticipantScope } from './humanGateOpenFactory'
import type { CollaborationTaskRolePolicy } from '../application/ports/collaborationTaskRolePolicy'
import type { ContentStore } from '@/platform/content/contentStore'
import {
  nodeOutputSlot,
  createRunHistorySnapshot,
  type NodeRunFactSnapshot,
  type RunHistoryFacts,
  isPathishKindString,
  type PortArtifactReader,
  loadFrameChain,
  resolveSourceFrame,
} from '@/modules/task-execution/public/queries'

import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { legacyContentRef } from '@/platform/content/contentRef'
import {
  contentRowColumns,
  releaseContentRowsInTx,
} from '@/platform/content/infrastructure/contentStore'
import {
  prepareConsumedInputs,
  selectPortArtifactReader,
} from '@/modules/task-execution/public/participants'

import { reviewBodyPath } from '@/platform/content/locations/review'
import { writeLegacyReviewBody } from './local/fileReviewArtifactContent'

import { nodeRunMintIdentityForSlot } from '@/modules/task-execution/public/types'

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ReviewArtifactSelection } from '../application/ports/reviewArtifactSelection'

import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  type AgentOutputKind,
  type DocVersion,
  type WorkflowDefinition,
  type WorkflowNode,
  buildWorkflowScopeParentMap,
  migrateWorkflowDefinitionToLatest,
  resolveWorkflowSourceRef,
  reviewInputSource,
  buildPriorSelectionLookup,
  inheritSelection,
  isMultiDocReviewInput,
  isInlineMarkdownListReviewInput,
  isReviewableBodyKindString,
  splitListItems,
  splitMarkdownDocs,
  REVIEW_APPROVAL_META_PORT,
  REVIEW_APPROVED_PORT_MULTI,
  SYSTEM_DECIDER,
  type PriorRoundMember,
} from '@agent-workflow/shared'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { finalizeCommittedHumanGate, prepareReviewGateOpen } from '../application/commandEntries'
import { readCommittedReviewArtifactBody } from '@/modules/collaboration/public/queries'

import type { ReviewGateOpenDocumentDraft } from '@/modules/collaboration/application/prepareReviewGateOpen'

import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'

import type { HumanGateTaskLockPort, ReviewUpstreamAgentPort } from '../composition/required-ports'
import {
  currentTaskExecutionContext,
  fenceTaskWrite,
  withTaskExecutionWrite,
} from '@/modules/task-execution/public/participants'
import { withTaskReviewMutationLock } from './reviewMutationLock'
import { ConflictError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { sha256Hex } from '@/platform/contracts/hash'
import { collaborationFactsChangedAfterCommit } from './collaborationFactChanges'
import { rowToDocVersion } from '../domain/reviewDocumentRows'

const log = createLogger('review')

// ---------------------------------------------------------------------------
// Path conventions for doc_version body files on disk.
// ---------------------------------------------------------------------------

/**
 * Relative path (anchored at app home) for a doc_version body. Used both for
 * the DB index and the file on disk. Returns POSIX-style separators so paths
 * round-trip through SQLite cleanly on Windows / macOS / Linux.
 * (RFC-686: no longer exported — its one caller is `createDocVersion` below.)
 */
function docVersionRelativePath(
  taskId: string,
  reviewNodeId: string,
  portName: string,
  versionIndex: number,
  // RFC-079: in multi-document mode each list item gets its own version
  // sequence under an `item_{i}` segment, so item bodies never collide.
  // Undefined (single-document) keeps the legacy path byte-for-byte.
  itemIndex?: number,
): string {
  return reviewBodyPath({
    taskId,
    reviewNodeId,
    sourcePortName: portName,
    versionIndex,
    itemIndex,
  })
}

// ---------------------------------------------------------------------------
// Review-run picking helpers (RFC-052 reuse + RFC-056 patch-2026-05-26 cci
// alignment). Exported so the patch's unit tests can lock the behavior
// independently of dispatchReviewNode's surrounding state machine.
// ---------------------------------------------------------------------------

export interface ReviewRunsPicked<R = NodeRunFactSnapshot> {
  /** Freshest top-level review row by isFresherNodeRun. Used as the reuse
   *  candidate the dispatcher transitions toward awaiting_review. */
  reuse: R | undefined
  /** Freshest top-level review row whose status is `done`. Used solely for
   *  the cci-alignment short-circuit; NOT the reuse target — the cascade-
   *  minted pending row is the dispatch target when alignment fails. */
  latestDone: R | undefined
}

/**
 * Pick the freshest top-level review row (`reuse`) and the freshest
 * top-level `done` review row (`latestDone`) from a list of review_runs
 * for one (taskId, nodeId, iteration). Skips fan-out child rows.
 * Comparator is `isFresherNodeRun` (pure ULID id-order — later-minted row
 * wins; the clarifyIteration/retryIndex tiers this comment used to describe
 * were retired in RFC-074) — same one the scheduler picks `latestPerNode`
 * with (comment fixed by RFC-094, audit S-26).
 */
export async function pickFreshestReviewRun<R extends RunHistoryFacts>(
  reviewRuns: readonly R[],
): Promise<ReviewRunsPicked<R>> {
  const taskId = reviewRuns[0]?.taskId ?? ''
  const selection = createRunHistorySnapshot(taskId, reviewRuns)
  const history = await selection.familyHistory(taskId, {}, { topLevelOnly: true })
  const done = await selection.familyHistory(taskId, {}, { topLevelOnly: true, statusIn: ['done'] })
  return {
    reuse: reviewRuns.find((row) => row.id === history.at(-1)?.id),
    latestDone: reviewRuns.find((row) => row.id === done.at(-1)?.id),
  }
}

// ---------------------------------------------------------------------------
// Scheduler entry point.
// ---------------------------------------------------------------------------

export interface DispatchReviewArgs {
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
  taskId: string
  appHome: string
  definition: WorkflowDefinition
  node: WorkflowNode // the review node
  /**
   * RFC-354 — the frame the review node is dispatched in; its park row lives
   * there. Optional only for legacy fixtures; production always passes it.
   */
  containerRunId?: string | null
  iteration: number
  /**
   * RFC-193 D9 — the CONTAINING SCOPE's canonical root, used ONLY as the
   * readPortArtifact fallback for pre-RFC-193 rows (archive_json NULL). The
   * scheduler passes state.scopeRoot (top level: the task worktree; inside a
   * git/loop wrapper: the wrapper-canonical container — reading the TASK
   * worktree there was THE wrapper-review deadlock this RFC roots out). S1
   * repair derives it from the wrapper run lineage (§4.6). This module must
   * never join paths against a worktree it picked itself (source-locked).
   */
  scopeRoot: string
  /**
   * repos[0] 的 worktreeDirName（多 repo 存量行回退的前缀；单 repo ''）。
   * 省略默认 ''——S1 修复等无 repos 上下文的调用方保持现状语义。
   */
  repoDirName?: string
  /**
   * The driving owner's exact execution context. Every write of the dispatch
   * fences with it first and only falls back to the ambient context
   * (explicit > ambient > ownerless, as `fenceTaskWrite`); the scheduler
   * always passes it, the S1 repair (ownerless control plane) does not.
   */
  executionContext?: TaskExecutionContextRef
}

export interface DispatchReviewResult {
  kind: 'ok' | 'failed' | 'canceled' | 'awaiting_review'
  summary: string
  message: string
}

/**
 * Scheduler-side dispatch for a `kind: 'review'` node.
 *
 * Flow:
 *   1. Read inputSource from node config.
 *   2. Validate upstream is done at this iteration; otherwise fail (scheduler
 *      should have ordered correctly, so this is a guardrail).
 *   3. Resolve port content (handles markdown_file kind via resolvePortContent).
 *   4. Find or create the review node_run row. If it already exists with
 *      status=awaiting_review and a pending doc_version, re-emit the
 *      broadcast and exit (idempotent on resume).
 *   5. Otherwise transition into awaiting_review, write a new doc_version
 *      file + row at versionIndex = max+1, broadcast review.created.
 */
export function dispatchReviewNode(args: DispatchReviewArgs): Promise<DispatchReviewResult> {
  // Scheduler dispatch, repair dispatch and every user review mutation share
  // one task-scoped linearization point. Register by the already-authoritative
  // taskId (rather than resolving a review row that may not exist yet).
  return withTaskReviewMutationLock(args.taskId, () => dispatchReviewNodeUnlocked(args))
}

async function dispatchReviewNodeUnlocked(args: DispatchReviewArgs): Promise<DispatchReviewResult> {
  const { db, taskId, appHome, node, iteration, scopeRoot, repoDirName } = args
  // RFC-354 (schema v6): the reviewed source is the `__review_input__` edge. A
  // definition reaching this boundary may still be a pre-v6 stored snapshot
  // (repair dispatch, direct callers) — normalize once; a v6 document is a no-op.
  const definition = migrateWorkflowDefinitionToLatest(args.definition)
  const containerRunId = args.containerRunId ?? null
  // RFC-370 hosted acceptance: the review gate of a continuation drive was
  // refused as an ownerless write ("ownerless task mutation refused durable
  // owner") and failed the task — the scheduler's explicit context never
  // reached this module, so it depended on the ambient one alone.
  const executionContext = args.executionContext ?? currentTaskExecutionContext(taskId)

  const { docVersions } = tablesOf(db)
  // Re-read only after acquiring the coordinator. A cancel that linearized
  // first must make dispatch a zero-write loser; S1 repair legitimately calls
  // this while the task is already parked awaiting_review.
  const taskRow = (
    await args.taskExecutionParticipants
      .createTaskGateQueries(db)
      .listContexts([taskId])
      .then((rows) =>
        rows.map((row) => ({
          status: row.status,
          lifecycleEventRevision: row.lifecycleEventRevision,
        })),
      )
  )[0]
  if (taskRow === undefined) {
    return {
      kind: 'failed',
      summary: `review node ${node.id}: task '${taskId}' no longer exists`,
      message: 'task-not-found',
    }
  }
  if (taskRow.status === 'canceled') {
    return {
      kind: 'canceled',
      summary: `review node ${node.id}: task '${taskId}' was canceled before dispatch`,
      message: 'task-canceled',
    }
  }
  if (taskRow.status !== 'running' && taskRow.status !== 'awaiting_review') {
    return {
      kind: 'failed',
      summary: `review node ${node.id}: task '${taskId}' is not dispatchable (${taskRow.status})`,
      message: 'review-task-not-dispatchable',
    }
  }

  // RFC-354 (schema v6): the reviewed source is the review node's `__review_input__` edge.
  const inputSource = reviewInputSource(definition, node.id)
  if (inputSource === null) {
    return {
      kind: 'failed',
      summary: `review node ${node.id} has no __review_input__ edge`,
      message: 'review-input-source-missing',
    }
  }

  const sourceResolution = resolveWorkflowSourceRef(
    definition,
    inputSource,
    node.id,
    buildWorkflowScopeParentMap(definition),
  )
  if (!sourceResolution.ok) {
    return {
      kind: 'failed',
      summary: `review node ${node.id}: source '${inputSource.nodeId}.${inputSource.portName}' is not exposed by wrapper '${sourceResolution.wrapperId}'`,
      message: 'wrapper-output-boundary-missing',
    }
  }
  const sourcePortName = sourceResolution.source.portName
  const sourceNodeId = sourceResolution.source.nodeId

  // Locate the upstream node_run at this iteration whose port we should read.
  // Picks the freshest top-level run via the same comparator the scheduler uses
  // (clarifyIteration first, then retryIndex, ulid tie-break). Sorting by
  // retryIndex alone here used to silently shadow a clarify-driven rerun
  // (clarifyIteration=N, retryIndex=0) behind a stale process-retry row
  // (clarifyIteration=0, retryIndex=M>0) that finished BEFORE the clarify
  // session opened, causing review to read a node_run that never emitted the
  // expected port.
  // RFC-354: the source is read in the frame the environment chain resolves it
  // to from the review node's own frame (a sibling in this generation and
  // round, or a value captured from an enclosing scope).
  // RFC-096: top-level only (fan-out child rows skipped — multi-process review
  // per-shard is RFC-005 T14). Deliberately NO status filter: the freshest row
  // must be checked for done-ness below — filtering would silently fall back
  // to an OLDER done row instead of failing loudly with review-upstream-not-done.
  const reviewFrame = { containerRunId, iteration }
  const frameChain = await loadFrameChain(
    { read: (id) => args.taskExecutionParticipants.createNodeRunQueries(db).read(id) },
    reviewFrame,
  )
  const sourceFrame = resolveSourceFrame({
    sourceNodeId,
    targetNodeId: node.id,
    parents: buildWorkflowScopeParentMap(definition),
    frame: reviewFrame,
    containerRows: frameChain.rows,
  })
  const sourceRun = await databaseSessionFor(db).snapshotRead(async (tx) => {
    const selectedSource = sourceFrame.ok
      ? await args.taskExecutionParticipants
          .createRunSelectionReader(tx)
          .current(
            taskId,
            nodeOutputSlot(
              sourceNodeId,
              definition.nodes.find((source) => source.id === sourceNodeId)?.kind,
              sourceFrame.frame,
            ),
          )
      : null
    return selectedSource === null
      ? undefined
      : ((await args.taskExecutionParticipants.createNodeRunQueries(tx).read(selectedSource.id)) ??
          undefined)
  })
  if (sourceRun === undefined || sourceRun.status !== 'done') {
    return {
      kind: 'failed',
      summary: `review node ${node.id}: upstream '${sourceNodeId}' has no completed run yet`,
      message: 'review-upstream-not-done',
    }
  }

  // Read port content. agent.outputKinds tells us if it's a markdown_file
  // (path) versus inline markdown.
  const portRows = await args.taskExecutionParticipants
    .createNodeOutputQueries(db)
    .readPort(sourceRun.id, sourcePortName)
    .then((output) => (output === null ? [] : [output]))
  const portRow = portRows[0]
  if (portRow === undefined) {
    return {
      kind: 'failed',
      summary: `review node ${node.id}: upstream '${sourceNodeId}' did not emit port '${sourcePortName}'`,
      message: 'review-source-port-missing',
    }
  }

  const upstreamKind =
    portRow.kind ??
    (await loadUpstreamPortKind(args.upstreamAgents, definition, sourceNodeId, sourcePortName)) ??
    (await loadUpstreamPortKind(
      args.upstreamAgents,
      definition,
      inputSource.nodeId,
      inputSource.portName,
    ))
  // RFC-079: a list<markdownish> upstream puts this review in MULTI-DOCUMENT
  // mode — each list item is archived as its own doc_version below.
  const isMultiDoc = isMultiDocReviewInput(upstreamKind ?? '')
  let resolvedBody = ''
  let resolvedSourcePath: string | undefined
  let itemPaths: string[] = []
  let inlineBodies: string[] = []
  // RFC-193: ONE reading primitive for every file-backed body — the emit-time
  // archive first (immune to scope nesting / iso lifetime / gitignore /
  // worktree GC), then the SCOPE root as the legacy fallback (pre-RFC-193
  // rows), then missing. Never resolve against a worktree here directly —
  // that re-creates the wrapper-review deadlock this RFC exists to kill.
  const artifactRead = await selectPortArtifactReader(args.portArtifactReader).read({
    taskId,
    archiveJson: portRow.archiveJson ?? null,
    content: portRow.content,
    kind: upstreamKind ?? null,
    fallbackWorkspaceRef: scopeRoot,
    legacyRepoDirName: repoDirName ?? '',
  })
  // RFC-081: list<markdown> items are inline document bodies framed by
  // MARKDOWN_DOC_BOUNDARY; list<path<md>> items are newline-separated worktree
  // paths (bodies come from the artifact read above).
  const itemsInline = isMultiDoc && isInlineMarkdownListReviewInput(upstreamKind ?? '')
  if (isMultiDoc) {
    if (itemsInline) {
      inlineBodies = splitMarkdownDocs(portRow.content)
    } else {
      // Split with the SAME shared splitter the validator / downstream
      // wrapper-fanout use so the reviewed item set matches the shard set
      // byte-for-byte (item identity stays the port's own line text).
      itemPaths = splitListItems(portRow.content)
    }
  } else {
    const item0 = artifactRead.items[0]
    if (item0 === undefined || item0.source === 'missing') {
      return {
        kind: 'failed',
        summary: `review node ${node.id}: source content unavailable (archive missing and '${
          item0?.path ?? portRow.content
        }' not readable under scope root)`,
        message: 'review-source-resolve-failed',
      }
    }
    resolvedBody = item0.body
    // sourceFilePath 必须保持【端口 content 的 repo0 相对形态】——它会经
    // approve 原样发布给下游（agent cwd = repo0 根）；item0.path 是容器相对
    // （多 repo 带 repoA/ 前缀），发布它会让下游解析成 repoA/repoA/…（Codex
    // 实现门 P1）。归档 path 只用于定位字节，不做发布形态。
    resolvedSourcePath = isPathishKindString(upstreamKind ?? null)
      ? portRow.content.trim()
      : undefined
  }

  // Find / create the review node_run row.
  const reviewRuns = await args.taskExecutionParticipants.createNodeRunQueries(db).list({
    taskId: taskId,
    nodeId: node.id,
    iteration: iteration,
  })
  // RFC-074 (T-B4 / T-B9 / T-B10): provenance replaces the RFC-052 "any done
  // short-circuits" + RFC-056 cci-alignment logic. A review row records the
  // exact sourceRun it was produced against in consumed_upstream_runs_json. The
  // SCHEDULER's completed-set gating (isNodeRunFresh) keeps a fresh done review
  // out of dispatch entirely (so approve → no spurious re-review; §1.3 bug
  // structurally gone). The branches here cover the cases that DO reach
  // dispatch: a live awaiting row (resume / awaiting-refresh §7), a prior
  // decision that still covers the source, or a (re-)open.
  const { reuse, latestDone } = await pickFreshestReviewRun(reviewRuns)
  const consumedJson = prepareConsumedInputs({
    record: { [sourceNodeId]: sourceRun.id },
  }).consumedUpstreamRunsJson!
  // A review row "still covers" the current source iff it recorded consuming
  // this exact source run, OR carries no provenance at all (legacy / null =
  // fresh — migration hard-cut D4). Only a recorded DIFFERENT consumption is a
  // genuine stale signal (RFC-005 US-2: upstream re-ran after the decision).
  const coversSource = async (row: NodeRunFactSnapshot): Promise<boolean> => {
    // HEAD looked up a plain object: inherited names also participate in this comparison.
    const consumed = Object.fromEntries(
      (await args.taskExecutionParticipants.createRunSelectionReader(db).consumed(row.id)).map(
        (edge) => [edge.producerNodeId, edge.producerRunId],
      ),
    )
    const c = consumed[sourceNodeId]
    return c === undefined || c === sourceRun.id
  }

  if (latestDone !== undefined && (await coversSource(latestDone))) {
    // A prior decision against this exact source remains decisive.
    return { kind: 'ok', summary: '', message: '' }
  }

  const reuseDocVersions =
    reuse?.status === 'pending' || reuse?.status === 'awaiting_review'
      ? await db
          .select()
          .from(docVersions)
          .where(
            and(
              eq(docVersions.reviewNodeRunId, reuse.id),
              eq(docVersions.sourcePortName, sourcePortName),
            ),
          )
      : []
  const pendingReuseDocVersions = reuseDocVersions.filter(
    (document) => document.decision === 'pending',
  )
  const nextVersionIndex = (itemIndex: number | null): number =>
    Math.max(
      0,
      ...reuseDocVersions
        .filter((document) => document.itemIndex === itemIndex)
        .map((document) => document.versionIndex),
    ) + 1

  const refreshAwaitingReview =
    reuse?.status === 'awaiting_review' &&
    (!(await coversSource(reuse)) ||
      (args.reviewArtifacts !== undefined && pendingReuseDocVersions.length === 0))
  // RFC-333 T6: every new review-open and every source-refresh round is
  // prepared completely before one TaskParkTx makes the projection visible.
  // Only already-leaked legacy pending rows and same-source repair/resume stay
  // on the compatibility path below.
  if (
    refreshAwaitingReview ||
    (reuse?.status !== 'awaiting_review' && pendingReuseDocVersions.length === 0)
  ) {
    const reviewIteration = reuse?.reviewIteration ?? 0
    const drafts: ReviewGateOpenDocumentDraft[] = []
    if (isMultiDoc) {
      const prior = await loadPriorRound(db, args.taskExecutionParticipants, appHome, {
        taskRolePolicy: args.taskRolePolicy,
        taskLock: args.taskLock,
        historyRestrictions: args.historyRestrictions,
        content: args.content,
        reviewArtifacts: args.reviewArtifacts,
        taskId,
        reviewNodeId: node.id,
        iteration,
      })
      const priorLookup = buildPriorSelectionLookup(prior.members)
      const itemCount = itemsInline ? inlineBodies.length : itemPaths.length
      for (let i = 0; i < itemCount; i++) {
        let body: string
        let itemPath: string | undefined
        if (itemsInline) {
          body = inlineBodies[i]!
        } else {
          itemPath = itemPaths[i]!
          const artItem = artifactRead.items[i]
          body =
            artItem !== undefined && artItem.source !== 'missing'
              ? artItem.body
              : `> ⚠️ RFC-079: file not found in worktree: \`${itemPath}\``
        }
        const inherited = inheritSelection(
          { itemIndex: i, itemPath: itemPath ?? null, body },
          priorLookup,
        )
        drafts.push({
          body,
          sourceNodeId,
          sourcePortName,
          versionIndex: nextVersionIndex(i),
          reviewIteration,
          ...(itemPath === undefined ? {} : { sourceFilePath: itemPath, itemPath }),
          itemIndex: i,
          selection: inherited.selection,
          selectionStale: inherited.stale,
          roundGeneration: prior.nextGeneration,
        })
      }
    } else {
      drafts.push({
        body: resolvedBody,
        sourceNodeId,
        sourcePortName,
        versionIndex: nextVersionIndex(null),
        reviewIteration,
        ...(resolvedSourcePath === undefined ? {} : { sourceFilePath: resolvedSourcePath }),
      })
    }

    // RFC-202: zero documents is a successful empty audit. The node is minted
    // and approved inside one transaction, so no visible human gate exists at
    // any commit boundary and the task remains running.
    if (drafts.length === 0) {
      if ((node as Record<string, unknown>).decisionHandling === 'return-decision')
        return {
          kind: 'failed',
          summary: 'Independent review requires explicit material; no approval was recorded.',
          message: 'review-decision-material-empty',
        }
      const decidedAt = Date.now()
      const acceptedKind = itemsInline ? 'list<markdown>' : 'list<path<md>>'
      let reviewNodeRunId = reuse?.status === 'pending' || refreshAwaitingReview ? reuse.id : ''
      const meta = JSON.stringify({
        decision: 'approved',
        decidedAt,
        reviewIteration,
        sourceNodeId,
        sourcePortName,
        itemCount: 0,
        acceptedCount: 0,
        acceptedItemIndices: [],
        auto: 'empty-list',
      })
      await withTaskExecutionWrite(db, async (tx) => {
        await fenceTaskWrite(tx, { taskId, context: executionContext, now: decidedAt })
        await args.taskExecutionParticipants
          .createHumanGatePersistenceParticipantInTx(tx)
          .lockTask(taskId)
        if (refreshAwaitingReview) {
          const { docVersions, reviewComments } = tablesOf(tx)
          const current = await args.taskExecutionParticipants
            .createNodeRunQueries(tx)
            .read(reuse.id)
          const expectedPendingIds = pendingReuseDocVersions.map((document) => document.id).sort()
          const currentPendingIds = (
            await tx
              .select({ id: docVersions.id })
              .from(docVersions)
              .where(
                and(
                  eq(docVersions.reviewNodeRunId, reuse.id),
                  eq(docVersions.sourcePortName, sourcePortName),
                  eq(docVersions.decision, 'pending'),
                ),
              )
          )
            .map((document) => document.id)
            .sort()
          if (
            current?.status !== 'awaiting_review' ||
            current.consumedUpstreamRunsJson !== reuse.consumedUpstreamRunsJson ||
            currentPendingIds.length !== expectedPendingIds.length ||
            currentPendingIds.some((documentId, index) => documentId !== expectedPendingIds[index])
          ) {
            throw new ConflictError(
              'review-refresh-stale',
              `review ${reuse.id} changed before empty-source refresh`,
            )
          }
          if (currentPendingIds.length > 0) {
            const retired = await tx
              .select()
              .from(reviewComments)
              .where(inArray(reviewComments.docVersionId, currentPendingIds))
            await releaseContentRowsInTx(tx, 'review-comment', retired, decidedAt)
            await tx
              .delete(reviewComments)
              .where(inArray(reviewComments.docVersionId, currentPendingIds))
            await tx
              .update(docVersions)
              .set({
                decision: 'superseded',
                decisionReason: 'upstream-refreshed',
                decidedBy: SYSTEM_DECIDER,
                decidedAt,
              })
              .where(inArray(docVersions.id, currentPendingIds))
            // RFC-633 §2.3: the empty-source refresh retires the pending round without a
            // committed event; announced once this transaction commits.
            collaborationFactsChangedAfterCommit(tx, [taskId])
          }
          await args.taskExecutionParticipants
            .createConsumedInputsParticipantInTx()
            .record(tx, reuse.id, {
              legacyJson: consumedJson,
            })
        } else if (reuse?.status === 'pending') {
          await args.taskExecutionParticipants
            .createHumanGateNodeRunStateParticipantInTx(tx)
            .transitionNodeRunStatus({
              nodeRunId: reuse.id,
              event: { kind: 'park-review' },
              extra: {
                identity: {
                  startedAt: reuse.startedAt ?? decidedAt,
                },
                inputs: {
                  consumedUpstreamRunsJson: consumedJson,
                },
              },
            })
        } else {
          reviewNodeRunId = await args.taskExecutionParticipants
            .createHumanGateNodeRunMintParticipantInTx(tx)
            .mint({
              ...nodeRunMintIdentityForSlot(
                {
                  kind: 'node',
                  nodeId: node.id,
                  frame: { containerRunId: containerRunId, iteration: iteration },
                },
                { kind: 'current' },
              ),
              taskId,
              nodeId: node.id,
              status: 'awaiting_review',
              cause: 'review-park',
              containerRunId,
              iteration,
              overrides: {
                identity: {
                  reviewIteration,
                },
                inputs: {
                  consumedUpstreamRunsJson: consumedJson,
                },
              },
            })
        }
        const taskHumanGate =
          args.taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)
        await taskHumanGate.writeReviewOutput({
          nodeRunId: reviewNodeRunId,
          portName: REVIEW_APPROVED_PORT_MULTI,
          content: '',
          kind: acceptedKind,
          archiveJson: null,
        })
        await taskHumanGate.writeReviewOutput({
          nodeRunId: reviewNodeRunId,
          portName: REVIEW_APPROVAL_META_PORT,
          content: meta,
        })
        await args.taskExecutionParticipants
          .createHumanGateNodeRunStateParticipantInTx(tx)
          .transitionNodeRunStatus({
            nodeRunId: reviewNodeRunId,
            event: { kind: 'approve-review' },
            extra: {
              identity: {
                finishedAt: decidedAt,
              },
            },
          })
        if (refreshAwaitingReview && taskRow.status === 'awaiting_review') {
          await args.taskExecutionParticipants
            .createHumanGateTaskTransitionParticipantInTx(tx)
            .transition({
              taskId,
              expectedTaskRevision: taskRow.lifecycleEventRevision,
              transition: 'release-review',
              now: decidedAt,
            })
        }
        await taskHumanGate.appendTextEvent({
          nodeRunId: reviewNodeRunId,
          ts: decidedAt,
          payload: `[rfc202/review-auto-approved] ${JSON.stringify({
            rfc: 'RFC-202',
            reason: 'empty-list',
            itemCount: 0,
            sourceNodeId,
            sourcePortName,
          })}`,
        })
      })
      return {
        kind: 'ok',
        summary: `review node ${node.id} auto-approved (0 documents, empty list)`,
        message: 'review-auto-approved',
      }
    }

    const sourceSnapshotDigest = sha256Hex(
      JSON.stringify({
        sourceRunId: sourceRun.id,
        sourceNodeId,
        sourcePortName,
        upstreamKind: upstreamKind ?? null,
        documents: drafts.map((draft) => ({
          bodySha256: sha256Hex(draft.body),
          itemIndex: draft.itemIndex ?? null,
          itemPath: draft.itemPath ?? null,
          selection: draft.selection ?? null,
          selectionStale: draft.selectionStale ?? null,
          roundGeneration: draft.roundGeneration ?? null,
        })),
      }),
    )
    const collaboration = createCollaborationCommandContext({
      taskExecutionParticipants: args.taskExecutionParticipants,
      db,
      taskRolePolicy: args.taskRolePolicy,
      taskLock: args.taskLock,
      historyRestrictions: args.historyRestrictions,
      content: args.content,
      appHome,
      reviewArtifacts: args.reviewArtifacts,
    })
    const prepared = await prepareReviewGateOpen(collaboration, {
      taskId,
      reviewNodeId: node.id,
      containerRunId,
      iteration,
      reviewIteration,
      consumedUpstreamRunsJson: consumedJson,
      sourceSnapshotDigest,
      idempotencyKey: `review-open:v1:${taskId}:${node.id}:${String(iteration)}:${String(taskRow.lifecycleEventRevision)}:${sourceSnapshotDigest}`,
      expectedTaskRevision: taskRow.lifecycleEventRevision,
      ...(reuse?.status === 'pending' ? { reusePendingNodeRunId: reuse.id } : {}),
      ...(refreshAwaitingReview
        ? {
            reuseAwaitingNodeRun: {
              id: reuse.id,
              consumedUpstreamRunsJson: reuse.consumedUpstreamRunsJson!,
            },
            supersedePendingDocumentIds: pendingReuseDocVersions.map((document) => document.id),
          }
        : {}),
      documents: drafts,
    })
    if (prepared.kind === 'prepared') {
      await parkPreparedHumanGate({
        humanGateOpen: createHumanGateOpenParticipantScope,
        db,
        prepared: prepared.prepared,
        historyRestrictions: args.historyRestrictions,
        workspacePresence: args.taskExecutionParticipants.workspacePresence,
        terminalWorkspacePrune: args.taskExecutionParticipants.terminalWorkspacePrune,
        content: args.content,
        ...(executionContext === undefined ? {} : { executionContext }),
      })
    }
    try {
      await finalizeCommittedHumanGate(collaboration, {
        operationId: prepared.operationId,
      })
    } catch (error) {
      // The DB commit is already authoritative; recovery and the read fallback
      // roll the file forward without hiding the just-committed review.
      log.warn('review-open artifact finalization deferred to recovery', {
        taskId,
        operationId: prepared.operationId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    const docs = (
      await db.select().from(docVersions).where(inArray(docVersions.id, prepared.documentIds))
    )
      .map(rowToDocVersion)
      .sort((left, right) => (left.itemIndex ?? 0) - (right.itemIndex ?? 0))
    if (docs.length !== prepared.documentIds.length) {
      throw new Error('review-open-committed-document-projection-missing')
    }
    return {
      kind: 'awaiting_review',
      summary: isMultiDoc
        ? `review node ${node.id} awaiting decision (${docs.length} document${
            docs.length === 1 ? '' : 's'
          })`
        : `review node ${node.id} awaiting decision`,
      message: 'awaiting_review',
    }
  }

  let reviewNodeRunId: string
  let reviewIteration: number
  if (reuse !== undefined && reuse.status === 'awaiting_review') {
    // A live awaiting_review row is the open review for this node. Reuse it and
    // fall through to the doc_version find-or-create below, which re-broadcasts
    // the parked version (resume idempotence, B18) or mints one if it is
    // missing (e.g. the S1 repair "recreate doc_version" path). A stale-source
    // refresh has already returned through the atomic RFC-333 branch above.
    reviewNodeRunId = reuse.id
    reviewIteration = reuse.reviewIteration
  } else if (reuse !== undefined && reuse.status === 'pending') {
    // Defensive (legacy cascade-minted pending row): park it as awaiting_review.
    reviewNodeRunId = reuse.id
    reviewIteration = reuse.reviewIteration
    // RFC-359 W7：与合一前的 `transitionNodeRunStatus`（同步 `.get()` + 同步 owner 事务，
    // bun:sqlite 独有）逐条同判据——同一条围栏（显式上下文 > 环境上下文 > 无主）+ 同一个
    // 事务内 CAS，只是跑在两引擎共用的写事务上；顺带与紧随其后的 consumed 写并成一笔。
    await withTaskExecutionWrite(db, async (tx) => {
      await fenceTaskWrite(tx, { taskId, context: executionContext })
      await args.taskExecutionParticipants
        .createHumanGatePersistenceParticipantInTx(tx)
        .lockTask(taskId)
      await args.taskExecutionParticipants
        .createHumanGateNodeRunStateParticipantInTx(tx)
        .transitionNodeRunStatus({
          nodeRunId: reviewNodeRunId,
          event: { kind: 'park-review' },
          extra: {
            identity: {
              startedAt: reuse.startedAt ?? Date.now(),
            },
          },
        })
      await args.taskExecutionParticipants
        .createConsumedInputsParticipantInTx()
        .record(tx, reviewNodeRunId, {
          legacyJson: consumedJson,
        })
    })
  } else {
    // No prior review row, OR the freshest is a terminal decision against an
    // OLDER source (RFC-005 US-2 re-review: upstream re-ran after approve /
    // reject / iterate). Mint a fresh awaiting_review row carrying the prior
    // reviewIteration — same review round, re-evaluated on the new content.
    reviewIteration = reuse?.reviewIteration ?? 0
    reviewNodeRunId = await args.taskExecutionParticipants
      .createHumanGateNodeRunMintOperations(db)
      .mint({
        ...nodeRunMintIdentityForSlot(
          {
            kind: 'node',
            nodeId: node.id,
            frame: { containerRunId: containerRunId, iteration: iteration },
          },
          { kind: 'current' },
        ),
        taskId,
        nodeId: node.id,
        status: 'awaiting_review',
        cause: 'review-park',
        containerRunId,
        iteration,
        overrides: {
          identity: {
            reviewIteration,
          },
          inputs: {
            consumedUpstreamRunsJson: consumedJson,
          },
        },
        ...(executionContext === undefined ? {} : { executionContext }),
      })
  }

  // Find any pending doc_version on this run/port. If one exists already,
  // we're being re-entered (resume after daemon restart) — no-op the create
  // and re-broadcast the parked state.
  const pendingDocVersions = await db
    .select()
    .from(docVersions)
    .where(
      and(
        eq(docVersions.reviewNodeRunId, reviewNodeRunId),
        eq(docVersions.sourcePortName, sourcePortName),
        eq(docVersions.decision, 'pending'),
      ),
    )
  if (isMultiDoc) {
    // Multi-document round: one doc_version per list item, in item order.
    let docs: DocVersion[]
    if (pendingDocVersions.length > 0) {
      // Resume after restart / awaiting-refresh re-entry — re-use the already
      // archived item set rather than re-creating it.
      docs = pendingDocVersions
        .map(rowToDocVersion)
        .sort((a, b) => (a.itemIndex ?? 0) - (b.itemIndex ?? 0))
    } else {
      docs = []
      // RFC-129: carry each document's accept/not_accept choice forward from the
      // immediately-previous round (item_path-first, item_index fallback),
      // flagging any whose content changed since the human last judged it. This
      // is the single injection point — iterate / reject / refresh / US-2 all
      // re-mint here (design §5). Empty on the first round → all unselected.
      const prior = await loadPriorRound(db, args.taskExecutionParticipants, appHome, {
        taskRolePolicy: args.taskRolePolicy,
        taskLock: args.taskLock,
        historyRestrictions: args.historyRestrictions,
        content: args.content,
        reviewArtifacts: args.reviewArtifacts,
        taskId,
        reviewNodeId: node.id,
        iteration,
      })
      const priorLookup = buildPriorSelectionLookup(prior.members)
      // RFC-129: one generation stamp shared by every member minted in THIS round —
      // a strictly-monotonic counter (prev max + 1, immune to clock ties/rewinds;
      // Codex impl-gate P2) that loadPriorRound reads next time to isolate the
      // immediately-previous generation as a whole.
      const roundGeneration = prior.nextGeneration
      const itemCount = itemsInline ? inlineBodies.length : itemPaths.length
      for (let i = 0; i < itemCount; i++) {
        let body: string
        let itemPath: string | undefined
        if (itemsInline) {
          // RFC-081: list<markdown> — the body IS the inline content; no
          // worktree path, archived with item_path / source_file_path NULL.
          body = inlineBodies[i]!
          itemPath = undefined
        } else {
          itemPath = itemPaths[i]!
          // RFC-193: body from the emit-time archive (index-aligned with
          // splitListItems — the runner archived per line). A missing item
          // must not wedge the whole round — the reviewer can still reject
          // it; keep the RFC-079 placeholder wording (tests anchor on it).
          const artItem = artifactRead.items[i]
          body =
            artItem !== undefined && artItem.source !== 'missing'
              ? artItem.body
              : `> ⚠️ RFC-079: file not found in worktree: \`${itemPath}\``
        }
        // RFC-129: inherit this item's selection from the prior round
        // (path-first / index fallback), stale-flagged when its content changed.
        // New items (no prior match) stay unselected — byte-identical to the old
        // default; on the first round priorLookup is empty so every item is new.
        const inh = inheritSelection(
          { itemIndex: i, itemPath: itemPath ?? null, body },
          priorLookup,
        )
        const dv = await createDocVersion({
          db,
          appHome,
          taskId,
          reviewNodeId: node.id,
          reviewNodeRunId,
          sourceNodeId,
          sourcePortName,
          reviewIteration,
          body,
          ...(itemPath !== undefined ? { sourceFilePath: itemPath, itemPath } : {}),
          itemIndex: i,
          selection: inh.selection,
          selectionStale: inh.stale,
          roundGeneration,
        })
        docs.push(dv)
      }
    }
    // RFC-202 T1: an EMPTY upstream list means "zero findings" — that is the
    // success case of the Code→Audit→Fix workflow, not something a human can
    // review. The old behavior parked an empty round, which was unreachable
    // from every UI entry (no doc_versions → invisible in the inbox, detail
    // 404s, canvas nav null) and undecidable via the API (submitReviewDecision
    // 409s on zero pending rows) — the task wedged in awaiting_review forever.
    // Auto-approve instead: publish the same empty `accepted` +
    // `approval_meta` an empty-subset human approval would emit
    // (approveMultiDocReview semantics), close the run, and let the scheduler
    // continue downstream. Wedged legacy rounds heal here too: S1 repair /
    // resume re-enters this dispatch with pendingDocVersions=[] and falls
    // into this branch.
    if (docs.length === 0) {
      if ((node as Record<string, unknown>).decisionHandling === 'return-decision')
        return {
          kind: 'failed',
          summary: 'Independent review requires explicit material; no approval was recorded.',
          message: 'review-decision-material-empty',
        }
      const decidedAt = Date.now()
      const acceptedKind = itemsInline ? 'list<markdown>' : 'list<path<md>>'
      // RFC-099 prompt isolation: approval_meta is a downstream-consumable
      // port — no decider identity; `auto` marks the framework decision.
      const meta = JSON.stringify({
        decision: 'approved',
        decidedAt,
        reviewIteration,
        sourceNodeId,
        sourcePortName,
        itemCount: 0,
        acceptedCount: 0,
        acceptedItemIndices: [],
        auto: 'empty-list',
      })
      await withTaskExecutionWrite(db, async (tx) => {
        await fenceTaskWrite(tx, { taskId, context: executionContext })
        const taskHumanGate =
          args.taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)
        await taskHumanGate.lockTask(taskId)
        await taskHumanGate.writeReviewOutput({
          nodeRunId: reviewNodeRunId,
          portName: REVIEW_APPROVED_PORT_MULTI,
          content: '',
          kind: acceptedKind,
          archiveJson: null,
        })
        await taskHumanGate.writeReviewOutput({
          nodeRunId: reviewNodeRunId,
          portName: REVIEW_APPROVAL_META_PORT,
          content: meta,
        })
        await args.taskExecutionParticipants
          .createHumanGateNodeRunStateParticipantInTx(tx)
          .transitionNodeRunStatus({
            nodeRunId: reviewNodeRunId,
            event: { kind: 'approve-review' },
            extra: {
              identity: {
                finishedAt: decidedAt,
              },
            },
          })
        // Persistent, user-visible audit record (node drawer "events" tab) —
        // the dispatch summary string is discarded by runScope and node_runs
        // has no summary column, so this event is the durable trace.
        await taskHumanGate.appendTextEvent({
          nodeRunId: reviewNodeRunId,
          ts: decidedAt,
          payload: `[rfc202/review-auto-approved] ${JSON.stringify({
            rfc: 'RFC-202',
            reason: 'empty-list',
            itemCount: 0,
            sourceNodeId,
            sourcePortName,
          })}`,
        })
      })
      return {
        kind: 'ok',
        summary: `review node ${node.id} auto-approved (0 documents, empty list)`,
        message: 'review-auto-approved',
      }
    }
    return {
      kind: 'awaiting_review',
      summary: `review node ${node.id} awaiting decision (${docs.length} document${
        docs.length === 1 ? '' : 's'
      })`,
      message: 'awaiting_review',
    }
  }

  // Single-document (unchanged).
  if (pendingDocVersions.length === 0) {
    await createDocVersion({
      db,
      appHome,
      taskId,
      reviewNodeId: node.id,
      reviewNodeRunId,
      sourceNodeId,
      sourcePortName,
      reviewIteration,
      body: resolvedBody,
      ...(resolvedSourcePath !== undefined ? { sourceFilePath: resolvedSourcePath } : {}),
    })
  }

  return {
    kind: 'awaiting_review',
    summary: `review node ${node.id} awaiting decision`,
    message: 'awaiting_review',
  }
}

// ---------------------------------------------------------------------------
// doc_version create + body I/O.
// ---------------------------------------------------------------------------

export interface CreateDocVersionArgs {
  db: PersistenceDb
  appHome: string
  taskId: string
  reviewNodeId: string
  reviewNodeRunId: string
  sourceNodeId: string
  sourcePortName: string
  reviewIteration: number
  body: string
  /** Optional snapshot of the prompt that produced this version. */
  promptSnapshot?: string
  /**
   * Worktree-relative path the body was read from, when the upstream port
   * resolved as a markdown_file (or the forgiveness branch silently read a
   * `.md` file). Surfaced in the iterate re-run prompt so the agent knows
   * which file the comments target. Undefined when the source was inline.
   */
  sourceFilePath?: string
  /**
   * RFC-079 multi-document mode: 0-based item index within the round. When
   * set, the version sequence is keyed per-item and the row carries
   * item_index / item_path / selection. Undefined ⇒ single-document row
   * (all three columns NULL — legacy behavior unchanged).
   */
  itemIndex?: number
  /** RFC-079: worktree-relative path of this list member. */
  itemPath?: string
  /** RFC-079: initial per-document selection (defaults to 'unselected'). */
  selection?: 'unselected' | 'accepted' | 'not_accepted'
  /**
   * RFC-129: initial cross-round inheritance staleness for a multi-document
   * member (defaults to false). Ignored on single-document rows (itemIndex
   * undefined → column NULL). See loadPriorRoundMembers / inheritSelection.
   */
  selectionStale?: boolean
  /**
   * RFC-129: per-mint monotonic generation counter (see schema.ts / loadPriorRound).
   * The dispatchReviewNode mint loop passes the same value (prev max + 1) to every
   * item's create; undefined on single-document rows → column NULL.
   */
  roundGeneration?: number
}

async function createDocVersion(args: CreateDocVersionArgs): Promise<DocVersion> {
  const { docVersions } = tablesOf(args.db)
  // RFC-079 (risk #1): version sequence is per (reviewNodeRun, sourcePort) for
  // single-doc, but per (reviewNodeRun, sourcePort, item_index) in multi-doc —
  // otherwise N items sharing a sourcePort would pollute each other's
  // versionIndex. Single-doc rows match on item_index IS NULL, preserving the
  // exact legacy sequence.
  const existing = await args.db
    .select({ versionIndex: docVersions.versionIndex })
    .from(docVersions)
    .where(
      and(
        eq(docVersions.reviewNodeRunId, args.reviewNodeRunId),
        eq(docVersions.sourcePortName, args.sourcePortName),
        args.itemIndex !== undefined
          ? eq(docVersions.itemIndex, args.itemIndex)
          : isNull(docVersions.itemIndex),
      ),
    )
    .orderBy(desc(docVersions.versionIndex))
    .limit(1)
  const nextVersion = (existing[0]?.versionIndex ?? 0) + 1

  const bodyPath = docVersionRelativePath(
    args.taskId,
    args.reviewNodeId,
    args.sourcePortName,
    nextVersion,
    args.itemIndex,
  )
  writeLegacyReviewBody(args.appHome, bodyPath, args.body)

  const id = ulid()
  const now = Date.now()
  const sourceFilePath = args.sourceFilePath ?? null
  // RFC-079: multi-document fields. Single-document rows (itemIndex undefined)
  // store NULL for all three — the system-wide single-doc discriminator.
  const itemIndex = args.itemIndex ?? null
  const itemPath = args.itemPath ?? null
  const selection: 'unselected' | 'accepted' | 'not_accepted' | null =
    args.itemIndex !== undefined ? (args.selection ?? 'unselected') : null
  // RFC-129: single-document rows keep NULL (single-doc discriminator); a
  // multi-document member carries its inherited staleness (default false).
  const selectionStale: boolean | null =
    args.itemIndex !== undefined ? (args.selectionStale ?? false) : null
  await insertOne(args.db, docVersions, {
    id,
    taskId: args.taskId,
    reviewNodeId: args.reviewNodeId,
    reviewNodeRunId: args.reviewNodeRunId,
    sourceNodeId: args.sourceNodeId,
    sourcePortName: args.sourcePortName,
    versionIndex: nextVersion,
    reviewIteration: args.reviewIteration,
    ...contentRowColumns(
      legacyContentRef('review-body-path', 'local-file', bodyPath, {
        sha256: sha256Hex(Buffer.from(args.body)),
        size: Buffer.byteLength(args.body),
        mediaType: 'text/markdown',
      }),
    ),
    commentsJson: '[]',
    decision: 'pending',
    decisionReason: null,
    promptSnapshot: args.promptSnapshot ?? null,
    sourceFilePath,
    itemIndex,
    selection,
    itemPath,
    selectionStale,
    // RFC-129: internal generation stamp (not surfaced on the DocVersion DTO).
    roundGeneration: args.roundGeneration ?? null,
    decidedAt: null,
    decidedBy: null,
    createdAt: now,
  })
  // RFC-633 §2.3: gate-round document version writes announce their task after commit.
  collaborationFactsChangedAfterCommit(args.db, [args.taskId])

  return {
    id,
    taskId: args.taskId,
    reviewNodeId: args.reviewNodeId,
    reviewNodeRunId: args.reviewNodeRunId,
    sourceNodeId: args.sourceNodeId,
    sourcePortName: args.sourcePortName,
    versionIndex: nextVersion,
    reviewIteration: args.reviewIteration,
    bodyPath,
    commentsJson: '[]',
    decision: 'pending',
    decisionReason: null,
    promptSnapshot: args.promptSnapshot ?? null,
    sourceFilePath,
    itemIndex,
    selection,
    itemPath,
    selectionStale,
    decidedAt: null,
    decidedBy: null,
    createdAt: now,
  }
}

/**
 * RFC-129: load the IMMEDIATELY-PREVIOUS multi-document review round's members
 * for a review node (design §3) AND the next generation stamp to mint with.
 * Spans node_runs (covers US-2's fresh run) but is scoped to one workflow
 * `iteration` so loop passes stay independent.
 *
 * The prior generation is the rows with the MAX `round_generation` — a per-mint
 * strictly-monotonic counter (this function returns `nextGeneration = maxGen + 1`,
 * which the mint stamps on every member so the key can never tie or rewind, cf.
 * Date.now(); Codex impl-gate P2). At the mint injection point the current round's
 * rows do not exist yet, so the highest round_generation present is always the
 * immediately-previous round. Taking a whole generation — rather than
 * newest-row-per-item_index — is what keeps a refresh/US-2 that dropped then
 * later re-added a document from resurrecting an older generation's selection
 * (AC-11): two generations can share a review_iteration, but never a
 * round_generation. Rows with a NULL round_generation (pre-RFC-129 upgrade-window
 * data) are skipped — they do not inherit, and `nextGeneration` restarts at 1.
 */
async function loadPriorRound(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  appHome: string,
  args: {
    taskRolePolicy: CollaborationTaskRolePolicy
    taskLock: HumanGateTaskLockPort
    historyRestrictions: HistoryRestrictionPort
    content?: ContentStore
    taskId: string
    reviewNodeId: string
    iteration: number
    reviewArtifacts?: ReviewArtifactSelection
  },
): Promise<{ members: PriorRoundMember[]; nextGeneration: number }> {
  const { docVersions } = tablesOf(db)
  // Review node_runs at this workflow iteration (spans reruns + US-2 fresh run).
  const runIds = (
    await taskExecutionParticipants.createNodeRunQueries(db).listFields(
      {
        taskId: args.taskId,
        nodeId: args.reviewNodeId,
        iteration: args.iteration,
      },
      ['id'],
    )
  ).map((r) => r.id)
  if (runIds.length === 0) return { members: [], nextGeneration: 1 }
  const rows = (
    await db
      .select()
      .from(docVersions)
      .where(
        and(
          eq(docVersions.reviewNodeId, args.reviewNodeId),
          inArray(docVersions.reviewNodeRunId, runIds),
        ),
      )
  ).filter((r) => r.itemIndex !== null && r.roundGeneration !== null)
  if (rows.length === 0) return { members: [], nextGeneration: 1 }
  // The immediately-previous generation = rows carrying the max round_generation;
  // the next mint takes maxGen + 1 so the stamp is a strictly-monotonic counter
  // (no Date.now() ties/rewinds — Codex impl-gate P2). Scoped to this iteration.
  const maxGen = Math.max(...rows.map((r) => r.roundGeneration as number))
  // A mint creates each item_index exactly once, so within one generation
  // item_index is unique; dedup by newest id defensively (belt-and-suspenders).
  const byIndex = new Map<number, (typeof rows)[number]>()
  for (const r of rows) {
    if (r.roundGeneration !== maxGen) continue
    const idx = r.itemIndex as number
    const cur = byIndex.get(idx)
    if (cur === undefined || r.id > cur.id) byIndex.set(idx, r)
  }
  const members: PriorRoundMember[] = []
  const collaboration = createCollaborationCommandContext({
    taskExecutionParticipants: taskExecutionParticipants,
    db,
    taskRolePolicy: args.taskRolePolicy,
    taskLock: args.taskLock,
    historyRestrictions: args.historyRestrictions,
    content: args.content,
    appHome,
    reviewArtifacts: args.reviewArtifacts,
  })
  for (const r of byIndex.values()) {
    let body = ''
    try {
      body = await readCommittedReviewArtifactBody(collaboration, rowToDocVersion(r).bodyPath)
    } catch {
      // Missing prior body → treat as "" so any real new content compares as
      // changed (conservative: prefer an extra stale flag over a silent carry).
      body = ''
    }
    members.push({
      itemIndex: r.itemIndex as number,
      itemPath: r.itemPath,
      selection: (r.selection ?? 'unselected') as PriorRoundMember['selection'],
      selectionStale: r.selectionStale ?? false,
      body,
    })
  }
  return { members, nextGeneration: maxGen + 1 }
}

// ---------------------------------------------------------------------------
// Misc helpers.
// ---------------------------------------------------------------------------

// Exported for the regression test that locks the path<md> recognition fix.
export async function loadUpstreamPortKind(
  upstreamAgents: ReviewUpstreamAgentPort,
  definition: WorkflowDefinition,
  nodeId: string,
  portName: string,
): Promise<AgentOutputKind | undefined> {
  const node = definition.nodes.find((n) => n.id === nodeId)
  if (node === undefined) return undefined
  if (node.kind !== 'agent-single') return undefined
  // RFC-223 (PR-3a): resolve by the frozen CANONICAL id first (rename/ABA-safe).
  const agentId = (node as { agentId?: unknown }).agentId
  if (typeof agentId !== 'string' || agentId.length === 0) return undefined
  const row = await upstreamAgents.outputProfile(agentId)
  if (row === null) return undefined
  try {
    const parsed = JSON.parse(row.frontmatterExtra) as Record<string, unknown>
    const kinds = parsed.outputKinds
    if (kinds !== undefined && kinds !== null && typeof kinds === 'object') {
      const v = (kinds as Record<string, unknown>)[portName]
      if (typeof v !== 'string') return undefined
      // 'string' = opaque passthrough (legacy; not markdown but harmless —
      // resolvePortContentDetailed passes it through unchanged).
      if (v === 'string') return v
      // Single-document markdownish input: base 'markdown' or path<md> /
      // path<markdown> (the legacy 'markdown_file' folds to path<md> at parse).
      // Use the canonical kindParser predicate so this never drifts from the
      // validator / resolvePortContentDetailed. CRITICAL: a bare path<md> MUST
      // resolve here and be returned — otherwise dispatchReviewNode passes
      // `kind: undefined` to resolvePortContentDetailed, which raw-passes the
      // worktree path string through as the document body instead of reading
      // the .md file from disk (the reported bug: review sees the path, not the
      // file content).
      if (isReviewableBodyKindString(v)) return v
      // RFC-079: a list<markdownish> kind (list<path<md>> / list<markdown>)
      // drives multi-document review — return it so dispatchReviewNode enters
      // multi-doc mode.
      if (isMultiDocReviewInput(v)) return v
    }
  } catch {
    /* fall through */
  }
  return undefined
}
