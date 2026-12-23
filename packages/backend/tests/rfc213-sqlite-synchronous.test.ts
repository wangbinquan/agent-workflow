// RFC-213 AC-9 / G4b — the `synchronous` openDb option is really dispatched.
//
// FULL trades throughput for stronger power-loss durability; NORMAL (default) is
// byte-equivalent to the historical setting. MUTATION CHECK (manually verified):
// hardcode `PRAGMA synchronous = NORMAL` in openDb → the FULL assertion reds.

import { afterEach, describe, expect, test } from 'bun:test'
import { removeTempDirSync } from './fixtures/tempDir'
import type { Database } from 'bun:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'

const tmps: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rfc213-sync-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) removeTempDirSync(d)
})

function synchronousLevel(db: DbClient): number {
  const s = (db as unknown as { $client: Database }).$client
  return (s.query('PRAGMA synchronous').get() as { synchronous: number }).synchronous
}
function close(db: DbClient): void {
  ;(db as unknown as { $client: Database }).$client.close()
}

describe('RFC-213 AC-9 sqlite synchronous', () => {
  test('synchronous:FULL is dispatched (2); default is NORMAL (1)', () => {
    const full = openDb({
      path: join(tmp(), 'db.sqlite'),

      synchronous: 'FULL',
    })
    expect(synchronousLevel(full)).toBe(2) // FULL
    close(full)

    const norm = openDb({ path: join(tmp(), 'db.sqlite') })
    expect(synchronousLevel(norm)).toBe(1) // NORMAL default (historical)
    close(norm)
  })
})
