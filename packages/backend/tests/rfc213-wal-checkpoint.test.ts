// RFC-213 PR-4 G4c — WAL checkpoint discipline.
//
// checkpointSqliteWal (the maintenance Worker's storage job) folds the -wal into
// db.sqlite and truncates it, bounding -wal growth. MUTATION CHECK (RFC-735):
// change TRUNCATE to PASSIVE there → the -wal file is not truncated → the shrink
// assertion reds.

import { workflowFixture } from './helpers/model'
import { afterEach, describe, expect, test } from 'bun:test'
import { removeTempDirSync } from './fixtures/tempDir'
import type { Database } from 'bun:sqlite'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { openDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { checkpointSqliteWal } from '../src/platform/persistence/sqlite/systemMaintenanceOperations'

const tmps: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rfc213-wal-ck-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) removeTempDirSync(d)
})

describe('RFC-213 WAL checkpoint', () => {
  test('truncates a grown -wal', async () => {
    const dbPath = join(tmp(), 'db.sqlite')
    const db: DbClient = openDb({ path: dbPath })
    // Grow the WAL without checkpointing.
    for (let i = 0; i < 50; i++) {
      await workflowFixture(db, {
        id: ulid(),
        name: `wf-${i}`,
        definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
      })
    }
    const before = statSync(`${dbPath}-wal`).size
    expect(before).toBeGreaterThan(0)

    checkpointSqliteWal(db)

    const after = statSync(`${dbPath}-wal`).size
    expect(after).toBeLessThan(before)
    expect(after).toBe(0) // TRUNCATE zeroes the file
    ;(db as unknown as { $client: Database }).$client.close()
  })
})
