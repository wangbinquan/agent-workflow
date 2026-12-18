// RFC-213/RFC-349 — the scheduled backup ticker.
//
// - startBackupScheduler: an interval ticker (reentrancy-guarded, like the GC /
//   orphan-reconcile loops) that fires the deployment's scheduled backup.
//   RFC-426: what a scheduled backup is and where it goes belongs to System
//   Operations (`SystemOperationsModule.scheduledBackup`); this file only keeps
//   the beat.
// - RFC-716: retention (which archives to keep) and the pre-migration copy
//   policy moved to System Operations (`domain/backupOperation.ts`,
//   `application/backupOperations.ts`); retention runs as the maintenance
//   `backupPrune` job at boot and hourly whatever the interval, and the ticker
//   wakes it after each scheduled backup settles. Platform keeps the timer.

import { createLogger } from '@/platform/logging/logger'
import {
  checkpointSqliteWal,
  runSqliteWalCheckpointTick,
} from '@/platform/persistence/sqlite/systemMaintenanceOperations'

const log = createLogger('backupScheduler')

/** RFC-426: the deployment's scheduled backup; the scheduler only decides when it runs. */
export type ScheduledBackupRequester = () => Promise<unknown>

export interface BackupSchedulerOptions {
  createScheduledBackup: ScheduledBackupRequester
  /** <= 0 disables the backup tick (retention is the maintenance job's, unaffected). */
  intervalMs: number
  /** Wake the retention job after a scheduled backup settles (success or failure). */
  onBackupSettled?: () => void
}

export interface BackupSchedulerHandle {
  stop: () => void
}

/** Start the periodic backup ticker. intervalMs <= 0 disables it. */
export function startBackupScheduler(
  opts: BackupSchedulerOptions,
): BackupSchedulerHandle & { awaitIdle: () => Promise<void> } {
  if (!opts.intervalMs || opts.intervalMs <= 0) {
    return { stop: () => undefined, awaitIdle: () => Promise.resolve() }
  }
  let running = false // reentrancy guard: a slow backup must not overlap
  let stopped = false
  let active: Promise<void> | null = null
  const handle = setInterval(() => {
    if (stopped || running) return
    running = true
    const run = Promise.resolve()
      .then(async () => {
        await opts.createScheduledBackup()
      })
      // RFC-716: the failed attempt is recorded by the backup use case (`backups/.attempts/`); this is the log line.
      .catch((err) => log.warn('backup tick threw', { error: (err as Error).message }))
      .finally(() => {
        // A fresh backup is exactly when the family caps want re-applying, and
        // it must survive a failed backup — hence `finally`, not the then-path.
        try {
          opts.onBackupSettled?.()
        } catch (err) {
          log.warn('post-backup retention wake threw', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
        running = false
        if (active === run) active = null
      })
    active = run
  }, opts.intervalMs)
  ;(handle as { unref?: () => void }).unref?.()
  return {
    stop: () => {
      stopped = true
      clearInterval(handle)
    },
    async awaitIdle() {
      while (active !== null) await active
    },
  }
}

/** RFC-213 G4c — one `wal_checkpoint(TRUNCATE)` on the live DB. Exported so the
 *  truncation behaviour is unit-tested directly (the ticker is just a timer). */
export const checkpointWal = checkpointSqliteWal

/** One checkpoint tick. Returns what it did so the behaviour is testable
 *  without waiting on a timer.
 *
 *  实现门 P0-2:备份持有的只读快照会让 `wal_checkpoint(TRUNCATE)` 阻塞满
 *  `busy_timeout`(5 秒,实测 5310ms),而它跑在 daemon 的同步主连接上 ⇒ 全站冻结
 *  5 秒。快照期间直接跳过这一拍:WAL 多长 10 分钟无害,冻结 5 秒不可接受。 */
export const runWalCheckpointTick = runSqliteWalCheckpointTick
