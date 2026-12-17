// RFC-284 T22（审计 N26）——daemon 节奏注册表数值锁：收口承诺「数值不变」，
// 本表把收口当日的每个周期拍死；有意调参须改这里并在 commit 里说明。
import { describe, expect, test } from 'bun:test'
import { DAEMON_CADENCE } from '../src/platform/background/daemonCadence'

describe('RFC-284 T22 — DAEMON_CADENCE 数值锁', () => {
  test('与收口前逐字相等', () => {
    expect(DAEMON_CADENCE).toEqual({
      autoKill: 300_000,
      autoRepair: 300_000,
      stuckTaskScan: 300_000,
      // RFC-350 新增（非调参）：不活跃超时收割的巡检拍。阈值最细 1 小时，5 分钟
      // 一拍把判定延迟压在阈值的 8% 以内；DEFAULT OFF，关着时一次 IO 都不发。
      taskIdleTimeout: 300_000,
      orphanReconcile: 600_000,
      // RFC-349 修复新增（非调参）：周期孤儿对账的监督拍。循环按它醒来、醒来时才
      // 判断这一拍要不要真扫，于是 `periodicOrphanReconcileMs` 改动最迟一分钟生效；
      // 上面那条 600s 退化成「关着时的兜底睡眠」以外不再决定任何节奏。
      // 取值 = 该旋钮允许的最小正周期（settingsNumericBounds `positiveMin`）。
      orphanReconcileSupervisory: 60_000,
      // RFC-714 新增（恢复，非调参）：使命持久唤醒的扫描拍，RFC-395 II-b 删掉的 30 秒按同值恢复。
      developmentWakeSweep: 30_000,
      lifecycleInvariants: 3_600_000,
      worktreeGc: 3_600_000,
      fusionReconcile: 60_000,
      resourceLimits: 1_000,
      // RFC-712 新增（非调参）：webhook 暂存重放的拍，与事件中心同一秒。
      webhookSpoolReplay: 1_000,
      intentScratchGc: 3_600_000,
      tokenAuditGc: 3_600_000,
      // RFC-310 上传 TTL 回收；未接线的 wake sweep 已退役。
      developmentUploadGc: 3_600_000,
      // RFC-310 T71 新增（非调参）：终态 Mission 的 retention 执行，与其它 GC 同
      // 走 hourly 节拍。
      developmentRetentionSweep: 3_600_000,
      // RFC-310 OS：durable Event → Reaction driver 1Hz。
      digitalEmployeeOs: 1_000,
      // RFC-370 v3 V6 新增（非调参）：托管对象发布日志的恢复 / 回收拍（10 分钟，非 hourly）。
      hostedObjectRecovery: 600_000,
      // RFC-438 移入（非调参）：定时任务节拍，原 services/scheduledTaskScheduler.ts 的 SCHEDULE_TICK_MS。
      scheduledTasks: 30_000,
      // RFC-616 新增（非调参）：过程度量文本主题分析队列的认领拍，每拍至多处理一条。
      processInsight: 2_000,
      reviewExperiments: 2_000,
      // RFC-633 新增（非调参）：运行观测全量统计投影、回填、保留、提示合并、版本推送与后台统计任务的节拍。
      observationProjectionIdle: 1_000,
      observationProjectionSweep: 60_000,
      observationProjectionReview: 60_000,
      observationBackfill: 1_000,
      observationRetention: 3_600_000,
      observationHintMerger: 100,
      observationVersionPoller: 1_000,
      observationStatisticJobsIdle: 1_000,
      observationStatisticJobsPurge: 60_000,
    })
  })
})
