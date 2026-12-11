// RFC-686 (RFC-294 S15 batch 6b) — the review badge's read model count, moved verbatim from HEAD 302cefa's
// `infrastructure/review.ts`: one SQL statement, no decision, so it stays in infrastructure (the badge use case is
// `application/humanGateBadges.ts`, which reaches it through the `HumanGateBadgeReadModel` the route adapter builds). Its
// own file keeps it apart from the route store: the adapter loads it alone, with one deferred import, as HEAD's badge
// loaded `review.ts`.
import { and, count, eq, exists, gt, notExists, or, sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { alias } from '@/platform/persistence/tableAlias'
import type { HumanGateBadgeViewer } from '../../application/ports/humanGateBadgeReadModel'
import type { HumanGateBadgeTaskScope } from '../taskExecutionParticipantBindings'

/**
 * RFC-311 — badge predicates and RFC-395 subject projection stay in one SQL statement. Mirrors the pending
 * branch of `listReviewSummaries` predicate-for-predicate:
 *   dv.decision='pending'                       (partial idx_doc_versions_pending_created)
 *   latest pending version per (run, port)      (NOT EXISTS newer pending sibling)
 *   run exists ∧ status='awaiting_review'       (awaitingReview requirement)
 *   task exists ∧ status ∉ TERMINAL             (RFC-202 T6 zombie filter)
 *   task subject projects a name               (deleted authored workflow stays hidden)
 * plus route-level per-actor visibility (task visibility or a review-node
 * assignment) applied before counting. The oracle test (rfc311-badge-counts)
 * locks this count to the list+filter pipeline's length.
 *
 * RFC-483: this is the human-gate badge read model's review count. It owns the joint projection (RFC-294 design §3.3): the
 * rows are collaboration's, the task scope conditions are task-execution's, handed over through the participant bindings;
 * the viewer is picked by the badge use case (application/humanGateBadges.ts).
 */
export async function countPendingReviews(
  db: PersistenceDb,
  taskScope: HumanGateBadgeTaskScope,
  viewer: HumanGateBadgeViewer,
): Promise<number> {
  const { reviewNodeReviewers } = tablesOf(db)
  const { docVersions } = tablesOf(db)
  // RFC-359 AC-11 —— 这条端点原本打**三次串行往返**：①主 join 捞出全部待审行，
  // ②`visibleTaskIds(...)` 按 taskId 列表查可见性，③`chunkedAll` 查指派表；再在 JS 里
  // 归并去重计数。三段在 SQLite 上几乎免费（进程内、每条 ~0μs），在 PostgreSQL 上每段
  // 都是一次真实往返——实测该端点 SQLite P95 1.80ms / PG 7.33ms，差值 +5.5ms ≈ 3 × RTT，
  // 且**不随行数放大**，即代价来自往返次数而非查询本身。
  //
  // RFC-395 II-a: subject naming joins the existing predicates through the owner port;
  // preserve HEAD's one SQL count and exclude deleted authored workflows.
  // 判据逐字不变（RFC-340：徽标数 = 任务可见 ∪ 节点被指派）：
  //   · 可见性 = `canReadAllTasks ? 恒真 : (owner 是我 OR 我在 task_collaborators 里)`
  //     —— 与 `taskAuthorization.visibleIds` 同一判据；原实现按 500 分块只是为了绕开
  //     `IN (…)` 的绑定参数上限，不传列表就不需要分块，谓词下推后语义相同。
  //   · 指派 = `EXISTS(review_node_reviewers WHERE taskId/reviewNodeId 与本行相等 AND 我是评审人)`
  //     —— 原实现按 `${taskId}:${reviewNodeId}` 配对，相关子查询与之等价。
  // 顺带去掉「把所有匹配行搬进 JS 再数一遍」——RFC-311 的注释一直声称这里是
  // indexed count(*) 形状，此前并不是。
  const newer = alias(docVersions, 'dv_newer')
  const conditions = [
    eq(docVersions.decision, 'pending'),
    notExists(
      db
        .select({ one: sql`1` })
        .from(newer)
        .where(
          and(
            eq(newer.reviewNodeRunId, docVersions.reviewNodeRunId),
            eq(newer.sourcePortName, docVersions.sourcePortName),
            eq(newer.decision, 'pending'),
            gt(newer.versionIndex, docVersions.versionIndex),
          ),
        ),
    ),
  ]
  if (viewer.kind === 'task-member') {
    // 只有按任务成员计（actor 存在**且**不能读全部任务）时才需要收窄；看全部任务时
    // 原 `visibleIds` 的可见性谓词恒真，此处同样不加条件（少一层无谓的 OR）。
    conditions.push(
      or(
        // 可见性判据取自共享持久化词汇 `db/taskVisibility`——与 `taskAuthorization.visibleIds`
        // 同一份代码，这里只是把它下推进本条语句（AC-11：省掉「先捞列表再问一次」的那次往返）。
        taskScope.taskGateVisibleCondition(db, docVersions.taskId, {
          userId: viewer.userId,
          canReadAllTasks: false,
        }),
        exists(
          db
            .select({ one: sql`1` })
            .from(reviewNodeReviewers)
            .where(
              and(
                eq(reviewNodeReviewers.taskId, docVersions.taskId),
                eq(reviewNodeReviewers.reviewNodeId, docVersions.reviewNodeId),
                eq(reviewNodeReviewers.reviewerUserId, viewer.userId),
              ),
            ),
        ),
      )!,
    )
  }
  conditions.push(
    taskScope.nodeRunStatusCondition(db, docVersions.reviewNodeRunId, 'awaiting_review'),
  )
  conditions.push(taskScope.taskGateOpenCondition(db, docVersions.taskId, false, true))
  const counted = await db
    // RFC-349：必须走 drizzle 的 `count()`（= ``sql`count(*)`.mapWith(Number)``）。
    // 裸 `sql<number>\`count(*)\`` 在 PostgreSQL 上没有 mapper——`count(*)` 是 int8，
    // 驱动按规范原样交回**字符串**，于是同一段代码在两个引擎上类型不同。
    .select({ total: count() })
    .from(docVersions)
    .where(and(...conditions))
  return counted[0]?.total ?? 0
}
