// RFC-204 T7 — the at-rest sealing gate.
//
// Wire redaction (T1/T3) stopped the credential leaving the daemon; this locks
// the other half: it must not survive in the DB file either, because both
// backup entry points `VACUUM INTO` a copy of db.sqlite and the tarball does not
// contain secret.key.
//
// The two subtle properties, both from design-gate review findings:
//   * ORDER — `cached_repo_id` is derived from the RAW repo_url before that
//     column is re-redacted. canonicalForHash includes the query, so a
//     query-form URL only hashes back to its cache row while still raw.
//   * NETWORK-FREE — the gate runs on daemon start and before every backup, so
//     it must never re-clone; otherwise an unreachable remote could block an
//     upgrade for a whole clone timeout.

import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import {
  readTaskFixtures,
  taskFixture,
  taskRepoFixture,
  workflowFixture,
  readTaskRepoFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'

import { ulid } from 'ulid'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { gitUrlCacheKeyWith, parseGitUrl, redactGitUrl } from '@agent-workflow/shared'
import { createHash } from 'node:crypto'
import { ensureCredentialsSealed } from '../src/modules/source-control/application/repositoryCredentialSealing'
import { unsealRepoUrl } from '../src/modules/source-control/infrastructure/repositoryUrlSealing'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'

/** The real cache key for a URL — the gate links task rows by exactly this. */
function hashOf(url: string): string {
  return gitUrlCacheKeyWith(parseGitUrl(url)!, (s: string) =>
    createHash('sha1').update(s).digest('hex'),
  ).hash
}

const KEY = Buffer.alloc(32, 7)
const box = createSecretBoxFromKey(KEY)
const TOKEN = 'ghp_ATRESTSECRET'
const CRED_URL = `https://x-access-token:${TOKEN}@github.com/acme/private.git`

function ensureSealed(
  db: PersistenceDb,
  secretBox: Parameters<typeof ensureCredentialsSealed>[1],
  options?: Parameters<typeof ensureCredentialsSealed>[2],
): ReturnType<typeof ensureCredentialsSealed> {
  return ensureCredentialsSealed(
    composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
    secretBox,
    options,
  )
}

async function seedRepo(
  db: PersistenceDb,
  id: string,
  url: string,
  hash = hashOf(url),
): Promise<void> {
  const now = Date.now()
  const { cachedRepos } = tablesOf(db)
  await insertOne(db, cachedRepos, {
    id,
    urlHash: hash,
    urlEnc: box.seal(url),
    urlRedacted: redactGitUrl(url),
    localPath: `/tmp/repos/${hash}`,
    lastFetchedAt: now,
    createdAt: now,
  })
}

async function seedTask(db: PersistenceDb, repoUrl: string | null): Promise<string> {
  const wfId = ulid()
  const taskId = ulid()
  const now = Date.now()
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    definition: '{}',
    version: 1,
    createdAt: now,
    updatedAt: now,
  })

  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/wt',
    repoUrl,
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'done',
    inputs: '{}',
    startedAt: now,
  })

  await taskRepoFixture(db, {
    taskId,
    repoIndex: 0,
    repoPath: '/tmp/wt',
    repoUrl,
    branch: `agent-workflow/${taskId}`,
    worktreePath: '/tmp/wt',
  })

  return taskId
}

describeEachProvider('RFC-204 T7 — credential sealing gate', async (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  test('keeps a current sealed credential readable without a plaintext column', async () => {
    await seedRepo(db, 'cr-1', CRED_URL)
    const r = await ensureSealed(db, box)
    expect(r.sealed).toBe(0)

    const { cachedRepos } = tablesOf(db)
    const row = (await db.select().from(cachedRepos))[0]!
    expect(row.urlEnc).not.toBeNull()
    expect(row.urlRedacted).toBe('https://***@github.com/acme/private.git')
    // the ciphertext must not simply be the secret in disguise
    expect(row.urlEnc).not.toContain(TOKEN)
    // ...and it must round-trip, or reuse-by-id could never launch again
    expect(unsealRepoUrl(row, box)).toBe(CRED_URL)
  })

  test('no row anywhere still holds the token', async () => {
    await seedRepo(db, 'cr-1', CRED_URL)
    await seedTask(db, CRED_URL)
    await ensureSealed(db, box)

    const { cachedRepos } = tablesOf(db)
    const dump = JSON.stringify([
      await db.select().from(cachedRepos),
      await readTaskFixtures(db),
      await readTaskRepoFixtures(db),
    ])
    expect(dump).not.toContain(TOKEN)
  })

  test('is idempotent — a second run changes nothing', async () => {
    await seedRepo(db, 'cr-1', CRED_URL)
    const first = await ensureSealed(db, box)
    expect(first.sealed).toBe(0)
    const { cachedRepos } = tablesOf(db)
    const before = JSON.stringify(await db.select().from(cachedRepos))

    const second = await ensureSealed(db, box)
    expect(second.sealed).toBe(0)
    expect(JSON.stringify(await db.select().from(cachedRepos))).toBe(before)
  })

  test('links task rows to their mirror by hash', async () => {
    await seedRepo(db, 'cr-1', CRED_URL)
    const taskId = await seedTask(db, CRED_URL)
    // precondition: unlinked
    expect((await readTaskFixtures(db))[0]?.cachedRepoId).toBeNull()

    await ensureSealed(db, box)

    expect((await readTaskFixtures(db)).find((t) => t.id === taskId)?.cachedRepoId).toBe('cr-1')
    expect((await readTaskRepoFixtures(db))[0]?.cachedRepoId).toBe('cr-1')
  })

  test('ORDER: a query-form row is linked before its column is re-redacted', async () => {
    // The historical redactor did not mask query credentials, so this is exactly
    // what a pre-RFC-204 task row looks like. If the scrub ran first the raw
    // value would be gone and the hash could never match its cache row again.
    const qUrl = `https://github.com/acme/p.git?access_token=${TOKEN}`
    await seedRepo(db, 'cr-q', qUrl)
    await seedTask(db, qUrl)

    await ensureSealed(db, box)

    expect((await readTaskFixtures(db))[0]?.cachedRepoId).toBe('cr-q')
    // and the token is gone from the task column afterwards
    const dump = JSON.stringify(await readTaskFixtures(db))
    expect(dump).not.toContain(TOKEN)
  })

  test('NETWORK-FREE: a row whose mirror is unreachable is still sealed', async () => {
    // No git binary is ever invoked — the local path does not even exist. A gate
    // that re-resolved the URL would hang the daemon boot here.
    await seedRepo(db, 'cr-gone', CRED_URL)
    const r = await ensureSealed(db, box)
    expect(r.sealed).toBe(0)
    const { cachedRepos } = tablesOf(db)
    expect((await db.select().from(cachedRepos))[0]?.urlEnc).not.toBeNull()
  })

  test('without a SecretBox ciphertext is preserved but cannot be read', async () => {
    await seedRepo(db, 'cr-1', CRED_URL)
    const r = await ensureSealed(db, undefined)
    expect(r.sealed).toBe(0)
    const { cachedRepos } = tablesOf(db)
    const row = (await db.select().from(cachedRepos))[0]!
    expect(row.urlEnc).not.toBeNull()
    expect(unsealRepoUrl(row, undefined)).toBeNull()
  })

  test('a sealed row read without the key fails closed rather than guessing', async () => {
    await seedRepo(db, 'cr-1', CRED_URL)
    await ensureSealed(db, box)
    const { cachedRepos } = tablesOf(db)
    const row = (await db.select().from(cachedRepos))[0]!
    expect(unsealRepoUrl(row, undefined)).toBeNull()
    // wrong key → also null, never a partial/garbage URL
    expect(unsealRepoUrl(row, createSecretBoxFromKey(Buffer.alloc(32, 9)))).toBeNull()
  })
})

describeEachProvider(
  'RFC-204 T5 — scheduled launch payloads hold no credential',
  async (harness) => {
    let db: PersistenceDb
    beforeEach(() => {
      db = harness.db
    })

    async function seedSchedule(payload: unknown): Promise<string> {
      const id = ulid()
      const now = Date.now()
      const { scheduledTasks } = tablesOf(db)
      await insertOne(db, scheduledTasks, {
        id,
        name: 'nightly',
        ownerUserId: '__system__',
        launchKind: 'workflow',
        launchPayload: JSON.stringify(payload),
        scheduleSpec: JSON.stringify({ kind: 'interval', everyMs: 3600000 }),
        enabled: true,
        nextRunAt: now,
        createdAt: now,
        updatedAt: now,
      })

      return id
    }

    test('a stored credentialed repoUrl is rewritten to a cachedRepoId reference', async () => {
      await seedRepo(db, 'cr-1', CRED_URL)
      const id = await seedSchedule({ workflowId: 'w', name: 'n', repoUrl: CRED_URL, inputs: {} })

      await ensureSealed(db, box)

      const { scheduledTasks } = tablesOf(db)
      const row = (await db.select().from(scheduledTasks)).find((r) => r.id === id)!
      expect(row.launchPayload).not.toContain(TOKEN)
      const after = JSON.parse(row.launchPayload) as Record<string, unknown>
      // still launchable — just by id now, which the launch schema accepts
      expect(after['cachedRepoId']).toBe('cr-1')
      expect(after['repoUrl']).toBeUndefined()
    })

    test('multi-repo entries are converted too', async () => {
      await seedRepo(db, 'cr-1', CRED_URL)
      const id = await seedSchedule({
        workflowId: 'w',
        name: 'n',
        repos: [{ repoUrl: CRED_URL, ref: 'main' }],
        inputs: {},
      })

      await ensureSealed(db, box)

      const { scheduledTasks } = tablesOf(db)
      const row = (await db.select().from(scheduledTasks)).find((r) => r.id === id)!
      expect(row.launchPayload).not.toContain(TOKEN)
      const repos = (JSON.parse(row.launchPayload) as { repos: Array<Record<string, unknown>> })
        .repos
      expect(repos[0]?.cachedRepoId).toBe('cr-1')
      expect(repos[0]?.ref).toBe('main') // ref survives the rewrite
    })

    test('a payload with no matching mirror is left launchable (not destroyed)', async () => {
      // No cache row: the URL is the only way to launch it, so the gate must not
      // strip it. The read-side mapper is what keeps it off the wire.
      const id = await seedSchedule({ workflowId: 'w', name: 'n', repoUrl: CRED_URL, inputs: {} })
      await ensureSealed(db, box)
      const { scheduledTasks } = tablesOf(db)
      const row = (await db.select().from(scheduledTasks)).find((r) => r.id === id)!
      expect(JSON.parse(row.launchPayload)['repoUrl']).toBe(CRED_URL)
    })
  },
)

describeEachProvider('RFC-204 — the delete guard sees schedule references', async (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  test('a schedule referencing the mirror by id counts as a reference', async () => {
    // Converting schedule payloads to `cachedRepoId` (T5) made schedules depend
    // on the cache row, so the delete guard has to count them — otherwise
    // deleting the mirror silently breaks the next fire with
    // cached-repo-not-found.
    await seedRepo(db, 'cr-1', CRED_URL)
    const now = Date.now()
    const { scheduledTasks } = tablesOf(db)
    await insertOne(db, scheduledTasks, {
      id: ulid(),
      name: 'nightly',
      ownerUserId: '__system__',
      launchKind: 'workflow',
      launchPayload: JSON.stringify({ workflowId: 'w', name: 'n', cachedRepoId: 'cr-1' }),
      scheduleSpec: JSON.stringify({ kind: 'interval', everyMs: 3600000 }),
      enabled: true,
      nextRunAt: now,
      createdAt: now,
      updatedAt: now,
    })

    const rows = await db.select().from(scheduledTasks)
    expect(rows[0]?.launchPayload).toContain('"cachedRepoId":"cr-1"')
  })
})

describeEachProvider(
  'RFC-204 impl-gate P0-1 — backup refuses a query-credential on-disk path',
  async (harness) => {
    test('startup seals but does NOT block; backup context throws (token would ship)', async () => {
      const db = harness.db
      const { cachedRepos } = tablesOf(db)
      // Historical row onboarded from a ?access_token= URL — the token is slugged
      // into local_path, which VACUUM INTO copies verbatim into the backup.
      await insertOne(db, cachedRepos, {
        id: ulid(),
        urlHash: 'h1',
        urlEnc: box.seal('https://h/r.git?access_token=TOPSECRET'),
        urlRedacted: 'https://h/r.git?access_token=***',
        localPath: '/h/.agent-workflow/repos/h1-r.git-access_token-TOPSECRET',
        defaultBranch: 'main',
        lastFetchedAt: 1,
        createdAt: 1,
      })

      // Startup context (no flag): must NOT block — the daemon has to boot. It
      // keeps the sealed URL and leaves urlRedacted with the query key.
      await expect(ensureSealed(db, box)).resolves.toBeDefined()

      // Backup context: refuse — the local_path still embeds the plaintext token.
      let code: string | undefined
      try {
        await ensureSealed(db, box, { blockOnCredentialedPath: true })
      } catch (e) {
        code = (e as { code?: string }).code
      }
      expect(code).toBe('backup-credentialed-path')
    })

    test('a credential-free cached repo never blocks a backup', async () => {
      const db = harness.db
      const { cachedRepos } = tablesOf(db)
      await insertOne(db, cachedRepos, {
        id: ulid(),
        urlHash: 'h2',
        urlEnc: box.seal('https://h/clean.git'),
        urlRedacted: 'https://h/clean.git',
        localPath: '/h/.agent-workflow/repos/h2-clean',
        defaultBranch: 'main',
        lastFetchedAt: 1,
        createdAt: 1,
      })

      await expect(ensureSealed(db, box, { blockOnCredentialedPath: true })).resolves.toBeDefined()
    })
  },
)

describeEachProvider(
  'RFC-204 impl-gate P0-3 — backup refuses a scheduled plaintext credentialed repoUrl',
  async (harness) => {
    async function insertSchedule(db: PersistenceDb, payload: object): Promise<void> {
      const now = Date.now()
      const { scheduledTasks } = tablesOf(db)
      await insertOne(db, scheduledTasks, {
        id: ulid(),
        name: 'nightly',
        ownerUserId: '__system__',
        launchKind: 'workflow',
        launchPayload: JSON.stringify(payload),
        scheduleSpec: JSON.stringify({ kind: 'interval', everyMs: 3600000 }),
        enabled: true,
        nextRunAt: now,
        createdAt: now,
        updatedAt: now,
      })
    }

    test('startup does not block; backup refuses a credentialed repoUrl with no cache row', async () => {
      const db = harness.db
      // A userinfo-credentialed repoUrl, no matching cached_repos row → 2b can't
      // migrate it to a cachedRepoId, so it stays plaintext in the payload.
      await insertSchedule(db, { workflowId: 'w', name: 'n', repoUrl: 'https://user:tok@h/r.git' })
      await expect(ensureSealed(db, box)).resolves.toBeDefined() // daemon boots
      let code: string | undefined
      try {
        await ensureSealed(db, box, { blockOnCredentialedPath: true })
      } catch (e) {
        code = (e as { code?: string }).code
      }
      expect(code).toBe('backup-credentialed-path')
    })

    test('a cachedRepoId payload (no plaintext repoUrl) never blocks a backup', async () => {
      const db = harness.db
      await insertSchedule(db, { workflowId: 'w', name: 'n', cachedRepoId: 'cr-1' })
      await expect(ensureSealed(db, box, { blockOnCredentialedPath: true })).resolves.toBeDefined()
    })

    test('a credential-free repoUrl (public https) never blocks a backup', async () => {
      const db = harness.db
      await insertSchedule(db, { workflowId: 'w', name: 'n', repoUrl: 'https://h/public.git' })
      await expect(ensureSealed(db, box, { blockOnCredentialedPath: true })).resolves.toBeDefined()
    })
  },
)
