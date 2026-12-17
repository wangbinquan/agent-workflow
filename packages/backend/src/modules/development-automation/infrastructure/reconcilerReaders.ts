// RFC-310 PR-2 —— reconciler/recovery 的读侧辅助（T26/T30）。RFC-359 W4-B5：一份实现，两个 provider 共用。
//
// MissionStore port（fork D 交付）刻意只提供写路径与逐行读；本文件补几个
// 纯读查询：fact snapshot cells 读回、fence 扫描、prepared-effect 扫描、
// executionRef 反查、wake hint 去重、mission epoch 对拍。全部只读、无业务分支——
// 留在 infrastructure，经装配点注入。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, inArray, isNotNull, isNull, ne, notInArray } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { FactSnapshotReader } from '../application/ports/reconcilerPorts'
import type { FactCell } from '../domain/factCell'
import type { FactCellValue } from '../domain/facts'
import { TERMINAL_STATUSES } from '../domain/mission'

export function createFactSnapshotReader(db: PersistenceDb): FactSnapshotReader {
  return {
    async getCells(snapshotId) {
      const { developmentFactSnapshots } = tablesOf(db)
      const row = (
        await db
          .select({ cellsJson: developmentFactSnapshots.cellsJson })
          .from(developmentFactSnapshots)
          .where(eq(developmentFactSnapshots.id, snapshotId))
          .limit(1)
      )[0]
      if (row === undefined) return null
      return JSON.parse(row.cellsJson) as Record<string, FactCell<FactCellValue>>
    },
  }
}

/** transition_fence ≠ none 的 mission id（启动恢复扫描）。 */
export async function listFencedMissionIds(db: PersistenceDb): Promise<string[]> {
  const { developmentMissions } = tablesOf(db)
  return (
    await db
      .select({ id: developmentMissions.id })
      .from(developmentMissions)
      .where(ne(developmentMissions.transitionFence, 'none'))
  ).map((row) => row.id)
}

/** 仍有 prepared effect 的 mission id 及其行（epoch 过期失效扫描）。 */
export async function listPreparedEffectRows(
  db: PersistenceDb,
): Promise<{ readonly id: string; readonly missionId: string; readonly epoch: number }[]> {
  const { developmentEffects } = tablesOf(db)
  return await db
    .select({
      id: developmentEffects.id,
      missionId: developmentEffects.missionId,
      epoch: developmentEffects.epoch,
    })
    .from(developmentEffects)
    .where(eq(developmentEffects.state, 'prepared'))
}

/** PR-4 —— agent execution 终态回调的反查：executionRef → missionId。 */
export async function missionIdOfExecutionRef(
  db: PersistenceDb,
  executionRef: string,
): Promise<string | null> {
  const { developmentActionRuns, developmentAgentAttempts } = tablesOf(db)
  const row = (
    await db
      .select({ missionId: developmentActionRuns.missionId })
      .from(developmentAgentAttempts)
      .innerJoin(
        developmentActionRuns,
        eq(developmentAgentAttempts.actionRunId, developmentActionRuns.id),
      )
      .where(eq(developmentAgentAttempts.executionRef, executionRef))
      .limit(1)
  )[0]
  return row?.missionId ?? null
}

/** wake sweep 读侧：有未消费 wake hint 的 mission id（去重）。 */
export async function listUnconsumedWakeHintMissionIds(db: PersistenceDb): Promise<string[]> {
  const { developmentWakeHints } = tablesOf(db)
  const rows = await db
    .select({ missionId: developmentWakeHints.missionId })
    .from(developmentWakeHints)
    .where(isNull(developmentWakeHints.consumedAt))
  return [...new Set(rows.map((row) => row.missionId))]
}

/** 给定 mission 集合的当前 epoch（recovery 对拍 effect.epoch 用）。 */
export async function missionEpochsOf(
  db: PersistenceDb,
  missionIds: readonly string[],
): Promise<Map<string, number>> {
  if (missionIds.length === 0) return new Map()
  const { developmentMissions } = tablesOf(db)
  const rows = await db
    .select({ id: developmentMissions.id, epoch: developmentMissions.epoch })
    .from(developmentMissions)
    .where(inArray(developmentMissions.id, [...missionIds]))
  return new Map(rows.map((row) => [row.id, row.epoch]))
}

/**
 * RFC-714 —— 在途执行的使命（非终态）：当前动作（`current_action_run_id`）的**最新** attempt（按 rerun_seq、attempt_seq）为
 * claimed / running 且带 execution_ref。与 `collectAgentAttempt` 判定同一行（`agentActionOrchestrator.ts`），sweep 据此
 * 在终态通知丢失时重新推出收取；执行是否仍在跑由 `inFlightAttemptStillRunning` 只读地判（与收取同一个启动器）。
 */
export async function listInFlightAttempts(
  db: PersistenceDb,
): Promise<{ readonly missionId: string; readonly actionRunId: string }[]> {
  const { developmentMissions, developmentAgentAttempts } = tablesOf(db)
  const rows = await db
    .select({
      missionId: developmentMissions.id,
      actionRunId: developmentAgentAttempts.actionRunId,
      rerunSeq: developmentAgentAttempts.rerunSeq,
      attemptSeq: developmentAgentAttempts.attemptSeq,
      status: developmentAgentAttempts.status,
      executionRef: developmentAgentAttempts.executionRef,
    })
    .from(developmentMissions)
    .innerJoin(
      developmentAgentAttempts,
      eq(developmentAgentAttempts.actionRunId, developmentMissions.currentActionRunId),
    )
    .where(
      and(
        isNotNull(developmentMissions.currentActionRunId),
        // A terminal mission's reconcile never collects (it consumes hints and stops): a stale in-flight attempt left
        // by a cancel during a running action would be driven every tick, forever (implementation gate).
        notInArray(developmentMissions.status, [...TERMINAL_STATUSES]),
      ),
    )
  return inFlightOfLatestAttempts(rows)
}

/** One row of the current action's attempts of a non-terminal mission (`listInFlightAttempts`'s join). */
export interface CurrentActionAttemptRow {
  readonly missionId: string
  readonly actionRunId: string
  readonly rerunSeq: number
  readonly attemptSeq: number
  readonly status: string
  readonly executionRef: string | null
}

/**
 * RFC-714 — each mission's **latest** attempt (by rerun_seq, then attempt_seq; the row `collectAgentAttempt` collects)
 * when it is claimed / running with an execution; an earlier attempt that is still claimed never counts.
 */
export function inFlightOfLatestAttempts(
  rows: readonly CurrentActionAttemptRow[],
): { readonly missionId: string; readonly actionRunId: string }[] {
  const latest = new Map<string, CurrentActionAttemptRow>()
  for (const row of rows) {
    const seen = latest.get(row.missionId)
    if (
      seen === undefined ||
      row.rerunSeq > seen.rerunSeq ||
      (row.rerunSeq === seen.rerunSeq && row.attemptSeq > seen.attemptSeq)
    )
      latest.set(row.missionId, row)
  }
  return [...latest.values()]
    .flatMap((row) =>
      (row.status === 'claimed' || row.status === 'running') && row.executionRef !== null
        ? [{ missionId: row.missionId, actionRunId: row.actionRunId }]
        : [],
    )
    .sort((left, right) => left.missionId.localeCompare(right.missionId))
}
