// RFC-370 v3 review finding: the hosted backup work made the shared
// `POST /api/backup` parse its body strictly and honour `includeWorktrees` for
// every deployment. Standalone never read that body (an HTTP-requested backup
// never captures worktrees — only the scheduled one does), so API clients that
// send any body, or none, would have started failing or capturing worktrees.
// This locks the standalone contract exactly as before; the hosted decode (with
// its C10 refusal) is covered by `rfc370-m3-backup-http.test.ts`.
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { composeSystemOperationsWithRecoveryAdapter } from '@/modules/system-operations/composition'
import { createLocalBackupOperations } from '@/modules/system-operations/infrastructure/local/localBackupOperations'
import { syntheticArchive } from './helpers/backups'

const openTestApplication = registerProviderHttpApplicationLifetime()

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
})

type RecoveryAdapter = Parameters<typeof composeSystemOperationsWithRecoveryAdapter>[0]['adapter']

/** A standalone application over a recovery adapter fixture (the subject here is HTTP, not the database engine). */
async function standaloneApplication(appHome: string, adapter: RecoveryAdapter) {
  return (
    await openTestApplication(
      {
        provider: 'sqlite',
        db: createInMemoryDb(),
      },
      {
        token: 'daemon-backup',
        configPath: join(appHome, 'config.json'),
        dbVersion: 1,
        opencodeVersion: '1.14.25',
        secretBox: createSecretBoxFromKey(Buffer.alloc(32, 9)),
        systemOperations: composeSystemOperationsWithRecoveryAdapter({ appHome, adapter }),
      },
    )
  ).app
}

test('a standalone HTTP backup never reads its body and never captures worktrees', async () => {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc370-standalone-backup-'))
  cleanup.push(() => rmSync(appHome, { recursive: true, force: true }))
  const calls: unknown[] = []
  const unused = (): never => {
    throw new Error('restore must not be invoked')
  }
  const app = await standaloneApplication(appHome, {
    backup: {
      async request(input) {
        calls.push(input)
        return {
          path: join(appHome, 'backup.tar.gz'),
          sizeBytes: 1,
          contents: { db: true, config: true, workflows: 0, skills: 0 },
          backupId: 'bkp_01KD0000000000000000000000',
          archiveDigest: `sha256:${'f'.repeat(64)}`,
        }
      },
    },
    restore: {
      plan: unused,
      stage: unused,
      cancel: unused,
      status: unused,
      activateLocal: unused,
    },
    scheduledBackup: unused,
  })
  const post = (body?: string) =>
    app.fetch(
      new Request('http://localhost/api/backup', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer daemon-backup',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body }),
      }),
    )
  const bodies = [
    undefined,
    '{}',
    '{"includeWorktrees":true}',
    '{"includeWorktrees":"yes"}',
    '{"unexpected":1}',
    'not json',
  ]
  for (const body of bodies) expect((await post(body)).status).toBe(200)
  expect(calls).toEqual(bodies.map(() => ({ includeWorktrees: false })))
  // Standalone has no hosted backup catalog; its local catalog (RFC-716, `GET /api/backup/local`) is registered only when
  // the composition hands one over — this adapter fixture has none (the next test has one).
  for (const path of ['/api/backup', '/api/backup/local']) {
    const catalog = await app.fetch(
      new Request(`http://localhost${path}`, {
        headers: { Authorization: 'Bearer daemon-backup' },
      }),
    )
    expect(catalog.status).not.toBe(200)
  }
})

// RFC-716: a standalone installation lists its local catalog — receipts, failed or interrupted attempts, stale
// temporaries — at `GET /api/backup/local`, its own route: the platform's operation catalog binds one route to one
// operation per process and `GET /api/backup` is the hosted catalog's (CI's shared test process composed both).
test('a standalone installation serves its local backup catalog at GET /api/backup/local', async () => {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc716-local-catalog-'))
  cleanup.push(() => rmSync(appHome, { recursive: true, force: true }))
  mkdirSync(join(appHome, 'backups'))
  writeFileSync(
    join(appHome, 'backups', 'agent-workflow-2026-01-01T00-00-00-000.tar.gz'),
    syntheticArchive('an archive an older binary wrote'),
  )
  const unused = (): never => {
    throw new Error('not invoked')
  }
  const app = await standaloneApplication(appHome, {
    backup: { request: unused },
    restore: {
      plan: unused,
      stage: unused,
      cancel: unused,
      status: unused,
      activateLocal: unused,
    },
    scheduledBackup: unused,
    localBackups: createLocalBackupOperations({ appHome }),
  })
  const get = (path: string) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        headers: { Authorization: 'Bearer daemon-backup' },
      }),
    )
  const listed = await get('/api/backup/local')
  expect(listed.status).toBe(200)
  expect(await listed.json()).toMatchObject({
    backups: [
      {
        name: 'agent-workflow-2026-01-01T00-00-00-000.tar.gz',
        kind: 'manual',
        state: 'unreceipted',
        checked: false,
        restorable: true,
        backupId: null,
      },
    ],
    attempts: [],
    temporaries: { count: 0, bytes: 0 },
  })
  expect((await get('/api/backup')).status).not.toBe(200)
  // RFC-718: the hosted delete is not a route of a standalone installation, even one with a backup catalog.
  const removed = await app.fetch(
    new Request('http://localhost/api/backup/01a13e6d-3e00-7000-9e3c-000000000001', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer daemon-backup' },
    }),
  )
  expect(removed.status).toBe(404)
  expect(await removed.json()).toMatchObject({ code: 'route-not-found' })
})
