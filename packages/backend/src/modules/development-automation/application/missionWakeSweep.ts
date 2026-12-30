// RFC-310 PR-3 —— 30s 级 wake sweep（daemon 定时面）。
//
// 与 missionRecovery 第 3 步同一机制（定时/恢复没有专用逻辑，design §2.6）：
//   1. 到期 durable wake：先推进使命，推进走通了才 fireWake（armed→fired CAS）用掉它——
//      推进失败、或守护进程中途退出的，唤醒仍然到期，下一拍与下一次启动都会再试（RFC-747）；
//   2. 未消费 wake hint（外部事件提示）：逐 mission reconcile 一轮，hint 由
//      reconcile 顶部 consumeWakeHints 消费。
// resumeAt NULL 的 wake 永不因时间 due（listDueWakes 语义），平台渠道
// awaiting-answers 的 wait-wake 不会被这里空转。
//
// RFC-714：RFC-395 II-b 删掉它的生产调用方之后，到期的延迟唤醒与 webhook / 观察者 / 驱动记下的提示再无人消费；
// `development-wake` 句柄恢复调用它（每 30 秒）。另扫第 3 类：
//   3. 当前动作的最新 attempt 仍为 claimed / running 且带执行引用的使命——终态通知因冻结、割接或重启丢失时，从持久的
//      attempt 行重新推出：先经收取所用的启动器（agent 或 script）只读地看执行状态，仍在跑就跳过（一条不写）；已终态或已不存在才 drive（收取）。
//      直接 drive 仍在跑的使命并不只读：reconcile 在收取得到 still-running 之后照常走规则，每次都记一条新的等待决定、
//      一份事实快照并推进 revision（实测每拍 3 条写），30 秒一拍就是无界增长，并会关上迁入代次的回滚窗口。
// 每个 drive 经组合的单飞（同一使命同一时刻只推进一次），并遵守句柄的停止信号：被中止时在步与步之间停下、记提示。
// 一个使命的失败不结束整轮（实现门）：失败逐个记下、继续下一个使命，整轮结束后合并抛出，由句柄记日志；到期唤醒的使命下一拍重试。

import { inFlightAttemptStillRunning } from './agentActionOrchestrator'
import {
  createMissionPassFailures,
  type MissionDriveOptions,
  type MissionDriveOutcome,
} from './missionDriver'
import type { ReconcileDeps } from './missionReconciler'

export interface WakeSweepReaders {
  listUnconsumedWakeHintMissionIds(): Promise<string[]>
  /** RFC-714: missions whose current action's latest attempt is claimed / running with an execution, and that action run. */
  listInFlightAttempts(): Promise<
    readonly { readonly missionId: string; readonly actionRunId: string }[]
  >
}

export async function sweepMissionWakes(
  deps: ReconcileDeps,
  readers: WakeSweepReaders,
  options: {
    readonly drive: (
      missionId: string,
      options?: MissionDriveOptions,
    ) => Promise<MissionDriveOutcome>
    readonly signal?: AbortSignal
  },
): Promise<{ reconciled: number }> {
  const failures = createMissionPassFailures('mission wake sweep')
  const reconciled = await sweepPass(deps, readers, options, failures)
  failures.settle()
  return { reconciled }
}

async function sweepPass(
  deps: ReconcileDeps,
  readers: WakeSweepReaders,
  options: Parameters<typeof sweepMissionWakes>[2],
  failures: ReturnType<typeof createMissionPassFailures>,
): Promise<number> {
  const now = deps.now()
  const signal = options.signal
  let reconciled = 0
  for (const wake of await deps.store.listDueWakes(now)) {
    if (signal?.aborted === true) return reconciled
    // A mission can have several due wakes: it is tried once in a pass.
    if (failures.has(wake.missionId)) continue
    const outcome = await failures.each(wake.missionId, async () => {
      const driven = await options.drive(wake.missionId, { signal })
      await deps.store.fireWake(wake.id, now)
      return driven
    })
    if (outcome !== undefined) reconciled += 1
  }
  const driven = new Set<string>()
  for (const missionId of await readers.listUnconsumedWakeHintMissionIds()) {
    if (signal?.aborted === true) return reconciled
    driven.add(missionId)
    const outcome = await failures.each(missionId, () => options.drive(missionId, { signal }))
    if (outcome !== undefined && outcome.stop !== 'not-found') reconciled += 1
  }
  for (const { missionId, actionRunId } of await readers.listInFlightAttempts()) {
    if (signal?.aborted === true) return reconciled
    if (driven.has(missionId)) continue
    const outcome = await failures.each(missionId, async () => {
      // Read-only: an execution still running is left alone (its terminal notice or a later pass collects it). Asked of
      // the launcher collect would ask (an agent action's or a script action's), so the probe and the collect never
      // disagree.
      if (await inFlightAttemptStillRunning(deps, actionRunId)) return null
      driven.add(missionId)
      return await options.drive(missionId, { signal })
    })
    if (outcome !== undefined && outcome !== null && outcome.stop !== 'not-found') reconciled += 1
  }
  return reconciled
}
