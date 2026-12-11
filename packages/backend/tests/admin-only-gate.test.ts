// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-036 — admin-only endpoint gate. Seeds a regular-user session token and
// verifies every admin-only path returns 403, while public-fields endpoints
// (users:search) + homepage-runtime probe stay 200 for the same user.
//
// This is the most load-bearing PR2 test: it pins the negative set so future
// retrofits cannot accidentally widen the permission map.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSession } from './helpers/auth/sessionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createUser } from './helpers/userFixture'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import {
  createProviderHttpApplication,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const DAEMON_TOKEN = 'a'.repeat(64)

interface Harness {
  db: PersistenceDb
  app: Hono
  userToken: string
}

/**
 * RFC-359 AC-6 —— 权限门的负集合在**两个引擎**上各钉一遍。
 *
 * 合一前这份用例只跑 SQLite 内存库：它锁的是「哪些端点对普通用户返回 403」，而路由门本身
 * 与引擎无关——但**门后面的东西不是**（`/api/config` 的读、资源路由的 404 与 422 都要真库）。
 * 只跑一个引擎意味着 PostgreSQL 部署上这张负集合从来没有被验证过。
 */
async function buildHarness(
  provider: ProviderDatabaseHarness,
  appHome: string,
  configPath: string,
): Promise<{ harness: Harness; application: ProviderHttpApplication }> {
  const db = provider.db
  const application = await createProviderHttpApplication(provider, {
    token: DAEMON_TOKEN,
    configPath,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    appHome,
  })
  const app = application.app
  const bob = await createUser(db, {
    username: 'bob',
    displayName: 'Bob',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const { token } = await createSession({ db, userId: bob.id })
  return { harness: { db, app, userToken: token }, application }
}

async function reqAs(
  app: Hono,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  return app.request(path, { ...init, headers })
}

describeEachProvider(
  'regular-user session token — admin-only endpoints all return 403',
  (provider) => {
    let h: Harness
    let application: ProviderHttpApplication | undefined
    let cleanup: (() => void) | undefined

    beforeEach(async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'aw-admin-gate-'))
      const previousAppHome = process.env.AGENT_WORKFLOW_HOME
      cleanup = () => {
        rmSync(tmp, { recursive: true, force: true })
        if (previousAppHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
        else scopedEnv.set('AGENT_WORKFLOW_HOME', previousAppHome)
      }
      const appHome = join(tmp, 'home')
      scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
      const built = await buildHarness(provider, appHome, join(tmp, 'config.json'))
      h = built.harness
      application = built.application
    })

    afterEach(async () => {
      try {
        await application?.dispose()
      } finally {
        cleanup?.()
        application = undefined
        cleanup = undefined
      }
    })

    test('GET /api/config → 403', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/config')
      expect(res.status).toBe(403)
      const body = (await res.json()) as { code: string; details?: Record<string, unknown> }
      expect(body.code).toBe('forbidden')
      expect(body.details?.requiredPermission).toBe('settings:read')
    })

    test('PUT /api/config → 403 (settings:write)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/config', {
        method: 'PUT',
        body: JSON.stringify({ logLevel: 'debug' }),
      })
      expect(res.status).toBe(403)
      const body = (await res.json()) as { details?: Record<string, unknown> }
      expect(body.details?.requiredPermission).toBe('settings:write')
    })

    // RFC-099: resource writes are no longer admin-only at the route gate —
    // any user may create the six ACL'd resource types (creator becomes
    // owner). The 403s these cases used to pin moved to per-row ownership
    // checks (rfc099-resource-routes.test.ts). The route gate now admits the
    // user, so an empty body gets a 422 validation error, NOT a 403.
    test('POST /api/agents → 422 for user (route gate open, body invalid)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/agents', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(422)
    })

    test('PUT /api/agents/:name → 404 for user (gate open, agent missing)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/agents/something', {
        method: 'PUT',
        body: JSON.stringify({
          description: 'x',
          expectedUpdatedAt: 0,
          expectedAclRevision: 0,
        }),
      })
      expect(res.status).toBe(404)
    })

    test('DELETE /api/agents/:name → 404 for user (gate open, agent missing)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/agents/something', { method: 'DELETE' })
      expect(res.status).toBe(404)
    })

    test('POST /api/skills → 422 for user (route gate open, body invalid)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/skills', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(422)
    })

    test('POST /api/mcps → 422 for user (route gate open, body invalid)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/mcps', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(422)
    })

    test('POST /api/plugins → 422 for user (route gate open, body invalid)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/plugins', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(422)
    })

    test('POST /api/workflows → 422 for user (route gate open, body invalid)', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/workflows', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(422)
    })

    // RFC-247: these two used to POST to `/api/repos` and `/api/cached-repos`,
    // neither of which is a real endpoint — they returned 403 only because a
    // PREFIX middleware (`app.use('/api/repos/*', …)`) intercepted every method on
    // the path before routing. With the gate moved into each route's own
    // declaration, a path with no route now 404s, so those assertions were
    // testing the middleware's shadow rather than the authorization.
    //
    // Point them at the repos-domain writes that actually exist. The property
    // under test is unchanged: a plain user must not pass a repos write gate.
    test('POST /api/cached-repos/batch-import → 403', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/cached-repos/batch-import', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(403)
    })

    test('DELETE /api/cached-repos/:id → 403', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/cached-repos/whatever', {
        method: 'DELETE',
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(403)
    })

    test('POST /api/backup → 403', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/backup', { method: 'POST' })
      expect(res.status).toBe(403)
    })

    // RFC-213 impl-gate P0-5 (Codex 2026-07-22): the whole /api/restore subtree is
    // backup:run — the sub-path gate used to be missing so the pending endpoints
    // fell through to an in-handler role check only.
    test('POST /api/restore → 403', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/restore', { method: 'POST' })
      expect(res.status).toBe(403)
    })

    test('GET /api/restore/pending → 403', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/restore/pending')
      expect(res.status).toBe(403)
    })

    test('DELETE /api/restore/pending → 403', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/restore/pending', { method: 'DELETE' })
      expect(res.status).toBe(403)
    })
  },
)

describeEachProvider(
  'regular-user session token — endpoints that are intentionally open',
  (provider) => {
    let h: Harness
    let application: ProviderHttpApplication | undefined
    let cleanup: (() => void) | undefined

    beforeEach(async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'aw-admin-gate-'))
      const previousAppHome = process.env.AGENT_WORKFLOW_HOME
      cleanup = () => {
        rmSync(tmp, { recursive: true, force: true })
        if (previousAppHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
        else scopedEnv.set('AGENT_WORKFLOW_HOME', previousAppHome)
      }
      const appHome = join(tmp, 'home')
      scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
      const built = await buildHarness(provider, appHome, join(tmp, 'config.json'))
      h = built.harness
      application = built.application
    })

    afterEach(async () => {
      try {
        await application?.dispose()
      } finally {
        cleanup?.()
        application = undefined
        cleanup = undefined
      }
    })

    test('GET /api/agents (read) → 200', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/agents')
      expect(res.status).toBe(200)
    })

    test('GET /api/workflows (read) → 200', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/workflows')
      expect(res.status).toBe(200)
    })

    test('GET /api/runtimes/status (homepage runtime dots, RFC-135) → 200', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/runtimes/status')
      expect(res.status).toBe(200)
    })

    test('GET /api/whoami → 200 returns user payload', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/whoami')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { user: { username: string; role: string } }
      expect(body.user.username).toBe('bob')
      expect(body.user.role).toBe('user')
    })

    test('GET /api/tasks (default scope=mine) → 200 with empty list', async () => {
      const res = await reqAs(h.app, h.userToken, '/api/tasks')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual([])
    })
  },
)

describeEachProvider('PAT-bearing actor cannot escape role limits', (provider) => {
  let h: Harness
  let application: ProviderHttpApplication | undefined
  let cleanup: (() => void) | undefined

  beforeEach(async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-admin-gate-pat-'))
    const previousAppHome = process.env.AGENT_WORKFLOW_HOME
    cleanup = () => {
      rmSync(tmp, { recursive: true, force: true })
      if (previousAppHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
      else scopedEnv.set('AGENT_WORKFLOW_HOME', previousAppHome)
    }
    const appHome = join(tmp, 'home')
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const built = await buildHarness(provider, appHome, join(tmp, 'config.json'))
    h = built.harness
    application = built.application
  })

  afterEach(async () => {
    try {
      await application?.dispose()
    } finally {
      cleanup?.()
      application = undefined
      cleanup = undefined
    }
  })

  // RFC-099 note: this used to probe agents:write, but that scope moved into
  // the user baseline. users:read is the new canonical admin-only scope.
  test('PAT carrying users:read but issued for a regular user is still 403', async () => {
    const { db, app } = h
    const { createPat } = await import('./helpers/auth/patStore')
    const { findByUsername } = await import('./helpers/userFixture')
    const bob = await findByUsername(db, 'bob')
    const { token } = await createPat({
      db,
      userId: bob!.id,
      name: 'overreach',
      scopes: ['users:read'],
      purpose: 'general',
    })
    const res = await reqAs(app, token, '/api/users')
    expect(res.status).toBe(403)
  })

  // RFC-213 impl-gate P0-5 (Codex 2026-07-22): an ADMIN whose PAT is scoped away
  // from backup:run reaches restore with no hidden role predicate in the handler.
  // check, so ONLY the /api/restore/* middleware gate stops it. Before the fix
  // that gate was absent for the subtree and this actor could read failed-restore
  // state + dis-arm a pending restore. (Mutation: drop the `/api/restore/*` gate
  // in server.ts → these two go 200.)
  test('admin PAT scoped without backup:run is still 403 on the restore subtree', async () => {
    const { db, app } = h
    const { createPat } = await import('./helpers/auth/patStore')
    const { createUser } = await import('./helpers/userFixture')
    const admin = await createUser(db, {
      username: 'adm',
      displayName: 'Adm',
      role: 'admin',
      password: 'longEnoughPassword',
    })
    const { token } = await createPat({
      db,
      userId: admin.id,
      name: 'narrow',
      scopes: ['settings:read'], // admin role kept, backup:run dropped
      purpose: 'general',
    })
    const get = await reqAs(app, token, '/api/restore/pending')
    expect(get.status).toBe(403)
    const del = await reqAs(app, token, '/api/restore/pending', { method: 'DELETE' })
    expect(del.status).toBe(403)
  })
})
