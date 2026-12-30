// RFC-716 (RFC-294 W9-E, second batch) — the copies the boot preparation and a SQLite restore take (AC-4 / AC-5):
//   - a pre-migration copy that cannot be written refuses the boot with an explanatory error naming the cause and the
//     `backupOnMigration=false` opt-out (research P11: a bare `EEXIST: … mkdir …/backups`), and the database is not
//     upgraded; with the opt-out the boot upgrades without a copy;
//   - on a corrupt database the forensic copy's own failure no longer hides the corruption (the error carries it and
//     the guidance still prints); repeated failed boots on the same corrupt database keep ONE forensic copy (P2b);
//   - the pre-restore copies are published backups whose receipts name the restore operation (and the pair).
import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DbCorruptionError, type DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { openDb } from './helpers/sqliteDatabase'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { deriveSchemaEdge } from '@/platform/persistence/schema/history/edgeDiff'
import { compileContract } from '@/platform/persistence/schema/contract'
import { column } from '@/platform/persistence/schema/dsl'
import {
  getLogicalSchemaContract,
  persistenceSchema,
  persistenceSchemaBinding,
  substitutePersistenceSchemaHistory,
} from '@/bootstrap/persistenceSchema'
import { prepareDatabaseProviderForBoot } from '@/modules/system-operations/composition'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { createLocalBackupOperations } from '@/modules/system-operations/infrastructure/local/localBackupOperations'
import { BackupReceiptSchema } from '@/modules/system-operations/domain/backupOperation'
import { readAttemptRecords } from '@/modules/system-operations/infrastructure/local/backupPublication'
import { removeTempDirSync } from './fixtures/tempDir'
import { preMigrationCopy } from './helpers/backups'
import { holdDatabase } from './helpers/heldDatabase'

let restoreHistory = (): void => {}
const homes: string[] = []
afterEach(() => {
  restoreHistory()
  restoreHistory = () => {}
  for (const home of homes.splice(0)) removeTempDirSync(home)
})
function tmp(): string {
  const home = mkdtempSync(join(tmpdir(), 'rfc716-copy-'))
  homes.push(home)
  return home
}

// A real declared successor makes an installed database older than the binary (as rfc213-pre-migration-backup does).
const head = persistenceHead()
const tables = persistenceSchema.tables.map((table) =>
  table.id === 'tasks'
    ? {
        ...table,
        columns: { ...table.columns, rfc716Probe: column.text('rfc716_probe', { nullable: true }) },
      }
    : table,
)
const tableById = new Map(tables.map((table) => [table.id, table]))
const registry = {
  ...persistenceSchema,
  tables,
  contributions: persistenceSchema.contributions.map((contribution) => ({
    ...contribution,
    tables: contribution.tables.map((table) => tableById.get(table.id)!),
  })),
}
const successor = createHistoryVersion({
  registry,
  previous: head,
  edge: deriveSchemaEdge('add-column', head.contract.contract, compileContract(registry)),
  slug: 'rfc716-copy',
})

async function installedBehindBinary(backupOnMigration: boolean | undefined) {
  const home = tmp()
  const options = {
    config: { provider: 'sqlite' as const },
    contract: getLogicalSchemaContract(),
    liveSchema: persistenceSchemaBinding,
    sqlitePath: join(home, 'db.sqlite'),
    generationPointerPath: join(home, 'database-generation.json'),
    operationsRoot: join(home, 'database-migrations'),
    lockPath: join(home, '.daemon.lock'),
    sqliteOptions: {},
    ...(backupOnMigration === undefined ? {} : { backupOnMigration }),
  }
  const first = await prepareDatabaseProviderForBoot(options)
  await first.runtime.close()
  const pointer = readGenerationPointerV2(options.generationPointerPath)
  if (pointer.payload.database.kind !== 'sqlite-file') throw new Error('fixture')
  restoreHistory = substitutePersistenceSchemaHistory(() => ({
    head: () => successor,
    history: () => [head, successor],
  }))
  return { home, options, dbPath: join(home, pointer.payload.database.relativePath) }
}

function installedVersion(dbPath: string): number {
  const native = new Database(dbPath, { readonly: true })
  try {
    return (
      native.query('SELECT MAX(version) AS version FROM aw_meta_schema_history').get() as {
        version: number
      }
    ).version
  } finally {
    native.close()
  }
}

describe('the pre-migration copy fails closed with an explanatory error (research P11)', () => {
  test('backups/ is not writable: the boot refuses, names the cause and the opt-out, and does not upgrade', async () => {
    const { home, options, dbPath } = await installedBehindBinary(undefined)
    writeFileSync(join(home, 'backups'), 'a regular file where the directory belongs')
    const failure = await prepareDatabaseProviderForBoot(options).then(
      async (prepared) => {
        await prepared.runtime.close()
        return null
      },
      (error: unknown) => error as Error,
    )
    expect(failure).toMatchObject({ code: 'backup-copy-failed' })
    expect(failure?.message).toContain('the pre-migration backup could not be written')
    expect(failure?.message).toContain(
      `version ${head.contract.version} -> ${successor.contract.version}`,
    )
    expect(failure?.message).toContain('backupOnMigration=false')
    expect(failure?.message).toContain('EEXIST')
    expect(installedVersion(dbPath)).toBe(head.contract.version)
  })

  test('backupOnMigration=false upgrades without a copy (the explicit opt-out)', async () => {
    const { home, options, dbPath } = await installedBehindBinary(false)
    writeFileSync(join(home, 'backups'), 'still a file')
    const prepared = await prepareDatabaseProviderForBoot(options)
    await prepared.runtime.close()
    expect(installedVersion(dbPath)).toBe(successor.contract.version)
  })

  test('a writable home gets the copy with a receipt naming the versions, then upgrades', async () => {
    const { home, options, dbPath } = await installedBehindBinary(undefined)
    const prepared = await prepareDatabaseProviderForBoot(options)
    await prepared.runtime.close()
    expect(installedVersion(dbPath)).toBe(successor.contract.version)
    const archive = readdirSync(join(home, 'backups')).find(
      (name) =>
        name.startsWith(`pre-migration-${head.contract.version}-`) && name.endsWith('.tar.gz'),
    )!
    const receipt = BackupReceiptSchema.parse(
      JSON.parse(readFileSync(join(home, 'backups', `${archive}.receipt.json`), 'utf8')),
    )
    expect(receipt).toMatchObject({
      kind: 'pre-migration',
      provider: 'sqlite',
      migration: { fromVersion: head.contract.version, toVersion: successor.contract.version },
      request: { origin: 'boot', requestId: null },
      manifest: { manifestVersion: 1, kind: 'pre-migration' },
      sourceIntegrity: 'ok',
    })
  })
})

function corruptDatabase(home: string): string {
  const dbPath = join(home, 'corrupt.sqlite')
  const db: DbClient = openDb({ path: dbPath })
  const sqlite = (db as unknown as { $client: Database }).$client
  sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  sqlite.close()
  const bytes = readFileSync(dbPath)
  // Overwrite a few interior pages (the header stays valid, quick_check fails).
  for (let offset = 4096 * 3; offset < Math.min(bytes.length, 4096 * 6); offset++)
    bytes[offset] = 0x5a
  writeFileSync(dbPath, bytes)
  return dbPath
}

describe('the forensic copy of a corrupt database', () => {
  test('repeated failed boots on the same corrupt database keep one forensic copy (research P2b)', async () => {
    const home = tmp()
    const dbPath = corruptDatabase(home)
    const copy = () =>
      preMigrationCopy({
        appHome: home,
        dbPath,
        recordedVersion: null,
        binaryVersion: head.contract.version,
        corruption: { errors: ['simulated'] },
      })
    await copy()
    await copy()
    await copy()
    const archives = () =>
      readdirSync(join(home, 'backups')).filter(
        (name) => name.startsWith('pre-migration-unknown-') && name.endsWith('.tar.gz'),
      )
    expect(archives()).toHaveLength(1)
    const receipt = BackupReceiptSchema.parse(
      JSON.parse(readFileSync(join(home, 'backups', `${archives()[0]}.receipt.json`), 'utf8')),
    )
    expect(receipt.sourceIntegrity).toBe('failed')
    expect(receipt.source?.digest).toMatch(/^sha256:/)
    // Different bytes: a new forensic copy (nothing of the corrupt state is lost).
    const bytes = readFileSync(dbPath)
    bytes[4096 * 4] = bytes[4096 * 4]! ^ 0xff
    writeFileSync(dbPath, bytes)
    await copy()
    expect(archives()).toHaveLength(2)
  })

  /** An installation at this binary's head, stopped. */
  async function installed() {
    const home = tmp()
    const options = {
      config: { provider: 'sqlite' as const },
      contract: getLogicalSchemaContract(),
      liveSchema: persistenceSchemaBinding,
      sqlitePath: join(home, 'db.sqlite'),
      generationPointerPath: join(home, 'database-generation.json'),
      operationsRoot: join(home, 'database-migrations'),
      lockPath: join(home, '.daemon.lock'),
      sqliteOptions: {},
    }
    const first = await prepareDatabaseProviderForBoot(options)
    await first.runtime.close()
    const pointer = readGenerationPointerV2(options.generationPointerPath)
    if (pointer.payload.database.kind !== 'sqlite-file') throw new Error('fixture')
    return { home, options, dbPath: join(home, pointer.payload.database.relativePath) }
  }

  test('a healthy database that another process is just closing gets none: the preparation waits for it', async () => {
    const { home, options, dbPath } = await installed()
    const held = await holdDatabase(dbPath)
    held.letGoSoon()
    const prepared = await prepareDatabaseProviderForBoot(options)
    await prepared.runtime.close()
    expect(await held.ended).toBe(0)
    expect(existsSync(join(home, 'backups'))).toBeFalse()
  })

  test('the corruption still surfaces when the forensic copy fails (the error carries why)', async () => {
    const { home, options, dbPath } = await installed()
    const bytes = readFileSync(dbPath)
    for (let offset = 4096 * 3; offset < Math.min(bytes.length, 4096 * 6); offset++)
      bytes[offset] = 0x5a
    writeFileSync(dbPath, bytes)
    writeFileSync(join(home, 'backups'), 'a regular file where the directory belongs')
    const failure = await prepareDatabaseProviderForBoot(options).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(DbCorruptionError)
    expect((failure as DbCorruptionError).forensicCopyFailure).toContain(
      'the forensic copy of the corrupt database could not be written',
    )
  })
})

function restoreHome(): { readonly home: string; readonly dbPath: string } {
  const home = tmp()
  const dbPath = join(home, 'live.sqlite')
  const db: DbClient = openDb({ path: dbPath })
  ;(db as unknown as { $client: Database }).$client.close()
  writeFileSync(join(home, 'config.json'), '{"backupRetentionCount":7}')
  mkdirSync(join(home, 'skills', 'a'), { recursive: true })
  writeFileSync(join(home, 'skills', 'a', 'SKILL.md'), 'a')
  return { home, dbPath }
}

const archivesIn = (home: string) =>
  readdirSync(join(home, 'backups'))
    .filter((name) => name.endsWith('.tar.gz'))
    .sort()

describe('the pre-restore safety copies are published backups', () => {
  test('database first, then configuration / skills paired with it; both receipts name the restore operation', async () => {
    const home = tmp()
    const dbPath = join(home, 'live.sqlite')
    const db: DbClient = openDb({ path: dbPath })
    ;(db as unknown as { $client: Database }).$client.close()
    writeFileSync(join(home, 'config.json'), '{"backupRetentionCount":7}')
    mkdirSync(join(home, 'skills', 'a'), { recursive: true })
    writeFileSync(join(home, 'skills', 'a', 'SKILL.md'), 'a')
    const copies = await createLocalBackupOperations({
      appHome: home,
      checkpoint: async () => undefined,
    }).preRestoreCopies({
      restoreOperationId: 'dbm_restore_0123',
      acceptedAt: Date.now() - 1_000,
      livePath: dbPath,
    })
    expect(copies.database).toMatch(/pre-restore-\d{4}-.*\.tar\.gz$/)
    expect(copies.filesystem).toMatch(/pre-restore-fs-\d+\.tar\.gz$/)
    const receipt = (path: string) =>
      BackupReceiptSchema.parse(JSON.parse(readFileSync(`${path}.receipt.json`, 'utf8')))
    expect(receipt(copies.database!)).toMatchObject({
      kind: 'pre-restore',
      restoreOperationId: 'dbm_restore_0123',
      sourceIntegrity: 'ok',
      members: { db: true },
    })
    expect(receipt(copies.filesystem!)).toMatchObject({
      kind: 'pre-restore-fs',
      provider: null,
      manifest: null,
      restoreOperationId: 'dbm_restore_0123',
      pairedWith: copies.database!.slice(copies.database!.lastIndexOf('/') + 1),
      members: { db: false, config: true, skillsFiles: 1 },
    })
    expect(readAttemptRecords(home)).toEqual([])
    expect(existsSync(join(home, 'backups', '.attempts'))).toBe(false)
  })
})

// Design gate N5: a restore killed after its safety copies were published, then resumed, used to take a second pair.
describe('a resumed restore reuses the safety copies of its current acceptance', () => {
  test('the same acceptance reuses the published pair instead of writing a second one', async () => {
    const { home, dbPath } = restoreHome()
    const operations = createLocalBackupOperations({
      appHome: home,
      checkpoint: async () => undefined,
    })
    const request = {
      restoreOperationId: 'dbm_restore_0123',
      acceptedAt: Date.now() - 1_000,
      livePath: dbPath,
    }
    const first = await operations.preRestoreCopies(request)
    const archives = archivesIn(home)
    expect(archives).toHaveLength(2)
    expect(await operations.preRestoreCopies(request)).toEqual(first)
    expect(archivesIn(home)).toEqual(archives)
  })

  test('copies of an earlier acceptance (canceled, then requested again) or of another operation are not reused', async () => {
    const { home, dbPath } = restoreHome()
    const operations = createLocalBackupOperations({
      appHome: home,
      checkpoint: async () => undefined,
    })
    const first = await operations.preRestoreCopies({
      restoreOperationId: 'dbm_restore_0123',
      acceptedAt: Date.now() - 1_000,
      livePath: dbPath,
    })
    // Re-accepted after a cancel: the daemon may have served writes since the first copies.
    const reaccepted = await operations.preRestoreCopies({
      restoreOperationId: 'dbm_restore_0123',
      acceptedAt: Date.now() + 60_000,
      livePath: dbPath,
    })
    expect(reaccepted.database).not.toBe(first.database)
    expect(reaccepted.filesystem).not.toBe(first.filesystem)
    const other = await operations.preRestoreCopies({
      restoreOperationId: 'dbm_restore_4567',
      acceptedAt: 0,
      livePath: dbPath,
    })
    expect(other.database).not.toBe(first.database)
    expect(other.database).not.toBe(reaccepted.database)
    expect(archivesIn(home)).toHaveLength(6)
  })

  test('a damaged copy is not reused', async () => {
    const { home, dbPath } = restoreHome()
    const operations = createLocalBackupOperations({
      appHome: home,
      checkpoint: async () => undefined,
    })
    const request = {
      restoreOperationId: 'dbm_restore_0123',
      acceptedAt: Date.now() - 1_000,
      livePath: dbPath,
    }
    const first = await operations.preRestoreCopies(request)
    const bytes = readFileSync(first.database!)
    writeFileSync(first.database!, bytes.subarray(0, Math.floor(bytes.length / 2)))
    const again = await operations.preRestoreCopies(request)
    expect(again.database).not.toBe(first.database)
    expect(again.filesystem).toBe(first.filesystem)
  })
})

// Design gate S5: the downgrade path (an older binary restores the pre-migration copy a newer one wrote, with
// `--no-migrate`, research P9) runs with a real older binary only in the release upgrade gate. This push-CI pin keeps
// the copy's FORMAT to what the older reader accepts. The oracle is written by hand from v0.20.1's reader
// (`git show v0.20.1:packages/backend/src/platform/persistence/sqlite/systemBackupManifest.ts`, `readManifest`:
// `manifestVersion` 1 or 2, `kind` a string, `migration` present; the database at the archive root as `db.sqlite`),
// never from the writer under test.
describe('the pre-migration copy keeps the format older binaries restore (downgrade path)', () => {
  test('manifest v1 with exactly its fields, db.sqlite at the root, the unchanged final name', async () => {
    const home = tmp()
    const dbPath = join(home, 'db.sqlite')
    const db: DbClient = openDb({ path: dbPath })
    ;(db as unknown as { $client: Database }).$client.close()
    mkdirSync(join(home, 'skills', 'a'), { recursive: true })
    writeFileSync(join(home, 'skills', 'a', 'SKILL.md'), 'a')
    await preMigrationCopy({ appHome: home, dbPath, recordedVersion: 20, binaryVersion: 29 })
    const names = readdirSync(join(home, 'backups')).filter((name) => name.endsWith('.tar.gz'))
    expect(names).toHaveLength(1)
    expect(names[0]).toMatch(
      /^pre-migration-20-29-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}\.tar\.gz$/,
    )
    const extracted = join(home, 'extracted')
    mkdirSync(extracted)
    const tar = Bun.spawnSync(['tar', '-xzf', join(home, 'backups', names[0]!), '-C', extracted])
    expect(tar.exitCode).toBe(0)
    const top = readdirSync(extracted).filter((name) => !name.startsWith('._'))
    expect(top).toEqual(expect.arrayContaining(['manifest.json', 'db.sqlite', 'skills']))
    for (const name of top)
      expect(['manifest.json', 'db.sqlite', 'db.sqlite-wal', 'db.sqlite-shm', 'skills']).toContain(
        name,
      )
    const manifest = JSON.parse(readFileSync(join(extracted, 'manifest.json'), 'utf8')) as Record<
      string,
      unknown
    >
    expect(Object.keys(manifest).sort()).toEqual(
      [
        'appVersion',
        'createdAt',
        'includesWorktrees',
        'kind',
        'manifestVersion',
        'migration',
      ].sort(),
    )
    // v0.20.1 `readManifest`'s acceptance, and the v1 field types its restore reads.
    expect(manifest.manifestVersion).toBe(1)
    expect(manifest.kind).toBe('pre-migration')
    expect(manifest.migration).not.toBeNull()
    const migration = manifest.migration as { lastHash: unknown; lastCreatedAt: unknown }
    expect(migration.lastHash === null || typeof migration.lastHash === 'string').toBe(true)
    expect(migration.lastCreatedAt === null || typeof migration.lastCreatedAt === 'number').toBe(
      true,
    )
    expect(Object.keys(manifest.migration as object).sort()).toEqual(['lastCreatedAt', 'lastHash'])
    expect(typeof manifest.createdAt).toBe('number')
    expect(typeof manifest.appVersion).toBe('string')
    expect(manifest.includesWorktrees).toBe(false)
  })
})
