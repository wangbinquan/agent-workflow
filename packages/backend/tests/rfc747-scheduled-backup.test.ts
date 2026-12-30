// RFC-747 (design §3.7): a scheduled backup is usually made once a day. A daemon that is restarted now and then would never
// gather three failures by counting alone, so the count goes on from what the backups themselves have recorded: here the
// attempt files and the archives in the backups folder. What the catalog of a hosted deployment says about its failures is
// locked in rfc370-hosted-backups.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { createLocalBackupCoordinator } from '@/modules/system-operations/application/backupOperations'
import type { BackupSnapshotPort } from '@/modules/system-operations/application/ports/backupOperations'
import { recordBackupAttempt } from '@/modules/system-operations/infrastructure/local/backupPublication'
import { createLocalBackupOperations } from '@/modules/system-operations/infrastructure/local/localBackupOperations'
import {
  createBackgroundJobOutcomes,
  jobOutcomeReporter,
  type FailingJob,
  type SeededFailures,
} from '@/platform/background/jobOutcomes'
import { startBackupScheduler } from '@/platform/background/providerBackupScheduler'
import { removeTempDirSync } from './fixtures/tempDir'
import { recordRounds } from './helpers/jobOutcomes'

const DAY_MS = 86_400_000
const FIRST_DAY = Date.UTC(2026, 0, 1)

describe('RFC-747: the scheduled backup of a daemon that is restarted now and then', () => {
  let appHome: string
  let clock: number
  let diskFull: boolean
  beforeEach(() => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-rfc747-backup-'))
    clock = FIRST_DAY
    diskFull = false
  })
  afterEach(() => removeTempDirSync(appHome))

  const snapshot: BackupSnapshotPort = {
    provider: 'sqlite',
    source: () => ({ generationId: null, pointerDigest: null }),
    async assemble(root) {
      if (diskFull) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      writeFileSync(join(root, 'db.sqlite'), 'content')
      return {
        manifest: null,
        members: { db: true, config: false, skillsFiles: 0, workflows: 0, worktrees: null },
        snapshotAt: null,
        sourceIntegrity: null,
        source: null,
        migration: null,
        pairedWith: null,
      }
    },
  }
  const coordinator = () =>
    createLocalBackupCoordinator(
      createLocalBackupOperations({
        appHome,
        snapshot: () => snapshot,
        checkpoint: async () => undefined,
        now: () => clock,
      }),
      { scheduledPreparation: false },
    )

  /** Starts a daemon in which `days` scheduled backups fall due; answers with what it lists after them. */
  async function daemonRuns(days: number): Promise<readonly FailingJob<'scheduled-backup'>[]> {
    const { backup, scheduledBackup } = coordinator()
    const outcomes = createBackgroundJobOutcomes<'scheduled-backup'>({ now: () => clock })
    const over = Promise.withResolvers<void>()
    // The interval is hours in the product: the records have long been read when the first backup falls due.
    let recorded: ReturnType<typeof backup.scheduledFailures> = Promise.resolve(null)
    let settled = 0
    const scheduler = startBackupScheduler({
      intervalMs: 1,
      outcomes: jobOutcomeReporter(outcomes, 'scheduled-backup'),
      recordedFailures: () => (recorded = backup.scheduledFailures()),
      createScheduledBackup: async () => {
        await recorded
        clock += DAY_MS
        await scheduledBackup()
      },
      onBackupSettled: () => {
        settled += 1
        if (settled < days) return
        scheduler.stop()
        over.resolve()
      },
    })
    if (days > 0) await over.promise
    scheduler.stop()
    await scheduler.awaitIdle()
    return outcomes.failing()
  }

  test('two failures, a restart and a third one are three, until a backup is made again', async () => {
    diskFull = true
    expect(await daemonRuns(2)).toMatchObject([{ job: 'scheduled-backup', failures: 2 }])
    expect(await daemonRuns(1)).toEqual([
      {
        job: 'scheduled-backup',
        failures: 3,
        firstFailedAt: FIRST_DAY + DAY_MS,
        lastFailedAt: FIRST_DAY + 3 * DAY_MS,
        reason: { code: 'ENOSPC', message: 'no space left on device' },
      },
    ])
    expect(await daemonRuns(0)).toMatchObject([{ failures: 3 }])

    diskFull = false
    expect(await daemonRuns(1)).toEqual([])
    expect(await daemonRuns(0)).toEqual([])

    // Whatever became of its file: the backup had been made.
    const made = readdirSync(join(appHome, 'backups')).find((name) => name.endsWith('.tar.gz'))!
    truncateSync(join(appHome, 'backups', made), 1)
    expect(await daemonRuns(0)).toEqual([])
    diskFull = true
    expect(await daemonRuns(1)).toMatchObject([{ failures: 1, firstFailedAt: clock }])
  })

  test('a backup that the end of the daemon cut short was interrupted, it did not fail', async () => {
    diskFull = true
    await daemonRuns(2)
    clock += DAY_MS
    recordBackupAttempt(appHome, {
      recordVersion: 1,
      backupId: `bkp_${ulid()}`,
      kind: 'scheduled',
      provider: 'sqlite',
      outcome: 'interrupted',
      phase: 'archived',
      fileName: null,
      startedAt: clock,
      endedAt: clock,
      writer: null,
      request: null,
      error: { code: 'backup-interrupted', message: 'the writer stopped' },
    })
    expect(await daemonRuns(0)).toMatchObject([
      { failures: 2, lastFailedAt: FIRST_DAY + 2 * DAY_MS },
    ])
  })

  test('a backup asked for by hand says nothing about the scheduled ones', async () => {
    diskFull = true
    await daemonRuns(1)
    await coordinator()
      .backup.request({ includeWorktrees: false, kind: 'manual' })
      .catch(() => undefined)
    expect(await daemonRuns(0)).toMatchObject([{ failures: 1 }])

    diskFull = false
    clock += DAY_MS
    await coordinator().backup.request({ includeWorktrees: false, kind: 'manual' })
    expect(await daemonRuns(0)).toMatchObject([{ failures: 1 }])
  })
})

test.each([
  { backup: 'is made', createScheduledBackup: async () => undefined, says: 'ended' },
  {
    backup: 'fails',
    createScheduledBackup: async () => {
      throw new Error('no space left on device')
    },
    says: 'failed: no space left on device',
  },
])(
  'RFC-747: a backup that $backup while the recorded failures are still being read comes after them',
  async ({ createScheduledBackup, says }) => {
    const recorded = Promise.withResolvers<SeededFailures | null>()
    const settled = Promise.withResolvers<void>()
    const rounds = recordRounds()
    const scheduler = startBackupScheduler({
      intervalMs: 1,
      outcomes: rounds,
      recordedFailures: () => recorded.promise,
      createScheduledBackup,
      onBackupSettled: settled.resolve,
    })
    await settled.promise
    scheduler.stop()
    recorded.resolve({ failures: 2, firstFailedAt: 1, lastFailedAt: 2, reason: null })
    await scheduler.awaitIdle()
    expect(rounds.reports).toEqual(['2 recorded', says])
  },
)
