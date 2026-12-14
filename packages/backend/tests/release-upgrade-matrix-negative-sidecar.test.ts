// RFC-398 T9 / §7.5 negative proof 2: a copied helper forced to readonly is observably wrong on the
// no-sidecar release build (macOS: cannot read it; Linux / Windows: leaves sidecars behind).
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type * as OpenForReadModule from '@/platform/persistence/sqlite/openForRead'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { readRegistry, REPO_ROOT } from '../../../scripts/release-upgrade/lib/io'
import {
  buildSeedDatabase,
  readApprovedExemptions,
} from '../../../scripts/release-upgrade/lib/seed-ledger'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { equal, invariant } from './helpers/releaseUpgrade/data'
import { migrationExpectations } from './helpers/releaseUpgrade/effects'

ensureMinDefaultTimeout(60_000)
test('plain readonly negative and production helper positive on the same WAL bytes', async () => {
  const release = readRegistry().releases.find((r) => r.tag === 'v0.1.0')!
  const home = mkdtempSync(join(tmpdir(), 'aw-matrix-negative-sidecar-'))
  const sourcePath = join(home, 'db.sqlite')
  try {
    const report = buildSeedDatabase(release, home, {
      exemptions: readApprovedExemptions(),
      beforeMigration: migrationExpectations,
      walCheckpoint: 'truncate',
    })
    equal(report.failures, [], 'release reconstruction')
    rmSync(`${sourcePath}-wal`, { force: true })
    rmSync(`${sourcePath}-shm`, { force: true })
    equal([...readFileSync(sourcePath).subarray(18, 20)], [2, 2], 'WAL source header')

    const bytes = readFileSync(sourcePath)
    const original = readFileSync(
      join(REPO_ROOT, 'packages/backend/src/platform/persistence/sqlite/openForRead.ts'),
      'utf8',
    )
    const mutated = original.replace('{ readwrite: true, create: false }', '{ readonly: true }')
    invariant(mutated !== original, 'sidecar negative mutation did not apply')
    const path = join(home, 'plain-readonly.ts')
    writeFileSync(path, mutated)
    const copy = (await import(pathToFileURL(path).href)) as typeof OpenForReadModule
    let refused: unknown = null
    try {
      const db = copy.openSqliteForRead(sourcePath)
      try {
        db.query('SELECT count(*) FROM tasks').get()
      } finally {
        db.close()
      }
    } catch (error) {
      refused = error
    }
    // Bun on macOS links the system SQLite, which refuses a read-only WAL database without
    // sidecars (the S4 defect). Bun's bundled SQLite on Linux and Windows reads it but leaves
    // -wal/-shm behind the read-only handle (CI run 41287820486, ubuntu shard 25), which the
    // production helper does not: either way the readonly mutation is observable.
    const sidecars = () => existsSync(`${sourcePath}-wal`) || existsSync(`${sourcePath}-shm`)
    if (process.platform === 'darwin')
      expect(String(refused)).toContain('unable to open database file')
    else expect(sidecars()).toBe(refused === null)
    equal(readFileSync(sourcePath), bytes, 'negative does not change source bytes')
    // The positive half starts from the same sidecar-less state.
    rmSync(`${sourcePath}-wal`, { force: true })
    rmSync(`${sourcePath}-shm`, { force: true })
    const db = openSqliteForRead(sourcePath)
    try {
      equal(
        (db.query('SELECT count(*) AS n FROM tasks').get() as { n: number }).n,
        1,
        'production helper reads release history',
      )
    } finally {
      db.close()
    }
    equal(readFileSync(sourcePath), bytes, 'positive does not change source bytes')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
