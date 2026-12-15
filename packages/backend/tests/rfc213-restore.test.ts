import { appendSqliteSuccessor } from './helpers/epoch2SqliteSuccessor'
import { createInMemoryDb } from '@/db/client'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { parseGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { composeRepositoryBackupPreparation } from '@/bootstrap/repositoryBackupPreparation'
// RFC-213 PR-1a — cold restore. Tests are the design-gate corrections
// (design/RFC-213-disaster-recovery/design.md §7):
//   - AC-1 roundtrip mutates the LIVE db BETWEEN backup and restore, then asserts
//     EVERY table (enumerated from sqlite_master) reverts — a swap-disabled
//     mutation reds because live != backup at restore time.
//   - stale-WAL: the live db has uncheckpointed WAL frames at swap time; skipping
//     the -wal/-shm unlink would replay them onto the new db → mismatch.
//   - corrupt incoming / downgrade / safety-backup-fail all REFUSE with the live
//     db byte-unchanged.
//
// MUTATION CHECKS (manually verified):
//   - comment out the DB rename in restoreBackup → roundtrip counts stay at the
//     mutated live values → red.
//   - drop the `-wal`/`-shm` unlink → stale-WAL test replays old rows → red.
//   - remove the incoming quick_check → corrupt-incoming test swaps in garbage → red.
//   - invert computeRestoreDirection → downgrade test accepts a newer backup → red.

import { taskFixture, workflowFixture } from './helpers/model'
import {
  getLogicalSchemaContract,
  persistenceSchemaBinding,
  substitutePersistenceSchemaHistory,
} from '@/bootstrap/persistenceSchema'
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { removeTempDirSync } from './fixtures/tempDir'
import { Database } from 'bun:sqlite'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { openDb, type DbClient } from '../src/db/client'
import { createBackup } from '../src/platform/persistence/sqlite/systemProviderBackup'
import {
  computeRestoreDirection,
  swapInDbFile,
  RestoreDowngradeError,
  RestoreIntegrityError,
  RestoreSafetyBackupError,
} from '../src/platform/persistence/sqlite/systemProviderRestore'
import {
  writeManifest,
  type BackupManifest,
} from '../src/platform/persistence/sqlite/systemBackupManifest'
import { restoreCommand } from '../src/cli/restore'
import { composeLocalSystemOperations } from '../src/modules/system-operations/composition'
import { composeStandaloneLocalSystemOperationsSelection } from './helpers/systemOperations'
import { hasPendingRestore } from '../src/modules/system-operations/infrastructure/local/filePendingRestore'
import { writePidFileForTest } from '../src/platform/execution/local/daemonLock'
import { appVersion } from '../src/platform/execution/version'
import { extractTarGz, tarGz } from '../src/platform/persistence/archive'
import { restoreSqliteBackupForTest as restoreBackup } from './helpers/sqlitePostRestoreRecovery'

// 预算而非性能门：本文件每条用例都在做真实 I/O —— seed → backup(tar+gzip) →
// restore(解包 + swap + 迁移)，本机各 ~0.5s。bun 默认的 5s 上限对这种形状太紧：
// CI 上四分片同跑时 `--no-safety-backup` 那条整整卡满 5008ms 而红
//（run 33583792341，ubuntu shard 4/4），本机在负载下也复现过。这里给整份文件
// 一个说得出理由的预算，而不是把「重跑就过了」当通过依据；真挂住的用例照样会红。
setDefaultTimeout(30_000)

// 本文件的用例**逐条顺序跑，不用 `test.concurrent`**（2026-12-02，RFC-635 托管验收）。
// RFC-632 把它们改成了并发，随后 macOS 上不时有一条卡满超时（backend-macos-nightly
// 46264984428 的 30 秒、46838438935 的 RFC-213 G4a；`36edfe261` 以为是排队慢，把预算放到
// 90 秒，卡住的那条就改成卡满 90 秒）。它不是慢，是等不到子进程结束：
//   - 现象：某一个 `tar` 子进程已经退出（`ps` 里是僵尸进程），`proc.exited` 却一直不兑现，
//     备份停在 `tarGz` 的 `await proc.exited` 上；把每次 spawn 与「看到退出」都打出来，
//     只有这一个 pid 没有后半句。
//   - 本机（macOS、Bun 1.4.3）稳定复现：`bun test --isolate --randomize --seed=4242
//     --timeout=15000 tests/rfc213-restore.test.ts` 每次都有一条卡满，换种子、不随机也一样。
//     试出来的最小触发是「拒绝恢复」那一组里的三条同时跑（raw/logical 不一致 + 更高版本的
//     备份 + `--no-safety-backup`）；试过的五种两条组合都不卡。
//   - 只在 `bun test` 的并发用例里出现：同样这三条的用例体放进普通 bun 进程同时跑 6 轮、
//     三份真实备份同时做 12 轮，都没有卡住；几种只起子进程 / worker 的最小脚本也没有复现。
//     Ubuntu 的 CI 上没有出现过。运行时里的确切触发条件没有查到。
// 所以这里只去掉并发，不改产品代码：顺序跑 17 条约 8 秒（并发不卡时约 5 秒）。
// 本仓其余用 `test.concurrent` 且会起子进程的文件，本机逐个跑了 14 个都没有卡住（要
// PostgreSQL 的 `rfc398-postgresql-provisioning` 没跑）。

const MIGRATIONS = resolve(import.meta.dir, '..', 'db', 'migrations')

const tmps: string[] = []
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) removeTempDirSync(d)
})

// RFC-705 T2c: Pre-build one immutable 2-workflow SQLite DB + backup tarball template so
// refusal and --no-safety-backup cases copy the template instead of running 5 redundant
// openDb + seed + VACUUM INTO + tar-gz pipelines.
let templateBackupRoot: string | null = null
let templateDb2Path = ''
let templateBackup2Path = ''

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc213-template-'))
  templateBackupRoot = root
  templateDb2Path = join(root, 'db.sqlite')
  await seedWorkflows(templateDb2Path, 2)
  const db = openDb({ path: templateDb2Path })
  try {
    const res = await createBackup({
      contract: getLogicalSchemaContract(),
      db,
      appHome: root,
      now: 1,
    })
    templateBackup2Path = res.path
  } finally {
    const s = sqliteOf(db)
    s.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    s.close()
  }
})

afterAll(() => {
  if (templateBackupRoot !== null) {
    removeTempDirSync(templateBackupRoot)
    templateBackupRoot = null
  }
})

function cloneSeededBackupTemplate(appHome: string): { dbPath: string; backupPath: string } {
  const dbPath = join(appHome, 'db.sqlite')
  const backupPath = join(appHome, 'template-backup.tar.gz')
  for (const sidecar of ['db.sqlite', 'db.sqlite-wal', 'db.sqlite-shm']) {
    const src = join(templateBackupRoot!, sidecar)
    if (existsSync(src)) cpSync(src, join(appHome, sidecar))
  }
  cpSync(templateBackup2Path, backupPath)
  return { dbPath, backupPath }
}

async function withTempDirs<T>(
  fn: (mkTmp: (prefix: string) => string) => Promise<T> | T,
): Promise<T> {
  const localTmps: string[] = []
  const mkTmp = (prefix: string): string => {
    const d = mkdtempSync(join(tmpdir(), prefix))
    localTmps.push(d)
    return d
  }
  try {
    return await fn(mkTmp)
  } finally {
    for (const d of localTmps.splice(0)) removeTempDirSync(d)
  }
}

function sqliteOf(db: DbClient): Database {
  return (db as unknown as { $client: Database }).$client
}

async function seedWorkflows(dbPath: string, n: number): Promise<void> {
  const db = openDb({ path: dbPath })
  for (let i = 0; i < n; i++) {
    await workflowFixture(db, {
      id: ulid(),
      name: `wf-${i}`,
      definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
    })
  }
  const s = sqliteOf(db)
  s.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  s.close()
}

/** {table -> row count} for every user table (dynamic — catches a dropped table). */
function allTableCounts(dbPath: string): Record<string, number> {
  const db = new Database(dbPath, { readonly: true })
  try {
    // Native generation lineage changes on restore and is asserted separately below.
    // Exclude schema bookkeeping and recovery_events
    // (restore legitimately writes its OWN audit row — asserting it reverts would
    // be wrong; the workflows/other-table reversion is the real oracle).
    const tables = db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB 'aw_meta_*' AND name NOT IN ('__drizzle_migrations','recovery_events')",
      )
      .all() as { name: string }[]
    const out: Record<string, number> = {}
    for (const t of tables) {
      out[t.name] = (db.query(`SELECT count(*) AS n FROM "${t.name}"`).get() as { n: number }).n
    }
    return out
  } finally {
    db.close()
  }
}

describe('computeRestoreDirection (pure gate)', () => {
  test('null identity = forward; equal = same; newer = downgrade; older = forward', () => {
    expect(computeRestoreDirection(null, 100)).toBe('forward')
    expect(computeRestoreDirection(100, 100)).toBe('same')
    expect(computeRestoreDirection(101, 100)).toBe('downgrade')
    expect(computeRestoreDirection(99, 100)).toBe('forward')
  })
})

describe('RFC-213 restore roundtrip (AC-1)', () => {
  test('mutating the live DB between backup and restore is reverted across ALL tables', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-rt-')
      const dbPath = join(appHome, 'db.sqlite')
      await seedWorkflows(dbPath, 2)
      const backupCounts = allTableCounts(dbPath)
      expect(backupCounts.workflows).toBe(2)

      // Backup the seeded state.
      const db = openDb({ path: dbPath })
      const res = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome,
        now: 1,
      })
      const originalGeneration = sqliteOf(db)
        .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
        .get() as { generation_id: string }
      // Mutate the LIVE db AFTER the backup: add a 3rd workflow.
      await workflowFixture(db, {
        id: ulid(),
        name: 'wf-extra',
        definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
      })
      const s = sqliteOf(db)
      s.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      s.close()
      expect(allTableCounts(dbPath).workflows).toBe(3)

      // Restore → everything reverts to the backup state.
      await restoreBackup(res.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        dbPath,
        migrationsFolder: MIGRATIONS,
        now: 2,
      })
      expect(allTableCounts(dbPath)).toEqual(backupCounts)
      const restoredDb = new Database(dbPath, { readonly: true })
      try {
        const active = restoredDb
          .query(
            "SELECT generation_id, source_generation_id, schema_epoch, contract_digest FROM aw_meta_generations WHERE state='active'",
          )
          .all() as {
          generation_id: string
          source_generation_id: string
          schema_epoch: number
          contract_digest: string
        }[]
        expect(active).toHaveLength(1)
        expect(active[0]).toMatchObject({
          source_generation_id: originalGeneration.generation_id,
          schema_epoch: 2,
          contract_digest: persistenceHead().contract.contract.digest,
        })
        expect(active[0]!.generation_id).not.toBe(originalGeneration.generation_id)
        expect(
          restoredDb
            .query('SELECT state FROM aw_meta_generations WHERE generation_id=?')
            .get(originalGeneration.generation_id),
        ).toEqual({ state: 'retired' })
        expect(
          parseGenerationPointerV2(readFileSync(join(appHome, 'database-generation.json'), 'utf8'))
            .payload.generationId,
        ).toBe(active[0]!.generation_id)
      } finally {
        restoredDb.close()
      }
      expect(allTableCounts(dbPath).workflows).toBe(2)
    }))
})

describe('swapInDbFile — sidecar cleanup ordering (design gate blocker #2)', () => {
  // The load-bearing step: delete stale -wal/-shm BEFORE the rename. SQLite's own
  // WAL-mismatch detection masks this at the DB-content level, so assert the
  // sidecar removal directly. MUTATION: skip the unlink → the -wal survives → red.
  test('deletes stale -wal/-shm and renames the incoming DB in', () =>
    withTempDirs((mkTmp) => {
      const appHome = mkTmp('rfc213-swap-')
      const dbPath = join(appHome, 'db.sqlite')
      writeFileSync(dbPath, Buffer.from('OLD DB'))
      writeFileSync(`${dbPath}-wal`, Buffer.from('STALE WAL'))
      writeFileSync(`${dbPath}-shm`, Buffer.from('STALE SHM'))
      const incoming = join(appHome, 'incoming.sqlite')
      writeFileSync(incoming, Buffer.from('NEW DB'))

      swapInDbFile(incoming, dbPath)

      expect(readFileSync(dbPath)).toEqual(Buffer.from('NEW DB'))
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(existsSync(`${dbPath}-shm`)).toBe(false)
      expect(existsSync(incoming)).toBe(false) // renamed away, not copied
    }))
})

describe('RFC-213 restore — crash-safe swap over a live WAL', () => {
  test('a stale uncheckpointed WAL on the live DB does not replay onto the restored DB', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-wal-')
      const dbPath = join(appHome, 'db.sqlite')

      // 1) A clean 2-workflow backup (VACUUM'd — no WAL).
      await seedWorkflows(dbPath, 2)
      const db = openDb({ path: dbPath })
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome,
        now: 1,
      })

      // 2) Add 5 more rows and FREEZE the on-disk db+wal+shm WHILE the frames are
      //    still only in the WAL (copy before close, which would checkpoint them).
      for (let i = 0; i < 5; i++) {
        await workflowFixture(db, {
          id: ulid(),
          name: `wf-wal-${i}`,
          definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
        })
      }
      expect(existsSync(`${dbPath}-wal`)).toBe(true)
      const frozen = mkTmp('rfc213-wal-frozen-')
      cpSync(dbPath, join(frozen, 'db.sqlite'))
      cpSync(`${dbPath}-wal`, join(frozen, 'db.sqlite-wal'))
      if (existsSync(`${dbPath}-shm`)) cpSync(`${dbPath}-shm`, join(frozen, 'db.sqlite-shm'))
      sqliteOf(db).close()
      // RFC-254: close() doesn't free the OS handle on Windows (GC-gated), so the
      // in-place cpSync below would EBUSY overwriting db.sqlite/-wal/-shm while this
      // connection's handle is still open. A real crashed daemon's dead process
      // would already have released them; force the finalizers to match. POSIX
      // unlinks/overwrites open files fine, so gate the GC to win32.
      if (process.platform === 'win32') Bun.gc(true)

      // 3) Install the frozen trio as the LIVE db — a db.sqlite whose WAL holds 5
      //    uncheckpointed rows (reads as 7), exactly a crashed daemon's state.
      for (const s of ['db.sqlite', 'db.sqlite-wal', 'db.sqlite-shm']) {
        if (existsSync(join(frozen, s))) cpSync(join(frozen, s), join(appHome, s))
      }
      expect(allTableCounts(dbPath).workflows).toBe(7) // sanity: the WAL is live

      // 4) Restore the 2-workflow backup. The swap must delete the stale -wal/-shm
      //    BEFORE renaming, or the reopened DB replays the 5 stale frames.
      await restoreBackup(backup.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        dbPath,
        migrationsFolder: MIGRATIONS,
        now: 2,
      })
      expect(allTableCounts(dbPath).workflows).toBe(2)
    }))
})

describe('RFC-213 restore refusals leave the live DB untouched', () => {
  test('a valid raw SQLite payload that differs from its logical snapshot is refused', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc349-raw-logical-mismatch-')
      const { dbPath, backupPath } = cloneSeededBackupTemplate(appHome)
      const liveBytes = readFileSync(dbPath)
      const liveCounts = allTableCounts(dbPath)

      // Keep both the V2 manifest and logical artifact valid, but alter only the
      // raw SQLite extra. quick_check still passes; the cross-payload comparison
      // must catch the row-level split before a safety backup or live swap occurs.
      const staging = mkTmp('rfc349-raw-logical-mismatch-stage-')
      await extractTarGz(backupPath, staging)
      const raw = new Database(join(staging, 'db.sqlite'))
      raw.exec('DELETE FROM workflows WHERE id = (SELECT id FROM workflows LIMIT 1);')
      raw.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      raw.close()
      expect(allTableCounts(join(staging, 'db.sqlite')).workflows).toBe(1)

      const mismatchedTar = join(appHome, 'raw-logical-mismatch.tar.gz')
      await tarGz(staging, mismatchedTar)

      await expect(
        restoreBackup(mismatchedTar, {
          schemaHistory: persistenceSchemaBinding.history,
          appHome,
          dbPath,
          migrationsFolder: MIGRATIONS,
          now: 2,
        }),
      ).rejects.toThrow('restore refused: raw and logical database payload verification failed')
      expect(readFileSync(dbPath)).toEqual(liveBytes)
      expect(allTableCounts(dbPath)).toEqual(liveCounts)
    }))

  test('a corrupt incoming backup is refused (RestoreIntegrityError)', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-corrupt-')
      const dbPath = join(appHome, 'db.sqlite')
      await seedWorkflows(dbPath, 1)
      const liveBytes = readFileSync(dbPath)

      // Build a tarball whose db.sqlite is garbage + a plausible manifest.
      const staging = mkTmp('rfc213-corrupt-stage-')
      writeFileSync(join(staging, 'db.sqlite'), Buffer.from('not a database at all!!!'))
      const manifest: BackupManifest = {
        manifestVersion: 1,
        kind: 'manual',
        createdAt: 1,
        appVersion: '0.0.0',
        includesWorktrees: false,
        migration: { lastHash: null, lastCreatedAt: null },
      }
      writeManifest(staging, manifest)
      const badTar = join(appHome, 'bad.tar.gz')
      await tarGz(staging, badTar)

      await expect(
        restoreBackup(badTar, {
          schemaHistory: persistenceSchemaBinding.history,
          appHome,
          dbPath,
          migrationsFolder: MIGRATIONS,
          now: 2,
        }),
      ).rejects.toBeInstanceOf(RestoreIntegrityError)
      expect(readFileSync(dbPath)).toEqual(liveBytes)
    }))

  test('a NEWER backup (migration ahead of this binary) is refused (RestoreDowngradeError)', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-down-')
      const { dbPath, backupPath } = cloneSeededBackupTemplate(appHome)
      const liveBytes = readFileSync(dbPath)

      // Repack after applying the real native successor; a manifest timestamp is not the gate.
      const staging = mkTmp('rfc213-down-stage-')
      const { extractTarGz } = await import('../src/platform/persistence/archive')
      await extractTarGz(backupPath, staging)
      const incoming = new Database(join(staging, 'db.sqlite'))
      try {
        await appendSqliteSuccessor(incoming)
      } finally {
        incoming.close()
      }
      const forged: BackupManifest = {
        manifestVersion: 1,
        kind: 'manual',
        createdAt: 1,
        appVersion: '0.0.0',
        includesWorktrees: false,
        migration: { lastHash: 'future', lastCreatedAt: 9_999_999_999_999 },
      }
      writeManifest(staging, forged)
      const forgedTar = join(appHome, 'forged.tar.gz')
      await tarGz(staging, forgedTar)

      await expect(
        restoreBackup(forgedTar, {
          schemaHistory: persistenceSchemaBinding.history,
          appHome,
          dbPath,
          migrationsFolder: MIGRATIONS,
          now: 2,
        }),
      ).rejects.toBeInstanceOf(RestoreDowngradeError)
      expect(readFileSync(dbPath)).toEqual(liveBytes)
    }))

  test('a failing safety backup aborts before the swap (RestoreSafetyBackupError)', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-safety-')
      const { dbPath, backupPath } = cloneSeededBackupTemplate(appHome)
      const liveBytes = readFileSync(dbPath)

      // Sabotage the safety backup: pre-create its exact output path as a DIRECTORY
      // so rawCopyDb's `tar -czf <dir>` fails. Filename mirrors rawDbSnapshot's stem.
      const now = 5
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').replace(/Z$/, '')
      mkdirSync(join(appHome, 'backups', `pre-restore-${stamp}.tar.gz`), { recursive: true })

      await expect(
        restoreBackup(backupPath, {
          schemaHistory: persistenceSchemaBinding.history,
          appHome,
          dbPath,
          migrationsFolder: MIGRATIONS,
          now,
        }),
      ).rejects.toBeInstanceOf(RestoreSafetyBackupError)
      // Live DB untouched — the swap never ran.
      expect(readFileSync(dbPath)).toEqual(liveBytes)
    }))

  test('--no-safety-backup skips the safety copy (does not abort)', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-nosafety-')
      const { dbPath, backupPath } = cloneSeededBackupTemplate(appHome)

      const r = await restoreBackup(backupPath, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        dbPath,
        migrationsFolder: MIGRATIONS,
        now: 2,
        noSafetyBackup: true,
      })
      expect(r.safetyBackupPath).toBeNull()
      expect(r.restored.db).toBe(true)
    }))
})

describe('RFC-213 G4a mismatch-protect: restore suspends auto-recovery for non-terminal tasks', () => {
  // Prevents the design-gate data loss: after a restore the DB rows are backup-era
  // but the worktrees are current, so auto-resume must NOT silently roll a newer
  // worktree back to a stale pre_snapshot. Reuses auto_recovery_suspended (which
  // both auto loops already skip). MUTATION: skip the suspend UPDATE → the running
  // task stays unsuspended → this reds.
  test('non-terminal tasks are suspended; terminal tasks are not', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-suspend-')
      const dbPath = join(appHome, 'db.sqlite')
      const db = openDb({ path: dbPath })
      const wfId = ulid()
      // RFC-395 II-a: builders finish before the backup snapshots SQLite.
      await workflowFixture(db, {
        id: wfId,
        name: 'wf',
        definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
      })
      const mkTask = async (status: string): Promise<string> => {
        const id = ulid()
        await taskFixture(db, {
          id,
          name: 't',
          workflowId: wfId,
          workflowSnapshot: '{}',
          repoPath: '/r',
          worktreePath: '/w',
          baseBranch: 'main',
          branch: `agent-workflow/${id}`,
          status: status as never,
          inputs: '{}',
          startedAt: 0,
        })
        return id
      }
      const runningId = await mkTask('running')
      const doneId = await mkTask('done')
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome,
        now: 1,
      })
      sqliteOf(db).close()

      await restoreBackup(backup.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        dbPath,
        migrationsFolder: MIGRATIONS,
        now: 2,
      })

      const check = new Database(dbPath, { readonly: true })
      const suspended = (id: string): number =>
        (
          check.query('SELECT auto_recovery_suspended AS s FROM tasks WHERE id = ?').get(id) as {
            s: number
          }
        ).s
      try {
        expect(suspended(runningId)).toBe(1) // non-terminal → suspended
        expect(suspended(doneId)).toBe(0) // terminal → untouched
      } finally {
        check.close()
      }
    }))
})

describe('restore CLI wrapper guard rails', () => {
  test('no tarball → usage error; missing file → error (both before touching state)', async () => {
    const appHome = tmp('rfc213-cli-guard-')
    const saved = process.env.AGENT_WORKFLOW_HOME
    process.env.AGENT_WORKFLOW_HOME = appHome
    try {
      const noArg = await restoreCommand(
        [],
        composeLocalSystemOperations({
          schemaHistory: persistenceSchemaBinding.history,
          repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
          contract: getLogicalSchemaContract(),
          ...composeStandaloneLocalSystemOperationsSelection(getLogicalSchemaContract()),
        }),
      )
      expect(noArg.status).toBe('error')
      expect(noArg.output).toContain('usage:')

      const missing = await restoreCommand(
        [join(tmp('rfc213-cli-'), 'nope.tar.gz')],
        composeLocalSystemOperations({
          schemaHistory: persistenceSchemaBinding.history,
          repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
          contract: getLogicalSchemaContract(),
          ...composeStandaloneLocalSystemOperationsSelection(getLogicalSchemaContract()),
        }),
      )
      expect(missing.status).toBe('error')
      expect(missing.output).toContain('no such file')
    } finally {
      if (saved === undefined) delete process.env.AGENT_WORKFLOW_HOME
      else process.env.AGENT_WORKFLOW_HOME = saved
    }
  })
})

// ---------------------------------------------------------------------------
// 实现门（2026-07-22）回归锁 — P1-2 / P1-3 / P1-4 / P2-19
// ---------------------------------------------------------------------------

describe('impl-gate P1-4 — restore takes a FILESYSTEM safety copy (config.json + skills/)', () => {
  test('pre-restore-fs tarball contains the pre-restore config + skills; skipped with --no-safety-backup', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-fs-safety-')
      const dbPath = join(appHome, 'db.sqlite')
      const db = openDb({ path: dbPath })
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome,
        now: 1,
      })
      ;(db as unknown as { $client: Database }).$client.close()

      // live filesystem state that the restore will destroy
      writeFileSync(join(appHome, 'config.json'), '{"marker":"LIVE-CONFIG"}')
      mkdirSync(join(appHome, 'skills', 'my-skill', 'files'), { recursive: true })
      writeFileSync(join(appHome, 'skills', 'my-skill', 'files', 'SKILL.md'), 'LIVE-SKILL')

      await restoreBackup(backup.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        dbPath,
        migrationsFolder: MIGRATIONS,
        now: 555,
      })

      const fsTar = join(appHome, 'backups', 'pre-restore-fs-555.tar.gz')
      expect(existsSync(fsTar)).toBe(true)
      const out = mkTmp('rfc213-fs-safety-out-')
      await extractTarGz(fsTar, out)
      expect(readFileSync(join(out, 'config.json'), 'utf-8')).toContain('LIVE-CONFIG')
      expect(readFileSync(join(out, 'skills', 'my-skill', 'files', 'SKILL.md'), 'utf-8')).toBe(
        'LIVE-SKILL',
      )

      // and the flag really skips it
      const appHome2 = mkTmp('rfc213-fs-safety2-')
      const dbPath2 = join(appHome2, 'db.sqlite')
      const db2 = openDb({ path: dbPath2 })
      const backup2 = await createBackup({
        contract: getLogicalSchemaContract(),
        db: db2,
        appHome: appHome2,
        now: 1,
      })
      ;(db2 as unknown as { $client: Database }).$client.close()
      writeFileSync(join(appHome2, 'config.json'), '{}')
      await restoreBackup(backup2.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome: appHome2,
        dbPath: dbPath2,
        migrationsFolder: MIGRATIONS,
        noSafetyBackup: true,
        now: 556,
      })
      expect(existsSync(join(appHome2, 'backups', 'pre-restore-fs-556.tar.gz'))).toBe(false)
    }))
})

describe('impl-gate P1-3 — the pre-migration binary gate actually fires', () => {
  test('forward-rolling a pre-migration backup on a DIFFERENT binary refuses; same binary passes', async () => {
    const appHome = tmp('rfc213-vergate-')
    const dbPath = join(appHome, 'db.sqlite')
    // The backup records the current native head. The test binary below admits a real
    // expand-only successor, so forward migration is decided by schema_history.
    const staging = join(appHome, 'mk')
    mkdirSync(staging, { recursive: true })
    const sdb = openDb({ path: join(staging, 'db.sqlite') })
    ;(sdb as unknown as { $client: Database }).$client.close()
    writeManifest(staging, {
      manifestVersion: 1,
      kind: 'pre-migration',
      createdAt: 1,
      appVersion: 'vA',
      includesWorktrees: false,
      migration: { lastHash: null, lastCreatedAt: 1 },
    })
    const tarPath = join(appHome, 'premig.tar.gz')
    await tarGz(staging, tarPath)

    const saved = process.env.AGENT_WORKFLOW_VERSION
    const probe = createInMemoryDb()
    let successor
    try {
      successor = await appendSqliteSuccessor(probe.$client)
    } finally {
      probe.$client.close()
    }
    // RFC-549: restore reads the history it is handed; the case boots the successor through the bootstrap seam.
    const restoreHistory = substitutePersistenceSchemaHistory((previous) => ({
      head: () => successor,
      history: () => [...(previous.history?.() ?? [previous.head()]), successor],
    }))
    try {
      process.env.AGENT_WORKFLOW_VERSION = 'vB'
      expect(appVersion()).toBe('vB') // env is the identity override
      await expect(
        restoreBackup(tarPath, {
          schemaHistory: persistenceSchemaBinding.history,
          appHome,
          dbPath,
          migrationsFolder: MIGRATIONS,
        }),
      ).rejects.toThrow(/pre-migration backup from binary vA/)

      // same binary → the gate passes and the restore completes (migrates).
      process.env.AGENT_WORKFLOW_VERSION = 'vA'
      const res = await restoreBackup(tarPath, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        dbPath,
        migrationsFolder: MIGRATIONS,
      })
      expect(res.migrated).toBe(true)
    } finally {
      restoreHistory()
      if (saved === undefined) delete process.env.AGENT_WORKFLOW_VERSION
      else process.env.AGENT_WORKFLOW_VERSION = saved
    }
  })

  test('dev fallback identity is 0.0.0-dev (not the dead 0.0.0 constant)', () => {
    const saved = process.env.AGENT_WORKFLOW_VERSION
    try {
      delete process.env.AGENT_WORKFLOW_VERSION
      expect(appVersion()).toBe('0.0.0-dev')
    } finally {
      if (saved !== undefined) process.env.AGENT_WORKFLOW_VERSION = saved
    }
  })
})

describe('impl-gate P1-2 — --skip-integrity-check threads through to the post-swap openDb', () => {
  test('source lock: restoreBackup forwards skipIntegrityCheck into openDb', () => {
    // The behavioural repro needs a DB that fails quick_check yet survives
    // UPDATE/INSERT — too corruption-shape-dependent to build reliably. The
    // one-line contract is locked at source level instead: the post-swap openDb
    // call must carry the flag (dropping it re-runs the gate the user just
    // explicitly skipped, aborting MID-restore with the DB already swapped).
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'platform',
        'persistence',
        'sqlite',
        'systemProviderRestore.ts',
      ),
      'utf-8',
    )
    const call = src.slice(src.indexOf('// Forward-migrate the swapped-in DB'))
    expect(call).toContain('skipIntegrityCheck: opts.skipIntegrityCheck')
  })
})

describe('impl-gate P2-15 / P1-1 — restore CLI ordering', () => {
  test('--dry-run answers while a daemon is running (read-only must not be refused)', async () => {
    const appHome = tmp('rfc213-cli-')
    const saved = process.env.AGENT_WORKFLOW_HOME
    process.env.AGENT_WORKFLOW_HOME = appHome
    try {
      const db = openDb({ path: join(appHome, 'db.sqlite') })
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome,
        now: 1,
      })
      ;(db as unknown as { $client: Database }).$client.close()
      // simulate a LIVE daemon: our own pid is alive by definition
      writePidFileForTest(join(appHome, '.daemon.lock'), process.pid)
      const res = await restoreCommand(
        [backup.path, '--dry-run'],
        composeLocalSystemOperations({
          schemaHistory: persistenceSchemaBinding.history,
          repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
          contract: getLogicalSchemaContract(),
          ...composeStandaloneLocalSystemOperationsSelection(getLogicalSchemaContract()),
        }),
      )
      expect(res.status).toBe('ok')
      expect(res.output).toContain('dry-run')
      // …while an actual apply is still refused
      const apply = await restoreCommand(
        [backup.path, '--yes'],
        composeLocalSystemOperations({
          schemaHistory: persistenceSchemaBinding.history,
          repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
          contract: getLogicalSchemaContract(),
          ...composeStandaloneLocalSystemOperationsSelection(getLogicalSchemaContract()),
        }),
      )
      expect(apply.status).toBe('error')
      expect(apply.output).toContain('daemon is running')
    } finally {
      if (saved === undefined) delete process.env.AGENT_WORKFLOW_HOME
      else process.env.AGENT_WORKFLOW_HOME = saved
    }
  })

  test('--stage refuses a non-backup tarball at the door (nothing armed)', async () => {
    const appHome = tmp('rfc213-cli2-')
    const saved = process.env.AGENT_WORKFLOW_HOME
    process.env.AGENT_WORKFLOW_HOME = appHome
    try {
      const junk = join(appHome, 'junk.tar.gz')
      writeFileSync(junk, 'not a tarball')
      const res = await restoreCommand(
        [junk, '--stage'],
        composeLocalSystemOperations({
          schemaHistory: persistenceSchemaBinding.history,
          repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
          contract: getLogicalSchemaContract(),
          ...composeStandaloneLocalSystemOperationsSelection(getLogicalSchemaContract()),
        }),
      )
      expect(res.status).toBe('error')
      expect(hasPendingRestore(appHome)).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.AGENT_WORKFLOW_HOME
      else process.env.AGENT_WORKFLOW_HOME = saved
    }
  })
})
