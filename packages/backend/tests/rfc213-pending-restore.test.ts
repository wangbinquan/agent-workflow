import { appendSqliteSuccessor } from './helpers/epoch2SqliteSuccessor'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { composeRepositoryBackupPreparation } from '@/bootstrap/repositoryBackupPreparation'
// RFC-213 PR-1b — staged ("hot") restore applied on boot.
//
// design/RFC-213-disaster-recovery/design.md §4.2 / §7 #6: the staged restore is
// applied AFTER the daemon lock and BEFORE the database is opened, so the FIRST
// open sees the RESTORED database.
//
// RFC-715 (RFC-294 W9-E): a staged restore is a durable restore operation
// (`restore-operations/<op>/`, mode `staged`, phase `accepted`) that the boot's
// restore step drives to `verified` (`applyDue`). What replaced the RFC-213 marker
// mechanics, locked below:
//   - idempotent: a verified operation is never applied again (the journal, not a
//     "tarball already deleted" signal, says it was applied — research M18);
//   - a failure after the replacement started fails closed on EVERY boot until the
//     operation is resumed or rolled back (the RFC-213 quarantine served the mixed
//     state on the second boot — research M7);
//   - a failure before any replacement leaves the live generation intact: the boot
//     serves it and the open operation stays visible and cancelable (the RFC-213
//     P1-1 anti-brick);
//   - staging is atomic (temp directory + rename) and another open restore refuses
//     a second stage (409 `recovery-operation-open`) until it is canceled; the same
//     backup on the same generation is the same operation;
//   - a legacy `.restore-pending/` marker left by an older binary is adopted once.
//
// MUTATION CHECKS (manually verified on RFC-213; the RFC-715 equivalents):
//   - skip the `verified` transition → the second boot re-applies → the idempotency test reds.
//   - let the boot serve after a post-replacement failure → the fail-closed test reds.

import { workflowFixture } from './helpers/model'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeRestoreDrivers } from '@/bootstrap/restoreDrivers'
import { afterEach, describe, expect, test } from 'bun:test'
import { removeTempDirSync } from './fixtures/tempDir'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { openDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createBackup } from './helpers/backups'
import {
  RestoreDowngradeError,
  RestoreIntegrityError,
  validateBackupForStage,
} from '../src/platform/persistence/sqlite/systemProviderRestore'
import { writeManifest } from '../src/platform/persistence/sqlite/systemBackupManifest'
import { tarGz } from '../src/platform/persistence/archive'
import { quickCheckDbFile } from '../src/platform/persistence/sqlite/integrity'
import { readFileSync } from 'node:fs'
import { restoreCommand } from '../src/cli/restore'
import { composeLocalSystemOperations } from '../src/modules/system-operations/composition'
import { composeStandaloneLocalSystemOperationsSelection } from './helpers/systemOperations'
import {
  applyDueRestoreForTest,
  doorArchiveAdmission,
  doorPayloadCheck,
  failAt,
  restoreOperationsForTest,
  stageRestoreForTest,
} from './helpers/restoreOperations'
import { liveSqlitePath, publishLiveSqlitePointer } from './helpers/restoreLiveHome'
import { parseRestoreOperation } from '@/modules/system-operations/domain/restoreOperation'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

// Slowest case took 4.16 s on CI run 40433510287 including hooks (1.46 s before RFC-395 II-b); allow 20 s.

const MIGRATIONS = resolve(import.meta.dir, '..', 'db', 'migrations')

const tmps: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rfc213-pending-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) removeTempDirSync(d)
}, 20_000)

function sqliteOf(db: DbClient): Database {
  return (db as unknown as { $client: Database }).$client
}

async function addWorkflows(db: DbClient, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await workflowFixture(db, {
      id: ulid(),
      name: `wf-${ulid()}`,
      definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
    })
  }
}

function countWorkflows(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true })
  try {
    return (db.query('SELECT count(*) AS n FROM workflows').get() as { n: number }).n
  } finally {
    db.close()
  }
}

/** The restore operations recorded in a home (operation.json of every operation directory). */
function operationsOf(appHome: string) {
  const root = join(appHome, 'restore-operations')
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((name) => name.startsWith('dbm_restore_'))
    .map((name) => parseRestoreOperation(readFileSync(join(root, name, 'operation.json'), 'utf8')))
}

/** A booted home: a live database with `workflows` rows and its pointer; returns the live path. */
async function bootedHome(appHome: string, workflows: number): Promise<string> {
  const dbPath = join(appHome, 'db.sqlite')
  const db = openDb({ path: dbPath })
  await addWorkflows(db, workflows)
  sqliteOf(db).exec('PRAGMA wal_checkpoint(TRUNCATE);')
  sqliteOf(db).close()
  publishLiveSqlitePointer(appHome, dbPath)
  return dbPath
}

async function backupOf(appHome: string, dbPath: string, now: number): Promise<string> {
  const db = openDb({ path: dbPath })
  try {
    return (await createBackup({ contract: getLogicalSchemaContract(), db, appHome, now })).path
  } finally {
    sqliteOf(db).exec('PRAGMA wal_checkpoint(TRUNCATE);')
    sqliteOf(db).close()
  }
}

describe('RFC-213 staged restore', () => {
  test('stage then apply-on-boot reverts the DB (as the first open would see)', async () => {
    const appHome = tmp()
    // State A: 2 workflows. Back it up.
    const dbPath = await bootedHome(appHome, 2)
    const backup = await backupOf(appHome, dbPath, 1)
    // State B: mutate to 3 workflows.
    const db = openDb({ path: dbPath })
    await addWorkflows(db, 1)
    sqliteOf(db).close()
    expect(countWorkflows(dbPath)).toBe(3)

    // Stage the state-A backup; it must not apply until "boot".
    const staged = await stageRestoreForTest(backup, { appHome })
    expect(staged.kind).toBe('accepted')
    expect(operationsOf(appHome).map((operation) => operation.payload)).toMatchObject([
      { mode: 'staged', phase: 'accepted', status: 'open' },
    ])
    expect(countWorkflows(dbPath)).toBe(3) // not yet applied

    // "Boot": the restore step before the database is prepared.
    expect(await applyDueRestoreForTest({ appHome })).toBe('applied')
    expect(countWorkflows(liveSqlitePath(appHome))).toBe(2) // reverted to state A
    expect(operationsOf(appHome).map((operation) => operation.payload)).toMatchObject([
      { mode: 'staged', phase: 'verified', status: 'verified' },
    ])
  }, 20_000)

  test('is idempotent: a second boot does not re-apply (research M18)', async () => {
    const appHome = tmp()
    const dbPath = await bootedHome(appHome, 1)
    const backup = await backupOf(appHome, dbPath, 1)

    await stageRestoreForTest(backup, { appHome })
    expect(await applyDueRestoreForTest({ appHome })).toBe('applied')
    const restored = liveSqlitePath(appHome)
    // A write between the two boots (an offline CLI write) must survive the second boot.
    const db = openDb({ path: restored })
    await addWorkflows(db, 1)
    sqliteOf(db).close()
    // Second boot: nothing pending.
    expect(await applyDueRestoreForTest({ appHome })).toBe('none')
    expect(liveSqlitePath(appHome)).toBe(restored)
    expect(countWorkflows(restored)).toBe(2)
  }, 20_000)

  // Impl-gate P0-1 (Codex 2026-07-22) / RFC-715 (research M7): a failure AFTER the
  // replacement started must fail closed — the pointer already names the restored
  // generation while verification did not finish — on EVERY boot, until the
  // operation is resumed (or rolled back); RFC-213 quarantined the marker and
  // served the mixed state on the second boot.
  test('a verification failure fails closed on every boot; the next clean boot finishes it', async () => {
    const appHome = tmp()
    // State A (1 wf) backed up; State B (2 wf) live.
    const dbPath = await bootedHome(appHome, 1)
    const backup = await backupOf(appHome, dbPath, 1)
    const db = openDb({ path: dbPath })
    await addWorkflows(db, 1)
    sqliteOf(db).close()
    expect(countWorkflows(dbPath)).toBe(2)

    await stageRestoreForTest(backup, { appHome })
    const fault = failAt(new Set(['restore-verify-counted']))

    const boot1 = await applyDueRestoreForTest({ appHome, checkpoint: fault }).then(
      () => null,
      (error: unknown) => error,
    )
    expect(boot1).toMatchObject({ code: 'restore-operation-incomplete' })
    // The pointer ALREADY names the restored generation (verification follows the switch).
    expect(liveSqlitePath(appHome)).not.toBe(resolve(dbPath))
    expect(countWorkflows(liveSqlitePath(appHome))).toBe(1)
    const [failed] = operationsOf(appHome)
    expect(failed?.payload).toMatchObject({ status: 'open', phase: 'replaced' })
    expect(failed?.payload.failure?.step).toBe('verify')

    // Second boot, same fault: refused again (never served unverified).
    await expect(applyDueRestoreForTest({ appHome, checkpoint: fault })).rejects.toMatchObject({
      code: 'restore-operation-incomplete',
    })
    // Fault gone: the boot resumes the operation to `verified`.
    expect(await applyDueRestoreForTest({ appHome })).toBe('applied')
    expect(operationsOf(appHome)[0]?.payload).toMatchObject({
      status: 'verified',
      failure: null,
    })
    expect(countWorkflows(liveSqlitePath(appHome))).toBe(1)
  }, 20_000)

  test('a failure right after the pointer switch is resumed by the next boot (each step runs once)', async () => {
    const appHome = tmp()
    const dbPath = await bootedHome(appHome, 1)
    const backup = await backupOf(appHome, dbPath, 1)
    const db = openDb({ path: dbPath })
    await addWorkflows(db, 1)
    sqliteOf(db).close()

    await stageRestoreForTest(backup, { appHome })
    await expect(
      applyDueRestoreForTest({
        appHome,
        checkpoint: failAt(new Set(['restore-after-pointer-written'])),
      }),
    ).rejects.toMatchObject({ code: 'restore-operation-incomplete' })
    const [failed] = operationsOf(appHome)
    expect(failed?.payload).toMatchObject({ status: 'open', phase: 'staged' })
    expect(failed?.payload.steps).toContain('pointer-written')
    expect(failed?.payload.failure?.step).toBe('replace:pointer-written')

    // The journaled steps are not repeated: the resumed boot goes on from the switch to `verified`.
    expect(await applyDueRestoreForTest({ appHome })).toBe('applied')
    expect(countWorkflows(liveSqlitePath(appHome))).toBe(1)
    expect(operationsOf(appHome)[0]?.payload.status).toBe('verified')
  }, 20_000)

  // Impl-gate P0-3 (Codex 2026-07-22): concurrent stagers must not splice their
  // state. RFC-715: acceptance is atomic (temp directory + rename); the same backup
  // on the same generation is the SAME operation, and a different one is refused
  // with `recovery-operation-open` until the staged one is canceled.
  test('a second staged restore is refused while one is open; cancel re-opens staging', async () => {
    const appHome = tmp()
    const dbPath = await bootedHome(appHome, 1)
    const backupA = await backupOf(appHome, dbPath, 1)
    const db = openDb({ path: dbPath })
    await addWorkflows(db, 1)
    sqliteOf(db).close()
    const backupB = await backupOf(appHome, dbPath, 2)

    const first = await stageRestoreForTest(backupA, { appHome })
    expect(first.kind).toBe('accepted')
    // The same request again is the same operation (not a second one, not an error).
    const again = await stageRestoreForTest(backupA, { appHome })
    expect(again.operation.payload.operationId).toBe(first.operation.payload.operationId)

    await expect(stageRestoreForTest(backupB, { appHome })).rejects.toMatchObject({
      code: 'recovery-operation-open',
      details: { kind: 'restore', operationId: first.operation.payload.operationId },
    })

    // After an explicit cancel, staging works again.
    expect((await restoreOperationsForTest({ appHome }).cancel()).cleared).toBe(true)
    const second = await stageRestoreForTest(backupB, { appHome })
    expect(second.kind).toBe('accepted')
    expect(second.operation.payload.operationId).not.toBe(first.operation.payload.operationId)
  }, 20_000)

  test('a legacy marker whose staged tarball is gone is treated as already consumed', async () => {
    const appHome = tmp()
    await bootedHome(appHome, 1)
    // A `.restore-pending/` marker an older binary left after it consumed the tarball.
    mkdirSync(join(appHome, '.restore-pending'))
    writeFileSync(
      join(appHome, '.restore-pending', 'restore-pending.json'),
      JSON.stringify({
        stagedTarball: join(appHome, '.restore-pending', 'staged.tar.gz'),
        requestedAt: 2,
      }),
    )
    // Must NOT throw / re-restore — treat as consumed, clear, continue.
    expect(await applyDueRestoreForTest({ appHome })).toBe('none')
    expect(existsSync(join(appHome, '.restore-pending'))).toBe(false)
    expect(operationsOf(appHome)).toEqual([])
  }, 20_000)

  test('no restore operation → no-op', async () => {
    const appHome = tmp()
    expect(await applyDueRestoreForTest({ appHome })).toBe('none')
    expect(existsSync(join(appHome, 'restore-operations'))).toBe(false)
  }, 20_000)
})

describe('restore --stage CLI', () => {
  const savedHome = process.env.AGENT_WORKFLOW_HOME
  afterEach(() => {
    if (savedHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
    else scopedEnv.set('AGENT_WORKFLOW_HOME', savedHome)
  }, 20_000)

  test('stages a valid backup (does not require the daemon stopped)', async () => {
    const appHome = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const dbPath = await bootedHome(appHome, 1)
    const backup = await backupOf(appHome, dbPath, 1)

    const r = await restoreCommand(
      [backup, '--stage'],
      composeLocalSystemOperations({
        schemaHistory: persistenceSchemaBinding.history,
        repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
        contract: getLogicalSchemaContract(),
        ...composeStandaloneLocalSystemOperationsSelection(getLogicalSchemaContract()),
        restore: composeRestoreDrivers(),
      }),
    )
    expect(r.status).toBe('ok')
    expect(r.output).toContain('STAGED')
    // RFC-715: the output names the staged operation.
    const [operation] = operationsOf(appHome)
    expect(operation?.payload).toMatchObject({ mode: 'staged', phase: 'accepted', status: 'open' })
    expect(r.output).toContain(operation!.payload.operationId)
  }, 20_000)
})

// ---------------------------------------------------------------------------
// 实现门（2026-07-22）回归锁 — P1-1：stage 入口校验 + apply 失败自愈不砖 boot
// ---------------------------------------------------------------------------

/** Hand-roll a tarball with the given pieces (staging dir → tar.gz). */
async function makeTarball(
  home: string,
  pieces: { db?: 'valid' | 'check-failure' | 'garbage' | 'none'; manifestLastCreatedAt?: number },
): Promise<string> {
  const staging = join(home, `mk-${ulid()}`)
  mkdirSync(staging, { recursive: true })
  // A modern backup always carries a real skills/ generation. This is also
  // required for the explicit corrupt-DB salvage path: validation must be able
  // to prove the filesystem payload without querying the damaged database.
  mkdirSync(join(staging, 'skills'))
  if (pieces.db === 'valid' || pieces.db === 'check-failure' || pieces.db === undefined) {
    const db = openDb({ path: join(staging, 'db.sqlite') })
    if (
      pieces.manifestLastCreatedAt !== undefined &&
      pieces.manifestLastCreatedAt > persistenceHead().contract.version
    )
      await appendSqliteSuccessor(sqliteOf(db))
    const rootpage =
      pieces.db === 'check-failure'
        ? (
            sqliteOf(db)
              .query("SELECT rootpage FROM sqlite_schema WHERE name='maintenance_runs'")
              .get() as { rootpage: number }
          ).rootpage
        : 0
    sqliteOf(db).close()
    if (pieces.db === 'check-failure') {
      // Keep the header and schema readable, but make an unused business-table
      // b-tree invalid. Reopening a CHECK-invalid row is not a structural-corruption oracle.
      const path = join(staging, 'db.sqlite')
      const bytes = readFileSync(path)
      const encoded = bytes.readUInt16BE(16)
      const offset = (rootpage - 1) * (encoded === 1 ? 65_536 : encoded)
      if (rootpage <= 1 || offset >= bytes.length) throw new Error('fixture-table-page-missing')
      bytes[offset] = 0xff
      writeFileSync(path, bytes)
      expect(quickCheckDbFile(path).ok).toBe(false)
    }
  } else if (pieces.db === 'garbage') {
    writeFileSync(join(staging, 'db.sqlite'), 'definitely not sqlite')
  }
  if (pieces.manifestLastCreatedAt !== undefined) {
    writeManifest(staging, {
      manifestVersion: 1,
      kind: 'manual',
      createdAt: 1,
      appVersion: 'x',
      includesWorktrees: false,
      migration: { lastHash: null, lastCreatedAt: pieces.manifestLastCreatedAt },
    })
  }
  const out = join(home, `mk-${ulid()}.tar.gz`)
  await tarGz(staging, out)
  // RFC-254: staging holds an openDb file-backed sqlite whose handle Windows
  // frees on GC, not close() — bare rm hits EBUSY. removeTempDirSync GCs first.
  removeTempDirSync(staging)
  return out
}

describe('impl-gate P1-1 — validateBackupForStage refuses at the door', () => {
  test('valid backup passes; no-db / garbage-db / downgrade refuse; escape hatch works', async () => {
    const home = tmp()
    const maxWhenNow = persistenceHead().contract.version
    const ok = await makeTarball(home, { db: 'valid', manifestLastCreatedAt: maxWhenNow })
    const plan = await validateBackupForStage(ok, {
      schemaHistory: persistenceSchemaBinding.history,
      contract: getLogicalSchemaContract(),
      checkPayload: doorPayloadCheck(),
      admitArchive: doorArchiveAdmission(),
      appHome: home,
      migrationsFolder: MIGRATIONS,
    })
    expect(plan.direction).toBe('same')
    // A native DB keeps its recorded version even without the optional outer manifest.
    const legacy = await makeTarball(home, { db: 'valid' })
    const legacyPlan = await validateBackupForStage(legacy, {
      schemaHistory: persistenceSchemaBinding.history,
      contract: getLogicalSchemaContract(),
      checkPayload: doorPayloadCheck(),
      admitArchive: doorArchiveAdmission(),
      appHome: home,
      migrationsFolder: MIGRATIONS,
    })
    expect(legacyPlan.direction).toBe('same')

    const noDb = await makeTarball(home, { db: 'none' })
    await expect(
      validateBackupForStage(noDb, {
        schemaHistory: persistenceSchemaBinding.history,
        contract: getLogicalSchemaContract(),
        checkPayload: doorPayloadCheck(),
        admitArchive: doorArchiveAdmission(),
        appHome: home,
        migrationsFolder: MIGRATIONS,
      }),
    ).rejects.toThrow(/no db\.sqlite/)

    const garbage = await makeTarball(home, { db: 'garbage' })
    await expect(
      validateBackupForStage(garbage, {
        schemaHistory: persistenceSchemaBinding.history,
        contract: getLogicalSchemaContract(),
        checkPayload: doorPayloadCheck(),
        admitArchive: doorArchiveAdmission(),
        appHome: home,
        migrationsFolder: MIGRATIONS,
      }),
    ).rejects.toThrow(RestoreIntegrityError)
    const unreadable = validateBackupForStage(garbage, {
      schemaHistory: persistenceSchemaBinding.history,
      contract: getLogicalSchemaContract(),
      checkPayload: doorPayloadCheck({ skipIntegrityCheck: true }),
      admitArchive: doorArchiveAdmission(),
      appHome: home,
      skipIntegrityCheck: true,
    })
    await expect(unreadable).rejects.toBeInstanceOf(RestoreIntegrityError)
    await expect(unreadable).rejects.toThrow(
      '--skip-integrity-check cannot restore an unreadable SQLite database',
    )
    // …but the explicit escape hatch lets a quick_check-failing package through
    // (staged with the SAME flag, so the boot apply honours it too).
    const salvageable = await makeTarball(home, { db: 'check-failure' })
    await expect(
      validateBackupForStage(salvageable, {
        schemaHistory: persistenceSchemaBinding.history,
        contract: getLogicalSchemaContract(),
        checkPayload: doorPayloadCheck(),
        admitArchive: doorArchiveAdmission(),
        appHome: home,
      }),
    ).rejects.toThrow(RestoreIntegrityError)
    const escaped = await validateBackupForStage(salvageable, {
      schemaHistory: persistenceSchemaBinding.history,
      contract: getLogicalSchemaContract(),
      checkPayload: doorPayloadCheck({ skipIntegrityCheck: true }),
      admitArchive: doorArchiveAdmission(),
      appHome: home,
      migrationsFolder: MIGRATIONS,
      skipIntegrityCheck: true,
    })
    expect(escaped.direction).toBe('same') // readable native history still determines the version

    const maxWhen = persistenceHead().contract.version
    const newer = await makeTarball(home, { db: 'valid', manifestLastCreatedAt: maxWhen + 1 })
    await expect(
      validateBackupForStage(newer, {
        schemaHistory: persistenceSchemaBinding.history,
        contract: getLogicalSchemaContract(),
        checkPayload: doorPayloadCheck(),
        admitArchive: doorArchiveAdmission(),
        appHome: home,
        migrationsFolder: MIGRATIONS,
      }),
    ).rejects.toThrow(RestoreDowngradeError)
  }, 20_000)
})

describe('impl-gate P1-1 — a failed staged apply self-heals instead of bricking boot', () => {
  // RFC-715: a garbage archive can no longer be staged (door validation); an OLDER binary's legacy marker can still
  // name one. The boot adopts it as a staged operation; its stage step fails before anything is replaced, so the boot
  // serves the untouched live generation ('deferred'), the open operation stays visible with its failure, and a cancel
  // ends it — the loop never bricks the boot.
  test('apply fails before any replacement, the boot continues, cancel ends the operation', async () => {
    const home = tmp()
    const dbPath = await bootedHome(home, 1)
    const liveBytes = readFileSync(dbPath)
    mkdirSync(join(home, '.restore-pending'))
    const garbageTar = join(home, '.restore-pending', 'staged.tar.gz')
    writeFileSync(garbageTar, 'not a tarball')
    writeFileSync(
      join(home, '.restore-pending', 'restore-pending.json'),
      JSON.stringify({ stagedTarball: garbageTar, requestedAt: 7 }),
    )

    expect(await applyDueRestoreForTest({ appHome: home })).toBe('deferred')
    expect(readFileSync(dbPath)).toEqual(liveBytes) // boot continues on the untouched DB
    expect(liveSqlitePath(home)).toBe(resolve(dbPath))
    expect(existsSync(join(home, '.restore-pending'))).toBe(false) // adopted, legacy marker gone
    const [operation] = operationsOf(home)
    expect(operation?.payload).toMatchObject({ mode: 'staged', phase: 'accepted', status: 'open' })
    expect(operation?.payload.failure?.step).toBe('stage')

    // Second boot: still not bricked (the live generation is intact).
    expect(await applyDueRestoreForTest({ appHome: home })).toBe('deferred')
    // The operator ends it; the next boot is clean.
    expect((await restoreOperationsForTest({ appHome: home }).cancel()).cleared).toBe(true)
    expect(await applyDueRestoreForTest({ appHome: home })).toBe('none')
    expect(operationsOf(home)[0]?.payload).toMatchObject({
      status: 'canceled',
      endReason: 'requested',
    })
  }, 20_000)
})

describe('impl-gate P1-5 — pending visibility + cancel primitives', () => {
  // RFC-715: the staged operation is the pending restore; status reads the journal and cancel ends it.
  test('status reflects the staged operation; cancel dis-arms', async () => {
    const home = tmp()
    await bootedHome(home, 1)
    const operations = restoreOperationsForTest({ appHome: home })
    expect((await operations.status()).operation).toBeNull()
    expect((await operations.cancel()).cleared).toBe(false)

    const tarPath = await makeTarball(home, { db: 'valid' })
    await stageRestoreForTest(tarPath, { appHome: home, noMigrate: true })
    const info = (await operations.status()).operation?.payload
    expect(info).toMatchObject({ mode: 'staged', phase: 'accepted', status: 'open' })
    expect(info?.options.noMigrate).toBe(true)
    expect((info?.artifactBytes ?? 0) > 0).toBe(true)

    expect((await operations.cancel()).cleared).toBe(true)
    expect((await operations.status()).operation?.payload.status).toBe('canceled')
    expect((await operations.cancel()).cleared).toBe(false)
    // A canceled staged operation is never applied.
    expect(await applyDueRestoreForTest({ appHome: home })).toBe('none')
  }, 20_000)
})
