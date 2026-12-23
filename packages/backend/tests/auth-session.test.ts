// RFC-036 — three-track auth middleware integration.
// RFC-472: the `auth/session` facade (and its `multiAuth` wrapper) is retired; the app below mounts the
// middleware the way bootstrap does — the local HTTP credential adapter behind the transport middleware.

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Hono } from 'hono'
import { READ_POINTS, type Permission, SYSTEM_USER_ID } from '@agent-workflow/shared'
import { actorOf } from './helpers/auth/actor'
import { createPat } from './helpers/auth/patStore'
import { composeHttpAuthenticationMiddleware } from '@/modules/identity-access/composition/authentication'
import { createLocalHttpAuthentication as composeLocalHttpAuthentication } from '@/modules/identity-access/infrastructure/local/httpAuthentication'
import { createSession } from './helpers/auth/sessionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { errorHandler } from '../src/platform/http/errorResponse'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { createTestAuthRuntime } from './helpers/auth/authRuntime'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const DAEMON_TOKEN = 'a'.repeat(64)

function buildApp(db: PersistenceDb): Hono {
  const app = new Hono()
  app.use(
    '/api/*',
    composeHttpAuthenticationMiddleware(
      composeLocalHttpAuthentication({
        auth: createTestAuthRuntime({ db }),
        daemonToken: DAEMON_TOKEN,
        identityAccess: createIdentityAccessRuntime({
          runtimeTests: composeDisabledOwnerRuntimeTests(),
          db,
        }),
      }),
    ),
  )
  app.get('/api/whoami', (c) => {
    const a = actorOf(c)
    return c.json({
      id: a.user.id,
      role: a.user.role,
      source: a.source,
      permissions: [...a.permissions],
    })
  })
  app.onError(errorHandler)
  return app
}

async function seedUser(db: PersistenceDb, id: string, role: 'admin' | 'user' = 'user') {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id.toLowerCase(),
    email: `${id.toLowerCase()}@example.com`,
    displayName: id,
    passwordHash: null,
    role,
    status: 'active',
    forcePasswordChange: false,
    createdBy: null,
    createdAt: 0,
    updatedAt: 0,
    lastLoginAt: null,
    schemaVersion: 1,
  })
}

describeEachProvider('HTTP auth middleware — daemon token track', (harness) => {
  let db: PersistenceDb

  beforeEach(() => {
    db = harness.db
  })

  test('valid daemon token resolves to __system__ admin actor', async () => {
    const app = buildApp(db)
    const res = await app.request('/api/whoami', {
      headers: { Authorization: `Bearer ${DAEMON_TOKEN}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { id: string; role: string; source: string }
    expect(body.id).toBe(SYSTEM_USER_ID)
    expect(body.role).toBe('admin')
    expect(body.source).toBe('daemon')
  })

  test('64-char hex but wrong token → 401', async () => {
    const res = await buildApp(db).request('/api/whoami', {
      headers: { Authorization: `Bearer ${'b'.repeat(64)}` },
    })
    expect(res.status).toBe(401)
  })

  test('arbitrary unrelated tokens → 401 (no leak of daemon token shape)', async () => {
    expect(
      (await buildApp(db).request('/api/whoami', { headers: { Authorization: 'Bearer xxx' } }))
        .status,
    ).toBe(401)
    expect(
      (
        await buildApp(db).request('/api/whoami', {
          headers: { Authorization: `Bearer ${'a'.repeat(63)}` },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await buildApp(db).request('/api/whoami', {
          headers: { Authorization: `Bearer ${'a'.repeat(65)}` },
        })
      ).status,
    ).toBe(401)
  })
})

describeEachProvider('HTTP auth middleware — session token track', (harness) => {
  let db: PersistenceDb

  beforeEach(() => {
    db = harness.db
  })

  test('valid session token → user actor with role permissions', async () => {
    await seedUser(db, '01HQALICE', 'admin')
    const { token } = await createSession({ db, userId: '01HQALICE' })
    const res = await buildApp(db).request('/api/whoami', {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { id: string; role: string; source: string }
    expect(body.id).toBe('01HQALICE')
    expect(body.role).toBe('admin')
    expect(body.source).toBe('session')
  })

  // RFC-285 B4（红→绿对）：REST 面不再接受 ?token=——即便凭据有效也 401。
  // query 通道只保留在 WS 升级（extractUpgradeToken）；此前这里断言 200。
  test('valid session token via ?token= → 401 (B4: REST query channel closed)', async () => {
    await seedUser(db, '01HQBOB')
    const { token } = await createSession({ db, userId: '01HQBOB' })
    const res = await buildApp(db).request(`/api/whoami?token=${token}`)
    expect(res.status).toBe(401)
    // 同一凭据走 Authorization 头照常 200——关的是通道不是凭据。
    const viaHeader = await buildApp(db).request('/api/whoami', {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(viaHeader.status).toBe(200)
  })

  test('mistyped session prefix is not interpreted as daemon token', async () => {
    // aws_s_<63 chars> -> not a known token; daemon token regex never matches
    // because of leading non-hex letters.
    const res = await buildApp(db).request('/api/whoami', {
      headers: { Authorization: `Bearer aws_s_${'a'.repeat(63)}` },
    })
    expect(res.status).toBe(401)
  })
})

describeEachProvider('HTTP auth middleware — PAT track', (harness) => {
  let db: PersistenceDb

  beforeEach(() => {
    db = harness.db
  })

  test('PAT narrows permissions to the configured scopes', async () => {
    await seedUser(db, '01HQCAROL', 'user')
    const { token } = await createPat({
      db,
      userId: '01HQCAROL',
      name: 'ci',
      scopes: ['tasks:execute'],
      purpose: 'general',
    })
    const res = await buildApp(db).request('/api/whoami', {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      id: string
      role: string
      source: string
      permissions: string[]
    }
    expect(body.id).toBe('01HQCAROL')
    expect(body.role).toBe('user')
    expect(body.source).toBe('pat')
    // RFC-247: a token's grants are (READ_POINTS ∪ matrix) ∩ role baseline.
    // Reads ride along unconditionally (D3 "读恒开"), so the assertion is
    // "exactly the ticked write verb, plus reads, and nothing else".
    expect(body.permissions).toContain('tasks:execute')
    const nonRead = body.permissions.filter((p) => !READ_POINTS.includes(p as Permission))
    expect(nonRead).toEqual(['tasks:execute'])
  })

  test('PAT cannot widen beyond role (admin-only scope on user PAT is dropped)', async () => {
    await seedUser(db, '01HQDAVE', 'user')
    const { token } = await createPat({
      db,
      userId: '01HQDAVE',
      name: 'overreach',
      // RFC-099: agents:write moved to the user baseline; users:read is the
      // canonical admin-only scope this widening test needs.
      scopes: ['users:read', 'tasks:execute'],
      purpose: 'general',
    })
    const res = await buildApp(db).request('/api/whoami', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const body = (await res.json()) as { permissions: string[] }
    // `users:read` is admin-only AND system-domain — dropped on both counts.
    expect(body.permissions).not.toContain('users:read')
    const nonRead = body.permissions.filter((p) => !READ_POINTS.includes(p as Permission))
    expect(nonRead.sort()).toEqual(['tasks:execute'])
  })
})

describeEachProvider('HTTP auth middleware — no token / malformed header', (harness) => {
  let db: PersistenceDb

  beforeEach(() => {
    db = harness.db
  })

  test('missing Authorization → 401', async () => {
    const res = await buildApp(db).request('/api/whoami')
    expect(res.status).toBe(401)
  })

  test('Authorization without Bearer prefix → 401', async () => {
    const res = await buildApp(db).request('/api/whoami', {
      headers: { Authorization: DAEMON_TOKEN },
    })
    expect(res.status).toBe(401)
  })

  test('empty token query → 401', async () => {
    const res = await buildApp(db).request('/api/whoami?token=')
    expect(res.status).toBe(401)
  })

  // RFC-285 B4 源码文本锁：REST 面（routes/ 与各模块的 inbound/http）不得 import WS 专用的 extractUpgradeToken；
  // 守护进程令牌文件（RFC-621 起在 platform/crypto/tokenFile.ts）里的 tokenAuth 死体不得复活。RFC-472：auth/session 兼容转出退役，REST 唯一的 Bearer 读点是
  // identity-access domain 的 parseLocalBearerHeader。RFC-639：登录路由迁入 identity-access 的 inbound/http/authRoutes.ts，
  // 直接取 domain，public 不再转出它；扫描范围随之扩到各模块的 inbound/http。
  test('B4 双入口边界文本锁：REST 只有一个 Bearer 读点、不碰 upgrade 入口，tokenAuth 不复活', () => {
    const src = (rel: string): string =>
      readFileSync(resolve(import.meta.dir, '..', 'src', rel), 'utf8')
    expect(existsSync(resolve(import.meta.dir, '..', 'src', 'auth', 'session.ts'))).toBe(false)
    const bearer = src('modules/identity-access/domain/localBearerCredential.ts')
    expect(bearer).toContain('export function parseLocalBearerHeader')
    const publicTypes = src('modules/identity-access/public/types.ts')
    expect(publicTypes).not.toContain('parseLocalBearerHeader')
    expect(publicTypes).not.toContain('extractUpgradeToken')
    const authRoutes = src('modules/identity-access/inbound/http/authRoutes.ts')
    expect(authRoutes).toContain(
      "import { parseLocalBearerHeader } from '../../domain/localBearerCredential'",
    )
    // Every Authorization read in an HTTP route file goes through that one reader; no route parses `Bearer` itself.
    const modulesDir = resolve(import.meta.dir, '..', 'src', 'modules')
    const routeFiles = [
      // RFC-641: routes/ is empty and git keeps no empty directory.
      ...(existsSync(resolve(import.meta.dir, '..', 'src', 'routes'))
        ? readdirSync(resolve(import.meta.dir, '..', 'src', 'routes')).map((f) => join('routes', f))
        : []),
      ...readdirSync(modulesDir).flatMap((module) => {
        const http = join('modules', module, 'inbound', 'http')
        return existsSync(resolve(import.meta.dir, '..', 'src', http))
          ? readdirSync(resolve(import.meta.dir, '..', 'src', http)).map((f) => join(http, f))
          : []
      }),
    ].filter((f) => f.endsWith('.ts'))
    expect(routeFiles).toContain(
      join('modules', 'identity-access', 'inbound', 'http', 'authRoutes.ts'),
    )
    let authorizationReads = 0
    for (const route of routeFiles) {
      const text = src(route)
      const reads = text.match(/header\('Authorization'\)/g) ?? []
      const viaReader =
        text.match(/parseLocalBearerHeader\(c\.req\.header\('Authorization'\)\)/g) ?? []
      expect(reads.length).toBe(viaReader.length)
      expect(text.match(/\^Bearer/g) ?? []).toHaveLength(0)
      authorizationReads += reads.length
    }
    expect(authorizationReads).toBe(2)
    // RFC-370: query extraction belongs solely to the selected local WS adapter.
    const queryReader = /searchParams\.get\('token'\)|req\.query\('token'\)/g
    expect(bearer.match(queryReader) ?? []).toHaveLength(0)
    const localWs = src('modules/identity-access/infrastructure/local/webSocketAuthentication.ts')
    expect(localWs.match(queryReader) ?? []).toHaveLength(1)
    expect(
      src('modules/identity-access/infrastructure/local/httpAuthentication.ts').match(
        queryReader,
      ) ?? [],
    ).toHaveLength(0)
    expect(src('platform/crypto/tokenFile.ts')).not.toContain('export function tokenAuth')
    expect(src('platform/websocket/server.ts')).toContain('deps.credentials.resolveUpgrade({')
    expect(src('platform/websocket/server.ts')).not.toContain('extractUpgradeToken')
    for (const route of routeFiles) {
      expect(src(route).includes('extractUpgradeToken')).toBe(false)
    }
  })
})
