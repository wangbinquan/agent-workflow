// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-103 T9 (调研报告 10-ACL MISSED, Codex) — 登录 constant-time（防账号枚举）。
//
// 为什么这条测试存在：/api/auth/login 注释自称 constant-time，但「未知用户 /
// inactive / 无 passwordHash」三条早退分支直接 401、不跑 argon2，只有有效用户的
// 错误密码才跑昂贵的 argon2 verify → 计时可区分「存在的活跃账号」与其他。修复后
// 三条早退分支也跑一次 dummy argon2 verify。本测试用「该分支也调用了 argon2
// verify」作为稳定的计时代理（不做脆弱的真实 timing 断言）。

import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import { useScopedSpy, type ScopedSpyHandle } from './helpers/scopedSpy'
import type { Hono } from 'hono'

import {
  DUMMY_ARGON2ID_HASH,
  HASH_OPTS,
  verifyPasswordDummy,
} from '../src/modules/identity-access/infrastructure/passwords'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'

const scopedSpies = useScopedSpy()

const DAEMON_TOKEN = 'a'.repeat(64)

async function buildApp(
  scope: ProviderHttpApplicationScope,
): Promise<{ db: PersistenceDb; app: Hono }> {
  const db = scope.harness.db
  const app = (await scope.open()).app
  return { db, app }
}

async function login(app: Hono, username: string, password: string): Promise<Response> {
  return app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
}

// RFC-359 AC-6：两个引擎各跑一遍。
describe('RFC-103 T9 verifyPasswordDummy', () => {
  test('预计算哑哈希使用精确的 OWASP HASH_OPTS 参数并可真实校验', async () => {
    expect(DUMMY_ARGON2ID_HASH).toStartWith(
      `$argon2id$v=19$m=${HASH_OPTS.memoryCost},t=${HASH_OPTS.timeCost},p=1$`,
    )
    expect(await Bun.password.verify('aw-constant-time-dummy-secret', DUMMY_ARGON2ID_HASH)).toBe(
      true,
    )
    expect(await Bun.password.verify('wrong-secret', DUMMY_ARGON2ID_HASH)).toBe(false)
  })

  test('总是返回 false 且实际跑了一次 argon2 verify', async () => {
    const spy = scopedSpies.spy(Bun.password, 'verify')
    const result = await verifyPasswordDummy('whatever')
    expect(result).toBe(false)
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(spy.mock.calls[0]?.[1]).toBe(DUMMY_ARGON2ID_HASH)
    spy.mockRestore()
  })
})

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'RFC-103 T9 登录三条早退分支都跑 argon2（计时代理）',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-login-timing-',
  },
  (scope) => {
    let app: Hono
    let db: PersistenceDb
    let spy: ReturnType<ScopedSpyHandle['spy']>

    beforeEach(async () => {
      ;({ db, app } = await buildApp(scope))
      await createUser(db, {
        username: 'alice',
        displayName: 'Alice',
        role: 'admin',
        password: 'correctPassword123',
      })
      // inactive：有 hash 但 status=disabled。
      await createUser(db, {
        username: 'bob-disabled',
        displayName: 'Bob',
        role: 'user',
        password: 'bobPassword123',
        status: 'disabled',
      })
      // 无 passwordHash：不传 password → status=invited、passwordHash=null。
      await createUser(db, { username: 'carol-invited', displayName: 'Carol', role: 'user' })
      spy = scopedSpies.spy(Bun.password, 'verify')
    })
    afterEach(() => {
      spy.mockRestore()
    })

    test('未知用户 → 401 且跑了 argon2 verify', async () => {
      spy.mockClear()
      const res = await login(app, 'ghost', 'irrelevant')
      expect(res.status).toBe(401)
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1)
    })

    test('inactive(disabled) 用户 → 401 且跑了 argon2 verify', async () => {
      spy.mockClear()
      const res = await login(app, 'bob-disabled', 'bobPassword123')
      expect(res.status).toBe(401)
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1)
    })

    test('无 passwordHash(invited) 用户 → 401 且跑了 argon2 verify', async () => {
      spy.mockClear()
      const res = await login(app, 'carol-invited', 'whatever')
      expect(res.status).toBe(401)
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1)
    })

    test('对照：有效用户错误密码同样 401 且跑 argon2', async () => {
      spy.mockClear()
      const res = await login(app, 'alice', 'wrong-pw')
      expect(res.status).toBe(401)
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1)
    })

    test('对照：有效用户正确密码 → 200', async () => {
      const res = await login(app, 'alice', 'correctPassword123')
      expect(res.status).toBe(200)
    })
  },
)
