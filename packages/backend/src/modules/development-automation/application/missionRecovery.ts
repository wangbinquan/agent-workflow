// RFC-310 PR-2 T30 —— daemon 启动恢复扫描（design.md §11.4 的 PR-2 覆盖面）。
//
// 三类悬挂状态的收束，全部走与正常路径**相同**的机制（定时/恢复没有专用
// 逻辑，design §2.6）：
//   1. fence 悬挂（cancel/handoff-pending）→ 重跑 reconcile 的 settle 路径；
//   2. epoch 过期的 prepared effect → invalidate（fence/upgrade 已把旧
//      continuation 摘除，它们准备的副作用不得再派发）；
//   3. 到期的 deferred wake → reconcile → fireWake（ordinal 语义由 domain/deferredWake
//      保证：early/重启都不清零）；reconcile 失败的唤醒仍然到期（RFC-747）。
// Agent attempt 的 interrupted 结算属 task-execution 联动，归 PR-4 T51。
// RFC-714（实现门）：一个使命的失败不结束整轮恢复——逐个记下、继续，整轮结束后合并抛出（句柄记日志，下一拍恢复仍到期、重试）。

import { runMissionReconcile, type ReconcileDeps } from './missionReconciler'
import {
  createMissionPassFailures,
  type MissionDriveOptions,
  type MissionDriveOutcome,
} from './missionDriver'

export interface RecoveryReaders {
  listFencedMissionIds(): Promise<string[]>
  listPreparedEffectRows(): Promise<
    {
      readonly id: string
      readonly missionId: string
      readonly epoch: number
    }[]
  >
  missionEpochsOf(missionIds: readonly string[]): Promise<Map<string, number>>
}

export interface RecoveryReport {
  readonly settledFences: number
  readonly pendingFences: number
  readonly invalidatedEffects: number
  readonly firedWakes: number
}

export async function recoverMissions(
  deps: ReconcileDeps,
  readers: RecoveryReaders,
  /** RFC-714: the composition's single-flight drive. */
  drive: (missionId: string, options?: MissionDriveOptions) => Promise<MissionDriveOutcome>,
  /**
   * RFC-714: the `development-wake` tick's admitted-work signal. Aborted (a freeze or a shutdown closed the admission),
   * recovery stops before the next mission and each drive stops between steps; the next start recovers again.
   */
  signal?: AbortSignal,
): Promise<RecoveryReport> {
  const now = deps.now()
  const failures = createMissionPassFailures('mission recovery')
  let settledFences = 0
  let pendingFences = 0
  let invalidatedEffects = 0
  let firedWakes = 0
  const driveOptions = signal === undefined ? {} : { signal }

  // 1) epoch 过期的 prepared effects（先于 fence settle——settle 会重扫剩余行）。
  const prepared = await readers.listPreparedEffectRows()
  const epochs = await readers.missionEpochsOf(prepared.map((row) => row.missionId))
  for (const row of prepared) {
    if (signal?.aborted === true) break
    const currentEpoch = epochs.get(row.missionId)
    if (currentEpoch !== undefined && row.epoch < currentEpoch) {
      const invalidated = await failures.each(row.missionId, async () => {
        await deps.store.invalidateEffect(row.id, now)
        return true
      })
      if (invalidated === true) invalidatedEffects += 1
    }
  }

  // 2) fence 悬挂：同一 reconcile settle 路径收束。分类这一步是单次 reconcile（不经单飞；与并发 drive 的竞争由
  //    settle 的 OCC 兜住，输家不改任何东西），之后的推进经组合的单飞 drive。
  for (const missionId of await readers.listFencedMissionIds()) {
    if (signal?.aborted === true) break
    await failures.each(missionId, async () => {
      const outcome = await runMissionReconcile(deps, missionId)
      if (outcome.kind === 'fence-settled') {
        settledFences += 1
        await drive(missionId, driveOptions)
      } else if (outcome.kind === 'fence-pending') pendingFences += 1
    })
  }

  // 3) 到期 wake：走正常 reconcile，走通后 fire（ordinal 不清零）。
  for (const wake of await deps.store.listDueWakes(now)) {
    if (signal?.aborted === true) break
    if (failures.has(wake.missionId)) continue
    await failures.each(wake.missionId, async () => {
      await drive(wake.missionId, driveOptions)
      if (await deps.store.fireWake(wake.id, now)) firedWakes += 1
    })
  }

  failures.settle()
  return { settledFences, pendingFences, invalidatedEffects, firedWakes }
}
