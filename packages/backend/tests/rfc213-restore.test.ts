import { appendSqliteSuccessor } from './helpers/epoch2SqliteSuccessor'
import { createInMemoryDb, openDb } from './helpers/sqliteDatabase'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { parseGenerationPointerV2 } from '@/platform/persistence/generationPointerDocument'
import { composeRepositoryBackupPreparation } from '@/bootstrap/repositoryBackupPreparation'
// RFC-213 PR-1a — cold restore. Tests are the design-gate corrections
// (design/RFC-213-disaster-recovery/design.md §7):
//   - AC-1 roundtrip mutates the LIVE db BETWEEN backup and restore, then asserts
//     EVERY table (enumerated from sqlite_master) reverts — a restore that does not
//     switch the live generation reds because live != backup at restore time.
//   - stale-WAL: the live db has uncheckpointed WAL frames at restore time; they must
//     never reach the restored generation.
//   - corrupt incoming / downgrade / safety-backup-fail all REFUSE with the live
//     db byte-unchanged.
//
// RFC-715 (RFC-294 W9-E): a restore is one durable restore operation. It installs a NEW
// generation directory (`databases/dbg_restore_<h>/db.sqlite`) and switches the pointer
// once; the live file is never replaced in place (the RFC-213 in-place swap and its
// `swapInDbFile` sidecar ordering are retired). The seeded homes below therefore publish a
// pointer for their live file first (what a booted home has) and read the restored state
// through the pointer. A failing safety backup is a failed stage step: the operation stays
// open (phase `accepted`) and the live state is untouched.
//
// MUTATION CHECKS (manually verified on RFC-213; the RFC-715 equivalents):
//   - skip the pointer write → roundtrip counts stay at the mutated live values → red.
//   - build the new generation from the live file → stale-WAL test sees the live rows → red.
//   - remove the incoming quick_check → corrupt-incoming test accepts garbage → red.
//   - invert computeRestoreDirection → downgrade test accepts a newer backup → red.

import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { taskFixture, workflowFixture } from './helpers/model'
import {
  getLogicalSchemaContract,
  persistenceSchemaBinding,
  substitutePersistenceSchemaHistory,
} from '@/bootstrap/persistenceSchema'
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { removeTempDirSync } from './fixtures/tempDir'
import { Database } from 'bun:sqlite'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createBackup } from './helpers/backups'
import {
  computeRestoreDirection,
  RestoreDowngradeError,
  RestoreIntegrityError,
} from '../src/platform/persistence/sqlite/systemProviderRestore'
import {
  writeManifest,
  type BackupManifest,
} from '../src/platform/persistence/sqlite/systemBackupManifest'
import { restoreCommand } from '../src/cli/restore'
import { composeLocalSystemOperations } from '../src/modules/system-operations/composition'
import { composeStandaloneLocalSystemOperationsSelection } from './helpers/systemOperations'
import { composeRestoreDrivers } from '@/bootstrap/restoreDrivers'
import { writePidFileForTest } from '../src/platform/execution/local/daemonLock'
import { appVersion } from '../src/platform/execution/version'
import { extractTarGz, tarGz } from '../src/platform/persistence/archive'
import { coldRestoreForTest } from './helpers/restoreOperations'
import { liveSqlitePath, publishLiveSqlitePointer } from './helpers/restoreLiveHome'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import { parseRestoreOperation } from '@/modules/system-operations/domain/restoreOperation'

/**
 * RFC-715: a cold restore through the restore operation (the CLI's `restore <tarball> --yes` without its lock and
 * plan). The RFC-213 options that named the live file (`dbPath`), the migrations folder and a clock are gone: the
 * pointer names the live generation, and the operation keeps its own times.
 */
async function restoreBackup(
  tarballPath: string,
  opts: { appHome: string; schemaHistory?: SchemaHistoryRuntime; noSafetyBackup?: boolean },
) {
  return await coldRestoreForTest(tarballPath, opts)
}

/** The restore operations recorded in a home (operation.json of every operation directory). */
function restoreOperationsOf(appHome: string) {
  const root = join(appHome, 'restore-operations')
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((name) => name.startsWith('dbm_restore_'))
    .map((name) => parseRestoreOperation(readFileSync(join(root, name, 'operation.json'), 'utf8')))
}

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
      publishLiveSqlitePointer(appHome, dbPath)

      // Restore → everything reverts to the backup state, in the generation the pointer now names.
      await restoreBackup(res.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
      })
      const restoredPath = liveSqlitePath(appHome)
      expect(restoredPath).not.toBe(resolve(dbPath))
      expect(allTableCounts(restoredPath)).toEqual(backupCounts)
      // RFC-715: the previous generation file is left intact (rollback, retention until the next restore).
      expect(allTableCounts(dbPath).workflows).toBe(3)
      const restoredDb = new Database(restoredPath, { readonly: true })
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
      expect(allTableCounts(restoredPath).workflows).toBe(2)
    }))
})

describe('RFC-746 — the configuration of an older backup', () => {
  // The restore puts the file back as it was written. A backup taken while four settings that have been removed since were
  // in it must not leave a home whose configuration cannot be read.
  test('comes back as it was and is read without the settings that no longer exist', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc746-old-config-')
      const configPath = join(appHome, 'config.json')
      const dbPath = join(appHome, 'db.sqlite')
      const kept = { ...DEFAULT_CONFIG, maxConcurrentNodes: 9, scriptEnvTtlDays: 10_000 }
      const written = JSON.stringify({
        ...kept,
        gitFetchOnReuse: false,
        largeOutputThresholdBytes: 65_536,
        defaultPerTaskMaxDurationMs: 7_200_000,
        defaultPerTaskMaxTotalTokens: 500_000,
      })
      writeFileSync(configPath, written)
      const db = openDb({ path: dbPath })
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome,
        now: 1,
      })
      sqliteOf(db).close()
      publishLiveSqlitePointer(appHome, dbPath)
      writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG))

      await restoreBackup(backup.path, { appHome, noSafetyBackup: true })
      expect(readFileSync(configPath, 'utf8')).toBe(written)
      expect(loadConfig(configPath)).toEqual(kept)
    }))
})

// RFC-715: the RFC-213 in-place swap (`swapInDbFile`: unlink the stale -wal/-shm, rename the incoming file over
// the live one) is retired — a restore never writes the live generation's files. What replaced it is locked here.
describe('RFC-715 — a restore installs a new generation and leaves the live generation file alone', () => {
  test('the pointer moves to databases/dbg_restore_<h>/db.sqlite; the previous file and sidecars stay byte-identical', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc715-newgen-')
      const { dbPath, backupPath } = cloneSeededBackupTemplate(appHome)
      const previousGeneration = publishLiveSqlitePointer(appHome, dbPath)
      writeFileSync(`${dbPath}-wal`, Buffer.from('UNRELATED WAL BYTES'))
      const liveBytes = readFileSync(dbPath)
      const result = await restoreBackup(backupPath, { appHome, noSafetyBackup: true })
      const pointer = parseGenerationPointerV2(
        readFileSync(join(appHome, 'database-generation.json'), 'utf8'),
      )
      expect(pointer.payload.generationId).toBe(result.operation.payload.generationId)
      expect(pointer.payload.generationId).toMatch(/^dbg_restore_[a-f0-9]{32}$/)
      expect(pointer.payload.database).toEqual({
        kind: 'sqlite-file',
        relativePath: `databases/${pointer.payload.generationId}/db.sqlite`,
      })
      expect(pointer.payload.operationId).toBe(result.operation.payload.operationId)
      expect(pointer.payload.previous?.generationId).toBe(previousGeneration)
      expect(readFileSync(dbPath)).toEqual(liveBytes)
      expect(readFileSync(`${dbPath}-wal`)).toEqual(Buffer.from('UNRELATED WAL BYTES'))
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
      publishLiveSqlitePointer(appHome, dbPath)

      // 4) Restore the 2-workflow backup. RFC-715: the restored generation is built from the backup's own file in a
      //    new directory, so the 5 stale frames of the live WAL can never replay onto it.
      await restoreBackup(backup.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
      })
      expect(allTableCounts(liveSqlitePath(appHome)).workflows).toBe(2)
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
        }),
        // RFC-715: every restore (cold included) passes the same door-front validation; a cold restore keeps the
        // RFC-213 wording "restore refused: …" (a staged one says "stage refused: …").
      ).rejects.toThrow(/^restore refused: raw and logical database payload verification failed/)
      expect(readFileSync(dbPath)).toEqual(liveBytes)
      expect(allTableCounts(dbPath)).toEqual(liveCounts)
      // RFC-715: a door-front refusal never becomes a restore operation.
      expect(restoreOperationsOf(appHome)).toEqual([])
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
        }),
      ).rejects.toBeInstanceOf(RestoreIntegrityError)
      expect(readFileSync(dbPath)).toEqual(liveBytes)
      expect(restoreOperationsOf(appHome)).toEqual([])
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
        }),
      ).rejects.toBeInstanceOf(RestoreDowngradeError)
      expect(readFileSync(dbPath)).toEqual(liveBytes)
      expect(restoreOperationsOf(appHome)).toEqual([])
    }))

  test('a failing safety backup aborts before any replacement (the stage step fails, the operation stays open)', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-safety-')
      const { dbPath, backupPath } = cloneSeededBackupTemplate(appHome)
      publishLiveSqlitePointer(appHome, dbPath)
      const previousPointer = readFileSync(join(appHome, 'database-generation.json'))
      const liveBytes = readFileSync(dbPath)

      // Sabotage the safety backup: a DIRECTORY where the live database's -shm sidecar would be makes rawCopyDb's
      // byte copy of the sidecars throw (the archive and its checks are not affected).
      rmSync(`${dbPath}-shm`, { force: true })
      mkdirSync(`${dbPath}-shm`)

      const failure = await restoreBackup(backupPath, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
      }).then(
        () => null,
        (error: unknown) => error,
      )
      expect(failure).toMatchObject({ code: 'restore-operation-incomplete' })
      expect((failure as Error).message).toContain('pre-restore safety backup failed')
      // Live state untouched — nothing was replaced.
      expect(readFileSync(dbPath)).toEqual(liveBytes)
      expect(readFileSync(join(appHome, 'database-generation.json'))).toEqual(previousPointer)
      // RFC-715: the failure is recorded beside the phase; the operation stays open and resumable.
      const [operation] = restoreOperationsOf(appHome)
      expect(operation?.payload).toMatchObject({ status: 'open', phase: 'accepted', steps: [] })
      expect(operation?.payload.failure?.step).toBe('stage')
    }))

  test('--no-safety-backup skips the safety copy (does not abort)', async () =>
    withTempDirs(async (mkTmp) => {
      const appHome = mkTmp('rfc213-nosafety-')
      const { dbPath, backupPath } = cloneSeededBackupTemplate(appHome)
      publishLiveSqlitePointer(appHome, dbPath)

      const r = await restoreBackup(backupPath, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
        noSafetyBackup: true,
      })
      expect(r.safetyBackupPath).toBeNull()
      expect(r.restored.db).toBe(true)
      const backups = join(appHome, 'backups')
      expect(
        existsSync(backups)
          ? readdirSync(backups).filter((name) => name.startsWith('pre-restore'))
          : [],
      ).toEqual([])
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
      publishLiveSqlitePointer(appHome, dbPath)

      const result = await restoreBackup(backup.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
      })

      const check = new Database(liveSqlitePath(appHome), { readonly: true })
      const task = (id: string) =>
        check
          .query('SELECT auto_recovery_suspended AS s, status FROM tasks WHERE id = ?')
          .get(id) as { s: number; status: string }
      try {
        expect(task(runningId).s).toBe(1) // non-terminal → suspended
        expect(task(doneId).s).toBe(0) // terminal → untouched
        // RFC-715: the owner participant (task-execution, the hosted restore's) also interrupts a running task.
        expect(task(runningId).status).toBe('interrupted')
        expect(task(doneId).status).toBe('done')
      } finally {
        check.close()
      }
      expect(result.operation.payload.result?.normalized['task-execution.suspendedTasks']).toBe(1)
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
          restore: composeRestoreDrivers(),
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
          restore: composeRestoreDrivers(),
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
      publishLiveSqlitePointer(appHome, dbPath)

      // live filesystem state that the restore will destroy
      writeFileSync(join(appHome, 'config.json'), '{"marker":"LIVE-CONFIG"}')
      mkdirSync(join(appHome, 'skills', 'my-skill', 'files'), { recursive: true })
      writeFileSync(join(appHome, 'skills', 'my-skill', 'files', 'SKILL.md'), 'LIVE-SKILL')

      const restored = await restoreBackup(backup.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
      })

      // RFC-715: the operation keeps its own clock; the receipt names the filesystem safety copy.
      const fsTar = restored.operation.payload.staged?.filesystemSafetyBackupPath ?? ''
      expect(fsTar).toMatch(/pre-restore-fs-\d+\.tar\.gz$/)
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
      publishLiveSqlitePointer(appHome2, dbPath2)
      writeFileSync(join(appHome2, 'config.json'), '{}')
      const skipped = await restoreBackup(backup2.path, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome: appHome2,
        noSafetyBackup: true,
      })
      expect(skipped.operation.payload.staged?.filesystemSafetyBackupPath).toBeNull()
      expect(
        readdirSync(join(appHome2, 'backups')).filter((name) => name.startsWith('pre-restore-fs-')),
      ).toEqual([])
    }))
})

describe('impl-gate P1-3 — the pre-migration binary gate actually fires', () => {
  test('forward-rolling a pre-migration backup on a DIFFERENT binary refuses; same binary passes', async () => {
    const appHome = tmp('rfc213-vergate-')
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
        }),
      ).rejects.toThrow(/pre-migration backup from binary vA/)
      // RFC-715: a door-front refusal never becomes a restore operation.
      expect(restoreOperationsOf(appHome)).toEqual([])

      // same binary → the gate passes and the restore completes (migrates).
      process.env.AGENT_WORKFLOW_VERSION = 'vA'
      const res = await restoreBackup(tarPath, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome,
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
  test("source lock: the verification openDb carries the operation's skipIntegrityCheck", () => {
    // The behavioural repro needs a DB that fails quick_check yet survives
    // UPDATE/INSERT — too corruption-shape-dependent to build reliably. The
    // one-line contract is locked at source level instead: the verification
    // openDb call must carry the flag (dropping it re-runs the gate the user just
    // explicitly skipped, failing the restore after the pointer switched).
    // RFC-715: the open moved from the platform restore into the SQLite restore
    // generation's `verify` (System Operations).
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'system-operations',
        'infrastructure',
        'local',
        'sqliteRestoreGeneration.ts',
      ),
      'utf-8',
    )
    const verify = src.slice(src.indexOf('async verify('))
    const call = verify.slice(
      verify.indexOf('openDb('),
      verify.indexOf('})', verify.indexOf('openDb(')),
    )
    expect(call).toContain('skipIntegrityCheck: p.options.skipIntegrityCheck')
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
          restore: composeRestoreDrivers(),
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
          restore: composeRestoreDrivers(),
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
          restore: composeRestoreDrivers(),
        }),
      )
      expect(res.status).toBe('error')
      // RFC-715: nothing armed = no restore operation directory.
      expect(restoreOperationsOf(appHome)).toEqual([])
    } finally {
      if (saved === undefined) delete process.env.AGENT_WORKFLOW_HOME
      else process.env.AGENT_WORKFLOW_HOME = saved
    }
  })
})
