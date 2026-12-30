// RFC-213 PR-1b — POST /api/restore stages an uploaded backup for next-boot apply
// (never hot-swaps). MUTATION CHECK (manually verified): drop the
// stagePendingRestore call → no marker written → the hasPendingRestore assertion reds.
// RFC-715: the staged restore is a restore operation (`restore-operations/<op>/`, mode
// `staged`, phase `accepted`); the same backup on the same generation is the same
// operation (re-uploading it answers 200 with its id), and another open restore refuses a
// different one with 409 `recovery-operation-open` naming it. GET /api/restore/pending adds
// `operation`.
// RFC-717: the daemon runs the restore door of POST /api/restore, and that door's skills check is the skills archive
// member's — both daemon assemblies (SQLite and PostgreSQL) bind it; an upload whose database has skill rows but no
// skills tree is refused 400 on both (the PostgreSQL daemon used to stage it).
// RFC-723: the staged operation records the request that accepted it — over HTTP, the command context's correlation id
// (this harness mints `rfc213-route`) — and GET /api/restore/pending names it; an operation staged without a request
// (the in-process helper) has no such field in the view.
// RFC-749: a backup from before v0.20.0 is refused 400 and names its code too, so that the page can say it in two languages.

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { afterEach, describe, expect, test } from 'bun:test'
import { removeTempDirSync } from './fixtures/tempDir'
import { errorHandler } from '../src/platform/http/errorResponse'
import type { Database } from 'bun:sqlite'
import { Hono, type MiddlewareHandler } from 'hono'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import type { Actor } from './helpers/auth/actor'
import {
  AuthorityClaimRegistry,
  DirectAuthorityRuntime,
  DirectOperationContextFactory,
} from './helpers/operationContext'
import {
  composePostgresqlSystemOperations,
  createPostgresqlAdminBackupCoordinator,
  STAGED_RESTORES_ONLY,
  composeSystemOperations,
} from '../src/modules/system-operations/composition'
import {
  backupBelowFloor,
  UPGRADE_FLOOR,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { tarGz } from '@/platform/persistence/archive'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { sqliteSourceHome } from './helpers/archiveMemberFixtures'
import { createBackup } from './helpers/backups'
import { parseRestoreOperation } from '../src/modules/system-operations/domain/restoreOperation'
import { stageRestoreForTest } from './helpers/restoreOperations'
import { publishLiveSqlitePointer } from './helpers/restoreLiveHome'
import { mountRestoreRoutes } from '../src/modules/system-operations/inbound/http/restoreRoutes'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { useScopedEnv } from './helpers/scopedEnv'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
const scopedEnv = useScopedEnv()

/** The restore operations recorded in a home. */
function operationsOf(appHome: string) {
  const root = join(appHome, 'restore-operations')
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((name) => name.startsWith('dbm_restore_'))
    .map((name) => parseRestoreOperation(readFileSync(join(root, name, 'operation.json'), 'utf8')))
}

/** A booted home's live database with its pointer, and a backup of it. */
async function homeWithBackup(appHome: string): Promise<string> {
  const dbPath = join(appHome, 'db.sqlite')
  const db = openDb({ path: dbPath })
  const backup = await createBackup({
    contract: getLogicalSchemaContract(),
    db,
    appHome,
    now: 1,
  })
  ;(db as unknown as { $client: Database }).$client.close()
  publishLiveSqlitePointer(appHome, dbPath)
  return backup.path
}

const savedHome = process.env.AGENT_WORKFLOW_HOME
const tmps: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rfc213-route-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  if (savedHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
  else scopedEnv.set('AGENT_WORKFLOW_HOME', savedHome)
  for (const d of tmps.splice(0)) removeTempDirSync(d)
})

/** Impl-gate P1-5: the routes are ADMIN-ONLY now — inject an actor the way
 *  multiAuth does (c.set('actor', …)). Default admin keeps the older tests'
 *  behaviour; role='user' exercises the 403 gate. */
async function appWithRoute(
  role: 'admin' | 'user' = 'admin',
  provider: 'sqlite' | 'postgresql' = 'sqlite',
): Promise<Hono> {
  const appHome = process.env.AGENT_WORKFLOW_HOME
  if (appHome === undefined) throw new Error('test app home is required')
  const registry = new AuthorityClaimRegistry()
  const directAuthority = new DirectAuthorityRuntime(
    {
      resolveCurrentSubject: async (userId) => ({
        userId,
        username: userId,
        displayName: userId,
        role,
        status: 'active',
        additionalPermissions: [],
        accessRevision: 1,
      }),
    },
    registry,
  )
  const identity = await admitTestDirectAuthority(directAuthority, {
    userId: 'u1',
    source: 'session',
  })
  if (identity === null) throw new Error('test authority was not admitted')
  const actor: Actor = identity.actor
  const app = new Hono()
  const inject: MiddlewareHandler = (c, next) => {
    // RFC-247: the permission gate moved from a server.ts prefix mount INTO the
    // route declaration, so this harness now exercises it. Admit the actor the
    // way production does instead of hand-writing an empty permission set —
    // `role: 'admin'` with zero permissions is a state buildActor can never
    // produce, and relying on it made the harness silently gate-free.
    c.set('actor', actor)
    return next()
  }
  app.use('*', inject)
  app.onError(errorHandler)
  const repositoryBackupPreparation = {
    async prepare() {
      return { sealed: 0, linked: 0, scrubbed: 0 }
    },
  }
  mountRestoreRoutes(
    app,
    provider === 'sqlite'
      ? composeSystemOperations({
          members: composeBackupArchiveMembers(),
          schemaHistory: persistenceSchemaBinding.history,
          contract: getLogicalSchemaContract(),
          db: {} as DbClient,
          secretBox: undefined,
          repositoryBackupPreparation,
          appHome,
        })
      : // RFC-717: the PostgreSQL daemon's assembly — the door refuses before the target is ever dialed.
        composePostgresqlSystemOperations({
          members: composeBackupArchiveMembers(),
          headContract: getLogicalSchemaContract(),
          contract: getLogicalSchemaContract(),
          schemaHistory: persistenceSchemaBinding.history,
          // A real runtime that is never dialed: the door refuses before the target is touched.
          runtime: createPostgresqlDatabaseRuntime({
            config: {
              provider: 'postgresql',
              urlEnv: 'RFC717_UNUSED_DATABASE_URL',
              poolMax: 1,
              connectTimeoutMs: 5_000,
              statementTimeoutMs: 30_000,
              idleTimeoutMs: 30_000,
            },
            generationId: 'dbg_rfc717_daemon',
            env: { RFC717_UNUSED_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/unused' },
          }),
          db: {} as PersistenceDb,
          databaseConfig: {
            provider: 'postgresql',
            urlEnv: 'RFC717_UNUSED_DATABASE_URL',
            poolMax: 2,
            connectTimeoutMs: 5_000,
            statementTimeoutMs: 30_000,
            idleTimeoutMs: 30_000,
          },
          backup: createPostgresqlAdminBackupCoordinator,
          restore: STAGED_RESTORES_ONLY,
          repositoryBackupPreparation,
          appHome,
        }),
    {
      contexts: new DirectOperationContextFactory(
        { id: () => 'rfc213-route', now: () => 1 },
        registry,
      ),
      directAuthority,
    },
  )
  return app
}

describe('POST /api/restore', () => {
  test('stages an uploaded backup for next-boot apply', async () => {
    const appHome = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const backup = await homeWithBackup(appHome)

    const form = new FormData()
    form.append('file', new Blob([readFileSync(backup)]), 'backup.tar.gz')
    const app = await appWithRoute()
    const res = await app.request('/api/restore', { method: 'POST', body: form })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { status: string; operationId: string }
    expect(body.status).toBe('staged')
    const [operation] = operationsOf(appHome)
    expect(operation?.payload).toMatchObject({ mode: 'staged', phase: 'accepted', status: 'open' })
    expect(body.operationId).toBe(operation!.payload.operationId)
    // RFC-723: the accepting request is recorded with the command's correlation id, and the view names it.
    expect(operation!.payload.request).toEqual({ origin: 'http', requestId: 'rfc213-route' })
    const view = (await (await app.request('/api/restore/pending')).json()) as {
      operation: { request?: unknown } | null
    }
    expect(view.operation?.request).toEqual({ origin: 'http', requestId: 'rfc213-route' })
    // The upload is released after staging (the operation keeps its own copy).
    expect(readdirSync(join(appHome, '.restore-upload'))).toEqual([])
  })

  test('rejects a request with no file', async () => {
    scopedEnv.set('AGENT_WORKFLOW_HOME', tmp())
    const app = await appWithRoute()
    const res = await app.request('/api/restore', {
      method: 'POST',
      body: new FormData(),
    })
    expect(res.status).toBe(400)
  })

  // RFC-715 replaces the RFC-213 "already staged" 400: the same backup on the same generation is the same operation
  // (200, its id), and a different backup meets the open operation as a 409 that names it. The upload is released in
  // both cases.
  test('a repeated stage answers the same operation; a different backup is refused with 409', async () => {
    const appHome = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const backup = await homeWithBackup(appHome)
    const staged = await stageRestoreForTest(backup, { appHome })

    const app = await appWithRoute()
    const same = new FormData()
    same.append('file', new Blob([readFileSync(backup)]), 'backup.tar.gz')
    const repeated = await app.request('/api/restore', { method: 'POST', body: same })
    expect(repeated.status).toBe(200)
    expect(((await repeated.json()) as { operationId: string }).operationId).toBe(
      staged.operation.payload.operationId,
    )

    // Another installation's backup (different bytes): refused while the staged one is open.
    const otherHome = tmp()
    const other = await homeWithBackup(otherHome)
    const different = new FormData()
    different.append('file', new Blob([readFileSync(other)]), 'other.tar.gz')
    const res = await app.request('/api/restore', { method: 'POST', body: different })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({
      code: 'recovery-operation-open',
      details: {
        kind: 'restore',
        operationId: staged.operation.payload.operationId,
        phase: 'accepted',
      },
    })
    expect(readdirSync(join(appHome, '.restore-upload'))).toEqual([])
    expect(operationsOf(appHome)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 实现门（2026-07-22）回归锁 — P1-1 入口校验 / P1-5 admin 门 + pending 可见可取消
// ---------------------------------------------------------------------------

describe('impl-gate P1-1 — stage-depth validation at the door', () => {
  test('a tarball with no db.sqlite is rejected 400 and nothing is staged', async () => {
    const appHome = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    // any .tar.gz that is NOT a backup (here: garbage bytes → extract fails, or
    // a tar without db.sqlite → validation fails); both must 400, never stage.
    const form = new FormData()
    form.append('file', new Blob([Buffer.from('not a tarball at all')]), 'x.tar.gz')
    const app = await appWithRoute()
    const res = await app.request('/api/restore', { method: 'POST', body: form })
    expect(res.status).toBe(400)
    // RFC-716: the door reads the archive first; bytes that are not an intact archive name the code (the legacy 400
    // body keeps `error` and gains `code`).
    expect(await res.json()).toMatchObject({ code: 'restore-artifact-damaged' })
    // RFC-715: a door-front refusal never becomes a restore operation.
    expect(operationsOf(appHome)).toEqual([])
  })

  // RFC-716 (research P13): one flipped byte outside the database payload used to be staged and then restored as a
  // silently different file; the HTTP stage path (which has no override) refuses it before anything is staged.
  test('a damaged backup (one flipped byte) is refused 400 with restore-artifact-damaged', async () => {
    const appHome = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const backup = await homeWithBackup(appHome)
    const bytes = readFileSync(backup)
    const middle = Math.floor(bytes.length / 2)
    bytes[middle] = bytes[middle]! ^ 0xff
    const form = new FormData()
    form.append('file', new Blob([bytes]), 'backup.tar.gz')
    const app = await appWithRoute()
    const res = await app.request('/api/restore', { method: 'POST', body: form })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; code?: string }
    expect(body.code).toBe('restore-artifact-damaged')
    expect(body.error).toContain('the backup archive is damaged')
    expect(operationsOf(appHome)).toEqual([])
  })
})

describe('impl-gate P1-5 — admin gate + pending visibility + cancel', () => {
  test('all three endpoints refuse non-admin with 403', async () => {
    scopedEnv.set('AGENT_WORKFLOW_HOME', tmp())
    const app = await appWithRoute('user')
    const post = await app.request('/api/restore', { method: 'POST', body: new FormData() })
    expect(post.status).toBe(403)
    const get = await app.request('/api/restore/pending')
    expect(get.status).toBe(403)
    const del = await app.request('/api/restore/pending', { method: 'DELETE' })
    expect(del.status).toBe(403)
  })

  test('GET reflects a staged restore; DELETE cancels it', async () => {
    const appHome = tmp()
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const app = await appWithRoute()

    const empty = (await (await app.request('/api/restore/pending')).json()) as {
      pending: unknown
      failed: unknown[]
      operation: unknown
    }
    expect(empty).toEqual({ pending: null, failed: [], operation: null })

    // stage something real, then observe + cancel through the API
    const backup = await homeWithBackup(appHome)
    const staged = await stageRestoreForTest(backup, { appHome })

    const got = (await (await app.request('/api/restore/pending')).json()) as {
      pending: { requestedAt: number; stagedBytes: number | null } | null
      operation: { operationId: string; mode: string; phase: string; cancelable: boolean } | null
    }
    expect(got.pending?.requestedAt).toBe(staged.operation.payload.times.acceptedAt)
    expect((got.pending?.stagedBytes ?? 0) > 0).toBe(true)
    // RFC-715: the view names the operation.
    expect(got.operation).toMatchObject({
      operationId: staged.operation.payload.operationId,
      mode: 'staged',
      phase: 'accepted',
      cancelable: true,
    })
    // RFC-723: staged without a request (the in-process helper): the view has no request field.
    expect(got.operation !== null && 'request' in got.operation).toBe(false)

    const del = (await (
      await app.request('/api/restore/pending', { method: 'DELETE' })
    ).json()) as { cleared: boolean }
    expect(del.cleared).toBe(true)
    const after = (await (await app.request('/api/restore/pending')).json()) as {
      pending: unknown
      operation: { status: string; endReason: string | null } | null
    }
    expect(after.pending).toBeNull()
    expect(after.operation).toMatchObject({ status: 'canceled', endReason: 'requested' })

    const again = (await (
      await app.request('/api/restore/pending', { method: 'DELETE' })
    ).json()) as { cleared: boolean }
    expect(again.cleared).toBe(false)
  })
})

describe('RFC-749 — an upload from before v0.20.0', () => {
  for (const provider of ['sqlite', 'postgresql'] as const)
    test(`${provider}: refused 400 with a code of its own and the way to go, nothing staged`, async () => {
      const appHome = tmp()
      scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
      // The oldest backup there is: the database file of the first release, without a manifest.
      const unpacked = tmp()
      copyFileSync(
        join(import.meta.dir, 'fixtures/rfc395-v1/prefix-0000.sqlite'),
        join(unpacked, 'db.sqlite'),
      )
      const archive = join(tmp(), 'old.tar.gz')
      await tarGz(unpacked, archive)
      const form = new FormData()
      form.append('file', new Blob([readFileSync(archive)]), 'old.tar.gz')
      const app = await appWithRoute('admin', provider)
      const res = await app.request('/api/restore', { method: 'POST', body: form })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: backupBelowFloor(UPGRADE_FLOOR, 'old-sqlite'),
        code: 'source-version-unsupported',
      })
      expect(operationsOf(appHome)).toEqual([])
      expect(readdirSync(join(appHome, '.restore-upload'))).toEqual([])
    })
})

describe('RFC-717 — both daemon assemblies run the skills archive member at the door', () => {
  for (const provider of ['sqlite', 'postgresql'] as const)
    test(`${provider}: an upload with skill rows and no skills tree is refused 400, nothing staged`, async () => {
      const appHome = tmp()
      scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
      const source = tmp()
      const db = sqliteSourceHome(source)
      db.$client.exec(
        "INSERT INTO skills (id,name) VALUES ('skill-without-files','Missing payload')",
      )
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db,
        appHome: source,
      })
      db.$client.close()
      const form = new FormData()
      form.append('file', new Blob([readFileSync(backup.path)]), 'backup.tar.gz')
      const app = await appWithRoute('admin', provider)
      const res = await app.request('/api/restore', { method: 'POST', body: form })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain(
        'stage refused: backup contains skill rows but no matching skills filesystem payload',
      )
      expect(operationsOf(appHome)).toEqual([])
    })
})
