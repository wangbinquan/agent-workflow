// RFC-213 PR-2 — fail-closed boot integrity gate.
//
// design/RFC-213-disaster-recovery/design.md §4/§7 (design-gate blocker #4):
// a truncated / header-clobbered DB throws at OPEN or the first PRAGMA — BEFORE
// quick_check — so it does NOT exercise the quick_check gate. Only a
// header-INTACT, page-corrupt DB reaches quick_check. This fixture builds that
// exact shape so the gate has REAL behavioural coverage.
//
// MUTATION CHECKS (manually verified):
//   - delete the quick_check block in openDb → the page-corrupt DB opens
//     silently → the "should throw DbCorruptionError" case reds.
//   - change platform/persistence/sqlite/integrity.ts to `{ readonly: false }` → the readonly source lock reds.
//
// 2026-12-30 (main CI run 52720100487, docs/audit-backlog.md): `backup` started while another process was closing the same
// database, and called the healthy file corrupt, with a forensic copy beside the backups. Closing takes the whole file for a
// moment, and so does the first process that opens it after a killed one; the check did not wait at all. The last describe holds
// what it does now.

import { workflowFixture } from './helpers/model'
import { afterEach, describe, expect, test } from 'bun:test'
import { removeTempDirSync } from './fixtures/tempDir'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { ulid } from 'ulid'
import { openDb } from './helpers/sqliteDatabase'
import { DbCorruptionError, type DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { quickCheckDbFile } from '../src/platform/persistence/sqlite/integrity'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { listSealedRepositoryUrls } from '@/modules/source-control/composition/sealedRepositoryUrls'
import { checkConfiguredDatabase } from '@/modules/system-operations/infrastructure/local/doctorDiagnostics'
import { composeSystemOperationsTaskPorts } from '@/modules/task-execution/composition'
import { publishLiveSqlitePointer } from './helpers/restoreLiveHome'
import { useScopedEnv } from './helpers/scopedEnv'
import { holdDatabase, takeWholeDatabase } from './helpers/heldDatabase'
import { databaseHeldError } from '@/platform/persistence/sqlite/databaseHeld'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { openReadonlySqliteDatabase } from '@/platform/persistence/sqlite/readonlySqliteDatabase'
import { retryableSqliteWriteErrorCode } from '@/platform/persistence/sqliteWriteRetry'
const scopedEnv = useScopedEnv()

const tmps: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rfc213-boot-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) removeTempDirSync(d)
})

function sqliteOf(db: DbClient): Database {
  return (db as unknown as { $client: Database }).$client
}

/** A healthy, consolidated (no -wal) DB file with several content pages. */
async function seedManyPages(dbPath: string): Promise<number> {
  const db = openDb({ path: dbPath })
  for (let i = 0; i < 120; i++) {
    await workflowFixture(db, {
      id: ulid(),
      name: `wf-${i}`,
      definition: JSON.stringify({
        $schema_version: 3,
        inputs: [],
        nodes: [],
        edges: [],
        pad: 'x'.repeat(300),
      }),
    })
  }
  const s = sqliteOf(db)
  const { rootPage } = s
    .query("SELECT rootpage AS rootPage FROM sqlite_schema WHERE name = 'workflows'")
    .get() as { rootPage: number }
  s.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  s.close()
  // Keep the (now-empty) -wal/-shm sidecars: a checkpoint folds all frames into
  // db.sqlite, so corrupting db.sqlite is the sole source of truth, and openDb
  // reopens the WAL DB exactly as the daemon does on boot.
  return rootPage
}

/** Make a live table b-tree structurally invalid without touching the DB header. */
function corruptBtreeRootPage(dbPath: string, rootPage: number) {
  const bytes = readFileSync(dbPath)
  const encodedPageSize = bytes.readUInt16BE(16)
  const pageSize = encodedPageSize === 1 ? 65_536 : encodedPageSize
  const pageOffset = (rootPage - 1) * pageSize
  if (rootPage <= 1 || pageOffset >= bytes.length) {
    throw new Error(`invalid workflows root page ${rootPage}`)
  }
  // Valid b-tree page types are 0x02, 0x05, 0x0a, and 0x0d. Invalidating the
  // live workflows root is deterministic; flipping an arbitrary midpoint may
  // only alter payload/free space, which quick_check is not required to flag.
  bytes[pageOffset] = 0xff
  writeFileSync(dbPath, bytes)
  return bytes
}

describe('RFC-213 boot integrity gate (fail-closed)', () => {
  test('a healthy DB opens with no throw and quick_check ok', async () => {
    const dbPath = join(tmp(), 'db.sqlite')
    await seedManyPages(dbPath)
    expect(quickCheckDbFile(dbPath).ok).toBe(true)
    // Re-open (the gate runs) — must not throw.
    const db = openDb({ path: dbPath })
    sqliteOf(db).close()
  })

  test('a header-intact, page-corrupt DB throws DbCorruptionError at the gate', async () => {
    const dbPath = join(tmp(), 'db.sqlite')
    const rootPage = await seedManyPages(dbPath)
    corruptBtreeRootPage(dbPath, rootPage)

    // Sanity: the fixture really is page-corrupt (reaches quick_check, not open).
    expect(quickCheckDbFile(dbPath).ok).toBe(false)

    expect(() => openDb({ path: dbPath })).toThrow(DbCorruptionError)
  })

  test('a truncated / non-DB file throws DbCorruptionError (normalized at open)', () => {
    const dbPath = join(tmp(), 'db.sqlite')
    writeFileSync(dbPath, Buffer.from('SQLite format 3\x00 but truncated garbage'))
    expect(() => openDb({ path: dbPath })).toThrow(DbCorruptionError)
  })

  test('skipIntegrityCheck bypasses the gate (last-resort escape hatch)', async () => {
    const dbPath = join(tmp(), 'db.sqlite')
    const rootPage = await seedManyPages(dbPath)
    corruptBtreeRootPage(dbPath, rootPage)

    // With the check skipped AND migrations skipped (which would read corrupt
    // pages), openDb returns without the gate throwing.
    const db = openDb({
      path: dbPath,

      skipIntegrityCheck: true,
      skipMigrations: true,
    })
    sqliteOf(db).close()
  })
})

describe('RFC-213 doctor DB-integrity check (AC-10, read-only)', () => {
  const savedHome = process.env.AGENT_WORKFLOW_HOME
  afterEach(() => {
    if (savedHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
    else scopedEnv.set('AGENT_WORKFLOW_HOME', savedHome)
  })

  const databaseCheck = async () => {
    const checks = await checkConfiguredDatabase(
      getLogicalSchemaContract(),
      persistenceSchemaBinding,
      composeSystemOperationsTaskPorts(),
      { listSealedUrls: listSealedRepositoryUrls },
    )
    return checks.find((check) => check.name === 'database provider')!
  }

  test('reports ok for a healthy DB and FAILS with restore guidance for a corrupt one', async () => {
    const home = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
    const dbPath = join(home, 'db.sqlite')
    const rootPage = await seedManyPages(dbPath)

    // A booted home: the doctor follows the pointer to the installed file.
    publishLiveSqlitePointer(home, dbPath)
    const healthy = await databaseCheck()
    expect(healthy.message).toContain('sqlite-quick-check=ok')
    expect(healthy.ok).toBe(true)

    const bytes = corruptBtreeRootPage(dbPath, rootPage)
    const corrupt = await databaseCheck()
    expect(corrupt.ok).toBe(false)
    expect(corrupt.message).not.toContain('sqlite-quick-check=ok')
    expect(corrupt.message).toContain('agent-workflow restore')
    // The check must NOT have repaired/rewritten the file (read-only).
    expect(readFileSync(dbPath)).toEqual(bytes)
  })

  // Takes the five seconds a reader waits, which is also Bun's default limit of a test: hence its own.
  test('a database another process holds: says so, and does not send the operator to a backup', async () => {
    const home = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
    // Where an installation keeps it; a file in the home itself is first looked at as an old installation.
    const dbPath = join(home, 'databases', 'dbg_held', 'db.sqlite')
    sqliteOf(openDb({ path: dbPath })).close(true)
    publishLiveSqlitePointer(home, dbPath)
    const holder = takeWholeDatabase(dbPath)
    const check = await databaseCheck().finally(() => holder.close(true))
    expect(check.ok).toBe(false)
    expect(check.message).toBe(
      `another process holds the database ${dbPath}; try again when it has finished (database is locked)`,
    )
  }, 20_000)

  test('sqlite/integrity.ts opens the DB read-only (config-invariant source lock)', () => {
    // byte-equality can NOT prove read-only-ness (quick_check never writes — design
    // gate blocker #5), so lock the actual invariant: the shared checker opens with
    // `{ readonly: true }`. MUTATION: flip to false → this reds.
    const src = readFileSync(
      resolve(import.meta.dir, '../src/platform/persistence/sqlite/integrity.ts'),
      'utf-8',
    )
    expect(src.includes('{ readonly: true }')).toBe(true)
    expect(src.includes('readonly: false')).toBe(false)
  })
})

describe('a database another process holds is not a damaged one', () => {
  /** A healthy database that nobody has open: `close()` alone would leave it open here until the statements are collected. */
  function closedDatabase(): string {
    const dbPath = join(tmp(), 'db.sqlite')
    sqliteOf(openDb({ path: dbPath })).close(true)
    return dbPath
  }
  const thrownBy = (act: () => unknown): unknown => {
    try {
      act()
    } catch (error) {
      return error
    }
    throw new Error('nothing was thrown')
  }

  test('the check waits until the other process lets go', async () => {
    const dbPath = closedDatabase()
    const held = await holdDatabase(dbPath)
    // It does hold the file: a reader that does not wait fails at once.
    const impatient = new Database(dbPath, { readonly: true })
    expect(() => impatient.query('SELECT 1 FROM sqlite_schema').get()).toThrow('locked')
    impatient.close(true)
    held.letGoSoon()
    expect(quickCheckDbFile(dbPath)).toEqual({ ok: true, errors: [] })
    expect(await held.ended).toBe(0)
  })

  test('the shared reader waits as long as the primary client', () => {
    const dbPath = join(tmp(), 'db.sqlite')
    const primary = openDb({ path: dbPath })
    const wait = (database: Database) => database.query('PRAGMA busy_timeout').get()
    const reader = openSqliteForRead(dbPath)
    expect(wait(reader)).toEqual({ timeout: 5_000 })
    expect(wait(reader)).toEqual(wait(sqliteOf(primary)))
    reader.close()
    sqliteOf(primary).close(true)
    // A file without a -wal is opened another way. On Linux a closing process removes the -wal before it lets go of the file.
    rmSync(`${dbPath}-wal`, { force: true })
    const alone = openSqliteForRead(dbPath)
    expect(wait(alone)).toEqual({ timeout: 5_000 })
    alone.close()
  })

  test("a reader of the runtime's own store waits one second: the daemon's main thread stands still meanwhile", () => {
    const store = openReadonlySqliteDatabase(closedDatabase())
    expect(store.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 1_000 })
    store.close()
  })

  test('held for longer than the wait: the failure names the file and does not call it corrupt', () => {
    const dbPath = closedDatabase()
    const holder = takeWholeDatabase(dbPath)
    try {
      for (const failure of [
        // The strict reader does not wait, so this case takes no five seconds.
        thrownBy(() => quickCheckDbFile(dbPath, { allowWalSidecarCreation: false })),
        thrownBy(() => openDb({ path: dbPath, busyTimeoutMs: 20 })),
      ]) {
        expect(failure).not.toBeInstanceOf(DbCorruptionError)
        expect((failure as Error).message).toBe(
          `another process holds the database ${dbPath}; try again when it has finished (database is locked)`,
        )
        // SQLite's own code can still be read from it.
        expect(retryableSqliteWriteErrorCode(failure)).toBe('SQLITE_BUSY')
      }
    } finally {
      holder.close(true)
    }
    // Nothing was wrong with it.
    expect(quickCheckDbFile(dbPath).ok).toBe(true)
  })

  test('the first process to open it after a killed one holds it too, under a code of its own', () => {
    const failure = (code: string) => Object.assign(new Error('database is locked'), { code })
    const held = databaseHeldError('/x/db.sqlite', failure('SQLITE_BUSY_RECOVERY'))
    expect(held?.message).toContain('another process holds the database /x/db.sqlite')
    // Any other failure is not this one's to explain.
    expect(databaseHeldError('/x/db.sqlite', failure('SQLITE_NOTADB'))).toBeNull()
  })
})
