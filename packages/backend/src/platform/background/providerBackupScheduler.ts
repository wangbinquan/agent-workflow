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
import type { JobOutcomeReporter, SeededFailures } from './jobOutcomes'

const log = createLogger('backupScheduler')

/** RFC-426: the deployment's scheduled backup; the scheduler only decides when it runs. */
export type ScheduledBackupRequester = () => Promise<unknown>

export interface BackupSchedulerOptions {
  createScheduledBackup: ScheduledBackupRequester
  /** <= 0 disables the backup tick (retention is the maintenance job's, unaffected). */
  intervalMs: number
  /** RFC-747: where each scheduled backup says how it went. */
  outcomes: Pick<JobOutcomeReporter, 'ended' | 'failed' | 'seed'>
  /** The failures since the last scheduled backup that was made, as recorded; read once, when the beat starts. */
  recordedFailures: () => Promise<SeededFailures | null>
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
    opts.outcomes.ended()
    return { stop: () => undefined, awaitIdle: () => Promise.resolve() }
  }
  // A daily backup would never gather three failures in a daemon that is restarted now and then: the count goes on from the
  // recorded ones. A backup that settles while they are read is told after them, and never waits for them itself.
  let counted = opts.recordedFailures().then(
    (failures) => {
      if (failures !== null) opts.outcomes.seed(failures)
    },
    (error: unknown) => {
      log.warn('failed scheduled backups could not be read; counting starts now', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  )
  let running = false // reentrancy guard: a slow backup must not overlap
  let stopped = false
  let active: Promise<void> | null = null
  const handle = setInterval(() => {
    if (stopped || running) return
    running = true
    const run = Promise.resolve()
      .then(async () => {
        await opts.createScheduledBackup()
        counted = counted.then(() => opts.outcomes.ended())
      })
      // RFC-716: the failed attempt is recorded by the backup use case (`backups/.attempts/`); this is the log line.
      .catch((err) => {
        log.warn('backup tick threw', { error: (err as Error).message })
        counted = counted.then(() => opts.outcomes.failed(err))
      })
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
      await counted
    },
  }
}
