// RFC-294 AC-17 — the code a failure is logged under, and the code and reason it is recorded with
// (`platform/errors/errorCode.ts`, `platform/persistence/queryErrorCause.ts`).
//
// Why this file exists: Drizzle wraps a failed PostgreSQL query, and the readers took the code and the text of the
// outermost error. A task command that lost its write race was logged as `errorCode=Error`, where SQLite named
// `SQLITE_BUSY`, and a dead letter, a restore's journal and a failed backup kept the statement instead of the reason
// (found on 2026-12-22 while mapping the acceptance rows of plan §7.1). What the two engines really throw is held by
// `rfc294-write-conflict-exhaustion` (the command's log line) and `rfc294-delivery-across-restart` (the dead letter); the
// records by `rfc715-restore-operation-sqlite`, `rfc716-backup-publication` and `rfc716-backup-readers`.
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskCommandErrorCode } from '@/modules/task-execution/application/taskCommandContext'
import { errorCodeOf } from '@/platform/errors/errorCode'
import { ConflictError } from '@/platform/errors/domainErrors'
import {
  applyFrozenSqliteMigrations,
  createFrozenSqliteJournal,
} from '@/platform/persistence/migration/epoch1/sqliteChain'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'
import { sqliteHistoryTransaction } from '@/platform/persistence/sqlite/historySession'
import { migrateSqlite } from './helpers/epoch1Protocol/sqliteMigrator'
import { failedPostgresqlQuery } from './helpers/failedQuery'

const failing = (fields: object, message = 'boom') => Object.assign(new Error(message), fields)
const REASON = 'could not serialize access'
const QUERY = failedPostgresqlQuery('40001', REASON)
const POSTGRESQL = QUERY.cause!

describe('RFC-294 AC-17: the code of a failure', () => {
  test.each([
    ['its own code', failing({ code: 'task-not-cancelable' }), 'task-not-cancelable'],
    ['SQLite: errno is a number', failing({ code: 'SQLITE_BUSY', errno: 5 }), 'SQLITE_BUSY'],
    ['PostgreSQL: the SQLSTATE in errno', POSTGRESQL, '40001'],
    ['a failed query: the database’s own', QUERY, '40001'],
    [
      'a domain error keeps its own code before the one of its cause',
      Object.assign(new ConflictError('name-taken', 'taken'), { cause: POSTGRESQL }),
      'name-taken',
    ],
    ['a code on something that is no Error', { code: 'odd' }, 'odd'],
    ['an empty code is none', failing({ code: '' }), null],
    ['no code anywhere', new Error('outer', { cause: new Error('inner') }), null],
    ['no error at all', undefined, null],
    ['text', 'boom', null],
  ])('%s', (_name, error, code) => {
    expect(errorCodeOf(error)).toBe(code)
  })

  test('a cause that points back at its error ends the search', () => {
    const error: Error & { cause?: unknown } = new Error('loop')
    error.cause = new Error('back', { cause: error })
    expect(errorCodeOf(error)).toBeNull()
  })

  test('a command without a code logs the error’s name', () => {
    expect(taskCommandErrorCode(QUERY)).toBe('40001')
    expect(taskCommandErrorCode(new TypeError('x'))).toBe('TypeError')
    expect(taskCommandErrorCode('x')).toBe('unknown')
  })
})

describe('RFC-294 AC-17: what a failure is recorded with', () => {
  test.each([
    ['a failed query: the database’s own code and reason', QUERY, '40001', REASON],
    ['an error with a code', new ConflictError('name-taken', 'taken'), 'name-taken', 'taken'],
    [
      'an error with a name and no code',
      new TypeError('x is undefined'),
      'TypeError',
      'x is undefined',
    ],
    ['a plain error', new Error('boom'), 'step-failed', 'boom'],
    ['something that is no Error', 'boom', 'step-failed', 'boom'],
    // RFC-747: a failure that comes over a module's contract is recorded a second time where it is counted.
    [
      'what was recorded once already',
      { code: 'name-taken', message: 'taken' },
      'name-taken',
      'taken',
    ],
  ])('%s', (_name, error, code, message) => {
    expect(recordedFailure(error, 'step-failed')).toEqual({ code, message })
  })
})

// The rebuild of a table is the largest write of an upgrade. When it fills the disk SQLite rolls the whole transaction
// back, and the ROLLBACK that followed answered "cannot rollback - no transaction is active" in place of the reason.
describe('RFC-294 AC-17: an upgrade that fills the disk says so', () => {
  const REBUILD = 'INSERT INTO rebuilt SELECT t FROM original'

  function migrateFromFolder(database: Database): void {
    const migrationsFolder = mkdtempSync(join(tmpdir(), 'aw-rfc294-full-disk-'))
    try {
      mkdirSync(join(migrationsFolder, 'meta'))
      const entries = [{ idx: 0, version: '6', when: 1, tag: '0000_rebuild', breakpoints: true }]
      const journal = { version: '7', dialect: 'sqlite', entries }
      writeFileSync(join(migrationsFolder, 'meta', '_journal.json'), JSON.stringify(journal))
      writeFileSync(join(migrationsFolder, '0000_rebuild.sql'), REBUILD)
      migrateSqlite(database, { migrationsFolder })
    } finally {
      rmSync(migrationsFolder, { recursive: true, force: true })
    }
  }

  test.each<[string, (database: Database) => unknown]>([
    [
      'a schema version',
      (database) => sqliteHistoryTransaction(database, async () => database.exec(REBUILD)),
    ],
    [
      'the chain of the released migrations',
      (database) =>
        applyFrozenSqliteMigrations(database, [
          { sql: [REBUILD], hash: 'rebuild', folderMillis: 1, bps: true },
        ]),
    ],
    ['the migrator of a folder', migrateFromFolder],
  ])('%s', async (_name, upgrade) => {
    const database = new Database(':memory:')
    try {
      createFrozenSqliteJournal(database)
      database.exec(`
        CREATE TABLE original (t TEXT);
        CREATE TABLE rebuilt (t TEXT);
        INSERT INTO original VALUES (hex(randomblob(60000)));
        VACUUM;
        PRAGMA max_page_count = 1;
      `)
      const failure = await Promise.resolve()
        .then(() => upgrade(database))
        .catch((error: unknown) => error)
      expect(recordedFailure(failure, 'upgrade-failed')).toEqual({
        code: 'SQLITE_FULL',
        message: 'database or disk is full',
      })
      expect(database.inTransaction).toBe(false)
      expect(database.query('SELECT count(*) AS n FROM rebuilt').get()).toEqual({ n: 0 })
    } finally {
      database.close()
    }
  })
})
