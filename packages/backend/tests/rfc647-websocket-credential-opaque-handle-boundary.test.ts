// RFC-647 — WebSocket 凭据改为不透明句柄（RFC-294 S14 第十步）。
//
// 为什么存在：identity-access 的 `WebSocketCredential` 原是 `object`，两个签发方把自己的数据写在对象里、交还时按形状强转读回。
// 现在它是 platform 的 `OpaqueIdentity<'websocket-credential'>`：签发方铸句柄、以句柄身份在工厂闭包的 WeakMap 里键自己的数据。锁三件事：
// ① 声明（语法树）；② 两个签发方的结局与原强转读法逐项相同，含查不到句柄；③ WebSocket 层（RFC-650 起 `platform/websocket/`）与
// runtime-management 的频道表只携带凭据、不读它的字段（带负对照）。
//
// 覆盖范围（C12）：① 读具名文件；② 跑真实适配器；③ 扫 `packages/backend/src/platform/websocket` 全部源文件与频道表文件。
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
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
const SRC = join(import.meta.dir, '..', 'src')
const DAEMON = 'd'.repeat(64)

describe('RFC-647 ① 声明', () => {
  test("WebSocketCredential 是 OpaqueIdentity<'websocket-credential'>", () => {
    const path = join(SRC, 'modules/identity-access/public/participants.ts')
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const declaration = source.statements.find(
      (statement): statement is ts.TypeAliasDeclaration =>
        ts.isTypeAliasDeclaration(statement) && statement.name.text === 'WebSocketCredential',
    )
    expect(declaration?.type.getText(source)).toBe("OpaqueIdentity<'websocket-credential'>")
  })
})

describeEachProvider('RFC-647 ② 两个签发方的结局不变', (harness) => {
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
  'RFC-647 ② 未完成首管理员设置时的 daemon 令牌',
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

/**
 * Reads whose receiver is a credential (`credential.x`, `x.credential.y`, `const { y } = credential`, `'y' in credential`,
 * `JSON.stringify(credential)`), seen through casts, parentheses and non-null assertions — the branded type already
 * makes the plain forms compile errors, so the forms that still compile are the ones worth catching.
 */
function credentialFieldReads(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const unwrap = (node: ts.Expression): ts.Expression => {
    let current = node
    while (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current)
    )
      current = current.expression
    return current
  }
  const isCredential = (expression: ts.Expression): boolean => {
    const node = unwrap(expression)
    return (
      (ts.isIdentifier(node) && node.text === 'credential') ||
      (ts.isPropertyAccessExpression(node) && node.name.text === 'credential')
    )
  }
  const visit = (node: ts.Node): void => {
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      isCredential(node.expression)
    )
      found.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      isCredential(node.initializer)
    )
      found.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      isCredential(node.right)
    )
      found.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'JSON.stringify' &&
      node.arguments.some((argument) => isCredential(argument))
    )
      found.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

describe('RFC-647 ③ WebSocket 层只携带凭据', () => {
  test('platform/websocket/ 全部文件不读凭据字段（RFC-650 前在 ws/）', () => {
    const files = readdirSync(join(SRC, 'platform', 'websocket'), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name))
    expect(files.length).toBeGreaterThanOrEqual(5)
    // RFC-650: the channel policy that left ws/registry.ts handles the same connection data in runtime-management.
    files.push(join(SRC, 'modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts'))
    // Witness: the transport does carry the credential (stored on the socket, handed back for revalidation and frame
    // expiry), so renaming the field cannot empty this scan unnoticed.
    const carried = files.flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/\.credential\b/g)].map(() => file),
    )
    expect(carried.length).toBeGreaterThanOrEqual(3)
    expect(files.flatMap((file) => credentialFieldReads(file, readFileSync(file, 'utf8')))).toEqual(
      [],
    )
  })

  test('负对照：判据认得出读字段，携带与交还不算', () => {
    expect(credentialFieldReads('fabricated.ts', 'const k = ws.data.credential.kind')).toEqual([
      'fabricated.ts:1',
    ])
    expect(
      credentialFieldReads('fabricated.ts', "if (credential['kind'] === 'session') {}"),
    ).toEqual(['fabricated.ts:1'])
    expect(credentialFieldReads('fabricated.ts', 'const { hash } = resolved.credential')).toEqual([
      'fabricated.ts:1',
    ])
    for (const cast of [
      '(ws.data.credential as unknown as { kind: string }).kind',
      'const { kind } = ws.data.credential as unknown as { kind: string }',
      'ws.data.credential!.kind',
      "'kind' in ws.data.credential",
      'JSON.stringify(ws.data.credential)',
    ])
      expect([cast, credentialFieldReads('fabricated.ts', cast)]).toEqual([
        cast,
        ['fabricated.ts:1'],
      ])
    expect(
      credentialFieldReads(
        'fabricated.ts',
        'credentials.reresolve(ws.data.credential, now); credential = resolved.credential',
      ),
    ).toEqual([])
  })
})
