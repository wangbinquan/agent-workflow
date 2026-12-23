// RFC-213 AC-12 — cross-machine restore silently bricks sealed repo credentials.
//
// The backup correctly excludes secret.key, so `cached_repos` URLs sealed with
// the OLD machine's key can't be decrypted after restoring onto a machine with a
// different / absent secret.key. doctor's checkSealedCredentials surfaces this
// LOUDLY (fails doctor) instead of leaving the user to hit silent clone failures.
//
// MUTATION CHECK (manually verified): make checkSealedCredentials always return
// ok:true → the mismatched-key and missing-key cases red.

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { mkdtempSync, unlinkSync } from 'node:fs'
import { removeTempDirSync } from './fixtures/tempDir'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { createSecretBox } from '@/platform/crypto/secretBox'
import { openDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { checkSealedCredentials } from '../src/modules/system-operations/infrastructure/local/doctorDiagnostics'
import { sealRepoUrl } from '../src/modules/source-control/infrastructure/repositoryUrlSealing'
import { listSealedRepositoryUrls } from '../src/modules/source-control/composition/sealedRepositoryUrls'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

// RFC-664: the doctor reads the sealed URLs through source control's read (bootstrap binds the same function).
const repositories = { listSealedUrls: listSealedRepositoryUrls }

const tmps: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rfc213-cred-'))
  tmps.push(d)
  return d
}
const savedHome = process.env.AGENT_WORKFLOW_HOME
// RFC-254 T32: same teardown shape as rfc213-worktree-capture — each temp dir
// holds an open `db.sqlite`, and on Windows an open handle makes the delete
// fail outright (measured: all four of this file's tests reported EBUSY
// teardown failures with their assertions already green). `removeTempDirSync`
// retries then warns on win32 only; every dir is attempted and the first real
// error re-thrown AFTER the loop so a POSIX host that cannot delete its own
// temp dir still fails loudly.
afterEach(() => {
  if (savedHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
  else scopedEnv.set('AGENT_WORKFLOW_HOME', savedHome)
  let first: unknown
  for (const d of tmps.splice(0)) {
    try {
      removeTempDirSync(d)
    } catch (error) {
      first ??= error
    }
  }
  if (first !== undefined) throw first
})

/** Seed a DB with one cached_repos row sealed by the key at appHome/secret.key. */
function seed(appHome: string): void {
  scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
  const keyPath = join(appHome, 'secret.key')
  const box = createSecretBox(keyPath)
  const db: DbClient = openDb({ path: join(appHome, 'db.sqlite') })
  const { cachedRepos } = tablesOf(db)
  insertOne(db, cachedRepos, {
    id: ulid(),
    urlHash: 'abcd1234',
    urlEnc: sealRepoUrl(box, 'https://user:token@github.com/a/b.git'),
    localPath: '/x',
    lastFetchedAt: 0,
    createdAt: 0,
  })
  const s = (db as unknown as { $client: Database }).$client
  s.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  s.close()
}

describe('RFC-213 AC-12 sealed-credential decryptability', () => {
  test('correct key → ok (all decryptable)', async () => {
    const appHome = tmp()
    seed(appHome)
    const r = await checkSealedCredentials(repositories)
    expect(r.ok).toBe(true)
    expect(r.message).toContain('decryptable')
  })

  test('missing secret.key → FAILS loudly', async () => {
    const appHome = tmp()
    seed(appHome)
    unlinkSync(join(appHome, 'secret.key'))
    const r = await checkSealedCredentials(repositories)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('MISSING')
  })

  test('mismatched secret.key (cross-machine) → FAILS with re-enter guidance', async () => {
    const appHome = tmp()
    seed(appHome)
    // Simulate restoring onto a different machine: replace secret.key with a NEW one.
    unlinkSync(join(appHome, 'secret.key'))
    createSecretBox(join(appHome, 'secret.key')) // generates a fresh, different key
    const r = await checkSealedCredentials(repositories)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('cannot be decrypted')
  })

  test('no sealed credentials → ok', async () => {
    const appHome = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const db = openDb({ path: join(appHome, 'db.sqlite') })
    const s = (db as unknown as { $client: Database }).$client
    s.exec('PRAGMA wal_checkpoint(TRUNCATE);') // fold migrations into the base (immutable read)
    s.close()
    const r = await checkSealedCredentials(repositories)
    expect(r.ok).toBe(true)
    expect(r.message).toContain('no sealed')
  })
})
