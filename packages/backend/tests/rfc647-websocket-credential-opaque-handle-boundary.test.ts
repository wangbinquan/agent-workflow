// RFC-647 — WebSocket 凭据是不透明句柄（RFC-294 S14 第十步）。
//
// 签发方铸句柄、以句柄身份在工厂闭包的 WeakMap 里键自己的数据。行为：两个签发方的结局逐项相同，含查不到句柄；未完成首管理员设置时的
// daemon 令牌。凭据的类型是 platform 的 `OpaqueIdentity`，WebSocket 层读它的字段过不了编译。
import { expect, test } from 'bun:test'
import { mintOpaqueIdentity } from '@/platform/contracts/opaqueIdentity'
import {
  createAuthRuntimeFor,
  createIdentityAccessRuntime,
} from '@/modules/identity-access/composition'
import { createLocalWebSocketAuthentication as composeLocalWebSocketAuthentication } from '@/modules/identity-access/infrastructure/local/webSocketAuthentication'
import { createCrewStationCredentialAdapters } from '@/modules/identity-access/infrastructure/crewstation/crewStationAuthentication'
import { CREWSTATION_IDENTITY_HEADER } from '@/modules/identity-access/infrastructure/crewstation/crewStationIdentityToken'
import { describeEachProvider } from './helpers/eachProvider'
import { createSession } from './helpers/auth/sessionStore'
import { createUser, disableUser } from './helpers/userFixture'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const DAEMON = 'd'.repeat(64)

describeEachProvider('RFC-647 — 两个签发方的结局不变', (harness) => {
  test('local：无令牌、会话令牌、daemon 令牌与查不到句柄', async () => {
    const db = harness.db
    const user = await createUser(db, {
      username: 'rfc647',
      displayName: 'rfc647',
      role: 'user',
      password: 'longEnoughPassword',
    })
    const { token, session } = await createSession({ db, userId: user.id })
    // RFC-651: the daemon-token case runs on the harness's administered ('ready') database.
    const auth = createAuthRuntimeFor({
      db,
      onCredentialRevoked: () => {},
      legacyDaemonTestAccess: true,
    })
    const adapter = composeLocalWebSocketAuthentication({
      auth,
      daemonToken: DAEMON,
      identityAccess: createIdentityAccessRuntime({
        runtimeTests: composeDisabledOwnerRuntimeTests(),
        db,
      }),
    })
    const upgrade = (query: string) =>
      adapter.resolveUpgrade({ url: `http://localhost/ws/tasks${query}`, header: () => null })

    const none = await upgrade('')
    expect([
      none.actor,
      adapter.revalidationKey(none.credential),
      adapter.expiresAt(none.credential),
    ]).toEqual([null, 'daemon', null])
    const sessionUpgrade = await upgrade(`?token=${token}`)
    expect(sessionUpgrade.actor?.user.id).toBe(user.id)
    // The key is `session` + NUL + the token's SHA-256 hex (compared as strings: a control character in a regex trips lint).
    const sessionKey = adapter.revalidationKey(sessionUpgrade.credential)
    expect(sessionKey.startsWith('session\u0000')).toBe(true)
    expect(sessionKey.slice('session\u0000'.length)).toMatch(/^[0-9a-f]{64}$/)
    expect(adapter.expiresAt(sessionUpgrade.credential)).toBe(session.expiresAt)
    expect((await adapter.reresolve(sessionUpgrade.credential))?.actor.user.id).toBe(user.id)
    const daemon = await upgrade(`?token=${DAEMON}`)
    expect([daemon.actor?.source, adapter.revalidationKey(daemon.credential)]).toEqual([
      'daemon',
      'daemon',
    ])

    // A handle this adapter did not issue reads as the empty object the former cast saw.
    const foreign = mintOpaqueIdentity<'websocket-credential'>()
    expect(adapter.revalidationKey(foreign)).toBe('undefined\u0000undefined')
    expect(adapter.expiresAt(foreign)).toBeUndefined()
    expect((await adapter.reresolve(foreign))?.actor.source).toBe('daemon')

    // Handles are frozen empty objects keyed by identity.
    const again = await upgrade('')
    expect(again.credential).not.toBe(none.credential)
    expect([
      adapter.revalidationKey(again.credential),
      adapter.revalidationKey(none.credential),
    ]).toEqual(['daemon', 'daemon'])
    expect(Object.isFrozen(none.credential) && Object.keys(none.credential)).toEqual([])
  })

  test('crewstation：放行、被拒、停用与查不到句柄', async () => {
    const db = harness.db
    const user = await createUser(db, {
      username: 'rfc647-cs',
      displayName: 'cs',
      role: 'user',
      password: 'longEnoughPassword',
    })
    const admin = await createUser(db, {
      username: 'rfc647-root',
      displayName: 'root',
      role: 'admin',
      password: 'longEnoughPassword',
    })
    const { webSocket } = createCrewStationCredentialAdapters({
      auth: createAuthRuntimeFor({ db, onCredentialRevoked: () => {} }),
      verifier: {
        async verify(token) {
          return token === 'good'
            ? { subject: 'user:rfc647', name: null, email: null, expiresAt: Date.now() + 60_000 }
            : null
        },
      },
      provisioning: {
        async resolve() {
          return user.id
        },
      },
      identityAccess: createIdentityAccessRuntime({
        runtimeTests: composeDisabledOwnerRuntimeTests(),
        db,
      }),
      administratorSubjects: new Set(),
    })
    const upgrade = (value: string | null) =>
      webSocket.resolveUpgrade({
        url: 'ws://daemon/ws/tasks',
        header: (name) => (name === CREWSTATION_IDENTITY_HEADER ? value : null),
      })
    const admitted = await upgrade('good')
    expect(webSocket.revalidationKey(admitted.credential)).toBe(`crewstation\u0000${user.id}`)
    expect((await webSocket.reresolve(admitted.credential))?.actor.user.id).toBe(user.id)
    const rejected = await upgrade(null)
    expect([
      rejected.rejection?.status,
      webSocket.revalidationKey(rejected.credential),
      await webSocket.reresolve(rejected.credential),
    ]).toEqual([401, 'crewstation\u0000', null])
    await disableUser(db, user.id, Date.now(), admin.id)
    const disabled = await upgrade('good')
    expect([disabled.rejection?.code, webSocket.revalidationKey(disabled.credential)]).toEqual([
      'account-disabled',
      'crewstation\u0000',
    ])
    expect(await webSocket.reresolve(admitted.credential)).toBeNull()
    const foreign = mintOpaqueIdentity<'websocket-credential'>()
    expect([webSocket.revalidationKey(foreign), await webSocket.reresolve(foreign)]).toEqual([
      'crewstation\u0000',
      null,
    ])
  })
})

describeEachProvider(
  'RFC-647 — 未完成首管理员设置时的 daemon 令牌',
  (harness) => {
    test('local：daemon 令牌得 403 bootstrap-admin-required，键仍是 daemon；查不到句柄走原来的 daemon 分支', async () => {
      const db = harness.db
      const adapter = composeLocalWebSocketAuthentication({
        auth: createAuthRuntimeFor({ db, onCredentialRevoked: () => {} }),
        daemonToken: DAEMON,
        identityAccess: createIdentityAccessRuntime({
          runtimeTests: composeDisabledOwnerRuntimeTests(),
          db,
        }),
      })
      const daemon = await adapter.resolveUpgrade({
        url: `http://localhost/ws/tasks?token=${DAEMON}`,
        header: () => null,
      })
      expect([
        daemon.rejection?.code,
        daemon.rejection?.status,
        adapter.revalidationKey(daemon.credential),
      ]).toEqual(['bootstrap-admin-required', 403, 'daemon'])
      // As the former cast of `{}`: the daemon branch, which still answers with the daemon identity before setup.
      expect(
        (await adapter.reresolve(mintOpaqueIdentity<'websocket-credential'>()))?.actor.source,
      ).toBe('daemon')
    })
  },
  { bootstrap: 'required' },
)
