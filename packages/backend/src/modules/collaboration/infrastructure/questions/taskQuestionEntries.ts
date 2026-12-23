// RFC-688 (RFC-294 S15 batch 7a) — the task question entries' write protocol, moved verbatim from HEAD a7c921f7f's
// `infrastructure/taskQuestions.ts`: the round reconcile (`reconcileRoundEntriesTx`, with its question parse and the
// round's graph roles; `excluded.*` upsert, `lastPerKey`, its own clock and ULIDs) and the sealed question read
// (`loadSealedQuestionIds`). Three sessions share it: the clarify seal (`../clarify/sealStore.ts`), the automatic
// dispatch's read port (`../clarify/autoDispatchStore.ts`) and the question board (`./taskQuestionBoardStore.ts`).
// It decides nothing beyond the protocol itself: no business error is built or thrown here.
import { reconcileDesiredEntries, type ClarifyQuestion } from '@agent-workflow/shared'
import { eq, sql } from 'drizzle-orm'
import { monotonicFactory } from 'ulid'
import { insertInBatches, lastPerKey } from '@/platform/persistence/batchInsert'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { queryWrite } from '@/platform/persistence/queryHelpers'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'

type ClarifyRoundRow = PersistenceTables['clarifyRounds']['$inferSelect']

/** The board and the prompt read a round's entries back in id order; made in one millisecond, only these keep it. */
const nextEntryId = monotonicFactory()

function parseQuestions(json: string): ClarifyQuestion[] {
  try {
    const v = JSON.parse(json)
    return Array.isArray(v) ? (v as ClarifyQuestion[]) : []
  } catch {
    return []
  }
}

/** Graph role node read straight off the round row (RFC-162: reconcile only needs the ASKER —
 *  self → askingNodeId is the asking node; cross → askingNodeId is the questioner). The graph
 *  designer is no longer consulted by reconcile (scope deleted; designer handlers are manual). */
function graphForRound(round: ClarifyRoundRow) {
  return {
    askingNodeId: round.kind === 'self' ? round.askingNodeId : null,
    questionerNodeId: round.kind === 'cross' ? round.askingNodeId : null,
  }
}

/** RFC-128 P2-1 — tx-aware core of the board's per-round reconcile: upsert a
 *  round's desired handler entries onto the GIVEN transaction. Extracted so the
 *  per-question seal primitive (services/clarifySeal.ts) can reconcile INSIDE its own
 *  single atomic transaction (RFC-359: a `PersistenceTx`, both engines). Idempotent;
 *  preserves the manual overlay (override / confirmation / staged / sealed / audit) on
 *  existing rows.
 *
 *  RFC-162 归一: reconcile emits exactly ONE entry per question — the ASKER (self/questioner).
 *  The designer-by-default gate (per-question seal + scope + directive) is DELETED; a designer
 *  handler row is created only by a human reassign (adds an upstream/downstream reviser — see
 *  the board's `reassignTaskQuestion`) and is NEVER cleaned up by reconcile (reconcile is append-only
 *  for the asker rows; it must not touch the manually-added designer rows). The asker rows are
 *  UNCONDITIONAL (created lazily on first list / seal) and their `sealed_at` is stamped later by
 *  sealRoundQuestions. */
export async function reconcileRoundEntriesTx(
  tx: PersistenceTx,
  round: ClarifyRoundRow,
): Promise<void> {
  if (round.status === 'canceled' || round.status === 'abandoned') return
  const questions = parseQuestions(round.questionsJson)
  if (questions.length === 0) return
  const desired = reconcileDesiredEntries({
    kind: round.kind,
    questions,
    graph: graphForRound(round),
  })
  const now = Date.now()
  // RFC-359 W6-T25 —— 整轮的条目按批 upsert。这条路径是唯一挂在 **GET** `/api/tasks/:id/questions`
  // 上的写放大（看板每次轮询都 lazy-reconcile 一遍每一轮），而 cross 模式的问题数无界。
  //
  // 两条必须逐字保住的语义：
  //   · **同批重复冲突键**（一份 agent 输出里同一个 questionId 出现两次）——`onConflictDoUpdate`
  //     在 PostgreSQL 上不许一条语句改同一行两次，逐行写的语义则是「后写覆盖先写」；`lastPerKey`
  //     按冲突三元组保留最后一条，落库结果与逐行逐字相同。除 questionTitle 外，一轮里所有列都是
  //     轮级常量（sourceKind / roleKind / defaultTargetNodeId / iteration / loopIter 由 round 决定），
  //     所以「保留最后一条」与逐行的「首行插入 + 后续只改 set 列」在每一列上都同值。
  //   · **提问顺序**——看板按（创建时间，id）排，提示词按（下发时间，id）排，而一轮的条目共用同一毫秒，
  //     所以 id 必须单调才排得出 agent 提问的顺序（普通 `ulid()` 同毫秒内随机，三个问题只有六分之一的机会排对）。
  //     `lastPerKey` 保留首次出现的相对顺序；id 在压平**之后**才铸，免得给被丢弃的重复行白铸一个。
  const rows = lastPerKey(
    desired,
    (d) => `${round.intermediaryNodeRunId}\u0000${d.questionId}\u0000${d.roleKind}`,
  ).map((d) => ({
    id: nextEntryId(),
    taskId: round.taskId,
    originNodeRunId: round.intermediaryNodeRunId,
    questionId: d.questionId,
    questionTitle: d.questionTitle,
    sourceKind: d.sourceKind,
    roleKind: d.roleKind,
    iteration: round.iteration,
    loopIter: round.loopIter,
    defaultTargetNodeId: d.defaultTargetNodeId,
    sealedAt: null,
    createdAt: now,
    updatedAt: now,
  }))
  const { taskQuestions } = tablesOf(tx)
  await insertInBatches(tx, taskQuestions, rows, (batch) => {
    return queryWrite(
      tx
        .insert(taskQuestions)
        .values([...batch])
        .onConflictDoUpdate({
          target: [taskQuestions.originNodeRunId, taskQuestions.questionId, taskQuestions.roleKind],
          // Only refresh the graph-derived snapshot; never touch the manual overlay.
          // `excluded.*`（不是逐行字面量）：一条语句里每行要更新成**自己那行**的值。
          set: {
            defaultTargetNodeId: sql`excluded.${sql.identifier(taskQuestions.defaultTargetNodeId.name)}`,
            questionTitle: sql`excluded.${sql.identifier(taskQuestions.questionTitle.name)}`,
            updatedAt: sql`excluded.${sql.identifier(taskQuestions.updatedAt.name)}`,
          },
        }),
    )
  })
}

/** RFC-128 P2-2 — the question ids of a clarify round (located by its origin node-run id)
 *  that have been per-question sealed (any entry carries `sealed_at`). The quick-channel
 *  whole-round submit passes this as `lockedIds` to {@link mergeSealedAnswers} so a
 *  finalize never OVERWRITES an already-sealed answer (the control channel locked it).
 *  Empty for a round with no prior per-question seal → the quick channel stays byte-for-
 *  byte unchanged (golden-lock). */
export async function loadSealedQuestionIds(
  db: PersistenceDb,
  originNodeRunId: string,
): Promise<Set<string>> {
  const { taskQuestions } = tablesOf(db)
  const rows = await db
    .select({ questionId: taskQuestions.questionId, sealedAt: taskQuestions.sealedAt })
    .from(taskQuestions)
    .where(eq(taskQuestions.originNodeRunId, originNodeRunId))
  const out = new Set<string>()
  for (const r of rows) if (r.sealedAt !== null) out.add(r.questionId)
  return out
}
