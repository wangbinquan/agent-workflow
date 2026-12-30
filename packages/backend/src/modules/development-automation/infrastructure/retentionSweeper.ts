// RFC-310 T71 —— retention 的消费者（design §10.4 步骤 5 / §11.5）。
//
// `AutomationPolicy.retention.*TtlDays` 从 PR-1a 起就在 schema 里、设置页也能改，
// 却**一个消费者都没有**：终态 Mission 的证据与台账只增不减，而策略字段让人误以为
// 它在生效。这里补上消费者。
//
// ## 这一版做什么、不做什么（判断依据写在这里，别只看代码）
//
// **做**：
//   - `development_agent_attempts`：终态 Mission 且超过 `attemptLedgerTtlDays` 的
//     **已结算** attempt 行直接删。它是本模块增长最快的表（每次重试一行），而终态
//     Mission 再也不会 collect，删行不影响任何活路径。
//   - `development_bundle_refs`：超过 `requirementBundleTerminalTtlDays` 的行标
//     `retention_state='expired'`。**标记不是删除**——它可逆、可见，让「有多少证据
//     已过保留期」成为运维看得见的数，而不是一个零消费者的策略字段。
//
// **不做：删 evidence blob / bundle manifest。** 这不是工程量问题，是**判据缺失**：
// blob 内容寻址、跨 bundle 共享，而本仓当前**没有完整的引用索引**——
//   ① pipeline evidence bundle 直接写 EvidenceStore，没有任何 DB 指针行；
//   ② attempt 的 `pre_snapshot_ref` 只被 attempt 行引用；
//   ③ `development_bundle_refs` 只覆盖 requirement 那一族。
// 在这种前提下写删 blob 的 sweeper，等于**按猜测删除证据**，而这些证据正是 blocked
// 诊断与审计要用的。正解是先建一张覆盖全部生产者的引用表（owner_kind/owner_id →
// evidence_ref），零引用才可清；存量无法回填的部分标 legacy 永不清扫。那是独立一
// 波的工作量，plan.md 已如实登记。
//
// 单轮有上限：大库上一次全表扫会把 hourly 维护变成一次停顿。
//
// RFC-359 W4-D12：一份实现，两个 provider 共用。删 attempt / 标 bundle 指针各是**一条**带子查询的语句 +
// RETURNING 计数（两引擎同形），不再先取 id 列表再按 id 删——id 列表当绑定参数在大 Mission 上会撞
// 绑定参数上限，且多一趟往返。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, count, eq, inArray, isNotNull } from 'drizzle-orm'

import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { automationPolicyContentSchema } from '../domain/automationPolicy'

const DAY_MS = 24 * 60 * 60 * 1000

/** 单轮处理的终态 Mission 上限。 */
export const RETENTION_SWEEP_MISSION_LIMIT = 200

export interface RetentionSweepResult {
  /** 本轮检视的终态 Mission 数。 */
  readonly missionsScanned: number
  /** 删掉的已结算 attempt 行数。 */
  readonly prunedAttempts: number
  /** 本轮新标为 expired 的 bundle 指针行数。 */
  readonly markedBundleRefs: number
  /**
   * 累计处于 expired 的指针行——它们等的是「引用索引到位后才能安全清扫 blob」，
   * 报出来是为了让这笔债有个数字，而不是沉默地涨。
   */
  readonly expiredBundleRefsPending: number
  /** RFC-747：第一条读不到策略、因此原样留下的 Mission。 */
  readonly failure?: MaintenancePieceFailure
}

interface PolicyRetention {
  readonly requirementBundleTerminalTtlDays: number
  readonly attemptLedgerTtlDays: number
}

/** 策略内容读侧：与 admission/reconciler 同一个来源，避免第二份解析口径。 */
export interface RetentionPolicyReader {
  getPolicyRevisionContent(policyId: string, revision: number): Promise<unknown | null>
}

async function readRetention(
  reader: RetentionPolicyReader,
  policyId: string,
  policyRevision: number,
): Promise<PolicyRetention> {
  const raw = await reader.getPolicyRevisionContent(policyId, policyRevision)
  const parsed = automationPolicyContentSchema.safeParse(raw)
  if (!parsed.success)
    throw new Error(`revision ${policyRevision} of policy ${policyId} is missing or not valid`)
  return parsed.data.retention
}

export async function sweepDevelopmentRetention(
  db: PersistenceDb,
  reader: RetentionPolicyReader,
  now: number,
  limit: number = RETENTION_SWEEP_MISSION_LIMIT,
): Promise<RetentionSweepResult> {
  const {
    developmentMissions,
    developmentActionRuns,
    developmentAgentAttempts,
    developmentBundleRefs,
  } = tablesOf(db)
  const missions = await db
    .select({
      id: developmentMissions.id,
      terminalAt: developmentMissions.terminalAt,
      policyId: developmentMissions.policyId,
      policyRevision: developmentMissions.policyRevision,
    })
    .from(developmentMissions)
    .where(isNotNull(developmentMissions.terminalAt))
    .orderBy(developmentMissions.terminalAt)
    .limit(limit)

  let failure: MaintenancePieceFailure | undefined
  const readPolicies = new Map<string, PolicyRetention | null>()
  /** `null`：没有策略，或策略读不到——后一种原样留下这条 Mission（跳过好过按默认值删东西），并记下是哪一条。 */
  const retentionOf = async ({
    id,
    policyId,
    policyRevision,
  }: (typeof missions)[number]): Promise<PolicyRetention | null> => {
    if (policyId === null || policyRevision === null) return null
    const key = `${policyId}@${policyRevision}`
    const known = readPolicies.get(key)
    if (known !== undefined) return known
    let retention: PolicyRetention | null = null
    try {
      retention = await readRetention(reader, policyId, policyRevision)
    } catch (error) {
      failure ??= maintenancePieceFailure(id, error)
    }
    readPolicies.set(key, retention)
    return retention
  }
  let prunedAttempts = 0
  let markedBundleRefs = 0

  for (const mission of missions) {
    if (mission.terminalAt === null) continue
    const retention = await retentionOf(mission)
    if (retention === null) continue
    const age = now - mission.terminalAt

    if (age > retention.attemptLedgerTtlDays * DAY_MS) {
      // 只删**已结算**的 attempt：终态 Mission 理论上不该还有在途行，但真有的话
      // 那是需要有人看的异常，不该被保留期清理顺手抹掉。RETURNING 给出进 hourly 日志的计数。
      const runIds = db
        .select({ id: developmentActionRuns.id })
        .from(developmentActionRuns)
        .where(eq(developmentActionRuns.missionId, mission.id))
      const pruned = await db
        .delete(developmentAgentAttempts)
        .where(
          and(
            inArray(developmentAgentAttempts.actionRunId, runIds),
            isNotNull(developmentAgentAttempts.settledAt),
          ),
        )
        .returning({ id: developmentAgentAttempts.id })
      prunedAttempts += pruned.length
    }

    if (age > retention.requirementBundleTerminalTtlDays * DAY_MS) {
      const marked = await db
        .update(developmentBundleRefs)
        .set({ retentionState: 'expired' })
        .where(
          and(
            eq(developmentBundleRefs.missionId, mission.id),
            eq(developmentBundleRefs.retentionState, 'active'),
          ),
        )
        .returning({ id: developmentBundleRefs.id })
      markedBundleRefs += marked.length
    }
  }

  const pending = (
    await db
      .select({ n: count() })
      .from(developmentBundleRefs)
      .where(eq(developmentBundleRefs.retentionState, 'expired'))
  )[0]

  return {
    missionsScanned: missions.length,
    prunedAttempts,
    markedBundleRefs,
    expiredBundleRefsPending: Number(pending?.n ?? 0),
    failure,
  }
}
