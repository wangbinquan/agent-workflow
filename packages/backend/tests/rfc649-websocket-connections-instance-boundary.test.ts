// RFC-649 — WebSocket 连接登记与重新校验改为组合根实例（RFC-294 S14 第十二步）。
//
// 为什么存在：`ws/` 的 6 条待迁单例（撤销代数、用例重置、过期处理与 setter、登记的触发实现与登记函数）都在模块加载时设置、
// 整个进程共用；写点直接 import `ws/revalidationHook` 的三个自由触发函数。RFC-649 把它们收进 `createWebSocketConnections()`
// 的实例，写点经注入拿端口。锁四件事：
// ① `ws/` 在架构报告的单例判据下为空，账本没有 `ws/` 条目，撤除的名字在生产源码里不再出现（标识符，不扫注释）；
// ② `ws/` 以外的生产文件只以类型取 `ws/revalidationHook`；`ws/connections` 的值只由唯一组合根取 `createWebSocketConnections`，
//    且只构造一次；resource-catalog 与 collaboration 不取 `ws/revalidationHook` / `ws/connections`；
// ③ 行为：两个实例互不相扰；每次撤销代数加一；三个端口方法的错误出口；帧路径过期经生命周期槽以 4401 `auth-expired` 关闭；
//    重扫失败时冻结的连接一律关闭；
// ④ 负对照：① ② 的判据认得出伪造的违例。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import type { ServerWebSocket } from 'bun'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, importEdges, sourceUnit, type SourceUnit } from './architecture/census'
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
import { testSpecOf } from './helpers/realtimeWebSocketChannels'
// RFC-719: the owners' revalidation triggers (the dead `user-patched` reason is gone; identity-access labels are plain).
import { RESOURCE_ACL_REVALIDATION } from '@/modules/resource-catalog/composition/resourceAcl'
import { TASK_MEMBERS_REVALIDATION } from '@/modules/collaboration/composition'
import type { RealtimeChannelKind } from '@/modules/runtime-management/infrastructure/realtimeWebSocketChannels'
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

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
// RFC-650: the WebSocket transport moved from ws/ into platform/websocket/; the guard follows it.
const WS = `${SRC}platform/websocket/`
const HOOK = `${WS}revalidation`
const CONNECTIONS = `${WS}connections`
const ROOT = `${SRC}bootstrap/daemonApplication.ts`
const CORPUS_TIMEOUT = 60_000
const REMOVED = [
  'registerRevalidationTrigger',
  'triggerRevalidation',
  'triggerRevalidationAndWait',
  'triggerAuthorityRevalidation',
  'setExpiredCredentialHandler',
  'onExpiredCredential',
  'resetConnectionsForTest',
  'currentRevalidationEpoch',
  'trackConnection',
  'untrackConnection',
  'liveConnections',
  'liveConnectionCount',
  'closeConnection',
  'revalidateAllConnections',
  'revalidationEpoch',
]

function target(unit: SourceUnit, specifier: string): string | null {
  const bare = specifier.replace(/\.[cm]?[jt]sx?$/, '')
  if (bare.startsWith('@/')) return `${SRC}${bare.slice(2)}`
  if (bare.startsWith('.')) return posix.normalize(posix.join(posix.dirname(unit.path), bare))
  return null
}

/** Value-level names a unit imports from `ws/connections` / `ws/revalidationHook`; type-only edges are fine. */
function wsValueImports(unit: SourceUnit): string[] {
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const to = target(unit, node.moduleSpecifier.text)
      if (to === HOOK || to === CONNECTIONS) {
        const clause = node.importClause
        if (clause === undefined) out.push(`${to}:<side-effect>`)
        else if (!clause.isTypeOnly) {
          if (clause.name !== undefined) out.push(`${to}:default`)
          const bindings = clause.namedBindings
          if (bindings !== undefined && ts.isNamespaceImport(bindings)) out.push(`${to}:*`)
          else if (bindings !== undefined)
            for (const element of bindings.elements)
              if (!element.isTypeOnly) out.push(`${to}:${element.name.text}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(unit.source)
  for (const edge of importEdges(unit)) {
    const to = target(unit, edge.specifier)
    if (
      (to === HOOK || to === CONNECTIONS) &&
      edge.kind === 'value' &&
      edge.syntax !== 'static-import'
    )
      out.push(`${to}:<${edge.syntax}>`)
  }
  return out
}

/** ② over a corpus: every finding is `<file> -> <target>:<name>`. */
function boundaryViolations(units: readonly SourceUnit[]): string[] {
  const findings: string[] = []
  let constructions = 0
  for (const unit of units) {
    if (unit.path.startsWith(WS)) continue
    for (const imported of wsValueImports(unit)) {
      if (unit.path === ROOT && imported === `${CONNECTIONS}:createWebSocketConnections`) continue
      findings.push(`${unit.path} -> ${imported}`)
    }
    if (/\/modules\/(?:resource-catalog|collaboration)\//.test(unit.path))
      for (const edge of importEdges(unit)) {
        const to = target(unit, edge.specifier)
        if (to === HOOK || to === CONNECTIONS) findings.push(`${unit.path} -> ${to}:${edge.kind}`)
      }
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'createWebSocketConnections'
      ) {
        constructions += 1
        if (unit.path !== ROOT)
          findings.push(`${unit.path} -> constructs createWebSocketConnections`)
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  if (constructions !== 1) findings.push(`constructions:${constructions}`)
  return findings.sort()
}

/** ①：a removed name exported by a ws/ file, or imported from one anywhere (local names inside the factory are fine). */
function removedNames(units: readonly SourceUnit[]): string[] {
  const found = new Set<string>()
  for (const unit of units) {
    const visit = (node: ts.Node): void => {
      if (unit.path.startsWith(WS)) {
        const exported =
          (ts.isFunctionDeclaration(node) || ts.isVariableStatement(node)) &&
          node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true
        if (
          exported &&
          ts.isFunctionDeclaration(node) &&
          node.name !== undefined &&
          REMOVED.includes(node.name.text)
        )
          found.add(`${unit.path}:export ${node.name.text}`)
        if (exported && ts.isVariableStatement(node))
          for (const declaration of node.declarationList.declarations)
            if (ts.isIdentifier(declaration.name) && REMOVED.includes(declaration.name.text))
              found.add(`${unit.path}:export ${declaration.name.text}`)
        if (ts.isExportSpecifier(node) && REMOVED.includes(node.name.text))
          found.add(`${unit.path}:export ${node.name.text}`)
      }
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const to = target(unit, node.moduleSpecifier.text)
        const bindings = node.importClause?.namedBindings
        if (to?.startsWith(WS) && bindings !== undefined && ts.isNamedImports(bindings))
          for (const element of bindings.elements)
            if (REMOVED.includes((element.propertyName ?? element.name).text))
              found.add(`${unit.path}:import ${(element.propertyName ?? element.name).text}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return [...found].sort()
}

describe('RFC-649 ① ws/ 没有模块级可变单例', () => {
  test(
    '真实语料：判据下 ws/ 为空，账本 pending 没有 ws/ 条目，撤除的名字不再出现',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      // Witness: the ws/ files are in the corpus, so an empty census below is not an empty scan.
      expect(units.some((unit) => unit.path === `${WS}connections.ts`)).toBe(true)
      expect(mutableSingletons(units).filter((site) => site.file.startsWith(WS))).toEqual([])
      const ledger = JSON.parse(
        readFileSync(resolve(REPO, 'architecture/module-singleton-exceptions.json'), 'utf8'),
      ) as { readonly pending: readonly { readonly file: string; readonly family?: string }[] }
      expect(ledger.pending.filter((entry) => entry.file.startsWith(WS))).toEqual([])
      expect(ledger.pending.filter((entry) => entry.family === 'websocket-registry')).toEqual([])
      expect(removedNames(units)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

describe('RFC-649 ② 写点经注入拿端口', () => {
  test(
    '真实语料：ws/ 以外只取类型；连接实例只由组合根构造一次；两个模块不再为重新校验取 ws/',
    () => {
      expect(boundaryViolations(backendUnits(REPO))).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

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

/** ②: how the daemon's resource catalog module hands the ACL notice on (one binding to the input, then only that). */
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

/** ②: the argument texts of every call to `callee` in a file. */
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
// ③ 行为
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

describe('RFC-649 ③ 行为', () => {
  test('两个实例互不相扰：各自的连接集与代数', async () => {
    const a = createWebSocketConnections()
    const b = createWebSocketConnections()
    const onA = fake(a)
    a.track(onA.ws)
    expect([a.count(), b.count()]).toEqual([1, 0])
    b.revalidation.revoked({ reason: 'pat-revoked' })
    await b.revalidation.revokedAndWait(TASK_MEMBERS_REVALIDATION)
    expect([a.epoch(), b.epoch()]).toEqual([0, 2])
    expect(onA.ws.data.revalidating).toBe(false)
    b.untrack(onA.ws)
    expect(a.live()).toEqual([onA.ws])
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

  test('帧路径过期经连接数据上的生命周期槽以 4401 auth-expired 关闭，只从所属实例撤出', () => {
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
    expect(owner.count()).toBe(0)
    expect(other.count()).toBe(1)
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
      expect([owner.count(), other.count()]).toEqual([0, 1])
    }
  })
})

describe('RFC-649 ④ 负对照：判据认得出伪造的违例', () => {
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

  const unit = (path: string, text: string) => sourceUnit(`${SRC}${path}`, text)
  const root = unit(
    'bootstrap/daemonApplication.ts',
    "import { createWebSocketConnections } from '@/platform/websocket/connections'\nconst c = createWebSocketConnections()\n",
  )

  test('干净语料：类型导入与唯一组合根构造不算', () => {
    expect(
      boundaryViolations([
        root,
        unit(
          'bootstrap/daemonModules/x.ts',
          "import type { WebSocketRevalidation } from '@/platform/websocket/revalidation'\n",
        ),
        unit(
          'modules/integration/application/y.ts',
          "import { type WebSocketConnections } from '../../../platform/websocket/connections'\n",
        ),
      ]),
    ).toEqual([])
  })

  test('值导入、副作用导入、动态导入、再导出、两个模块的类型导入与第二处构造都认得出', () => {
    expect(
      boundaryViolations([
        root,
        unit(
          'bootstrap/a.ts',
          "import { createWebSocketConnections } from '@/platform/websocket/connections'\ncreateWebSocketConnections()\n",
        ),
        unit('modules/integration/b.ts', "import '@/platform/websocket/revalidation'\n"),
        unit(
          'modules/integration/c.ts',
          "const m = await import('../../platform/websocket/connections')\n",
        ),
        unit(
          'modules/integration/d.ts',
          "export { WS_CLOSE_AUTH_REVOKED } from '@/platform/websocket/connections'\n",
        ),
        unit(
          'modules/collaboration/e.ts',
          "import type { WebSocketRevalidation } from '@/platform/websocket/revalidation'\n",
        ),
        unit(
          'modules/resource-catalog/f.ts',
          "import * as hook from '@/platform/websocket/revalidation'\n",
        ),
      ]),
    ).toEqual([
      'constructions:2',
      `${SRC}bootstrap/a.ts -> constructs createWebSocketConnections`,
      `${SRC}bootstrap/a.ts -> ${CONNECTIONS}:createWebSocketConnections`,
      `${SRC}modules/collaboration/e.ts -> ${HOOK}:type`,
      `${SRC}modules/integration/b.ts -> ${HOOK}:<side-effect>`,
      `${SRC}modules/integration/c.ts -> ${CONNECTIONS}:<dynamic-import>`,
      `${SRC}modules/integration/d.ts -> ${CONNECTIONS}:<export>`,
      `${SRC}modules/resource-catalog/f.ts -> ${HOOK}:*`,
      `${SRC}modules/resource-catalog/f.ts -> ${HOOK}:value`,
    ])
    expect(boundaryViolations([])).toEqual(['constructions:0'])
  })

  test('撤除的名字：ws/ 的导出与任何文件对 ws/ 的导入认得出，工厂内的局部名、注释、字符串与别处同名不算', () => {
    expect(
      removedNames([
        unit(
          'platform/websocket/connections.ts',
          'export let revalidationEpoch = 0\nexport function trackConnection() {}\nfunction factory() { const closeConnection = 1 }\n',
        ),
        unit(
          'platform/websocket/revalidation.ts',
          'function impl() {}\nexport { impl as triggerRevalidation }\n',
        ),
        unit(
          'modules/x.ts',
          "import { liveConnections } from '@/platform/websocket/connections'\n// triggerRevalidation('x')\nconst note = 'closeConnection'\n",
        ),
        unit('platform/y.ts', 'export function closeConnection() {}\n'),
      ]),
    ).toEqual([
      `${SRC}modules/x.ts:import liveConnections`,
      `${WS}connections.ts:export revalidationEpoch`,
      `${WS}connections.ts:export trackConnection`,
      `${WS}revalidation.ts:export triggerRevalidation`,
    ])
    expect(
      mutableSingletons([
        unit(
          'platform/websocket/registry.ts',
          'let handler\nexport function setHandler(fn) { handler = fn }\n',
        ),
      ]).map((site) => `${site.symbol}:${site.kind}`),
    ).toEqual(['handler:top-level-let', 'setHandler:exported-state-mutator'])
  })
})
