// RFC-649 — WebSocket 连接登记与重新校验是组合根的实例（RFC-294 S14 第十二步）。
//
// 行为：两个实例互不相扰；每次撤销代数加一；三个端口方法的错误出口；帧路径过期经生命周期槽以 4401 `auth-expired` 关闭；重扫失败时冻结的
// 连接一律关闭。源码（带负对照）：资源目录模块把输入的 ACL 通知原样交给每个装配，任务成员操作收输入的端口——另造一个通知也能编译，连接就不再
// 重新校验。模块级状态由 RFC-376 的可变单例判据管。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import type { ServerWebSocket } from 'bun'
import {
  createWebSocketConnections,
  WS_CLOSE_AUTH_REVOKED,
  type WebSocketConnections,
} from '@/platform/websocket/connections'
import {
  gatedSubscribe,
  type WsChannelParams,
  type WsConnectionData,
} from '@/platform/websocket/registry'
import { testSpecOf, type RealtimeChannelKind } from './helpers/realtimeWebSocketChannels'
// RFC-719: the owners' revalidation triggers (the dead `user-patched` reason is gone; identity-access labels are plain).
import { RESOURCE_ACL_REVALIDATION } from '@/modules/resource-catalog/composition/resourceAcl'
import { TASK_MEMBERS_REVALIDATION } from '@/modules/collaboration/composition'
import { testRealtimeTopics } from './helpers/realtimeTopics'
import { createAuthorityFence } from '@/modules/identity-access/application/authorityFence'
import { buildActor } from './helpers/auth/actor'
import {
  STUB_PRESENCE,
  stubIdentityAccessWs,
  TEST_DIRECT_AUTHORITY,
} from './helpers/identityAccessWs'
import {
  STUB_REALTIME_CHANNELS,
  STUB_REALTIME_RUNTIME,
  stubRealtimeCredential,
} from './helpers/realtimeRuntime'
import { holdsSockets } from './helpers/webSocketRevalidation'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'

describe('RFC-649 — 写点经注入拿端口', () => {
  test('中间一跳：资源目录模块把输入的 ACL 通知原样交给每个装配，任务成员操作收输入的端口', () => {
    const catalog = readFileSync(
      resolve(REPO, `${SRC}bootstrap/daemonModules/resourceCatalog.ts`),
      'utf8',
    )
    expect(aclNoticeHandOffs('resourceCatalog.ts', catalog)).toEqual({
      bound: 1,
      uses: expect.any(Number),
      foreign: [],
    })
    // Witness (measured, 9): the catalog compositions, the owned endpoints, the development-adapter ACL and the three
    // digital-employee ACLs all take it.
    expect(aclNoticeHandOffs('resourceCatalog.ts', catalog).uses).toBeGreaterThanOrEqual(9)
    const taskExecution = readFileSync(
      resolve(REPO, `${SRC}bootstrap/daemonModules/taskExecution.ts`),
      'utf8',
    )
    expect(
      callArgumentTexts('taskExecution.ts', taskExecution, 'composeTaskMembershipOperations'),
    ).toEqual([
      [
        'db',
        'closure.taskRolePolicy',
        'closure.taskExecutionParticipants',
        'input.taskMembershipRealtime',
        // RFC-674: identity-access's account reads on the root handle (the members panel and the active-user check).
        'core.accountReads(db)',
      ],
    ])
  })
})

/** How the daemon's resource catalog module hands the ACL notice on (one binding to the input, then only that). */
function aclNoticeHandOffs(
  path: string,
  text: string,
): { readonly bound: number; readonly uses: number; readonly foreign: readonly string[] } {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  let bound = 0
  let uses = 0
  const foreign: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'aclChangeNotice' &&
      node.initializer?.getText(source) === 'input.aclChangeNotice'
    )
      bound++
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'aclChangeNotice') uses++
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'aclChangeNotice') {
      if (node.initializer.getText(source) === 'aclChangeNotice') uses++
      else foreign.push(node.initializer.getText(source))
    }
    if (ts.isCallExpression(node))
      for (const argument of node.arguments)
        if (ts.isIdentifier(argument) && argument.text === 'aclChangeNotice') uses++
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { bound, uses, foreign }
}

/** The argument texts of every call to `callee` in a file. */
function callArgumentTexts(path: string, text: string, callee: string): string[][] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const calls: string[][] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === callee)
      calls.push(node.arguments.map((argument) => argument.getText(source).replace(/\s+/g, '')))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return calls
}

// ---------------------------------------------------------------------------
// 行为
// ---------------------------------------------------------------------------

interface Fake {
  readonly ws: ServerWebSocket<WsConnectionData>
  readonly closes: Array<{ code: number; reason: string }>
}

function fake(
  connections: WebSocketConnections,
  options: {
    readonly userId?: string
    readonly channel?: WsChannelParams
    readonly expiresAt?: number | null
    readonly reresolve?: () => Promise<unknown>
    /** The account's authority fence read on every outbound frame (default: active, revision 0). */
    readonly fence?: () => { readonly status: string; readonly accessRevision: number } | null
  } = {},
): Fake {
  const closes: Array<{ code: number; reason: string }> = []
  const actor = buildActor({
    user: {
      id: options.userId ?? 'u-649',
      username: options.userId ?? 'u-649',
      displayName: 'u',
      role: 'admin',
      status: 'active',
    },
    source: 'session',
  })
  const credentials = Object.freeze({
    ...STUB_REALTIME_RUNTIME.credentials,
    expiresAt: () => options.expiresAt ?? null,
    revalidationKey: () => `key:${options.userId ?? 'u-649'}`,
    reresolve: options.reresolve ?? (async () => ({ actor, authority: TEST_DIRECT_AUTHORITY })),
  })
  const channel = options.channel ?? { kind: 'tasks-list' }
  const data: WsConnectionData = {
    lifecycle: connections,
    channel,
    spec: testSpecOf(channel.kind as RealtimeChannelKind),
    actor,
    authority: TEST_DIRECT_AUTHORITY,
    accountFence:
      options.fence === undefined
        ? stubIdentityAccessWs(0).accountFence
        : createAuthorityFence({
            readAuthorityFence: options.fence as Parameters<
              typeof createAuthorityFence
            >[0]['readAuthorityFence'],
          }),
    credentials: credentials as WsConnectionData['credentials'],
    credential: stubRealtimeCredential({ kind: 'session', hash: 'h', expiresAt: null }),
    closing: false,
    revalidating: false,
    upgradeEpoch: connections.epoch(),
    unsubscribe: () => {},
    visibilityCache: new Map(),
  }
  const ws = {
    data,
    send: (payload: string) => payload.length,
    close: (code: number, reason: string) => closes.push({ code, reason }),
  } as unknown as ServerWebSocket<WsConnectionData>
  return { ws, closes }
}

describe('RFC-649 — 行为', () => {
  test('两个实例互不相扰：各自的连接集与代数', async () => {
    const a = createWebSocketConnections()
    const b = createWebSocketConnections()
    const onA = fake(a)
    a.track(onA.ws)
    b.revalidation.revoked({ reason: 'pat-revoked' })
    await b.revalidation.revokedAndWait(TASK_MEMBERS_REVALIDATION)
    expect([a.epoch(), b.epoch()]).toEqual([0, 2])
    expect(onA.ws.data.revalidating).toBe(false)
    expect(await holdsSockets(b, onA.ws)).toEqual([false])
    b.untrack(onA.ws)
    expect(await holdsSockets(a, onA.ws)).toEqual([true])
  })

  test('每次撤销代数加一，先于冻结与重扫；三个方法都算', async () => {
    const connections = createWebSocketConnections()
    const conn = fake(connections)
    connections.track(conn.ws)
    connections.revalidation.revoked({ reason: 'session-revoked' })
    // 同步：加代数并冻结，重扫尚未跑完。
    expect(connections.epoch()).toBe(1)
    expect(conn.ws.data.revalidating).toBe(true)
    await connections.revalidation.revokedAndWait(RESOURCE_ACL_REVALIDATION)
    expect(connections.epoch()).toBe(2)
    expect(conn.ws.data.revalidating).toBe(false)
    connections.revalidation.authorityChanged('u-649', 3)
    expect(connections.epoch()).toBe(3)
  })

  test('重扫失败：冻结的连接一律关闭；revoked 吞掉、revokedAndWait 抛给等待方、authorityChanged 交给 onFailure', async () => {
    const bad: WsChannelParams = { kind: 'invalid-test-channel' }
    const connections = createWebSocketConnections()
    const swallowed = fake(connections, { channel: bad })
    connections.track(swallowed.ws)
    connections.revalidation.revoked({ reason: 'pat-revoked' })
    await Bun.sleep(0)
    expect(swallowed.closes).toEqual([
      { code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revalidation-failed' },
    ])
    const awaited = fake(connections, { channel: bad })
    connections.track(awaited.ws)
    await expect(
      connections.revalidation.revokedAndWait(TASK_MEMBERS_REVALIDATION),
    ).rejects.toThrow()
    expect(awaited.closes).toEqual([
      { code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revalidation-failed' },
    ])
    const targeted = fake(connections, { channel: bad, userId: 'u-target' })
    const bystander = fake(connections, { userId: 'u-other' })
    connections.track(targeted.ws)
    connections.track(bystander.ws)
    const failure = await new Promise<unknown>((resolveFailure) =>
      connections.revalidation.authorityChanged('u-target', 1, resolveFailure),
    )
    expect(failure).toBeInstanceOf(Error)
    expect(targeted.closes).toEqual([
      { code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revalidation-failed' },
    ])
    expect(bystander.closes).toEqual([])
    expect(bystander.ws.data.revalidating).toBe(false)
  })

  test('帧路径过期经连接数据上的生命周期槽以 4401 auth-expired 关闭，只从所属实例撤出', async () => {
    const owner = createWebSocketConnections()
    const other = createWebSocketConnections()
    const conn = fake(owner, { expiresAt: Date.now() - 1 })
    owner.track(conn.ws)
    other.track(conn.ws)
    // RFC-671: the table subscribes on the topic set it is built over; the frame is published on that set.
    const topics = testRealtimeTopics()
    gatedSubscribe(
      conn.ws,
      testSpecOf('tasks-list', STUB_REALTIME_CHANNELS, STUB_PRESENCE, topics),
      { kind: 'tasks-list' },
    )
    topics.tasksList.publish({ type: 'task.members.changed', taskId: 't' })
    expect(conn.closes).toEqual([{ code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-expired' }])
    expect(conn.ws.data.closing).toBe(true)
    expect(await holdsSockets(owner, conn.ws)).toEqual([false])
    expect(await holdsSockets(other, conn.ws)).toEqual([true])
  })

  test('授权围栏读不到账户或账户不再有效：经生命周期槽以 4401 auth-expired 关闭，只从所属实例撤出', async () => {
    for (const fence of [() => null, () => ({ status: 'disabled', accessRevision: 0 })]) {
      const owner = createWebSocketConnections()
      const other = createWebSocketConnections()
      const conn = fake(owner, { fence })
      owner.track(conn.ws)
      other.track(conn.ws)
      const topics = testRealtimeTopics()
      gatedSubscribe(
        conn.ws,
        testSpecOf('tasks-list', STUB_REALTIME_CHANNELS, STUB_PRESENCE, topics),
        { kind: 'tasks-list' },
      )
      topics.tasksList.publish({ type: 'task.members.changed', taskId: 't' })
      // The tasks-list gate may decide asynchronously; the fence runs when the frame is sent.
      await Bun.sleep(5)
      expect(conn.closes).toEqual([{ code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-expired' }])
      expect(await holdsSockets(owner, conn.ws)).toEqual([false])
      expect(await holdsSockets(other, conn.ws)).toEqual([true])
    }
  })
})

describe('RFC-649 — 负对照：判据认得出伪造的违例', () => {
  test('中间一跳的判据认得出另造的通知与换掉的成员端口', () => {
    const fabricated = [
      'const aclChangeNotice = input.aclChangeNotice',
      'composeA({ aclChangeNotice })',
      'composeB({ aclChangeNotice: { aclChanged() {} } })',
      'composeC(resourceCatalog, aclChangeNotice)',
    ].join('\n')
    expect(aclNoticeHandOffs('probe.ts', fabricated)).toEqual({
      bound: 1,
      uses: 2,
      foreign: ['{ aclChanged() {} }'],
    })
    expect(
      callArgumentTexts(
        'probe.ts',
        'composeTaskMembershipOperations(db, closure.taskRolePolicy, closure.taskExecutionParticipants, { membersChanged: async () => {} })',
        'composeTaskMembershipOperations',
      ),
    ).toEqual([
      [
        'db',
        'closure.taskRolePolicy',
        'closure.taskExecutionParticipants',
        '{membersChanged:async()=>{}}',
      ],
    ])
  })
})
