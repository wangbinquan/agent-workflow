// RFC-120 / RFC-349 — the task question board (任务中心). RFC-688 (RFC-294 S15 batch 7a): moved from HEAD a7c921f7f's
// `infrastructure/taskQuestions.ts`; the statements are the board's ports (`../ports/taskQuestionBoard.ts`, implemented
// in `infrastructure/questions/taskQuestionBoardStore.ts`), the board's four transactions (the list's per-round
// reconcile, reassign's three) are callbacks inlined here, and every error is thrown where HEAD threw it.
//
// Collection (reconcile) + handler-run resolution + list are all LAZY / read-time:
// derived from the existing clarify_rounds + node_runs + node_run_outputs.
//
//   * reconcileTaskQuestionsForRound — one clarify_round → its handler entries
//     (问题 × 承接角色), upserted idempotently (preserves the manual overlay:
//     override / confirmation / staged / audit).
//   * listTaskQuestions — lazy-reconcile every round of a task, then derive each
//     entry's phase (pure deriveQuestionPhase) into a DTO for the board /
//     clarify-page / node badge.
//
// See design/RFC-120-task-question-list §2.3 / §4 / §11.
import {
  canReassign,
  clarifySkipStatus,
  deriveQuestionPhase,
  isTerminalTaskStatus,
  type HandlerRunView,
  type RunLineageView,
  type TaskQuestionPhase,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import {
  createRerunReach,
  isTurnEngineTaskSubject,
  resolveHandlerRun,
  taskSubjectFromDefinition,
  workgroupHasNoLeader,
  type NodeRunFactSnapshot,
  type TaskDispatchContext,
} from '@/modules/task-execution/public/queries'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { ulid } from 'ulid'
import { isClarifyQuestionSealed } from '../../domain/clarifyAnswers'
import { effectiveTarget, parseDefinition } from '../../domain/questionDispatchPlan'
import { goesByItself } from '../../domain/queuedQuestions'
import { assertTaskAcceptsQuestions } from '../../domain/taskQuestionAdmission'
import { TASK_QUESTION_CONFLICT } from '../../domain/taskQuestionConflicts'
import { createManualQuestionOpen } from '../commandEntries'
import { dispatchEffectsOf } from './dispatchEffects'
import { assertQuestionWillBeHeard } from './rerunReach'
import type { ReassignTaskQuestionAction } from '../ports/collaborationRouteOperations'
import type {
  CreateManualTaskQuestionInput,
  TaskQuestionActor,
  TaskQuestionAnswerProjection,
  TaskQuestionBoardDependencies,
  TaskQuestionBoardReads,
  TaskQuestionBoardRound,
  TaskQuestionDTO,
  TaskQuestionEntry,
} from '../ports/taskQuestionBoard'

export type {
  CreateManualTaskQuestionInput,
  ReassignTaskQuestionAction,
  TaskQuestionActor,
  TaskQuestionDTO,
}

type NodeRunRow = NodeRunFactSnapshot

/** One clarify_round → upsert its desired handler entries (idempotent; preserves
 *  override / confirmation / staged / sealed / audit on existing rows), in its own atomic
 *  transaction (the write protocol `reconcileRoundEntriesTx`, the board session's member). */
export async function reconcileTaskQuestionsForRound(
  dependencies: Pick<TaskQuestionBoardDependencies, 'store'>,
  round: TaskQuestionBoardRound,
): Promise<void> {
  // RFC-126: terminal/aborted rounds produce NO board entries — skip before opening a tx.
  if (round.status === 'canceled' || round.status === 'abandoned') return
  await dependencies.store.transaction((session) => session.reconcileRoundEntries(round))
}

/** Entry-level handler resolution from the entry's OWN dispatch state (dispatched_at +
 *  trigger_run_id + run lineage) — independent of any clarify round. Shared by deferred
 *  designer entries AND manual entries (RFC-120 §15): both ride the §18 per-node queue,
 *  bind at the node's RERUN, and never consult a clarify_round here.
 *
 *    dispatched_at NULL              → pending/staged (not dispatched).
 *    trigger_run_id NULL            → processing (dispatched, queued/rerunning, unbound).
 *    trigger_run_id set, anchor GC'd → processing (in-flight; don't reset).
 *    trigger_run_id set, anchor live → resolveHandlerRun lineage (Codex H1: anchor +
 *      process-retries up to the next clarify-cause rerun) → processing/awaiting_confirm. */
async function resolveDispatchedEntryHandler(
  entry: TaskQuestionEntry,
  runs: readonly NodeRunRow[],
  outputRunIds: Set<string>,
): Promise<{ handlerRun: HandlerRunView | null; dispatchedInFlight: boolean }> {
  if (entry.dispatchedAt === null) {
    // Not yet dispatched → pending/staged (the gate parks the task here).
    return { handlerRun: null, dispatchedInFlight: false }
  }
  if (entry.triggerRunId === null) {
    // Dispatched (committed for execution) but not yet bound to a handler run —
    // the frontier rerun is queued / a cascade rerun hasn't reached it yet. The
    // binding happens at the node's RERUN (buildExternalFeedbackContext), not at
    // batch-dispatch, so the entry reads processing until then.
    return { handlerRun: null, dispatchedInFlight: true }
  }
  const anchorRow = runs.find((r) => r.id === entry.triggerRunId)
  // Stamped but the run row is gone (GC) → treat as in-flight rather than reset.
  if (!anchorRow) return { handlerRun: null, dispatchedInFlight: true }
  // RFC-120 T9 (Codex H1): resolve through the dispatched run's LINEAGE — the
  // anchor + any technical process-retries the scheduler minted (same node +
  // iteration, cause 'process-retry') up to the next clarify-cause rerun — via the
  // shared oracle. A later successful retry then reads awaiting_confirm instead of
  // sticking on a failed anchor. Anchor on the run's OWN node/iteration
  // (node_runs.iteration IS the loop index; loopIter is projected 0 to neutralize
  // the unused dimension, since the lineage is already framed by node+iteration).
  const handlerRun = await resolveHandlerRun({
    effectiveTargetNodeId: anchorRow.nodeId,
    iteration: anchorRow.iteration,
    loopIter: 0,
    triggerRunId: entry.triggerRunId,
    runs: runs.map(
      (r): RunLineageView => ({
        id: r.id,
        seq: r.seq,
        nodeId: r.nodeId,
        iteration: r.iteration,
        loopIter: 0,
        rerunCause: r.rerunCause,
        status: r.status,
        startedAt: r.startedAt,
        hasOutput: outputRunIds.has(r.id),
        parentNodeRunId: r.parentNodeRunId,
        shardKey: r.shardKey ?? null, // RFC-172b T1
      }),
    ),
    // RFC-172b (T4): render a workgroup member's dispatched-entry phase from ITS shard's lineage —
    // a sibling member's run must not decide this member's phase. null (non-member) → undefined
    // (shard-blind, golden-lock).
    shardKey: anchorRow.shardKey === null ? undefined : anchorRow.shardKey,
  })
  return { handlerRun, dispatchedInFlight: handlerRun === null }
}

// RFC-132 PR-E:resolveEntryHandler/resolveTriggerForEntry(RFC-070 consumption-stamp 相位)
// 已删——统一模型下每个 entry 的相位一律从它自己的 dispatch 状态派生
// (resolveDispatchedEntryHandler:dispatched_at + trigger_run_id + run lineage)。新数据恒
// sealed+dispatched(autoDispatchClarifyRound);遗留 immediate 数据由 boot 迁移垫片
// (reconcileLegacyImmediateRounds)补 sealed+dispatched+trigger;垫片 skip 的数据损轮
// (answered 无 continuation run)显示 pending——用户可经 board dispatch 补救(旧逻辑永久
// processing 反而不可恢复)。

/** Lazy-reconcile every round of a task and project each entry into a DTO with
 *  its derived phase. Optional filters: by source node (node badge / clarify page)
 *  and/or by phase (board column). */
export async function listTaskQuestions(
  dependencies: Pick<TaskQuestionBoardDependencies, 'reads' | 'store'>,
  taskId: string,
  opts: { sourceNodeId?: string; phase?: TaskQuestionPhase } = {},
): Promise<TaskQuestionDTO[]> {
  const reads = dependencies.reads
  // Reconcile before the terminal read-model filter so a task whose first board
  // read happens after completion still retains its historical audit ledger.
  const rounds = await reads.rounds(taskId)
  for (const round of rounds) await reconcileTaskQuestionsForRound(dependencies, round)

  // RFC-202's clarify/review inboxes hide every terminal task before projecting
  // actionable human work. Keep the task-question board on the same read-side
  // contract: done/canceled cards are dead, while failed/interrupted cards are
  // temporarily hidden and reappear if the task resumes. The ledger itself is
  // intentionally retained for audit/recovery.
  const [task] = await reads.taskStatuses(taskId)
  if (task !== undefined && isTerminalTaskStatus(task.status)) return []

  const entries = await reads.entries(taskId)
  if (entries.length === 0) return []

  const runs = await reads.taskRuns(taskId)
  const outputRunIds = await reads.runIdsWithOutput(runs.map((r) => r.id))
  const roundByOrigin = new Map(rounds.map((r) => [r.intermediaryNodeRunId, r]))
  const answersByRound = new Map(
    await Promise.all(rounds.map(async (r) => [r.id, await reads.answerProjection(r)] as const)),
  )
  const effectsOf = await dispatchEffectsOf(entries, runs, {
    definition: () => frozenWorkflow(reads, taskId),
    holdingQuestions: () => reads.holdingQuestions(taskId),
  })

  const isInTheQueue = await queueOf(reads, taskId, entries, runs)

  const out: TaskQuestionDTO[] = []
  for (const e of entries) {
    // RFC-120 §15 — manual question: human-authored, no clarify round. Phase derives
    // from the entry's OWN dispatch state (treat content as always answered; no human-
    // answer step), and it has no source node / clarify page. NEVER falls into a source-
    // node filter (it isn't a graph node). Branch BEFORE the round lookup (H4 read-side
    // fix: a manual row's synthetic origin matches no round → the old `if (!round) continue`
    // would drop it, making manual questions invisible).
    if (e.sourceKind === 'manual') {
      if (opts.sourceNodeId) continue
      const { handlerRun, dispatchedInFlight } = await resolveDispatchedEntryHandler(
        e,
        runs,
        outputRunIds,
      )
      const phase = deriveQuestionPhase({
        roundStatus: 'answered',
        confirmation: e.confirmation,
        isStaged: e.stagedAt !== null,
        dispatchedInFlight,
        handlerRun,
      })
      if (opts.phase && phase !== opts.phase) continue
      out.push({
        id: e.id,
        taskId: e.taskId,
        originNodeRunId: null,
        questionId: e.questionId,
        questionTitle: e.questionTitle,
        sourceKind: 'manual',
        roleKind: e.roleKind,
        sourceNodeId: null,
        defaultTargetNodeId: e.defaultTargetNodeId,
        overrideTargetNodeId: e.overrideTargetNodeId,
        effectiveTargetNodeId: e.overrideTargetNodeId ?? e.defaultTargetNodeId,
        phase,
        confirmation: e.confirmation,
        confirmedBy: e.confirmedBy,
        staged: e.stagedAt !== null,
        autoDispatchDeferred: isInTheQueue(e),
        // Manual questions are always sealed — the human-authored instruction IS the
        // answer/content; there is no separate human-answer step to seal.
        sealed: true,
        reopenCount: 0,
        answerSummary: e.manualBody ?? null,
        ...effectsOf(e),
        createdAt: e.createdAt,
        updatedAt: e.updatedAt,
      })
      continue
    }
    const round = roundByOrigin.get(e.originNodeRunId)
    if (!round) continue // round vanished (task edited); skip defensively
    const effectiveTargetNodeId = e.overrideTargetNodeId ?? e.defaultTargetNodeId
    const { handlerRun, dispatchedInFlight } = await resolveDispatchedEntryHandler(
      e,
      runs,
      outputRunIds,
    )
    const phase = deriveQuestionPhase({
      roundStatus: round.status,
      confirmation: e.confirmation,
      isStaged: e.stagedAt !== null,
      dispatchedInFlight,
      handlerRun,
    })
    if (opts.sourceNodeId && round.askingNodeId !== opts.sourceNodeId) continue
    if (opts.phase && phase !== opts.phase) continue
    // RFC-128 §10 — a question is sealed when its own per-question marker is set OR the
    // whole round is answered (golden-lock for pre-RFC-128 answered rounds, which carry
    // no sealed_at). answerSummary is then computed independent of round.status (F3).
    const sealed = isClarifyQuestionSealed(round.status, e.sealedAt)
    out.push({
      id: e.id,
      taskId: e.taskId,
      originNodeRunId: e.originNodeRunId,
      questionId: e.questionId,
      questionTitle: e.questionTitle,
      sourceKind: e.sourceKind,
      roleKind: e.roleKind,
      sourceNodeId: round.askingNodeId,
      defaultTargetNodeId: e.defaultTargetNodeId,
      overrideTargetNodeId: e.overrideTargetNodeId,
      effectiveTargetNodeId,
      phase,
      confirmation: e.confirmation,
      confirmedBy: e.confirmedBy,
      staged: e.stagedAt !== null,
      autoDispatchDeferred: isInTheQueue(e),
      sealed,
      reopenCount: 0,
      ...summarizeAnswer(answersByRound.get(round.id)!, e.questionId, sealed),
      ...effectsOf(e),
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    })
  }
  return out
}

/** Short human-readable summary of the answer to one question (labels + custom).
 *  RFC-128 F3: gated on the per-question `sealed` flag, NOT on round.status — a sealed
 *  question in a still-awaiting_human (partial) round must still show its answer, and an
 *  unsealed question must not (even after the round flips, an unsealed sibling has no
 *  answer). For a pre-RFC-128 answered round every question is sealed, so this is
 *  byte-for-byte the old `round.status !== 'answered' → null` behavior (golden-lock).
 *
 *  RFC-490 design §2.5: a sealed skip has neither labels nor custom text, so the board
 *  showed nothing for it. It now carries `answerSkip`, with the user's note as the summary. */
function summarizeAnswer(
  answers: TaskQuestionAnswerProjection,
  questionId: string,
  sealed: boolean,
): Pick<TaskQuestionDTO, 'answerSummary' | 'answerSkip'> {
  if (!sealed) return { answerSummary: null }
  const ans = answers.firstAnswer(questionId)
  if (!ans) return { answerSummary: null }
  const brief = (s: string): string | null => (s.length > 200 ? `${s.slice(0, 200)}…` : s || null)
  const answerSkip = clarifySkipStatus(ans)
  if (answerSkip !== undefined)
    return { answerSummary: brief(ans.decision?.rationale?.trim() ?? ''), answerSkip }
  const parts: string[] = []
  if (ans.selectedOptionLabels.length > 0) parts.push(ans.selectedOptionLabels.join(', '))
  if (ans.customText.trim()) parts.push(ans.customText.trim())
  return { answerSummary: brief(parts.join(' · ')) }
}

// ---------------------------------------------------------------------------
// RFC-120 PR-B writes — confirm / reassign / stage. All write only the manual
// overlay on task_questions (collision-free; the answer→dispatch backend is
// untouched). The actor's identity is UI/audit-only — NEVER enters a prompt
// (RFC-099 prompt-isolation; these columns are not read by any prompt builder).
// ---------------------------------------------------------------------------

async function loadEntry(
  reads: TaskQuestionBoardReads,
  entryId: string,
): Promise<TaskQuestionEntry> {
  const [e] = await reads.entry(entryId)
  if (!e)
    throw new NotFoundError(TASK_QUESTION_CONFLICT.notFound, `task question ${entryId} not found`)
  return e
}

/** Derive one entry's current phase (loads its round + the task's runs). */
async function deriveEntryPhase(
  reads: TaskQuestionBoardReads,
  entry: TaskQuestionEntry,
): Promise<TaskQuestionPhase> {
  // RFC-120 §15 — manual question: no clarify round. Phase from the entry's OWN dispatch
  // state (content always answered; no human-answer step) — the SAME resolution the
  // read-side uses for manual rows.
  if (entry.sourceKind === 'manual') {
    const runs = await reads.taskRuns(entry.taskId)
    const outputRunIds = await reads.runIdsWithOutput(runs.map((r) => r.id))
    const { handlerRun, dispatchedInFlight } = await resolveDispatchedEntryHandler(
      entry,
      runs,
      outputRunIds,
    )
    return deriveQuestionPhase({
      roundStatus: 'answered',
      confirmation: entry.confirmation,
      isStaged: entry.stagedAt !== null,
      dispatchedInFlight,
      handlerRun,
    })
  }
  const [round] = await reads.roundByOrigin(entry.originNodeRunId)
  if (!round) return entry.stagedAt !== null ? 'staged' : 'pending'
  const runs = await reads.taskRuns(entry.taskId)
  const outputRunIds = await reads.runIdsWithOutput(runs.map((r) => r.id))
  // RFC-132: phase 一律从 entry 自身 dispatch 状态派生(dispatched_at + trigger_run_id)。
  const { handlerRun, dispatchedInFlight } = await resolveDispatchedEntryHandler(
    entry,
    runs,
    outputRunIds,
  )
  return deriveQuestionPhase({
    roundStatus: round.status,
    confirmation: entry.confirmation,
    isStaged: entry.stagedAt !== null,
    dispatchedInFlight,
    handlerRun,
  })
}

/** Does `nodeId` have ≥1 prior node_run in this task? RFC-120 §15 (Codex re-gate): the SAME
 *  predicate dispatchTaskQuestions' assertSafeFrontierTarget uses — a node with no prior run
 *  cannot be "rerun" (a frontier mint inherits the freshest run; §18 F3). A manual question
 *  always reruns its handler, so its target MUST have run (else it would park-but-never-
 *  dispatch). Shared so create / reassign / dispatch agree on "runnable". */
export async function taskNodeHasRun(
  reads: Pick<TaskQuestionBoardReads, 'nodeRunIds'>,
  taskId: string,
  nodeId: string,
): Promise<boolean> {
  return (await reads.nodeRunIds(taskId, nodeId)).length > 0
}

/** The task's frozen workflow; null when the task is gone or its snapshot cannot be read. */
async function frozenWorkflow(
  reads: TaskQuestionBoardReads,
  taskId: string,
): Promise<WorkflowDefinition | null> {
  const [t] = await reads.definitionContexts(taskId)
  return t === undefined ? null : parseDefinition(t.snapshot)
}

/**
 * Which entries the system sends by itself, with nothing left for a person to do. In a group whose members take turns it sends
 * none: what was held back there has to be sent once more. One for a node whose change a person has to merge waits for that
 * person: it goes once they have done so. They may as well send it again, and the node then does its work anew.
 */
async function queueOf(
  reads: TaskQuestionBoardReads,
  taskId: string,
  entries: readonly TaskQuestionEntry[],
  runs: readonly NodeRunRow[],
): Promise<(entry: TaskQuestionEntry) => boolean> {
  if (!entries.some(goesByItself)) return () => false
  const [task] = await reads.dispatchContexts(taskId)
  if (task === undefined || hasTurnEngine(task)) return () => false
  const definition = parseDefinition(task.workflowSnapshot)
  if (definition === null) return goesByItself
  const reach = createRerunReach(definition, runs)
  return (entry) =>
    goesByItself(entry) && reach.lastRun(effectiveTarget(entry) ?? '')?.isMergeWithAPerson !== true
}

/** Agent-kind node ids of the frozen workflow (reassign candidates). */
function agentNodeIdsOf(definition: WorkflowDefinition): Set<string> {
  return new Set(
    (definition.nodes ?? []).filter((n) => n.kind.startsWith('agent')).map((n) => n.id),
  )
}

// RFC-172 R2-T5 (Codex impl-gate P2): '__wg_member__' is a SHARED multi-shard host node ONLY on a
// turn-engine workgroup task (leader_worker / free_collab) — there ALL member assignments share the
// one node, separated by node_runs.shard_key. On an ORDINARY workflow (workgroupId null) or a
// dynamic_workflow task, an agent node coincidentally named '__wg_member__' is a plain single node
// with no shard ambiguity, so the manual-target ban below must NOT apply. The frozen task subject
// and workgroup mode are the discriminator, independent of the legacy workgroupId projection.
async function taskIsTurnEngineWorkgroup(
  reads: TaskQuestionBoardReads,
  taskId: string,
): Promise<boolean> {
  const [t] = await reads.dispatchContexts(taskId)
  return t !== undefined && hasTurnEngine(t)
}

const hasTurnEngine = (task: TaskDispatchContext): boolean =>
  isTurnEngineTaskSubject(taskSubjectFromDefinition(task), task.workgroupConfig?.launch.mode)

// RFC-172 R2-T5 (Codex impl-gate P1): a manual question carries NO shard binding
// (resolveEntryShardKeys → null for source_kind='manual'); dispatched at the shared '__wg_member__'
// host node it would inherit an ARBITRARY member's shard (the global-freshest run) and hijack that
// assignment. The same holds for the leader's question that is given to "the member". Enforce the ban at
// EVERY point such a target is set or moved (create + reassign) and
// again at dispatch (application/questions/questionDispatch.ts, for pre-upgrade rows) — a single choke point is not
// enough because reassign can move a leader-targeted manual onto the member node. (Literal, not the
// WG_MEMBER_NODE_ID import — workgroupLaunch pulls in task/workgroups/orchestrator services and
// importing it here risks a module-init cycle; the rfc172 test source-locks the two to match.)
async function assertTargetNotSharedMemberHost(
  reads: TaskQuestionBoardReads,
  taskId: string,
  target: string,
): Promise<void> {
  if (target !== '__wg_member__') return
  if (!(await taskIsTurnEngineWorkgroup(reads, taskId))) return
  throw new ValidationError(
    'manual-question-workgroup-member-target',
    `cannot target '${target}': it is the shared workgroup member host node (every member assignment shares it, separated by shard_key). The question has no shard binding to select a member. Mention the member (\`@name\`) in the room instead.`,
  )
}

/** A question for the leader of a workgroup that has none (`workgroupHasNoLeader`): nobody would ever hear it. */
async function assertTargetLeaderExists(
  reads: TaskQuestionBoardReads,
  taskId: string,
  target: string,
): Promise<void> {
  if (target !== '__wg_leader__') return
  const [task] = await reads.dispatchContexts(taskId)
  if (!workgroupHasNoLeader(task?.workgroupConfig?.launch.mode)) return
  throw new ValidationError(
    'workgroup-question-without-leader',
    `cannot target '${target}': this workgroup has no leader, and nobody else in it takes questions from the board. Mention a member (\`@name\`) in the room instead.`,
  )
}

/** Confirm (已处理待确认 → 完成). Only from awaiting_confirm; pure closure (D5). */
export async function confirmTaskQuestion(
  dependencies: Pick<TaskQuestionBoardDependencies, 'reads' | 'store'>,
  entryId: string,
  actor: TaskQuestionActor,
): Promise<void> {
  const entry = await loadEntry(dependencies.reads, entryId)
  // Only an awaiting_confirm entry may be confirmed (已处理待确认 → 完成). (RFC-162: the echo
  // any-phase exemption is gone — echo deleted.)
  const phase = await deriveEntryPhase(dependencies.reads, entry)
  if (phase !== 'awaiting_confirm') {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.notAwaitingConfirm,
      `task question is '${phase}', not awaiting_confirm`,
    )
  }
  await dependencies.store.confirm({
    entryId,
    confirmedBy: actor.userId,
    confirmedByRole: actor.role,
    confirmedAt: Date.now(),
    updatedAt: Date.now(),
  })
}

/** Re-target (改派) a task question's handler to a workflow agent node.
 *
 *  RFC-162 归一: a clarify question is NEVER moved — reassign EDITS its designer handler group:
 *  targeting an upstream/downstream agent node ENSURES a `roleKind='designer'` handler row on
 *  that node (keeping the asker's self/questioner entry, so the asker always reruns + gets the
 *  Q&A — no strand, no echo); targeting the asking node itself REMOVES that designer row (back
 *  to the single default card). A MANUAL question (no asker) still MOVES via override. The only
 *  constraint is the target must be a workflow agent node (Codex F5).
 *
 *  RFC-162 — what a reassign actually did (`ReassignTaskQuestionAction`, the route contract's type):
 *  - 'added-designer'   = a clarify question gained (or re-targeted) an upstream/downstream
 *                          designer handler row (target ≠ the asking node). The asker's own
 *                          self/questioner entry is UNTOUCHED (single-card model keeps the
 *                          asker in the handler group). This is「让上游/下游修订」.
 *  - 'removed-designer' = the designer handler row was removed (target == the asking node, i.e.
 *                          "back to single card"); no-op when none existed.
 *  - 'moved-manual'     = a MANUAL question's handler was re-targeted (override move — manual
 *                          rows have no asker, so they still MOVE rather than add a sibling).
 *
 *  RFC-688: the three `alreadyDispatched` refusals are thrown after the runner returns — HEAD's callback only set a flag
 *  and returned, so the (empty) transaction committed before the refusal; a throw inside the callback would roll back. */
export async function reassignTaskQuestion(
  dependencies: Pick<TaskQuestionBoardDependencies, 'reads' | 'store'>,
  entryId: string,
  targetNodeId: string,
  actor: TaskQuestionActor,
): Promise<ReassignTaskQuestionAction> {
  const reads = dependencies.reads
  const store = dependencies.store
  const entry = await loadEntry(reads, entryId)
  const definition = await frozenWorkflow(reads, entry.taskId)
  if (definition === null || !canReassign(targetNodeId, agentNodeIdsOf(definition))) {
    throw new ValidationError(
      TASK_QUESTION_CONFLICT.reassignInvalid,
      `cannot reassign '${entry.roleKind}' entry to '${targetNodeId}' (target must be a workflow agent node)`,
    )
  }

  await assertTargetLeaderExists(reads, entry.taskId, targetNodeId)

  // ---- MANUAL question: MOVE its handler (override target). Manual rows have no asker, so
  //      there is no single-card default to keep — a reassign genuinely re-targets the one row.
  if (entry.sourceKind === 'manual') {
    // Codex impl gate F3: don't re-target a terminal (confirmed) entry.
    const phase = await deriveEntryPhase(reads, entry)
    if (phase === 'done') {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.terminal,
        `cannot reassign a '${phase}' question`,
      )
    }
    // RFC-120 §15 (Codex re-gate): a manual question reruns its handler, so the handler must
    // have run at least once (else the §18 park gate parks it on a target dispatch can never mint).
    if (!(await taskNodeHasRun(reads, entry.taskId, targetNodeId))) {
      throw new ValidationError(
        'manual-question-target-never-run',
        `cannot assign a manual question to '${targetNodeId}': it has no prior node_run (a manual question reruns its handler, so the handler must have run at least once)`,
        { nodeId: targetNodeId },
      )
    }
    // RFC-172 R2-T5 (Codex impl-gate P1): close the reassign bypass — a manual created for
    // '__wg_leader__' (singleton, shard null) must not be MOVED onto the shared '__wg_member__'.
    await assertTargetNotSharedMemberHost(reads, entry.taskId, targetNodeId)
    await assertQuestionWillBeHeard(reads, entry.taskId, definition, targetNodeId, { moved: entry })
    // Once dispatched the entry is committed for execution — CAS on `dispatched_at IS NULL` so a
    // concurrent dispatch that won leaves this a 0-row no-op → reject (reopen's job post-dispatch).
    let updated = false
    await store.transaction(async (session) => {
      const stillOpen = await session.undispatchedEntry(entryId)
      if (stillOpen.length === 0) return
      await session.retargetManualEntry({
        entryId,
        overrideTargetNodeId: targetNodeId,
        lastReassignedBy: actor.userId,
        lastReassignedAt: Date.now(),
        updatedAt: Date.now(),
      })
      updated = true
    })
    if (!updated) {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.alreadyDispatched,
        `cannot reassign a dispatched question (dispatched_at is set) — use reopen to re-target after dispatch`,
      )
    }
    return 'moved-manual'
  }

  // ---- CLARIFY question (self/cross): EDIT the designer handler group of (origin, question).
  // Codex impl gate F3: don't edit a terminal (confirmed → 'done') question — it is closed and
  // adding/removing a handler there only records moot intent.
  const phase = await deriveEntryPhase(reads, entry)
  if (phase === 'done') {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.terminal,
      `cannot reassign a '${phase}' question`,
    )
  }
  const round = (await reads.roundByOrigin(entry.originNodeRunId))[0]
  if (round === undefined) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.roundMissing,
      `cannot reassign question ${entryId}: its clarify round is gone`,
    )
  }
  const askingNodeId = round.askingNodeId

  // Target == the asking node → "back to single card": remove the designer handler row (if any).
  if (targetNodeId === askingNodeId) {
    let dispatched = false
    await store.transaction(async (session) => {
      const existing = (
        await session.designerEntryState({
          originNodeRunId: entry.originNodeRunId,
          questionId: entry.questionId,
        })
      )[0]
      if (existing === undefined) return // nothing to remove (already single card)
      if (existing.dispatchedAt !== null) {
        dispatched = true
        return
      }
      await session.deleteEntry(existing.id)
    })
    if (dispatched) {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.alreadyDispatched,
        `cannot remove a dispatched designer handler (dispatched_at is set) — use reopen after dispatch`,
      )
    }
    return 'removed-designer'
  }

  // A member gets its own question back above. What the leader asked is bound to no member.
  await assertTargetNotSharedMemberHost(reads, entry.taskId, targetNodeId)

  // The board sends the question to its new handler, and with it the answer to the node that asked, unless that has its
  // answer already.
  const cards = entry.roleKind === 'designer' ? await reads.entries(entry.taskId) : [entry]
  const askerWaits = cards.some(
    (card) =>
      card.originNodeRunId === entry.originNodeRunId &&
      card.questionId === entry.questionId &&
      card.roleKind !== 'designer' &&
      card.dispatchedAt === null,
  )
  await assertQuestionWillBeHeard(reads, entry.taskId, definition, targetNodeId, {
    ...(askerWaits ? { asker: askingNodeId } : {}),
    moved: entry,
  })

  // Target ≠ asking node → ENSURE a designer handler row targeting it (add, or re-target an
  // existing UNDISPATCHED one). The asker's self/questioner entry is never touched.
  // RFC-163 note — this is deliberately allowed on a DISPATCHED asker too:「答完/重跑后让上游
  // 修订」is a first-class flow (the quick channel auto-dispatches the asker on answer, so by
  // the time a user decides an upstream revision is needed the asker is usually dispatched).
  // The new undispatched designer row simply becomes its own 待指派 single card (the board's
  // grouping only merges UNDISPATCHED siblings — groupBoardEntries case-4), and dispatching it
  // later reruns the asker via the normal cascade (a revision pass, not an out-of-order bug).
  let dispatched = false
  const now = Date.now()
  await store.transaction(async (session) => {
    const existing = (
      await session.designerEntry({
        originNodeRunId: entry.originNodeRunId,
        questionId: entry.questionId,
      })
    )[0]
    if (existing !== undefined) {
      if (existing.dispatchedAt !== null) {
        dispatched = true
        return
      }
      await session.retargetDesignerEntry({
        entryId: existing.id,
        defaultTargetNodeId: targetNodeId,
        lastReassignedBy: actor.userId,
        lastReassignedAt: now,
        updatedAt: now,
      })
      return
    }
    await session.insertDesignerEntry({
      id: ulid(),
      taskId: entry.taskId,
      originNodeRunId: entry.originNodeRunId,
      questionId: entry.questionId,
      questionTitle: entry.questionTitle,
      sourceKind: entry.sourceKind,
      roleKind: 'designer',
      iteration: round.iteration,
      loopIter: round.loopIter,
      // The designer handler's stable node IS the reassign target (default, no override). The
      // asker keeps its own self/questioner entry — this is an ADDITIONAL group member.
      defaultTargetNodeId: targetNodeId,
      // Inherit the ASKER's actual seal state (Codex impl-gate P1): keying only on whole-round
      // status strands a designer added after a PARTIAL (per-question) seal — RFC-128 P1 lets a
      // question be individually sealed (entry.sealedAt set) while the round stays
      // 'awaiting_human' (clarifySeal.ts:22), and no later seal re-includes an already-sealed
      // question, so a `null` here would leave the designer unstageable forever. Inherit the
      // source asker entry's sealedAt (covers both whole-round-answered and per-question seal);
      // fall back to the answered-round timestamp only when the asker row itself carries none.
      sealedAt: entry.sealedAt ?? (round.status === 'answered' ? (round.answeredAt ?? now) : null),
      // Inherit the ASKER's staged state too (用户 2026-07-10 bug:在待下发里改派，新 designer
      // 行生成即 pending → 组内混态 → RFC-163 分组卡被防御逻辑保守落回待指派、按钮却显示
      // 「移出待下发」)。stage 是组级动作（RFC-163）——在待下发的问题增派处理节点，新成员
      // 天然随组进待下发；asker.staged 必经 stage gate ⇒ 必 sealed ⇒ 上面的 sealedAt 继承
      // 非空，二者自洽。pending asker ⇒ 继承 null，行为不变。
      stagedAt: entry.stagedAt,
      stagedBy: entry.stagedBy,
      // While the answer waits in the queue, the new handler joins it there. Otherwise the answer would go alone, and this
      // one would stay behind on the board. (An answer that has gone keeps its marker. What is added then, a person sends.)
      autoDispatchDeferredAt: entry.dispatchedAt === null ? entry.autoDispatchDeferredAt : null,
      lastReassignedBy: actor.userId,
      lastReassignedAt: now,
      createdAt: now,
      updatedAt: now,
    })
  })
  if (dispatched) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.alreadyDispatched,
      `cannot re-target a dispatched designer handler (dispatched_at is set) — use reopen after dispatch`,
    )
  }
  return 'added-designer'
}

/** RFC-128 §11 (D5) — is this entry's answer sealed? The SAME predicate the DTO's
 *  `sealed` field uses (see {@link listTaskQuestions}), so the board's per-question
 *  `hasStage` and this server-side stage gate agree:
 *    - manual question → always sealed (the human-authored instruction IS the content);
 *    - clarify entry → its own per-question marker `sealed_at` is set OR the whole round
 *      is answered (a pre-RFC-128 answered round carries no `sealed_at` — golden-lock for
 *      legacy data + the whole-round designer entries reconcile creates on a full seal).
 *  Keyed on the seal MARKER (sealed_at / round status), NOT on answerSummary: a partial
 *  round leaves answerSummary independent of round.status (Codex design gate F3), so
 *  answerSummary is unreliable as a "has an answer" signal here. */
async function isEntrySealed(
  reads: TaskQuestionBoardReads,
  entry: TaskQuestionEntry,
): Promise<boolean> {
  if (entry.sourceKind === 'manual') return true
  if (isClarifyQuestionSealed(undefined, entry.sealedAt)) return true
  const [round] = await reads.roundStatus(entry.originNodeRunId)
  return isClarifyQuestionSealed(round?.status, entry.sealedAt)
}

/** Stage / unstage (拖入·拖出「待下发」). Approves an entry for batch dispatch.
 *  RFC-140 W2: runs under the per-task QUESTION-WRITE lock (B) — dispatchTaskQuestions holds the
 *  same lock across its whole read→plan→stamp pipeline, so a stage/unstage can never interleave
 *  with a dispatch's deferred-marker planning (the resurrect-withdrawn-intent race). Both stage
 *  directions clear `auto_dispatch_deferred_at`: the marker's lifecycle invariant is "born only
 *  where a dispatch holds an entry back (RFC-120 §18.5); ANY staging change kills it" — a
 *  re-staged entry is back in the暂存 state and must be batch-dispatched again (but for an answer
 *  from the 反问 page: that round is gone over once more when the task first goes on). */
export async function stageTaskQuestion(
  dependencies: Pick<TaskQuestionBoardDependencies, 'reads' | 'store' | 'permits'>,
  entryId: string,
  staged: boolean,
  actor: TaskQuestionActor,
): Promise<void> {
  const entry = await loadEntry(dependencies.reads, entryId)
  // RFC-128 §11 (D5) — 待下发 gate: a question may only ENTER 待下发 once its answer is
  // sealed (otherwise a later batch-dispatch would mint a handler rerun with no answer to
  // inject). Only the stage DIRECTION is gated; un-staging (移出待下发) is always allowed so
  // a mistaken stage can be undone even before the question is sealed.
  if (staged && !(await isEntrySealed(dependencies.reads, entry))) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.notSealed,
      `task question ${entryId} is not yet sealed; answer (seal) it before staging it for dispatch`,
    )
  }
  await dependencies.permits.getTaskQuestionWriteSem(entry.taskId).run(async () => {
    if (staged) {
      // RFC-134 D10（Codex R2-F4 + R3-F7 + 实现 gate fold）——已下发行不可 stage：dispatch 后
      // 条目已「提交执行」，stage 只会留下脏戳。守卫是**单条条件
      // 更新**（语句级原子）+ 受影响行数判定——没有任何先查后改窗口：并发 dispatch 在同列上
      // stamp `dispatched_at`，输掉 CAS 的一方恰得 0 行 → Conflict、零脏写。changes 非数字按 0
      // 处理（fail-closed：误报冲突可重试，静默脏戳不可挽回；驱动实际恒返 ChangeStats，同
      // auth/sessionStore.ts 成例）。
      const changes = await dependencies.store.stage({
        entryId,
        stagedAt: Date.now(),
        stagedBy: actor.userId,
        updatedAt: Date.now(),
      })
      if (changes !== 1) {
        throw new ConflictError(
          TASK_QUESTION_CONFLICT.alreadyDispatched,
          `cannot stage a dispatched question (dispatched_at is set) — it is already committed for execution`,
        )
      }
      return
    }
    // RFC-136（用户 2026-07-02「回答问题的按键又没了」）——unstage 按「题」级联：同
    // (originNodeRunId, questionId) 的全部未下发行一起移出待下发。用户在看板操作的心智单位
    // 是问题，而一个 cross 题有 questioner+designer 两行两张卡——只移一张会留下「半 staged」
    // 题：重答守卫（sealRoundQuestions reseal 判定）与答题池（groupAnswerableQuestions
    // pastPending 排除）都要求整题回到待指派，半 staged 让问题从面板消失且无法重答。已下发
    // 行不动（staged_at 留作审计，echo 生来已下发天然豁免）；stage 方向保持逐行（gate 逐行
    // CAS，且正常路径 autoStage 本就全行同进）。
    await dependencies.store.unstage({
      originNodeRunId: entry.originNodeRunId,
      questionId: entry.questionId,
      takenOutBy: actor.userId,
      updatedAt: Date.now(),
    })
  })
}

/** Max lengths for a manual question (title mirrors ClarifyQuestion.title ≤ 512). */
const MANUAL_TITLE_MAX = 512
const MANUAL_BODY_MAX = 20000

/** RFC-120 §15 — create a manual question (自主新增/复制): a human authors a title +
 *  instruction and ASSIGNS an agent node. It is inserted DIRECTLY (not via reconcile) as a
 *  source_kind='manual', role_kind='designer' (修订型 → re-targetable / dispatchable) row,
 *  created staged (待下发) so the §18 park gate keeps the task awaiting_human until it is
 *  dispatched. It has no clarify round, so it stores its OWN fresh ULID as origin_node_run_id
 *  — a non-null synthetic identity (§16 H4) that keeps the column NOT NULL and the identity
 *  unique (no collision with the full unique index). Dispatch + the External-Feedback
 *  injection of `manual_body` reuse the §18 per-node queue UNCHANGED. The author id is
 *  recorded for audit ONLY — it NEVER enters an agent prompt (RFC-099 prompt-isolation; no
 *  prompt builder reads manual_created_by). */
export async function createManualTaskQuestion(
  dependencies: Pick<TaskQuestionBoardDependencies, 'reads' | 'commandContext'>,
  taskId: string,
  input: CreateManualTaskQuestionInput,
  actor: TaskQuestionActor,
): Promise<{ id: string }> {
  const reads = dependencies.reads
  // RFC-120 §15 — task status (re-gate). RFC-132 PR-D' 步骤1 (T8 flag 停读): 统一模型下所有
  // 任务都是 deferred-dispatch，manual 恒可创建（旧 deferred-only 门移除）。
  const taskRow = (await reads.taskStatuses(taskId))[0]
  if (taskRow === undefined) {
    throw new ConflictError('task-not-found', `task ${taskId} not found`)
  }
  // (Codex re-gate): reject on a TERMINAL task (done/canceled) — it will never re-enter
  // scheduling, so the row could never park / dispatch (orphan). failed/interrupted/awaiting_*
  // are resumable/active (resumeTask resumes them), so they are allowed.
  assertTaskAcceptsQuestions(taskId, taskRow.status)
  const title = input.title.trim()
  const body = input.body.trim()
  if (title === '') {
    throw new ValidationError('manual-question-title-required', 'title is required')
  }
  if (title.length > MANUAL_TITLE_MAX) {
    throw new ValidationError(
      'manual-question-title-too-long',
      `title exceeds ${MANUAL_TITLE_MAX} characters`,
    )
  }
  if (body === '') {
    throw new ValidationError('manual-question-body-required', 'body is required')
  }
  if (body.length > MANUAL_BODY_MAX) {
    throw new ValidationError(
      'manual-question-body-too-long',
      `body exceeds ${MANUAL_BODY_MAX} characters`,
    )
  }
  // (Codex re-gate): a handler is REQUIRED — a target-less manual row has NULL effective
  // target, which the park gate cannot park on (the gate is node-keyed) → the task could
  // complete past it. Requiring assignment at creation guarantees every manual row parks.
  const target =
    typeof input.targetNodeId === 'string' && input.targetNodeId.length > 0
      ? input.targetNodeId
      : null
  if (target === null) {
    throw new ValidationError(
      'manual-question-target-required',
      'targetNodeId is required (a manual question must be assigned to an agent node)',
    )
  }
  // Same guard as reassign: a manual question is 修订型 (role designer), so its handler
  // must be a workflow AGENT node (canReassign / Codex F5) — never an io/review/wrapper.
  const definition = await frozenWorkflow(reads, taskId)
  if (definition === null || !agentNodeIdsOf(definition).has(target)) {
    throw new ValidationError(
      'manual-question-target-invalid',
      `target node '${target}' is not an agent node in this task's workflow`,
    )
  }
  // RFC-172 R2-T5: a manual question cannot target the shared '__wg_member__' host node (see the
  // helper). Gated on the task actually being a turn-engine workgroup — an ordinary workflow with a
  // node coincidentally named '__wg_member__' is unaffected (Codex impl-gate P2).
  await assertTargetNotSharedMemberHost(reads, taskId, target)
  await assertTargetLeaderExists(reads, taskId, target)
  // (Codex re-gate H1): the handler must have RUN — a manual question reruns its handler, and
  // dispatch's assertSafeFrontierTarget rejects a never-run frontier. A manual has no graph
  // default to fall back to, so without this the row would park on a node dispatch can never
  // mint → stranded awaiting_human. (v1 limit: can't pre-assign to a not-yet-run node.)
  if (!(await taskNodeHasRun(reads, taskId, target))) {
    throw new ValidationError(
      'manual-question-target-never-run',
      `target node '${target}' has no prior node_run (a manual question reruns its handler, so the handler must have run at least once)`,
      { nodeId: target },
    )
  }
  await assertQuestionWillBeHeard(reads, taskId, definition, target)
  const created = await createManualQuestionOpen(dependencies.commandContext(), {
    taskId,
    title,
    body,
    targetNodeId: target,
    actorUserId: actor.userId,
  })
  return { id: created.questionId }
}
