// RFC-716 (RFC-294 W9-E, second batch) — every reader of `backups/` reads the receipt catalog (AC-3 / AC-4 / AC-6):
//   - doctor's line counts verified, receipt-less and damaged archives apart, names the newest verified one, the last
//     failed or interrupted attempt and the stale temporaries (research P1c: a truncated archive was "a backup");
//   - the guidance recommends only a verified restorable archive (P2b / P12: never the forensic copy, never
//     `pre-restore-fs-*`, never a damaged one);
//   - retention: the job's one-time check finds a truncated pre-RFC-716 archive, which then neither counts nor is
//     deleted — the good backup survives `backupProtectedKeepCount=1` (P3 flips); the check is bounded per run;
//   - the restore door refuses a damaged archive with `restore-artifact-damaged` (P13), CLI `--skip-integrity-check`
//     passes it, and the plan names the backup by its receipt.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { DbCorruptionError, type DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { tarGz } from '@/platform/persistence/archive'
import { createLocalBackupOperations } from '@/modules/system-operations/infrastructure/local/localBackupOperations'
import {
  describeLocalBackups,
  recoveryCandidateLines,
} from '@/modules/system-operations/infrastructure/local/backupGuidance'
import { databaseCorruptionGuidance } from '@/modules/system-operations/infrastructure/local/databaseCorruptionGuidance'
import { pruneLocalBackups } from '@/modules/system-operations/infrastructure/local/localBackupPrune'
import { createRestoreArtifactVerifier } from '@/modules/system-operations/infrastructure/local/restoreArtifactVerification'
import { restoreCommand } from '@/cli/restore'
import type { LocalSystemOperationContext } from '@/modules/system-operations/public/types'
import { createBackup, rawCopy } from './helpers/backups'
import { failedPostgresqlQuery } from './helpers/failedQuery'
import { restoreOperationsForTest } from './helpers/restoreOperations'
import { useScopedEnv } from './helpers/scopedEnv'
import { removeTempDirSync } from './fixtures/tempDir'

const scopedEnv = useScopedEnv()
const homes: string[] = []
const dbs: DbClient[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.$client.close()
  for (const home of homes.splice(0)) removeTempDirSync(home)
})

function installedHome(): { appHome: string; db: DbClient } {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc716-readers-'))
  homes.push(appHome)
  const db = createInMemoryDb()
  dbs.push(db)
  const { generation_id: generationId } = db.$client
    .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
    .get() as { generation_id: string }
  writeGenerationPointerV2({
    pointerPath: join(appHome, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId,
      provider: 'sqlite',
      role: 'installed',
      database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
      contractDigest: persistenceHead().contract.contract.digest,
      planDigest: persistenceHead().sqlite.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  return { appHome, db }
}

async function backup(home: { appHome: string; db: DbClient }, now?: number) {
  return await createBackup({
    contract: getLogicalSchemaContract(),
    db: home.db,
    appHome: home.appHome,
    ...(now === undefined ? {} : { now }),
  })
}

/** Truncate a copy of an archive to a pre-RFC-716 name without a receipt (what a killed old writer left). */
function truncatedLegacy(appHome: string, from: string, name: string, mtimeMs: number): string {
  const path = join(appHome, 'backups', name)
  const bytes = readFileSync(from)
  writeFileSync(path, bytes.subarray(0, Math.floor(bytes.length / 2)))
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000)
  return path
}

describe('doctor and the guidance read the catalog', () => {
  test('verified, receipt-less and damaged archives are reported apart', async () => {
    const home = installedHome()
    const good = await backup(home)
    truncatedLegacy(home.appHome, good.path, 'agent-workflow-legacy.tar.gz', Date.now())
    // a receipt-less intact archive (an older binary's)
    writeFileSync(
      join(home.appHome, 'backups', 'agent-workflow-older.tar.gz'),
      readFileSync(good.path),
    )
    let line = describeLocalBackups(home.appHome)
    expect(line).toContain('1 verified (1 restorable), 2 without receipt, 0 damaged')
    expect(line).toContain(`(${good.path.slice(good.path.lastIndexOf('/') + 1)})`)
    // The retention job's one-time check finds the truncated one.
    await createLocalBackupOperations({ appHome: home.appHome }).prune({
      count: 7,
      days: 30,
      protectedKeepCount: 10,
    })
    line = describeLocalBackups(home.appHome)
    expect(line).toContain('1 verified (1 restorable), 1 without receipt, 1 damaged')
    expect(line).toContain('damaged: agent-workflow-legacy.tar.gz')
  })

  // Design gate N8: a verified configuration-only (or forensic) copy is counted as verified, not as restorable.
  test('verified archives that are not restorable are counted apart from the restorable ones', async () => {
    const home = installedHome()
    await backup(home)
    writeFileSync(join(home.appHome, 'config.json'), '{}')
    await createLocalBackupOperations({
      appHome: home.appHome,
      checkpoint: async () => undefined,
    }).preRestoreCopies({ restoreOperationId: 'dbm_restore_n8', acceptedAt: 0, livePath: null })
    expect(describeLocalBackups(home.appHome)).toContain(
      '2 verified (1 restorable), 0 without receipt, 0 damaged',
    )
  })

  test('the last failed attempt and stale temporaries are named', async () => {
    const home = installedHome()
    await createLocalBackupOperations({
      appHome: home.appHome,
      snapshot: () => ({
        provider: 'sqlite',
        source: () => ({ generationId: null, pointerDigest: null }),
        async assemble() {
          throw new Error('disk full (simulated)')
        },
      }),
      checkpoint: async () => undefined,
    })
      .request({ includeWorktrees: false }, { origin: 'cli', requestId: null }, { prepare: false })
      .catch(() => undefined)
    const dead = Bun.spawn(['true'])
    await dead.exited
    mkdirSync(join(home.appHome, 'backups', `.plan-1-${dead.pid}`), { recursive: true })
    const line = describeLocalBackups(home.appHome)
    expect(line).toContain('none yet')
    expect(line).toMatch(/last failed attempt bkp_\S+ \(manual, [^)]+\): disk full \(simulated\)/)
    expect(line).toContain('1 stale temporary')
  })

  // Implementation gate nit (proposal goal 2): an attempt that fails before its staging exists (the preparation
  // participant, opening the database) is recorded too, not only logged. RFC-294 AC-17 (2026-12-22): a failed query with
  // the database's own code and reason, not with the statement.
  test.each([
    [
      'refused',
      Object.assign(new Error('a repository holds a credential in its path'), {
        code: 'repository-backup-preparation-refused',
      }),
      {
        code: 'repository-backup-preparation-refused',
        message: 'a repository holds a credential in its path',
      },
    ],
    [
      'a failed query',
      failedPostgresqlQuery('42501', 'permission denied for table cached_repos'),
      { code: '42501', message: 'permission denied for table cached_repos' },
    ],
  ])(
    'a backup that fails before its staging is recorded at phase requested: %s',
    async (_name, failure, recorded) => {
      const home = installedHome()
      await expect(
        createLocalBackupOperations({
          appHome: home.appHome,
          prepare: async () => {
            throw failure
          },
          checkpoint: async () => undefined,
        }).request(
          { includeWorktrees: false },
          { origin: 'http', requestId: 'req-1' },
          { prepare: true },
        ),
      ).rejects.toThrow(failure.message)
      const operations = createLocalBackupOperations({ appHome: home.appHome })
      expect(operations.list().attempts[0]).toMatchObject({
        outcome: 'failed',
        phase: 'requested',
        kind: 'manual',
        fileName: null,
        request: { origin: 'http', requestId: 'req-1' },
        error: recorded,
      })
      expect(describeLocalBackups(home.appHome)).toContain('last failed attempt bkp_')
    },
  )

  test('Recover with names the newest verified restorable backup — never forensic, fs-only or damaged', async () => {
    const home = installedHome()
    const good = await backup(home, Date.now() - 60_000)
    // newer, but not restorable: a forensic copy (receipt says the source failed quick_check), a configuration-only
    // copy, a truncated legacy archive.
    writeFileSync(join(home.appHome, 'db.sqlite'), 'not a database at all')
    const forensic = await rawCopy({
      kind: 'pre-migration',
      appHome: home.appHome,
      filenameStem: 'pre-migration-unknown-29',
    })
    const receiptPath = `${forensic.path}.receipt.json`
    writeFileSync(
      receiptPath,
      JSON.stringify({
        ...JSON.parse(readFileSync(receiptPath, 'utf8')),
        sourceIntegrity: 'failed',
      }),
    )
    const fsSource = join(home.appHome, 'fs-src')
    mkdirSync(fsSource)
    writeFileSync(join(fsSource, 'config.json'), '{}')
    await tarGz(fsSource, join(home.appHome, 'backups', `pre-restore-fs-${Date.now()}.tar.gz`))
    truncatedLegacy(home.appHome, good.path, 'scheduled-legacy.tar.gz', Date.now())
    await createLocalBackupOperations({ appHome: home.appHome }).prune({
      count: 7,
      days: 30,
      protectedKeepCount: 10,
    })
    const { lines, recommended } = recoveryCandidateLines(home.appHome)
    expect(recommended).toBe(good.path)
    const text = lines.join('\n')
    expect(text).toContain('Verified backups (newest first):')
    expect(text).toContain(
      `${forensic.path} — forensic copy of a database that failed its integrity check`,
    )
    expect(text).toMatch(
      /pre-restore-fs-\d+\.tar\.gz — configuration and skills only \(no database\)/,
    )
    expect(text).toContain('scheduled-legacy.tar.gz — damaged:')
  })

  // RFC-213 / RFC-739: the start program prints this and ends; until RFC-739 it wrote the text itself.
  test('a damaged database: which file, what the check found, and the restore command of the newest backup', async () => {
    const home = installedHome()
    const good = await backup(home)
    scopedEnv.set('AGENT_WORKFLOW_HOME', home.appHome)
    const failure = new DbCorruptionError(
      '/somewhere/db.sqlite',
      ['row 1 missing', 'page 2', 'page 3', 'page 4'],
      'disk full',
    )
    expect(databaseCorruptionGuidance(failure)?.split('\n')).toEqual([
      '',
      '✖ agent-workflow: database corruption detected — refusing to start.',
      '  db:          /somewhere/db.sqlite',
      '  quick_check: row 1 missing; page 2; page 3',
      '',
      '  (the forensic copy of this database was not written: disk full)',
      '',
      ...recoveryCandidateLines(home.appHome).lines,
      '',
      `  Recover with: agent-workflow restore ${good.path}`,
      '  (Last resort, unsafe: AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK=1 agent-workflow start)',
      '',
    ])
  })

  test('without a backup, or with a folder that cannot be read, the guidance still says where one was looked for', () => {
    const home = installedHome()
    scopedEnv.set('AGENT_WORKFLOW_HOME', home.appHome)
    const expected = [
      '',
      '✖ agent-workflow: database corruption detected — refusing to start.',
      '  db:          db.sqlite',
      '  quick_check: malformed',
      '',
      `  No restorable backup found under ${join(home.appHome, 'backups')}.`,
      '  If you have a backup tarball elsewhere: agent-workflow restore <tarball>',
      '  (Last resort, unsafe: AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK=1 agent-workflow start)',
      '',
    ]
    const guidance = () =>
      databaseCorruptionGuidance(new DbCorruptionError('db.sqlite', ['malformed']))?.split('\n')
    expect(guidance()).toEqual(expected)
    writeFileSync(join(home.appHome, 'backups'), 'not a folder')
    expect(guidance()).toEqual(expected)
  })

  test('a catalog that cannot be told costs the list of backups, not the rest of the guidance', async () => {
    const home = installedHome()
    const { path } = await backup(home)
    scopedEnv.set('AGENT_WORKFLOW_HOME', home.appHome)
    const receipt = JSON.parse(readFileSync(`${path}.receipt.json`, 'utf8')) as {
      times: { verifiedAt: number }
    }
    // A time no calendar holds: a receipt may carry it, and writing it out as a date throws.
    receipt.times.verifiedAt = Number.MAX_SAFE_INTEGER
    writeFileSync(`${path}.receipt.json`, JSON.stringify(receipt))
    expect(() => recoveryCandidateLines(home.appHome)).toThrow(RangeError)
    const guidance = databaseCorruptionGuidance(new DbCorruptionError('db.sqlite', ['malformed']))
    expect(guidance?.split('\n').slice(3, 8)).toEqual([
      '  quick_check: malformed',
      '',
      `  No restorable backup found under ${join(home.appHome, 'backups')}.`,
      '  If you have a backup tarball elsewhere: agent-workflow restore <tarball>',
      '  (Last resort, unsafe: AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK=1 agent-workflow start)',
    ])
  })

  test('any other failure has no guidance of its own here', () => {
    expect(databaseCorruptionGuidance(new Error('database is locked'))).toBeNull()
    expect(databaseCorruptionGuidance('database corruption detected')).toBeNull()
    // The name alone does not make one: the guidance names the file and what the check found.
    const facts = { name: 'DbCorruptionError', dbPath: 'db.sqlite', checkErrors: ['malformed'] }
    const failure = (change: object) => Object.assign(new Error('damaged'), { ...facts, ...change })
    expect(databaseCorruptionGuidance(failure({}))).toContain('db.sqlite')
    for (const change of [
      { name: 'SchemaDriftError' },
      { dbPath: 7 },
      { checkErrors: 'malformed' },
      { checkErrors: ['malformed', 7] },
    ])
      expect(databaseCorruptionGuidance(failure(change)), JSON.stringify(change)).toBeNull()
    expect(databaseCorruptionGuidance({ ...facts, message: 'damaged' })).toBeNull()
  })

  test('an empty reason for the missing forensic copy is no reason, and is not shown', () => {
    const home = installedHome()
    scopedEnv.set('AGENT_WORKFLOW_HOME', home.appHome)
    for (const reason of ['', undefined])
      expect(
        databaseCorruptionGuidance(new DbCorruptionError('db.sqlite', ['malformed'], reason)),
      ).not.toContain('forensic copy')
  })
})

describe('retention on the catalog', () => {
  test('research P3 flips: a truncated newer legacy archive no longer evicts the only good backup', async () => {
    const home = installedHome()
    const good = await backup(home, Date.now() - 3_600_000)
    truncatedLegacy(home.appHome, good.path, 'agent-workflow-newer.tar.gz', Date.now())
    const result = await pruneLocalBackups({
      appHome: home.appHome,
      retentionCount: 7,
      retentionDays: 30,
      maxTotalBytes: 0,
      protectedKeepCount: 1,
    })
    expect(result).toMatchObject({ deleted: 0, kept: 1, excluded: 1, checked: 1 })
    expect(existsSync(good.path)).toBe(true)
    expect(existsSync(join(home.appHome, 'backups', 'agent-workflow-newer.tar.gz'))).toBe(true)
    // The check is written once; the next run reads nothing again.
    expect(
      existsSync(join(home.appHome, 'backups', 'agent-workflow-newer.tar.gz.check.json')),
    ).toBe(true)
    expect(
      (
        await pruneLocalBackups({
          appHome: home.appHome,
          retentionCount: 7,
          retentionDays: 30,
          maxTotalBytes: 0,
          protectedKeepCount: 1,
        })
      ).checked,
    ).toBe(0)
  })

  test('a damaged archive with a receipt (size differs) is excluded too', async () => {
    const home = installedHome()
    const older = await backup(home, Date.now() - 7_200_000)
    const newer = await backup(home, Date.now() - 3_600_000)
    const bytes = readFileSync(newer.path)
    writeFileSync(newer.path, bytes.subarray(0, bytes.length - 10))
    const result = await pruneLocalBackups({
      appHome: home.appHome,
      retentionCount: 7,
      retentionDays: 30,
      maxTotalBytes: 0,
      protectedKeepCount: 1,
    })
    expect(result).toMatchObject({ deleted: 0, excluded: 1, checked: 0 })
    expect(existsSync(older.path) && existsSync(newer.path)).toBe(true)
  })

  // Design gate N3 (implementation gate SF2): an archive copied or renamed together with its receipt carries a receipt
  // that names another file. It is treated like an archive without one: checked ONCE (its check is read back), damaged
  // when truncated, and `backup verify` reports it without a receipt rather than as differing from one.
  test('a receipt naming another file: checked once, classified by its check, verified as having no receipt', async () => {
    const home = installedHome()
    const good = await backup(home, Date.now() - 3_600_000)
    const goodName = good.path.slice(good.path.lastIndexOf('/') + 1)
    const backups = join(home.appHome, 'backups')
    const copyWithReceipt = (name: string, bytes: Buffer) => {
      writeFileSync(join(backups, name), bytes)
      writeFileSync(
        join(backups, `${name}.receipt.json`),
        readFileSync(`${good.path}.receipt.json`),
      )
    }
    copyWithReceipt('agent-workflow-copied-intact.tar.gz', readFileSync(good.path))
    const bytes = readFileSync(good.path)
    copyWithReceipt(
      'agent-workflow-copied-truncated.tar.gz',
      bytes.subarray(0, Math.floor(bytes.length / 2)),
    )
    const operations = createLocalBackupOperations({ appHome: home.appHome })
    const policy = { count: 7, days: 30, protectedKeepCount: 10 }
    expect((await operations.prune(policy)).checked).toBe(2)
    // The checks are read back: nothing is checked again.
    expect((await operations.prune(policy)).checked).toBe(0)
    const entries = new Map(operations.list().entries.map((entry) => [entry.name, entry]))
    expect(entries.get('agent-workflow-copied-intact.tar.gz')).toMatchObject({
      state: 'unreceipted',
      checked: true,
      restorable: true,
    })
    expect(entries.get('agent-workflow-copied-truncated.tar.gz')).toMatchObject({
      state: 'damaged',
      restorable: false,
    })
    expect(entries.get(goodName)).toMatchObject({ state: 'verified' })
    expect(recoveryCandidateLines(home.appHome).recommended).toBe(good.path)
    const [intact] = await operations.verify('agent-workflow-copied-intact.tar.gz', { deep: false })
    expect(intact).toMatchObject({ ok: true, receipt: 'none', backupId: null })
  })

  test('the one-time check is bounded per run (the rest waits for the next run)', async () => {
    const home = installedHome()
    const good = await backup(home)
    for (let index = 0; index < 3; index++)
      writeFileSync(
        join(home.appHome, 'backups', `agent-workflow-legacy-${index}.tar.gz`),
        readFileSync(good.path),
      )
    const operations = createLocalBackupOperations({
      appHome: home.appHome,
      legacyCheckBudget: { bytes: 1, ms: 60_000 },
    })
    const policy = { count: 7, days: 30, protectedKeepCount: 10 }
    expect((await operations.prune(policy)).checked).toBe(1)
    expect((await operations.prune(policy)).checked).toBe(1)
    expect((await operations.prune(policy)).checked).toBe(1)
    expect((await operations.prune(policy)).checked).toBe(0)
  })
})

describe('the restore door (research P13)', () => {
  test('a flipped byte is refused with restore-artifact-damaged; the intact archive names its receipt', async () => {
    const home = installedHome()
    mkdirSync(join(home.appHome, 'skills', 'big'), { recursive: true })
    writeFileSync(
      join(home.appHome, 'skills', 'big', 'blob.bin'),
      Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))),
    )
    const good = await backup(home)
    const verifier = createRestoreArtifactVerifier()
    const verified = await verifier.verify(good.path)
    expect(verified.receipt?.backupId).toBe(good.backupId)
    expect(verified.digest).toBe(good.archiveDigest)
    const flipped = join(home.appHome, 'flipped.tar.gz')
    const bytes = readFileSync(good.path)
    bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0x01
    writeFileSync(flipped, bytes)
    await expect(verifier.verify(flipped)).rejects.toMatchObject({
      code: 'restore-artifact-damaged',
      category: 'validation',
    })
  })

  test('bytes that differ from the receipt beside them are refused; the CLI override passes them (staged)', async () => {
    const home = installedHome()
    const good = await backup(home)
    const receiptPath = `${good.path}.receipt.json`
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    writeFileSync(
      receiptPath,
      JSON.stringify({ ...receipt, archiveDigest: `sha256:${'0'.repeat(64)}` }),
    )
    const operations = restoreOperationsForTest({ appHome: home.appHome })
    const refused = await operations
      .request({
        artifactPath: good.path,
        mode: 'staged',
        options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
      })
      .then(
        () => null,
        (error: unknown) => error,
      )
    expect(refused).toMatchObject({ code: 'restore-artifact-damaged' })
    expect((refused as Error).message).toContain('its bytes differ from its receipt')
    expect((refused as Error).message).toContain('--skip-integrity-check')
    expect(existsSync(join(home.appHome, 'restore-operations'))).toBe(false)
    const accepted = await operations.request({
      artifactPath: good.path,
      mode: 'staged',
      options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: true },
    })
    expect(accepted.kind).toBe('accepted')
    await operations.cancel()
  })

  test('the plan prints the backup id of the receipt the digest matched', async () => {
    const home = installedHome()
    const good = await backup(home)
    const lines: string[] = []
    const output = await restoreCommand([good.path], {
      context: Object.freeze({}) as LocalSystemOperationContext,
      planLocalRestore: {
        async execute() {
          return {
            backupKind: 'manual',
            backupMigrationCreatedAt: 1,
            binaryMigrationCreatedAt: 1,
            direction: 'same',
            receipt: { backupId: good.backupId, kind: 'manual', verifiedAt: 0 },
          }
        },
      },
      stageRestore: {
        async execute() {
          throw new Error('not used')
        },
      },
      activateLocalRestore: {
        async execute() {
          throw new Error('not used')
        },
      },
      async prepareRestoreArtifact() {
        return Object.freeze({}) as never
      },
      releaseRestoreArtifact() {
        lines.push('released')
      },
    })
    expect(output.output).toContain(
      `backup id: ${good.backupId} (verified 1970-01-01T00:00:00.000Z)`,
    )
    expect(lines).toEqual(['released'])
  })

  test('the local planner passes the door and matches an uploaded copy to its receipt by digest', async () => {
    const home = installedHome()
    const good = await backup(home)
    const upload = join(home.appHome, 'upload.tar.gz')
    writeFileSync(upload, readFileSync(good.path))
    const { createLocalRestorePlanner } =
      await import('@/modules/system-operations/infrastructure/local/localRestoreOperations')
    const { persistenceSchemaBinding } = await import('@/bootstrap/persistenceSchema')
    const planner = createLocalRestorePlanner({
      appHome: home.appHome,
      provider: 'sqlite',
      contract: getLogicalSchemaContract(),
      schemaHistory: persistenceSchemaBinding.history,
      databaseConfig: { provider: 'sqlite' } as never,
    })
    const plan = await planner(upload, { skipIntegrityCheck: false })
    expect(plan.receipt?.backupId).toBe(good.backupId)
    // A damaged copy is refused by the plan too; --skip-integrity-check plans it without a receipt.
    const damaged = join(home.appHome, 'damaged.tar.gz')
    writeFileSync(damaged, readFileSync(good.path).subarray(0, -64))
    await expect(planner(damaged, { skipIntegrityCheck: false })).rejects.toMatchObject({
      code: 'restore-artifact-damaged',
    })
    expect(
      readdirSync(join(home.appHome, 'backups')).filter((name) => name.startsWith('.')),
    ).toEqual([])
  })

  test('classification (every CLI restore verb) checks the archive first; --skip-integrity-check passes it', async () => {
    const home = installedHome()
    const good = await backup(home)
    const receiptPath = `${good.path}.receipt.json`
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    writeFileSync(
      receiptPath,
      JSON.stringify({ ...receipt, archiveDigest: `sha256:${'0'.repeat(64)}` }),
    )
    const { epochOfBackup } = await import('./helpers/epochSwitchProgram')
    await expect(epochOfBackup(good.path)).rejects.toMatchObject({
      code: 'restore-artifact-damaged',
    })
    expect(await epochOfBackup(good.path, { skipIntegrityCheck: true })).toBe('epoch2')
    // The classification extract lives under the home's backups/ with the pid, and is removed.
    const { Paths } = await import('@/platform/configuration/installationPaths')
    expect(
      existsSync(Paths.backupsDir)
        ? readdirSync(Paths.backupsDir).filter((name) => name.startsWith('.classify-'))
        : [],
    ).toEqual([])
  })
})

describe('every backup sweeps first', () => {
  test("a killed writer's staging is removed and recorded interrupted by the next backup", async () => {
    const home = installedHome()
    const child = Bun.spawn(['true'])
    await child.exited
    const id = 'bkp_01KD00000000000000000000ZZ'
    const staging = join(home.appHome, 'backups', `.staging-${id}-${child.pid}`)
    mkdirSync(join(staging, 'root'), { recursive: true })
    writeFileSync(join(staging, 'root', 'db.sqlite'), 'partial copy')
    writeFileSync(
      join(staging, 'attempt.json'),
      JSON.stringify({
        attemptVersion: 1,
        backupId: id,
        kind: 'scheduled',
        provider: 'sqlite',
        fileName: 'scheduled-2027-01-15T08-00-00-000.tar.gz',
        startedAt: Date.now() - 1000,
        writer: { pid: child.pid, host: hostname().slice(0, 255), appVersion: 'test' },
        request: { origin: 'scheduled', requestId: null },
        source: { generationId: null, pointerDigest: null },
        restoreOperationId: null,
      }),
    )
    const good = await backup(home)
    expect(existsSync(staging)).toBe(false)
    expect(existsSync(good.path)).toBe(true)
    const { readAttemptRecords } =
      await import('@/modules/system-operations/infrastructure/local/backupPublication')
    expect(
      readAttemptRecords(home.appHome).map((record) => [record.backupId, record.outcome]),
    ).toContainEqual([id, 'interrupted'])
  })
})

describe('the CLI backup verbs', () => {
  test('`backup` prints the backup id and the archive digest of the published archive', async () => {
    const { backupCommand } = await import('@/cli/backup')
    const result = await backupCommand([], {
      context: Object.freeze({}) as LocalSystemOperationContext,
      requestBackup: {
        async execute() {
          return {
            path: '/home/u/backups/agent-workflow-1.tar.gz',
            sizeBytes: 1024 * 1024,
            contents: { workflows: 2, skills: 3, db: true, config: true },
            backupId: 'bkp_01KD00000000000000000000AB',
            archiveDigest: `sha256:${'a'.repeat(64)}`,
          }
        },
      },
    })
    expect(result.status).toBe('ok')
    expect(result.output).toContain('backup written: /home/u/backups/agent-workflow-1.tar.gz')
    expect(result.output).toContain('  backup id: bkp_01KD00000000000000000000AB')
    expect(result.output).toContain(`  digest:    sha256:${'a'.repeat(64)}`)
  })

  test('`backup list --json` and `backup verify --all` report every archive; a damaged one fails verify', async () => {
    const home = installedHome()
    const good = await backup(home)
    truncatedLegacy(home.appHome, good.path, 'agent-workflow-legacy.tar.gz', Date.now())
    const { backupCatalogCommand } = await import('@/cli/backup')
    const { projectLocalBackupCatalog } =
      await import('@/modules/system-operations/application/systemOperations')
    const operations = createLocalBackupOperations({ appHome: home.appHome })
    const deps = {
      list: () => projectLocalBackupCatalog(operations.list()),
      verify: (target: string, options: { readonly deep: boolean }) =>
        operations.verify(target, options),
    }
    const listed = JSON.parse((await backupCatalogCommand('list', ['--json'], deps)).output) as {
      backups: { name: string; state: string; backupId: string | null }[]
    }
    expect(
      listed.backups.map((entry) => [entry.name.startsWith('agent-workflow-legacy'), entry.state]),
    ).toEqual([
      [true, 'unreceipted'],
      [false, 'verified'],
    ])
    const verified = await backupCatalogCommand('verify', ['--all', '--deep'], deps)
    expect(verified.status).toBe('error')
    expect(verified.output).toMatch(/^ok {7}\S+agent-workflow-\d{4}\S+ {2}\(receipt bkp_/m)
    expect(verified.output).toContain('db.sqlite quick_check ok')
    expect(verified.output).toMatch(
      /^DAMAGED {2}\S+agent-workflow-legacy\.tar\.gz: archive is not intact/m,
    )
    // verify recorded the legacy check: the catalog now shows it damaged.
    expect(
      operations.list().entries.find((entry) => entry.name === 'agent-workflow-legacy.tar.gz')
        ?.state,
    ).toBe('damaged')
  })
})
