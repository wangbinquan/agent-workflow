// RFC-213 PR-3 — scheduled-backup retention + scheduler side-effects.
//
// design/RFC-213-disaster-recovery/design.md §6.2 / §7 #7:
//   - KEEP a scheduled/auto backup iff within newest N OR newer than D days;
//     DELETE only when it fails BOTH. Manual + pre-* keep their newest N per family (RFC-311 C4).
//   - intervalMs=0 → the scheduler produces NOTHING (no timer, no files).
// RFC-716: the rules are the domain's `decideBackupRetention` over the receipt catalog (the platform's `pruneBackups`
// is gone); these cases plant receipt-less, unchecked archives, which keep today's treatment. The retention job itself
// (sweep + one-time check + decision) runs as the maintenance `backupPrune` job — `pruneLocalBackups` below.
//
// MUTATION CHECKS (manually verified):
//   - change the retention `!withinCount && !withinDays` to `||` → the
//     days-window scenario deletes backups it should keep → red.
//   - remove the `running` reentrancy guard → the source lock test reds.

import { recordRounds } from './helpers/jobOutcomes'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { startBackupScheduler } from '../src/platform/background/providerBackupScheduler'
import { tarGz } from '../src/platform/persistence/archive'
import {
  classifyBackupCatalogEntry,
  decideBackupRetention,
} from '../src/modules/system-operations/domain/backupOperation'
import {
  readBackupCatalogFacts,
  removeBackupArchive,
} from '../src/modules/system-operations/infrastructure/local/backupCatalog'
import { pruneLocalBackups } from '../src/modules/system-operations/infrastructure/local/localBackupPrune'

/** The retention decision over `dir` (a home's `backups/`), applied: what the job does after its sweep and checks. */
function pruneBackups(opts: {
  dir: string
  count: number
  days: number
  now: number
  maxTotalBytes?: number
  protectedKeepCount?: number
}): { deleted: string[]; kept: string[] } {
  const appHome = dirname(opts.dir)
  const decision = decideBackupRetention(
    readBackupCatalogFacts(appHome).map(classifyBackupCatalogEntry),
    {
      count: opts.count,
      days: opts.days,
      now: opts.now,
      ...(opts.maxTotalBytes === undefined ? {} : { maxTotalBytes: opts.maxTotalBytes }),
      ...(opts.protectedKeepCount === undefined
        ? {}
        : { protectedKeepCount: opts.protectedKeepCount }),
    },
  )
  for (const name of decision.delete) removeBackupArchive(appHome, name)
  return { deleted: [...decision.delete], kept: [...decision.keep] }
}

const tmps: string[] = []
/** A home's `backups/` directory (the catalog reads `<home>/backups`). */
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rfc213-ret-'))
  tmps.push(d)
  mkdirSync(join(d, 'backups'))
  return join(d, 'backups')
}

/** A real (tiny, intact) archive, so the retention job's one-time gzip check passes. */
async function mkArchive(dir: string, name: string, mtimeMs: number): Promise<void> {
  const source = mkdtempSync(join(tmpdir(), 'rfc213-ret-src-'))
  tmps.push(source)
  writeFileSync(join(source, 'manifest.json'), '{}')
  await tarGz(source, join(dir, name))
  utimesSync(join(dir, name), mtimeMs / 1000, mtimeMs / 1000)
}
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})

const DAY = 86_400_000
const NOW = 1_000_000_000_000

/** Create an empty backup file with a controlled mtime (ms since epoch). */
function mkBackup(dir: string, name: string, mtimeMs: number, bytes = 1): void {
  const p = join(dir, name)
  writeFileSync(p, 'x'.repeat(bytes))
  const secs = mtimeMs / 1000
  utimesSync(p, secs, secs)
}

function names(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.tar.gz'))
    .sort()
}

describe('pruneBackups retention policy (AC-6)', () => {
  test('count-based: with all backups old, keep the newest N scheduled ones', () => {
    const dir = tmp()
    for (let i = 0; i < 6; i++) mkBackup(dir, `scheduled-${i}.tar.gz`, NOW - (i + 10) * DAY)
    // days=1 so the day-window keeps nothing (all are 10+ days old) → count decides.
    pruneBackups({ dir, count: 3, days: 1, now: NOW })
    expect(names(dir)).toEqual(['scheduled-0.tar.gz', 'scheduled-1.tar.gz', 'scheduled-2.tar.gz'])
  })

  test('days-based: recent backups survive even beyond the count', () => {
    const dir = tmp()
    // 6 scheduled, ALL within the last 5 days.
    for (let i = 0; i < 6; i++) mkBackup(dir, `scheduled-${i}.tar.gz`, NOW - i * (DAY / 2))
    pruneBackups({ dir, count: 1, days: 30, now: NOW })
    // count=1 would keep only the newest, but days=30 keeps all 6.
    expect(names(dir).length).toBe(6)
  })

  test('manual + pre-restore + pre-migration backups are never auto-pruned', () => {
    const dir = tmp()
    mkBackup(dir, 'agent-workflow-1.tar.gz', NOW - 100 * DAY) // manual, ancient
    mkBackup(dir, 'pre-restore-1.tar.gz', NOW - 100 * DAY)
    mkBackup(dir, 'pre-migration-1.tar.gz', NOW - 100 * DAY)
    for (let i = 0; i < 4; i++) mkBackup(dir, `scheduled-${i}.tar.gz`, NOW - (i + 10) * DAY)
    pruneBackups({ dir, count: 1, days: 1, now: NOW })
    // Only scheduled rotate (keep newest 1); the 3 protected ones all survive.
    expect(names(dir)).toEqual([
      'agent-workflow-1.tar.gz',
      'pre-migration-1.tar.gz',
      'pre-restore-1.tar.gz',
      'scheduled-0.tar.gz',
    ])
  })

  test('never deletes the last backup on disk', () => {
    const dir = tmp()
    // A single ancient scheduled backup: count>=1 keeps the newest (idx 0) anyway,
    // and the never-to-0 belt also protects it.
    mkBackup(dir, 'scheduled-0.tar.gz', NOW - 999 * DAY)
    pruneBackups({ dir, count: 1, days: 1, now: NOW })
    expect(names(dir)).toEqual(['scheduled-0.tar.gz'])
  })
})

describe('impl-gate P2-6 — total-size cap over the rotatable set (AC-6)', () => {
  test('oldest rotatable backups fall to the cap; protected + newest survive', () => {
    const dir = tmp()
    // 4 scheduled × 100B (newest→oldest) + 1 protected × 1000B; all recent (days
    // keep them, count keeps them) — ONLY the cap can prune. Cap 250B ⇒ newest
    // two scheduled fit (200B), older two go. Protected is not even counted.
    mkBackup(dir, 'scheduled-1.tar.gz', NOW - 1 * DAY, 100)
    mkBackup(dir, 'scheduled-2.tar.gz', NOW - 2 * DAY, 100)
    mkBackup(dir, 'scheduled-3.tar.gz', NOW - 3 * DAY, 100)
    mkBackup(dir, 'scheduled-4.tar.gz', NOW - 4 * DAY, 100)
    mkBackup(dir, 'manual-keep.tar.gz', NOW - 30 * DAY, 1000)
    const res = pruneBackups({ dir, count: 10, days: 30, now: NOW, maxTotalBytes: 250 })
    expect(res.deleted.sort()).toEqual(['scheduled-3.tar.gz', 'scheduled-4.tar.gz'])
    expect(names(dir)).toEqual(['manual-keep.tar.gz', 'scheduled-1.tar.gz', 'scheduled-2.tar.gz'])
  })

  test('cap never deletes down to zero rotatable backups', () => {
    const dir = tmp()
    mkBackup(dir, 'scheduled-only.tar.gz', NOW - 1 * DAY, 500)
    const res = pruneBackups({ dir, count: 10, days: 30, now: NOW, maxTotalBytes: 100 })
    expect(res.deleted).toEqual([])
    expect(names(dir)).toEqual(['scheduled-only.tar.gz'])
  })

  test('cap 0 / undefined = off (existing behaviour untouched)', () => {
    const dir = tmp()
    mkBackup(dir, 'scheduled-1.tar.gz', NOW - 1 * DAY, 1000)
    mkBackup(dir, 'scheduled-2.tar.gz', NOW - 2 * DAY, 1000)
    const res = pruneBackups({ dir, count: 10, days: 30, now: NOW, maxTotalBytes: 0 })
    expect(res.deleted).toEqual([])
  })
})

describe('startBackupScheduler side-effects (AC-6)', () => {
  // RFC-311 C4 / 实现门 P2-1(变异 #19 曾整段删掉 boot prune 而 24 个用例全绿):
  // retention 必须 boot 就跑一次,且与「定时备份是否开启」「备份是否成功」全部
  // 解耦——生产上正是备份链路失败 + prune 挂在其成功分支后,攒出 59 个文件 / 2GB。
  // RFC-716: retention is the maintenance `backupPrune` job's (boot + hourly, decoupled from the ticker); the job body
  // is `pruneLocalBackups`, here on real archives (the job's one-time check reads each one).
  test('the retention job prunes protected families and the rotatable set on its own', async () => {
    const dir = tmp()
    const now = Date.now()
    for (let i = 0; i < 4; i += 1) {
      await mkArchive(dir, `pre-migration-p${i}.tar.gz`, now - (i + 40) * DAY)
      await mkArchive(dir, `scheduled-s${i}.tar.gz`, now - (i + 40) * DAY)
    }
    const result = await pruneLocalBackups({
      appHome: dirname(dir),
      retentionCount: 1,
      retentionDays: 1,
      maxTotalBytes: 0,
      protectedKeepCount: 2,
    })
    const left = names(dir)
    // protected 家族保最新 2 个;rotatable 按 count=1/days=1 收敛到最新 1 个。
    expect(left.filter((f) => f.startsWith('pre-migration-'))).toHaveLength(2)
    expect(left.filter((f) => f.startsWith('scheduled-'))).toHaveLength(1)
    expect(result).toMatchObject({ deleted: 5, kept: 3, excluded: 0, checked: 8 })
  })

  test('intervalMs=0 creates no timer and no backups', async () => {
    const dir = tmp()
    const rounds = recordRounds()
    let recordsRead = 0
    const handle = startBackupScheduler({
      createScheduledBackup: async () => undefined, // never used — the ticker never fires
      intervalMs: 0,
      outcomes: rounds,
      recordedFailures: async () => {
        recordsRead += 1
        return null
      },
    })
    // Give any (erroneously-scheduled) tick a chance to fire.
    await new Promise((r) => setTimeout(r, 60))
    let backups: string[] = []
    try {
      backups = readdirSync(join(dir, 'backups'))
    } catch {
      /* backups dir never created — good */
    }
    expect(backups.filter((f) => f.endsWith('.tar.gz'))).toEqual([])
    // RFC-747: switched off, it fails at nothing any more, whatever its records hold.
    expect(rounds.reports).toEqual(['ended'])
    expect(recordsRead).toBe(0)
    expect(() => handle.stop()).not.toThrow()
  })

  test('the scheduler ticker carries a reentrancy guard (source lock)', () => {
    // A slow createBackup must not overlap itself. Behavioural timing is flaky, so
    // lock the invariant at the source (same class as the sibling tickers).
    const src = readFileSync(
      resolve(import.meta.dir, '..', 'src', 'platform', 'background', 'providerBackupScheduler.ts'),
      'utf-8',
    )
    const schedulerStart = src.indexOf('export function startBackupScheduler(')
    expect(schedulerStart).toBeGreaterThanOrEqual(0)
    const nextExport = src.indexOf('\nexport ', schedulerStart + 1)
    const scheduler = src.slice(schedulerStart, nextExport === -1 ? undefined : nextExport)
    expect(scheduler.includes('let running = false')).toBe(true)
    expect(scheduler.includes('if (stopped || running) return')).toBe(true)
  })
})

// RFC-311 (proposal C4) — protected 家族(manual `agent-workflow-*` 与各
// `pre-*` 家族)开始真正轮换:各自保留最新 N 个,0/未配置 = 历史行为不清理。
// 生产曾累积 59 个文件 / 2GB pre-migration tarball(审计 L3-2)。
describe('pruneBackups protectedKeepCount (RFC-311 C4)', () => {
  test('each protected family independently keeps its newest N; rotatable set untouched by the knob', () => {
    const dir = tmp()
    for (let i = 0; i < 4; i += 1) {
      mkBackup(dir, `agent-workflow-m${i}.tar.gz`, NOW - (i + 1) * DAY)
      mkBackup(dir, `pre-migration-p${i}.tar.gz`, NOW - (i + 1) * DAY)
    }
    mkBackup(dir, 'pre-restore-r0.tar.gz', NOW - DAY)
    mkBackup(dir, 'scheduled-s0.tar.gz', NOW - DAY)
    pruneBackups({ dir, count: 5, days: 30, now: NOW, protectedKeepCount: 2 })
    expect(names(dir)).toEqual([
      'agent-workflow-m0.tar.gz',
      'agent-workflow-m1.tar.gz',
      'pre-migration-p0.tar.gz',
      'pre-migration-p1.tar.gz',
      'pre-restore-r0.tar.gz',
      'scheduled-s0.tar.gz',
    ])
  })

  test('0 / undefined keeps the historical never-auto-prune behavior for protected backups', () => {
    const dir = tmp()
    for (let i = 0; i < 4; i += 1) {
      mkBackup(dir, `agent-workflow-m${i}.tar.gz`, NOW - (i + 20) * DAY)
      mkBackup(dir, `pre-migration-p${i}.tar.gz`, NOW - (i + 20) * DAY)
    }
    pruneBackups({ dir, count: 1, days: 1, now: NOW })
    expect(names(dir)).toHaveLength(8)
    pruneBackups({ dir, count: 1, days: 1, now: NOW, protectedKeepCount: 0 })
    expect(names(dir)).toHaveLength(8)
  })

  test('never deletes the last backup on disk even when the family cap says so', () => {
    const dir = tmp()
    mkBackup(dir, 'pre-migration-only.tar.gz', NOW - 100 * DAY)
    // protectedKeepCount=1 keeps it anyway; use a second stale one to prove the
    // guard: cap 1 would delete the older, keeping exactly one file.
    mkBackup(dir, 'pre-migration-older.tar.gz', NOW - 200 * DAY)
    pruneBackups({ dir, count: 1, days: 1, now: NOW, protectedKeepCount: 1 })
    expect(names(dir)).toEqual(['pre-migration-only.tar.gz'])
  })
})
