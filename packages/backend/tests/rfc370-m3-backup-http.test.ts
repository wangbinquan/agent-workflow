// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// Hosted backup reads use the same authenticated operation boundary as backup
// creation, while verification never invokes the live database restore path.
// RFC-370 v3 V5: the hosted refusal of workspace capture (C10) surfaces with its
// own translated code through the operation boundary.
// RFC-718: the hosted delete (`DELETE /api/backup/:backupId`) needs the backup
// permission, maps the catalog's refusals to their statuses, is refused in
// standby, and exists only beside the hosted catalog.
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { composeSystemOperationsWithRecoveryAdapter } from '@/modules/system-operations/composition'
import { createStandbyExecutionAuthority } from '@/modules/system-operations/infrastructure/crewstation/standbyExecutionAuthority'
import { HostedBackupWorktreesUnsupportedError } from '@/modules/system-operations/infrastructure/crewstation/databaseBackups'
import { DomainError, NotFoundError } from '@/platform/errors/domainErrors'
import { createUser } from './helpers/userFixture'
import { createSession } from './helpers/auth/sessionStore'

const openTestApplication = registerProviderHttpApplicationLifetime()

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
})
const PROTECTED = '01a13e6d-3e00-7000-9e3c-0000000000a1'
const BUILDING = '01a13e6d-3e00-7000-9e3c-0000000000a2'
const UNKNOWN = '01a13e6d-3e00-7000-9e3c-0000000000a3'

async function setup(standby = false) {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc370-backup-http-'))
  cleanup.push(() => rmSync(appHome, { recursive: true, force: true }))
  const db = createInMemoryDb()
  const backupId = crypto.randomUUID()
  const calls: unknown[] = []
  const unused = (): never => {
    throw new Error('live restore must not be invoked')
  }
  const systemOperations = composeSystemOperationsWithRecoveryAdapter({
    appHome,
    adapter: {
      backup: {
        async request(input) {
          calls.push(input)
          if (input.includeWorktrees) throw new HostedBackupWorktreesUnsupportedError()
          return {
            path: 'object-reference',
            sizeBytes: 1,
            contents: { db: true, config: true, workflows: 1, skills: 0 },
            backupId: '00000000-0000-4000-8000-000000000001',
            archiveDigest: `sha256:${'f'.repeat(64)}`,
          }
        },
        catalog: {
          async list() {
            calls.push('list')
            return { backups: [], hasMore: false }
          },
          async verify(id) {
            calls.push(id)
            return {
              backupId: id,
              verifiedAt: 1,
              reference: 'object-reference',
              schemaDigest: `sha256:${'a'.repeat(64)}`,
              sourceGenerationId: 'dbg_hosted',
              sizeBytes: 1,
              workflows: 1,
              skills: 0,
            }
          },
        },
        async retire(id) {
          calls.push(`delete:${id}`)
          if (id === PROTECTED)
            throw new DomainError(
              'backup-restore-source-protected',
              'The backup this database was restored from is retained.',
              'conflict',
              undefined,
            )
          if (id === BUILDING)
            throw new DomainError(
              'backup-not-ready',
              'Only a completed backup can be removed.',
              'conflict',
              undefined,
            )
          if (id === UNKNOWN)
            throw new NotFoundError('backup-not-found', 'The backup does not exist.')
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
    },
  })
  const app = (
    await openTestApplication(
      { provider: 'sqlite', db: db },
      {
        token: 'daemon-backup',
        configPath: join(appHome, 'config.json'),
        dbVersion: 1,
        opencodeVersion: '1.14.25',
        secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
        systemOperations,
        ...(standby
          ? {
              executionAuthority: createStandbyExecutionAuthority({
                reason: 'lease-held-elsewhere',
              }),
            }
          : {}),
      },
    )
  ).app
  const user = await createUser(db, {
    username: 'viewer',
    displayName: 'Viewer',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const session = await createSession({ db, userId: user.id })
  const request = (path: string, method = 'GET', body?: string, token = 'daemon-backup') =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body === undefined ? {} : { body }),
      }),
    )
  return { calls, backupId, request, userToken: session.token }
}

test('catalog and full verification require backup permission and a valid backup identity', async () => {
  const f = await setup()
  expect((await f.request('/api/backup', 'GET', undefined, f.userToken)).status).toBe(403)
  expect(
    (await f.request(`/api/backup/${f.backupId}/verify`, 'POST', '{}', f.userToken)).status,
  ).toBe(403)
  expect(f.calls).toEqual([])
  expect((await f.request('/api/backup')).status).toBe(200)
  // RFC-716: the standalone local catalog's route is not part of a hosted deployment.
  expect((await f.request('/api/backup/local')).status).toBe(404)
  const verified = await f.request(`/api/backup/${f.backupId}/verify`, 'POST', '{}')
  expect(verified.status).toBe(200)
  expect(await verified.json()).toMatchObject({
    backupId: f.backupId,
    reference: 'object-reference',
  })
  expect((await f.request('/api/backup/not-an-id/verify', 'POST', '{}')).status).toBe(422)
  expect(f.calls).toEqual(['list', f.backupId])
})

test('standby permits readonly backup inspection but cannot start a new backup', async () => {
  const f = await setup(true)
  expect((await f.request('/api/backup')).status).toBe(200)
  expect((await f.request(`/api/backup/${f.backupId}/verify`, 'POST', '{}')).status).toBe(200)
  expect((await f.request('/api/backup', 'POST', '{}')).status).toBe(503)
  expect(f.calls).toEqual(['list', f.backupId])
})

test('creation preserves the empty-body contract and refuses hosted workspace capture with its code', async () => {
  const f = await setup()
  expect((await f.request('/api/backup', 'POST')).status).toBe(200)
  const refused = await f.request('/api/backup', 'POST', '{"includeWorktrees":true}')
  expect(refused.status).toBe(422)
  expect(await refused.json()).toMatchObject({ code: 'hosted-backup-worktrees-unsupported' })
  expect((await f.request('/api/backup', 'POST', '{"includeWorktrees":"yes"}')).status).toBe(422)
  expect(f.calls).toEqual([{ includeWorktrees: false }, { includeWorktrees: true }])
})

test('the hosted delete needs the backup permission and maps the catalog refusals', async () => {
  const f = await setup()
  const remove = (id: string, token?: string) =>
    f.request(`/api/backup/${id}`, 'DELETE', undefined, token)
  expect((await remove(f.backupId, f.userToken)).status).toBe(403)
  expect(f.calls).toEqual([])
  const deleted = await remove(f.backupId)
  expect(deleted.status).toBe(200)
  expect(await deleted.json()).toEqual({ backupId: f.backupId, state: 'released' })
  const protectedSource = await remove(PROTECTED)
  expect(protectedSource.status).toBe(409)
  expect(await protectedSource.json()).toMatchObject({ code: 'backup-restore-source-protected' })
  const unfinished = await remove(BUILDING)
  expect(unfinished.status).toBe(409)
  expect(await unfinished.json()).toMatchObject({ code: 'backup-not-ready' })
  const unknown = await remove(UNKNOWN)
  expect(unknown.status).toBe(404)
  expect(await unknown.json()).toMatchObject({ code: 'backup-not-found' })
  expect((await remove('not-an-id')).status).toBe(422)
  expect(f.calls).toEqual([
    `delete:${f.backupId}`,
    `delete:${PROTECTED}`,
    `delete:${BUILDING}`,
    `delete:${UNKNOWN}`,
  ])
})

test('standby refuses the hosted delete like a new backup', async () => {
  const f = await setup(true)
  expect((await f.request(`/api/backup/${f.backupId}`, 'DELETE')).status).toBe(503)
  expect(f.calls).toEqual([])
})
