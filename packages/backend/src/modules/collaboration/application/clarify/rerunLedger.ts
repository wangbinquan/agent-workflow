// RFC-128 / RFC-349 — clarify-rerun ledger oracle (RFC-132 ③: dispatched-only — the
// immediate quick-channel half was deleted with the legacy immediate mint). Consumers:
//   - application/questions/questionDispatch.ts (dispatch precheck + in-tx recheck + borrow-conflict reject):
//     isDispatchedEntryConsumed / causeClassForEntry.
//   - application/clarify/autoDispatch.ts (self-rollback preflight): hasOpenDispatchedEntryOnHome.
//   - clarify/queue.ts (derived aging): isTargetNodeConsumed.
//   - infrastructure/humanGateOpenParticipant.ts (does the task stop for a manual question now): manualQuestionRefusedOn.
//
// This module sits BELOW all of {clarify, crossClarify, taskQuestions, taskQuestionDispatch} in the
// dependency order: task-execution owns selection; collaboration owns question consumption.
// RFC-683 (RFC-294 S15 batch 5a): moved verbatim from HEAD da32c89e7's `infrastructure/clarify/rerunLedger.ts`; the
// rules await task-execution's public run-history helpers (`resolveHandlerRun`, `createRunHistorySnapshot`), so they are
// application, not domain. The entry and run rows are the port's structural types (no persistence row type).

import {
  isGateRun,
  resolveHandlerRun,
  createRunHistorySnapshot,
} from '@/modules/task-execution/public/queries'

import {
  parseMsgShardKey,
  WORKGROUP_PROTOCOL_RETRY_RERUN_CAUSE,
  type RunLineageView,
} from '@agent-workflow/shared'
import type { ClarifyLedgerEntryRow, ClarifyLedgerRunRow } from '../ports/clarifyAutoDispatch'

// RFC-311：本 ledger 消费的运行行列合同（dispatch 侧的四处 per-task 查询按此
// 投影，不再携带 prompt_text / iso JSON 大列;新消费列先在此登记）。RFC-683：登记处是端口的 `ClarifyLedgerRunRow`。
type NodeRunRow = ClarifyLedgerRunRow
type TaskQuestionRow = ClarifyLedgerEntryRow

// RFC-128 P5-BC (§5.2.12 F3) — the rerun-cause class an entry's dispatch mints, derived from its
// 承接 role. A node_run carries ONE rerun_cause; entries of different classes on the same home are
// SEPARATE reruns (serialized, never collapsed). self/questioner causes are isClarifyRerun=TRUE
// (inline resume + directive gating); designer's cross-clarify-answer is FALSE (update mode).
export type CauseClass =
  | 'clarify-answer'
  | 'cross-clarify-questioner-rerun'
  | 'cross-clarify-answer'

/** RFC-133: single definition shared by the dispatch grouping/auto-split AND the queued-entry
 *  cause guard in isDispatchedEntryConsumed (moved here from taskQuestionDispatch's private copy). */
export function causeClassForEntry(
  e: Pick<TaskQuestionRow, 'roleKind' | 'sourceKind'>,
): CauseClass {
  if (e.roleKind === 'self') return 'clarify-answer'
  if (e.roleKind === 'questioner') return 'cross-clarify-questioner-rerun'
  return 'cross-clarify-answer' // designer (incl. manual, incl. reassign-added upstream reviser)
}

/** RFC-128 P5-BC — the two OPEN semantics the shared oracle serves. RFC-139: they agree on every
 *  BOUND (trigger set) state — done (regardless of output) = consumed in BOTH modes; the ONLY
 *  divergence left is the QUEUED (trigger NULL) branch:
 *   - 'revivable' (BORROW-side ledger count — resolveBorrowForNode's two ledgers): queued = open,
 *     unconditionally (the entry IS the ledger of its own pending rerun).
 *   - 'in-flight' (DISPATCH GATE — findOpenDispatchTarget): queued open ⟺ run obligation /
 *     alien mintCause (RFC-133 matrix).
 *  Bound semantics (shared): a done continuation — INCLUDING done-no-output: it ASKED a follow-up
 *  round (runner.ts kind==='clarify' keeps status=done with no <workflow-output> port, PERMANENTLY)
 *  — has executed with the answers injected; its rerun debt is paid and the follow-up round's own
 *  entries carry the continuation. It cannot double-mint (2026-07-01 deadlock fix) and it must not
 *  count as an open ledger (RFC-139 / task QMGP5 second incident: the old 'revivable' done+output
 *  bar kept the designer ledger open FOREVER after a clarify-ask ending, so the next round's
 *  dispatch deterministically died on task-question-borrow-ledger-conflict — the "keeps borrowing"
 *  semantics it preserved was the RFC-127 borrow relic, consumerless since RFC-131 T4 de-borrow +
 *  RFC-132 ③). A FAILED/canceled/interrupted continuation stays open in BOTH modes: it is revivable
 *  (retry/resume still owes that rerun), and releasing it at the gate would let dispatch mint a
 *  second same-home rerun (Codex impl-gate). Locked by rfc139-clarify-ask-closes-ledger.test.ts +
 *  rfc133-queued-run-obligation.test.ts case 8. One exception at the gate: `isMessageTurnOver`.
 *  And one difference (2026-12-30) when the run that was told the entry is done and a later run of the node, which was
 *  started for something else, is not: nothing is owed to the entry any more ('revivable'), but the node has a rerun to do,
 *  and nothing more is sent to it before that ('in-flight'). */
export type LedgerOpenMode = 'revivable' | 'in-flight'

/** Is a dispatched entry CONSUMED? = its handler run (resolved through the same resolveHandlerRun
 *  lineage the read-side uses) has reached the terminal-success bar for `mode`. Running, GC'd
 *  anchor, and every NON-done terminal (failed/canceled/interrupted) → NOT consumed (still open —
 *  revivable via retry/resume) in EITHER mode; in-flight: but for `isMessageTurnOver`.
 *
 *  QUEUED (trigger NULL — dispatched but not yet bound by any run's queue injection):
 *   - 'revivable' (borrow oracle): open, unconditionally (unchanged — the deferred rerun is still
 *     owed to this entry).
 *   - 'in-flight' (RFC-133, live-deadlock fix — task 01KWFZRQFPZFQQEM8JTCHQMGP5 "QMGP5"): open ⟺
 *     the entry's EFFECTIVE TARGET (override ?? default) owes a RUN OBLIGATION — it has a
 *     top-level run with `status !== 'done'` (same bar as openImmediateRounds' in-flight scan) —
 *     OR the caller is about to MINT a rerun of a DIFFERENT cause class there (`mintCause`,
 *     Codex design-gate P2: releasing a queued cross-cause entry would let the mint's queue
 *     injection bind it into that alien-cause rerun, collapsing causes §5.2.12 keeps serialized;
 *     a SAME-cause queued entry legitimately rides the mint, like q1+q2 in one batch).
 *     A target with NO runs at all (never-run downstream — its first natural run binds the queue)
 *     or only done runs (idle — the next mint binds it) has no obligation: blocking there is the
 *     circular-wait bug (the "wait for done+output" exit condition could never be satisfied).
 *
 *  BOUND handler semantics (RFC-139 — SHARED by both modes): done = consumed, regardless of
 *  output. A clarify handler that ASKS a follow-up round exits `done` with NO <workflow-output>
 *  port (runner.ts kind==='clarify' branch), and that state is PERMANENT (a clarify-ask never
 *  becomes done+output) — treating it as open was a forever-open ledger, the QMGP5 second
 *  incident (see LedgerOpenMode doc above). A done handler has terminated and cannot double-mint,
 *  so it must neither keep the home dispatch-blocked (else a multi-round clarify chain DEAD-LOCKS
 *  — 2026-07-01 fix) nor count as an open rerun ledger (else the next round's rerun dies on the
 *  borrow-ledger-conflict reject — RFC-139 fix). */
export async function isDispatchedEntryConsumed(
  entry: Pick<
    TaskQuestionRow,
    'triggerRunId' | 'defaultTargetNodeId' | 'overrideTargetNodeId' | 'roleKind' | 'sourceKind'
  >,
  runs: ReadonlyArray<NodeRunRow>,
  lineageViews: RunLineageView[],
  mode: LedgerOpenMode,
  /** in-flight only: the cause class the CALLER will mint on this entry's target in the current
   *  operation (dispatch frontier mint / quick-finalize continuation). undefined = no mint there
   *  (the entry just queues — pure run-obligation check). Ignored in 'revivable' mode. */
  mintCause?: CauseClass,
  /** RFC-172 (route 2, S1) — in-flight only: scope the run-obligation scan to this fan-out SHARD
   *  when the target node fans out per shard (the workgroup `__wg_member__` host: ONE node, many
   *  concurrent member assignments keyed by node_runs.shard_key). A sibling shard's in-flight run
   *  must NOT keep THIS shard's queued entry open (P1-2). `undefined` (every existing caller) =
   *  node-wide scan, golden-lock. In-memory `r.shardKey === shardKey` — null-safe, no SQL
   *  eq(col,null) hazard. */
  shardKey?: string | null,
): Promise<boolean> {
  if (entry.triggerRunId === null) {
    if (mode === 'revivable') return false // queued → open, unconditionally (borrow unchanged)
    const target = entry.overrideTargetNodeId ?? entry.defaultTargetNodeId
    if (target === null || target === '') return false // no target (data anomaly) → conservative
    if (mintCause !== undefined && causeClassForEntry(entry) !== mintCause) return false // (b)
    if (await isMessageTurnOver(runs, target, shardKey)) return true
    const hasRunObligation = runs.some(
      (r) =>
        r.nodeId === target &&
        r.parentNodeRunId === null &&
        r.status !== 'done' &&
        // RFC-172 (route 2, S1): a SIBLING shard's in-flight run does not obligate THIS shard —
        // concurrent workgroup members share __wg_member__ (P1-2). `undefined` = node-wide
        // (golden-lock); in-memory compare is null-safe (no SQL eq(col,null) hazard).
        (shardKey === undefined || r.shardKey === shardKey) &&
        // RFC-132 ②a 缺口②:review supersede 把 done handler 翻 canceled(marker),该行已终结、
        // 不可 revival(RFC-095),不构成 run 义务——否则 review-iterate 后的下一次答复永久卡
        // in-flight(与 isTargetNodeConsumed 的 supersede 例外同判据)。
        !isReviewSupersededCanceled(r),
    )
    return !hasRunObligation // (a) no open run on the target → nothing in flight → consumed
  }
  const anchorRow = runs.find((r) => r.id === entry.triggerRunId)
  if (anchorRow === undefined) return false // anchor GC'd → treat as open (conservative)
  // The run that was told this one last has done it. A later run of the node was started for something else: taken for a
  // rerun that is still owed here, its failure would leave the node with two of them, and it could never start again.
  if (
    mode === 'revivable' &&
    (anchorRow.status === 'done' || isReviewSupersededCanceled(anchorRow))
  ) {
    return true
  }
  // RFC-132 ②a 缺口②:lineage 投影把 review-superseded canceled 行视作 done——它是「完成过又被
  // review 取代」的 handler(isTargetNodeConsumed :447 同判据),freshest 落在它上时该 entry 的
  // 义务已了结(in-flight: consumed;revivable: 按 hasOutput),不再永久挡 dispatch。
  const supersededIds = new Set(runs.filter((r) => isReviewSupersededCanceled(r)).map((r) => r.id))
  const projected =
    supersededIds.size === 0
      ? lineageViews
      : lineageViews.map((v) => (supersededIds.has(v.id) ? { ...v, status: 'done' as const } : v))
  const hr = await resolveHandlerRun({
    effectiveTargetNodeId: anchorRow.nodeId,
    iteration: anchorRow.iteration,
    loopIter: 0,
    triggerRunId: entry.triggerRunId,
    runs: projected,
    // RFC-172b (T4): thread the caller's shardKey into the anchor-branch lineage resolution — a
    // workgroup member's consumption must not be satisfied by a SIBLING shard's done run (假消费).
    // `undefined` (every current caller) = shard-blind, golden-lock. PR-2 (the dispatch gate) is the
    // first caller to pass a real shard; until then this is a no-op capability wire.
    shardKey,
  })
  if (hr === null) return false
  // RFC-139: done = consumed in BOTH modes (output presence is irrelevant — a done-no-output
  // handler asked a follow-up round; its rerun debt is paid, the new round's entries carry on).
  if (hr.status === 'done') return true
  return mode === 'in-flight' && (await isMessageTurnOver(runs, anchorRow.nodeId, shardKey))
}

/**
 * A member's turn on a message is over when it is done, and just as much when it has failed: the room says so, and there
 * is no card that could be handed out once more (the engine's `driveMessageTurn`). So a failed one owes no rerun, and the
 * next answer for the same asker may be sent; the turn that takes it is told the answers of the lost one as well. Held
 * open, the lost turn would refuse that answer for good, while a group without a leader waits for it.
 * The newest run of the turn tells: it was to make good whatever became of those before it. After a broken stream the
 * engine repeats the turn by itself. An answer sent just before it does brings a newer run, and the engine leaves the
 * turn to that one (`repeatOf` of `mint-host-run`).
 */
async function isMessageTurnOver(
  runs: ReadonlyArray<NodeRunRow>,
  nodeId: string,
  shardKey: string | null | undefined,
): Promise<boolean> {
  if (shardKey == null || parseMsgShardKey(shardKey) === null || !isWorkgroupHostNode(nodeId))
    return false
  const turn = await createRunHistorySnapshot('', runs).familyHistory(
    '',
    { nodeId, shardKey },
    { topLevelOnly: true },
  )
  const newest = turn.at(-1)?.status
  return newest === 'failed' || newest === 'done'
}

/** RFC-132 ②a 缺口② — review supersede 例外的单一判据(与 isTargetNodeConsumed /
 *  dispatchFrontier.isReviewSupersededRow 同源)：canceled + superseded_by_review 列非空
 *  （RFC-145 列化，零前缀解析）。 */
function isReviewSupersededCanceled(r: Pick<NodeRunRow, 'status' | 'supersededByReview'>): boolean {
  return r.status === 'canceled' && (r.supersededByReview ?? null) !== null
}

/** The resolveHandlerRun lineage projection (the SAME shape findOpenDispatchTarget passes) so
 *  "consumed" is defined identically wherever isDispatchedEntryConsumed runs. */
function toLineageViews(
  runs: ReadonlyArray<NodeRunRow>,
  outputRunIds: ReadonlySet<string>,
): RunLineageView[] {
  return runs.map((r) => ({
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
  }))
}

/** RFC-128 P5-BC §5.2.14 (reciprocal in-flight check, PRECISE). Pure/sync — is there an OPEN
 *  (unconsumed) DISPATCHED entry of ANY deferred role (self/questioner/designer) whose EFFECTIVE
 *  TARGET (`override ?? default`, per findOpenDispatchTarget — RFC-131 T4 去借壳) is `homeNodeId`? This is the dispatch-side
 *  mirror the submit-side mint needs: a concurrent deferred dispatch of ANOTHER round's entry
 *  reassigned (RFC-127 借壳) to the cascade's home stamps it + mints a pending rerun on that home;
 *  without this the cascade mints a SECOND open ledger on the same (home, iteration).
 *
 *  ALL-ROLE (3rd-gate finding P2): a node carries at most ONE open rerun ledger — a self/questioner
 *  quick-finalize must NOT mint a `clarify-answer`/`cross-clarify-questioner-rerun` next to an EXISTING
 *  open dispatched DESIGNER (`cross-clarify-answer`) rerun on the same home, or the scheduler later
 *  sees multiple open ledgers for one node (mirrors assertNoInFlightDispatch, which spans any deferred
 *  role). Keyed on a DISPATCHED entry (NOT "any pending rerun"): a prior round's quick continuation
 *  has no dispatched entry → the legitimate sequential multi-round flow is not falsely rejected.
 *  Consumed dispatched entries are not a live conflict — this is a MINT GUARD, so it uses the
 *  'in-flight' consume bar: a done handler (incl. done-no-output — it asked a follow-up round) has
 *  terminated and cannot double-mint, so it must NOT block the next round's mint (else deadlock).
 *  The data-loss guard for a dispatched round is roundHasDispatchedSelfQuestioner (keys dispatched_at,
 *  incl. consumed), which runs BEFORE this check — so releasing done-no-output here is safe. */
export async function hasOpenDispatchedEntryOnHome(
  homeNodeId: string,
  dispatchedEntries: ReadonlyArray<
    Pick<
      TaskQuestionRow,
      | 'originNodeRunId'
      | 'triggerRunId'
      | 'defaultTargetNodeId'
      | 'overrideTargetNodeId'
      | 'roleKind'
      | 'sourceKind'
    >
  >,
  runs: ReadonlyArray<NodeRunRow>,
  outputRunIds: ReadonlySet<string>,
  /** RFC-133: the cause class of the continuation the CALLER is about to mint on this home
   *  (quick-finalize self → 'clarify-answer', questioner → 'cross-clarify-questioner-rerun').
   *  A queued entry of a DIFFERENT cause must still block the mint (it would otherwise be
   *  bound into the alien-cause continuation — Codex design-gate P2). */
  mintCause: CauseClass,
  /** RFC-172b (T6, S4): the shard of the home run this guards (workgroup member = assignment id).
   *  A SIBLING member's open ledger (a different shard on the shared `__wg_member__`) must NOT block
   *  THIS member's self rollback + re-dispatch. `undefined` (every non-self caller) = shard-blind
   *  (pre-172b). `null` (leader / ordinary self home) filters to null-shard entries — a byte-identical
   *  no-op since every entry on such a home is null-shard. Needs `shardOfEntry` when set. */
  shardKey?: string | null,
  shardOfEntry?: (
    e: Pick<TaskQuestionRow, 'originNodeRunId' | 'sourceKind' | 'roleKind'>,
  ) => string | null,
): Promise<boolean> {
  const onHome = dispatchedEntries.filter((e) => {
    if ((e.overrideTargetNodeId ?? e.defaultTargetNodeId) !== homeNodeId) return false
    // RFC-172b (T6): scope to the SAME shard — a sibling member's ledger is not MY open ledger.
    if (shardKey !== undefined && shardOfEntry !== undefined && shardOfEntry(e) !== shardKey) {
      return false
    }
    return true
  })
  if (onHome.length === 0) return false
  const lineageViews = toLineageViews(runs, outputRunIds)
  for (const entry of onHome) {
    if (
      !(await isDispatchedEntryConsumed(
        entry,
        runs,
        lineageViews,
        'in-flight',
        mintCause,
        shardKey === null || shardKey === undefined ? undefined : shardKey,
      ))
    )
      return true
  }
  return false
}

/**
 * Would a manual question for this node be refused now, because a question already dispatched to the node still owes
 * its rerun (`findOpenDispatchTarget`; a failed rerun is run again, so it counts)? The scheduler does that rerun while
 * the manual question waits. A task that stopped for the question instead would reach neither.
 */
export async function manualQuestionRefusedOn(
  nodeId: string,
  dispatchedEntries: Parameters<typeof hasOpenDispatchedEntryOnHome>[1],
  runs: ReadonlyArray<NodeRunRow>,
): Promise<boolean> {
  return hasOpenDispatchedEntryOnHome(
    nodeId,
    dispatchedEntries,
    runs,
    new Set(), // whether a run left output decides nothing here (RFC-139)
    causeClassForEntry({ roleKind: 'designer', sourceKind: 'manual' }),
  )
}

/** RFC-131 — 派生式老化判据（取代 isQueueEntryRenderableForRun 的 window 消费 + isDispatchedEntryConsumed
 *  的 in-flight/revivable mode 分裂）。一个 target 队列里、承接 rerun 为 `sinceRunId`（问题的
 *  `trigger_run_id`）的问题是否「已被 target 产出老化」= 该 (target, iteration) 有一个 TOP-LEVEL run 处于
 *  `done` + 捕获 ≥1 <workflow-output>（正常输出走完），**且其 id ≥ `sinceRunId`**（承接 rerun 本身或其后
 *  的 rerun 产出——ULID 单调递增，id 序等价「问题被承接之后 target 产出了」）。
 *
 *  为什么用 trigger_run_id 的 id 序锚（而非 startedAt 时间锚、也非笼统「node 有过 done+output」）：
 *   - 笼统会误伤 round N+1（node 产出后再开新一轮反问，那批新问题不能被上次产出老化）；
 *   - startedAt 脆弱（mint 时为 null、runner spawn 才 set；时钟精度）；
 *   - trigger_run_id 是问题注入时绑定的承接 rerun（buildClarify*Context 绑），ULID 单调 → id 序 robust。
 *  关键：**不设 window 上界**——renderableForRun 的「下一 clarify rerun」上界会把 round 1 在 round 2 的
 *  rerun 里排除（正是多轮丢历史根因）；这里只要承接 rerun 或其后 target 产出过，就老化。
 *
 *  三态（RFC-131 §2 核心正确性）：
 *   - 承接 rerun（id ≥ sinceRunId）后 target `done`+output → TRUE：老化、定型、不再注入。
 *   - `done` 无 output（问了下一轮反问；runner.ts:1321 对 <workflow-clarify> 保持 done、不写 port）→
 *     FALSE：不老化，答案留队列、下一次 rerun 继续注入（修多轮丢历史轮 + 天然避免下发死锁）。
 *   - review reject/iterate supersede 后的 `canceled`+output（errorMessage 带 `superseded-by-review-` 前缀）→
 *     TRUE：design §74「第一次 done+output 即永久老化」——reject 把产出 run 翻 canceled 但保留 output，老化
 *     须存活，否则 reject 重做重注已答 clarify（验收4 bug）。RFC-119 prior-output 同样对 canceled 存活。
 *   - failed / 非-review-superseded canceled / interrupted / pending / running / awaiting_* → FALSE：未产出（revivable / 在飞）。
 *   - `sinceRunId === null`（问题尚未被任何 rerun 承接注入）→ FALSE：未处理、注入（首次绑定）。
 *
 *  派生式（读时按 run 状态 + id 序算、不落库）：单一事实源、崩溃 replay 一致、零 schema migration、
 *  幂等。fanout 子 run（parentNodeRunId 非 null）不作数——只看 top-level 产出。 */
// review reject/iterate supersede 把 done+output run 翻成 canceled 但保留 output（RFC-685 起在 application 的
// `review/reviewDecision.ts`）。
// RFC-145：判据切到结构化列 superseded_by_review（与 dispatchFrontier.isReviewSupersededRow 同源
// 语义、零常量 fork——旧 inline 前缀常量与其 parity 文本锁随列化退役）。

/**
 * The nodes a workgroup's turns run on. The room takes the answer of such a turn out of the stored outputs when the
 * turn settles (RFC-186), so whether it answered has to be told by the runs themselves.
 * Literal ids (not the WG_*_NODE_ID consts) keep this leaf module free of a
 * workgroupLaunch import; rfc186-clarify-aging.test.ts locks the equality.
 */
export function isWorkgroupHostNode(nodeId: string): boolean {
  return nodeId === '__wg_leader__' || nodeId === '__wg_member__'
}

/**
 * Did this turn of a workgroup answer? A turn that is `done` did, except: the run of a confirmation is no turn; a turn
 * that asked a question of its own (`askedRunIds`) goes on in the one that gets the answer; and a reply that did not
 * follow the protocol is asked for once more by the next run of the same turn. What was sent to the leader has to reach
 * those runs too, because each of them starts a new conversation.
 */
function workgroupTurnAnswered(
  run: NodeRunRow,
  history: ReadonlyArray<NodeRunRow>,
  askedRunIds: ReadonlySet<string>,
): boolean {
  if (!isWorkgroupHostNode(run.nodeId) || isGateRun(run) || askedRunIds.has(run.id)) return false
  const next = history.slice(history.indexOf(run) + 1).find((r) => r.shardKey === run.shardKey)
  return next?.rerunCause !== WORKGROUP_PROTOCOL_RETRY_RERUN_CAUSE
}

export async function isTargetNodeConsumed(
  targetNodeId: string,
  iteration: number,
  sinceRunId: string | null,
  runs: ReadonlyArray<NodeRunRow>,
  outputRunIds: ReadonlySet<string>,
  /** Turns of a workgroup that ended with a question of their own. */
  askedRunIds: ReadonlySet<string> = new Set(),
): Promise<boolean> {
  if (sinceRunId === null) return false
  const anchor = runs.find((row) => row.id === sinceRunId)
  const history = await createRunHistorySnapshot('', runs).familyHistory(
    '',
    { nodeId: targetNodeId, iteration },
    {
      topLevelOnly: true,
      ...(anchor === undefined ? {} : { from: anchor }),
    },
  )
  return history.some(
    (r) =>
      r.nodeId === targetNodeId &&
      r.iteration === iteration &&
      r.parentNodeRunId === null &&
      // done+output 或 review reject/iterate supersede 后的 canceled+output（design §74「第一次 done+output
      // 即永久老化」：reject 把产出 run 翻 canceled 但保留 output，若不认它则 reject 重做会重注已答 clarify
      // ——验收4 bug）。failed / 非-review canceled / interrupted / pending / running+output 仍不老化（revivable / 在飞）。
      (r.status === 'done' ||
        (r.status === 'canceled' && (r.supersededByReview ?? null) !== null)) &&
      // RFC-186 (audit §5 F4): outputRunIds never has a workgroup host run whose turn
      // has settled. Without its own rule an answered HOST clarify would never age and
      // re-inject into every future host round (context bloat + re-ask of a resolved
      // question).
      (outputRunIds.has(r.id) || workgroupTurnAnswered(r, history, askedRunIds)),
  )
}
