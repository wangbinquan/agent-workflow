// RFC-152 — WS channel registry exhaustion lock + gatedSubscribe pipeline.
//
// Why this file exists: server.ts used to hand-copy six channel branches
// (path regex, hello frame, broadcaster key, and three different auth
// forms). RFC-152 moves them into ws/registry.ts as data. This suite locks:
//   1. the key set is exhaustive (adding/removing a channel must touch it),
//   2. helloName/channelKey pairs are byte-identical to the pre-registry
//      strings (the frame-level suites — ws.test.ts / rfc099-ws-acl-filter /
//      ws-repo-imports / ws-auth-multi-token — depend on them),
//   3. the three auth forms are NOT flattened (D1): upgradeGate exactly on
//      task + memory-distill-jobs, frameGate exactly on tasks-list +
//      workflows + memories, aclBypassShortCircuit exactly on workflows +
//      memories, repo-import bare (token-only),
//   4. pathRe/parse round-trips (incl. task `?since` and %-decoding),
//   5. the gatedSubscribe pipeline: hello first, ACL-bypass short-circuit is
//      synchronous, gate=false / gate-throw ⇒ frame dropped,
//   6. RFC-740 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes): the
//      five gates that branch on the frame type check it exhaustively, and a
//      frame from outside the union is decided as it was before that check.

import { describe, expect, test } from 'bun:test'

import type { ServerWebSocket } from 'bun'
import type {
  MemoryWsMessage,
  ObservationWsMessage,
  TasksListWsMessage,
  WorkflowsWsMessage,
  WorkgroupsWsMessage,
} from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { testRealtimeTopics } from './helpers/realtimeTopics'
import {
  checkUpgradeGate,
  erasedSpecOf,
  gatedSubscribe,
  parseWsChannel as parseWsChannelOf,
  type ErasedChannelSpec,
  type WsConnectionData,
} from '../src/platform/websocket/registry'
import { observationFrameVisible } from '../src/modules/runtime-management/infrastructure/realtimeWebSocketChannels'
import { createAuthorityFence } from '../src/modules/identity-access/application/authorityFence'
import type { DirectRequestAuthority } from '../src/modules/identity-access/public/participants'
import {
  stubIdentityAccessWs,
  TEST_DIRECT_AUTHORITY,
  type IdentityAccessWsFixture,
} from './helpers/identityAccessWs'
import {
  testChannelTable,
  testSpecOf,
  WS_CHANNELS,
  WS_CHANNEL_KINDS,
  type RealtimeChannelKind,
  type RealtimeChannelParams,
} from './helpers/realtimeWebSocketChannels'
import type { RealtimeChannelAccess } from '../src/modules/runtime-management/public/participants'
import {
  composeTestSqliteRealtimeRuntime,
  STUB_REALTIME_CHANNELS,
  STUB_REALTIME_RUNTIME,
  stubRealtimeCredential,
} from './helpers/realtimeRuntime'
import { createWebSocketConnections } from '@/platform/websocket/connections'
import { composeTestIdentityAccess } from './helpers/identityAccessRuntime'

// RFC-222: build a REALISTIC actor (permissions resolved from the role
// baseline) — the memory-distill-jobs gate is now a double-check (identity AND
// memory:approve), so an empty permission set no longer reflects a real admin.
function makeActor(role: 'admin' | 'user' | 'manager', id = 'u-test'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

/** Minimal ServerWebSocket stand-in — gatedSubscribe only touches data+send. */
function makeFakeWs(
  actor: Actor,
  identityAccess: IdentityAccessWsFixture = stubIdentityAccessWs(actor.authorityRevision ?? 0),
): {
  ws: ServerWebSocket<WsConnectionData<Actor, DirectRequestAuthority>>
  sent: unknown[]
} {
  const sent: unknown[] = []
  const data: WsConnectionData<Actor, DirectRequestAuthority> = {
    lifecycle: createWebSocketConnections(),
    channel: { kind: 'tasks-list' },
    spec: testSpecOf('tasks-list'),
    actor,
    authority: TEST_DIRECT_AUTHORITY,
    accountFence: identityAccess.accountFence,
    credentials: STUB_REALTIME_RUNTIME.credentials,
    // RFC-212 / RFC-647 — a stub-issued handle: the frame path hands it back to the stub's `expiresAt`, which throws on a
    // handle it did not issue, so the fixture carries one the stub minted.
    credential: stubRealtimeCredential({ kind: 'daemon' }),
    closing: false,
    revalidating: false,
    upgradeEpoch: 0,
    unsubscribe: () => {},
    visibilityCache: new Map(),
  }
  const ws = {
    data,
    send(payload: string) {
      sent.push(JSON.parse(payload))
      return payload.length
    },
  } as unknown as ServerWebSocket<WsConnectionData<Actor, DirectRequestAuthority>>
  return { ws, sent }
}

/** RFC-650: the platform parser walks the table it is handed (RFC-671: the table's catalog types what it parses). */
function parseWsChannel(url: URL): RealtimeChannelParams | null {
  return parseWsChannelOf(WS_CHANNELS, url) as RealtimeChannelParams | null
}

const ALL_KINDS: RealtimeChannelKind[] = [
  'authority',
  'task',
  'tasks-list',
  'workflows',
  'workgroups',
  'repo-import',
  'memories',
  'memory-distill-jobs',
  'scheduled-tasks', // RFC-159
  'intent-sessions', // RFC-234
  'mcp-runtime-tests', // RFC-238
  'presence', // RFC-312
  // RFC-633: `/ws/observation` — takes the place of the observation stream RFC-371 v2 retired on
  // 2026-10-14 (`rfc152-ws-paths-interlock`), at a different path.
  'observation',
]

describe('RFC-152 — WS_CHANNELS exhaustion lock', () => {
  test('registry keys are exactly the thirteen channels (and WS_CHANNEL_KINDS mirrors them)', () => {
    expect(Object.keys(WS_CHANNELS).sort()).toEqual([...ALL_KINDS].sort())
    expect([...WS_CHANNEL_KINDS].sort()).toEqual([...ALL_KINDS].sort())
    for (const kind of ALL_KINDS) {
      expect(WS_CHANNELS[kind].kind).toBe(kind)
    }
  })

  test('helloName/channelKey pairs match the pre-registry strings exactly', () => {
    expect(WS_CHANNELS.authority.helloName({ kind: 'authority' })).toBe('authority')
    // RFC-668: every key is the topic's own (owner-declared), still the pre-registry string.
    expect(WS_CHANNELS.authority.channelKeyOf({ kind: 'authority' })).toBe('authority')
    // task
    expect(WS_CHANNELS.task.helloName({ kind: 'task', taskId: 'T1' })).toBe('tasks/T1')
    expect(WS_CHANNELS.task.channelKeyOf({ kind: 'task', taskId: 'T1' })).toBe('task:T1')
    // RFC-669: the key is the task topic's own (Task Execution's factory), still the pre-registry string.
    expect(WS_CHANNELS.task.channelKeyOf({ kind: 'task', taskId: 'T1' })).toBe(
      testRealtimeTopics().task.keyOf('T1'),
    )
    // tasks-list
    expect(WS_CHANNELS['tasks-list'].helloName({ kind: 'tasks-list' })).toBe('tasks')
    // RFC-671: the key is the tasks-list topic's own (Task Execution's factory), still the pre-registry string.
    expect(WS_CHANNELS['tasks-list'].channelKeyOf({ kind: 'tasks-list' })).toBe('tasks-list')
    expect(WS_CHANNELS['tasks-list'].channelKeyOf({ kind: 'tasks-list' })).toBe(
      testRealtimeTopics().tasksList.key,
    )
    // workflows
    expect(WS_CHANNELS.workflows.helloName({ kind: 'workflows' })).toBe('workflows')
    expect(WS_CHANNELS.workflows.channelKeyOf({ kind: 'workflows' })).toBe('workflows')
    // workgroups
    expect(WS_CHANNELS.workgroups.helloName({ kind: 'workgroups' })).toBe('workgroups')
    expect(WS_CHANNELS.workgroups.channelKeyOf({ kind: 'workgroups' })).toBe('workgroups')
    // repo-import
    expect(WS_CHANNELS['repo-import'].helloName({ kind: 'repo-import', batchId: 'B1' })).toBe(
      'repo-imports/B1',
    )
    expect(WS_CHANNELS['repo-import'].channelKeyOf({ kind: 'repo-import', batchId: 'B1' })).toBe(
      'repo-import:B1',
    )
    // memories
    expect(WS_CHANNELS.memories.helloName({ kind: 'memories' })).toBe('memories')
    expect(WS_CHANNELS.memories.channelKeyOf({ kind: 'memories' })).toBe('memories')
    // memory-distill-jobs
    expect(WS_CHANNELS['memory-distill-jobs'].helloName({ kind: 'memory-distill-jobs' })).toBe(
      'memory-distill-jobs',
    )
    expect(WS_CHANNELS['memory-distill-jobs'].channelKeyOf({ kind: 'memory-distill-jobs' })).toBe(
      'memory-distill-jobs',
    )
    // scheduled-tasks
    expect(WS_CHANNELS['scheduled-tasks'].helloName({ kind: 'scheduled-tasks' })).toBe(
      'scheduled-tasks',
    )
    expect(WS_CHANNELS['scheduled-tasks'].channelKeyOf({ kind: 'scheduled-tasks' })).toBe(
      'scheduled-tasks',
    )
    // MCP runtime tests
    expect(WS_CHANNELS['mcp-runtime-tests'].helloName({ kind: 'mcp-runtime-tests' })).toBe(
      'mcp-runtime-tests',
    )
    expect(WS_CHANNELS['mcp-runtime-tests'].channelKeyOf({ kind: 'mcp-runtime-tests' })).toBe(
      'mcp-runtime-tests',
    )
    // RFC-633.
    expect(WS_CHANNELS.observation.helloName({ kind: 'observation' })).toBe('observation')
    expect(WS_CHANNELS.observation.channelKeyOf({ kind: 'observation' })).toBe('observation')
  })

  test('the three auth forms are NOT flattened (D1): gates sit exactly where they did', () => {
    // (a) upgrade-time whole-connection gates.
    expect(WS_CHANNELS.task.upgradeGate).toBeDefined()
    expect(WS_CHANNELS['memory-distill-jobs'].upgradeGate).toBeDefined()
    // (b) per-frame gates.
    expect(WS_CHANNELS['tasks-list'].frameGate).toBeDefined()
    expect(WS_CHANNELS.workflows.frameGate).toBeDefined()
    expect(WS_CHANNELS.workgroups.frameGate).toBeDefined()
    expect(WS_CHANNELS.memories.frameGate).toBeDefined()
    expect(WS_CHANNELS['scheduled-tasks'].frameGate).toBeDefined()
    expect(WS_CHANNELS['intent-sessions'].frameGate).toBeDefined()
    expect(WS_CHANNELS['mcp-runtime-tests'].frameGate).toBeDefined()
    // (c) repo-import：RFC-285 B6② 关闭 RFC-152 D4 缺口——升级门（发起者 ∨
    // 资源管理员）就位，仍无 frameGate（帧面全通，门在升级时一次判定）。
    expect(WS_CHANNELS['repo-import'].upgradeGate).toBeDefined()
    expect(WS_CHANNELS['repo-import'].frameGate).toBeUndefined()
    // RFC-633: observation has both — `tasks:read` at upgrade, and a frame gate that keeps a
    // statistic job's progress to the accounts watching that job.
    expect(WS_CHANNELS.observation.upgradeGate).toBeDefined()
    expect(WS_CHANNELS.observation.frameGate).toBeDefined()
    expect(WS_CHANNELS.observation.shortCircuitPermission).toBeUndefined()
    // No cross-contamination.
    expect(WS_CHANNELS.task.frameGate).toBeUndefined()
    expect(WS_CHANNELS['memory-distill-jobs'].frameGate).toBeUndefined()
    expect(WS_CHANNELS['tasks-list'].upgradeGate).toBeUndefined()
    expect(WS_CHANNELS.workflows.upgradeGate).toBeUndefined()
    expect(WS_CHANNELS.workgroups.upgradeGate).toBeUndefined()
    expect(WS_CHANNELS.memories.upgradeGate).toBeUndefined()
    expect(WS_CHANNELS.authority.upgradeGate).toBeUndefined()
    // ACL-bypass short-circuit exactly on workflows + workgroups + memories. tasks-list stays on
    // the async path (canViewTask short-circuits internally).
    expect(WS_CHANNELS.workflows.shortCircuitPermission).toBe('resource-acl:bypass')
    expect(WS_CHANNELS.workgroups.shortCircuitPermission).toBe('resource-acl:bypass')
    expect(WS_CHANNELS.memories.shortCircuitPermission).toBe('resource-acl:bypass')
    expect(WS_CHANNELS['tasks-list'].shortCircuitPermission).toBeUndefined()
    expect(WS_CHANNELS.task.shortCircuitPermission).toBeUndefined()
    expect(WS_CHANNELS['repo-import'].shortCircuitPermission).toBeUndefined()
    expect(WS_CHANNELS['memory-distill-jobs'].shortCircuitPermission).toBeUndefined()
    expect(WS_CHANNELS['scheduled-tasks'].shortCircuitPermission).toBeUndefined()
    expect(WS_CHANNELS['intent-sessions'].shortCircuitPermission).toBeUndefined()
    expect(WS_CHANNELS['mcp-runtime-tests'].shortCircuitPermission).toBeUndefined()
    expect(WS_CHANNELS.authority.shortCircuitPermission).toBeUndefined()
    // onOpenExtra: task 的 `?since` 重放；RFC-312 起 presence 也有一个——
    // 连接建立即点对点发一次全量在线快照（不是重放，但同属"open 时的额外一步"）。
    // 这条锁的意义是"谁有 open 钩子"必须显式登记，新增通道不得默默带上一个。
    expect(WS_CHANNELS.task.onOpenExtra).toBeDefined()
    expect(WS_CHANNELS.presence.onOpenExtra).toBeDefined()
    for (const kind of ALL_KINDS.filter((k) => k !== 'task' && k !== 'presence')) {
      expect(WS_CHANNELS[kind].onOpenExtra).toBeUndefined()
    }
  })

  test('parseWsChannel round-trips every channel path (incl. %-decoding and ?since)', () => {
    const parse = (path: string) => parseWsChannel(new URL(path, 'http://x'))
    expect(parse('/ws/authority')).toEqual({ kind: 'authority' })
    expect(parse('/ws/tasks/T1')).toEqual({ kind: 'task', taskId: 'T1' })
    expect(parse('/ws/tasks/T%2F1')).toEqual({ kind: 'task', taskId: 'T/1' })
    expect(parse('/ws/tasks/T1?since=5&token=t')).toEqual({ kind: 'task', taskId: 'T1', since: 5 })
    // non-integer / empty since is ignored (matches the old parseChannel).
    expect(parse('/ws/tasks/T1?since=abc')).toEqual({ kind: 'task', taskId: 'T1' })
    expect(parse('/ws/tasks/T1?since=')).toEqual({ kind: 'task', taskId: 'T1' })
    expect(parse('/ws/tasks')).toEqual({ kind: 'tasks-list' })
    expect(parse('/ws/workflows')).toEqual({ kind: 'workflows' })
    expect(parse('/ws/workgroups')).toEqual({ kind: 'workgroups' })
    expect(parse('/ws/repo-imports/B%2F1')).toEqual({ kind: 'repo-import', batchId: 'B/1' })
    expect(parse('/ws/memories')).toEqual({ kind: 'memories' })
    expect(parse('/ws/memory-distill-jobs')).toEqual({ kind: 'memory-distill-jobs' })
    expect(parse('/ws/scheduled-tasks')).toEqual({ kind: 'scheduled-tasks' })
    expect(parse('/ws/intent-sessions')).toEqual({ kind: 'intent-sessions' })
    expect(parse('/ws/mcp-runtime-tests')).toEqual({ kind: 'mcp-runtime-tests' })
    // RFC-317 T56 —— presence 此前漏在这里（RFC-312 加通道时没跟上）。
    // 逐条列举保留（它是**意图确认**：每条路径解析成什么由人过一遍），
    // 覆盖面则由上面那条「遍历 ALL_KINDS」的守卫兜住。
    expect(parse('/ws/presence')).toEqual({ kind: 'presence' })
    expect(parse('/ws/observation')).toEqual({ kind: 'observation' })
    // Unknown channels stay null (server maps to 404 ws-unknown-channel).
    expect(parse('/ws/bogus')).toBeNull()
    expect(parse('/ws/tasks/')).toBeNull()
    expect(parse('/ws/repo-imports/a/b')).toBeNull()
  })

  // RFC-317 T56（findings TP-06）—— 样本改为**从注册表派生**。
  //
  // 这里原本是一份手写的 `samples` 数组，而新增通道**不需要**出现在里面。
  // 实测：RFC-312 的 presence 通道同时逃过了三处这样的样本数组，
  // 而同一次改动里 paths-interlock 的双射断言是被更新了的——作者确实动过那些文件，
  // 样本数组仍然没跟上。这条守卫要防的恰恰是「新通道的 pathRe 意外遮蔽了既有通道」，
  // 而那种通道最不可能被人想起来加进样本里。
  //
  // 现在遍历 `ALL_KINDS`，样本取自各自 spec 的 `samplePath`（必填字段，漏填是编译错误）。
  test('every pathRe matches exactly one channel（样本遍历全部 kind，漏一个即红）', () => {
    for (const kind of ALL_KINDS) {
      const path = WS_CHANNELS[kind].samplePath
      const matching = ALL_KINDS.filter((k) => WS_CHANNELS[k].pathRe.test(path))
      expect(matching, `${kind} 的样例路径 ${path} 匹中了多个通道（或一个都没匹中）`).toEqual([
        kind,
      ])
    }
  })

  test('每条样例路径都 parse 得出它自己的 kind（样本与解析器不得脱节）', () => {
    // 上一条只证明「pathRe 不重叠」；这条证明「样本确实是那条通道的合法路径」——
    // 一个写错的 samplePath（比如少了参数段）会让上一条恒真而这条变红。
    for (const kind of ALL_KINDS) {
      const parsed = parseWsChannel(new URL(WS_CHANNELS[kind].samplePath, 'http://x'))
      expect(parsed?.kind, `${kind} 的样例路径 parse 不出自己`).toBe(kind)
    }
  })
})

describe('RFC-152 — upgrade gates', () => {
  const db = createInMemoryDb()
  const identityAccess = composeTestIdentityAccess(db)
  const table = testChannelTable(composeTestSqliteRealtimeRuntime({ db, identityAccess }).channels)
  // RFC-650: the gate closes over the table's channel access; the platform runs the connection's declaration.
  const gateOf = (
    actor: Actor,
    params: RealtimeChannelParams,
  ): ReturnType<typeof checkUpgradeGate<Actor, DirectRequestAuthority>> =>
    checkUpgradeGate(erasedSpecOf(table, params.kind), actor, params)

  test('memory-distill-jobs checks effective capabilities, not the account role', async () => {
    const params: RealtimeChannelParams = { kind: 'memory-distill-jobs' }
    const refusal = await gateOf(makeActor('user'), params)
    expect(refusal).toEqual({
      code: 'permission-required',
      message: 'memory-distill-jobs channel requires memory-distill-jobs:manage',
    })
    expect(await gateOf(makeActor('admin'), params)).toBe(true)
    // The manager preset currently includes both required points.
    expect(await gateOf(makeActor('manager'), params)).toBe(true)
  })

  test('task: missing task row refused with task-not-visible (fail closed)', async () => {
    const refusal = await gateOf(makeActor('user'), {
      kind: 'task',
      taskId: 'no-such-task',
    })
    expect(refusal).toEqual({
      code: 'task-not-visible',
      message: 'task not visible to current actor',
    })
  })

  test('channels without upgrade gates pass through upgrade checks', async () => {
    const actor = makeActor('user')
    // RFC-285 B6②：repo-import 不再免门——缺行/非发起者同形拒绝（batch-not-found）。
    expect(await gateOf(actor, { kind: 'repo-import', batchId: 'b' })).toMatchObject({
      code: 'batch-not-found',
    })
    expect(await gateOf(actor, { kind: 'tasks-list' })).toBe(true)
    expect(await gateOf(actor, { kind: 'workflows' })).toBe(true)
    expect(await gateOf(actor, { kind: 'workgroups' })).toBe(true)
    expect(await gateOf(actor, { kind: 'memories' })).toBe(true)
    expect(await gateOf(actor, { kind: 'scheduled-tasks' })).toBe(true)
    expect(await gateOf(actor, { kind: 'intent-sessions' })).toBe(true)
    expect(await gateOf(actor, { kind: 'mcp-runtime-tests' })).toBe(true)
    expect(await gateOf(actor, { kind: 'authority' })).toBe(true)
  })

  test('RFC-633: observation admits an account that may read tasks, and only one', async () => {
    const params: RealtimeChannelParams = { kind: 'observation' }
    const reader = makeActor('user')
    expect(reader.permissions.has('tasks:read')).toBe(true)
    expect(await gateOf(reader, params)).toBe(true)
    const withoutTasksRead: Actor = {
      ...reader,
      permissions: new Set([...reader.permissions].filter((point) => point !== 'tasks:read')),
    }
    expect(await gateOf(withoutTasksRead, params)).toEqual({
      code: 'permission-required',
      message: 'observation channel requires tasks:read',
    })
  })
})

describe('RFC-152 — gatedSubscribe pipeline (ACL-bypass shortcut → frameGate → error ⇒ drop)', () => {
  type ProbeMsg = { type: string; n: number }

  /** Build a scratch spec around a hand-rolled broadcaster so the pipeline
   *  can be driven without a real server. */
  function makeProbeSpec(opts: {
    shortCircuitPermission?: 'resource-acl:bypass'
    frameGate?: (ctx: unknown, msg: ProbeMsg) => Promise<boolean>
  }) {
    let listener: ((msg: ProbeMsg) => void) | null = null
    let unsubscribed = false
    const spec = {
      kind: 'tasks-list',
      helloName: () => 'probe',
      pathRe: /^never$/,
      parse: () => null,
      broadcaster: {
        subscribe: (_ch: string, l: (msg: ProbeMsg) => void) => {
          listener = l
          return () => {
            unsubscribed = true
          }
        },
      },
      channelKeyOf: () => 'probe-key',
      shortCircuitPermission: opts.shortCircuitPermission,
      frameGate: opts.frameGate,
    }
    return {
      spec: spec as unknown as ErasedChannelSpec<Actor, DirectRequestAuthority>,
      fire: (msg: ProbeMsg) => listener?.(msg),
      wasUnsubscribed: () => unsubscribed,
    }
  }

  const db = createInMemoryDb()
  const identityAccess = composeTestIdentityAccess(db)
  // RFC-668: the table subscribes on these topics; the cases below publish on the same ones.
  const topics = testRealtimeTopics()
  const table = testChannelTable(
    composeTestSqliteRealtimeRuntime({ db, identityAccess }).channels,
    undefined,
    topics,
  )
  db.$client.exec(`
    INSERT INTO users (
      id, username, email, display_name, password_hash, role, status,
      force_password_change, created_by, created_at, updated_at,
      last_login_at, schema_version, access_revision
    ) VALUES
      ('u-test', 'u-test', NULL, 'u-test', NULL, 'user', 'active', 0, NULL, 0, 0, NULL, 1, 0),
      ('owner-1', 'owner-1', NULL, 'owner-1', NULL, 'user', 'active', 0, NULL, 0, 0, NULL, 1, 0),
      ('stranger-1', 'stranger-1', NULL, 'stranger-1', NULL, 'user', 'active', 0, NULL, 0, 0, NULL, 1, 0),
      ('admin-1', 'admin-1', NULL, 'admin-1', NULL, 'admin', 'active', 0, NULL, 0, 0, NULL, 1, 0);
  `)
  const flush = () => new Promise((r) => setTimeout(r, 10))

  test('hello frame is sent first; since is echoed when params carry one', () => {
    const { ws, sent } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws, erasedSpecOf(table, 'task'), { kind: 'task', taskId: 'T9', since: 42 })
    expect(sent[0]).toEqual({ type: 'hello', channel: 'tasks/T9', since: 42 })
    const { ws: ws2, sent: sent2 } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws2, erasedSpecOf(table, 'task'), { kind: 'task', taskId: 'T9' })
    expect(sent2[0]).toEqual({ type: 'hello', channel: 'tasks/T9' })
  })

  test('no frameGate ⇒ every frame forwards; unsubscribe is wired onto ws.data', () => {
    const probe = makeProbeSpec({})
    const { ws, sent } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws, probe.spec, { kind: 'tasks-list' })
    probe.fire({ type: 'x', n: 1 })
    expect(sent).toEqual([
      { type: 'hello', channel: 'probe' },
      { type: 'x', n: 1 },
    ])
    ws.data.unsubscribe()
    expect(probe.wasUnsubscribed()).toBe(true)
  })

  // RFC-212 impl-gate (Codex 2026-07-22): `revalidating` is a synchronous frame
  // short-circuit set for the DURATION of an in-flight revocation rescan, so no
  // frame is delivered under a stale actor while the async pass re-resolves it.
  test('revalidating=true synchronously drops frames; clearing it resumes delivery', () => {
    const probe = makeProbeSpec({})
    const { ws, sent } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws, probe.spec, { kind: 'tasks-list' })
    expect(sent).toEqual([{ type: 'hello', channel: 'probe' }])
    // Freeze for an in-flight rescan → the frame is dropped (not queued).
    ws.data.revalidating = true
    probe.fire({ type: 'x', n: 1 })
    expect(sent).toEqual([{ type: 'hello', channel: 'probe' }])
    // The pass refreshed the actor and unfroze → delivery resumes.
    ws.data.revalidating = false
    probe.fire({ type: 'x', n: 2 })
    expect(sent).toEqual([
      { type: 'hello', channel: 'probe' },
      { type: 'x', n: 2 },
    ])
  })

  test('RFC-305 DB revision fence drops a frame even when the change notification was lost', () => {
    const probe = makeProbeSpec({})
    const dbBackedIdentityAccess: IdentityAccessWsFixture = {
      ...stubIdentityAccessWs(),
      accountFence: createAuthorityFence({
        readAuthorityFence(userId) {
          const row = db.$client
            .query('SELECT status, access_revision FROM users WHERE id = ? LIMIT 1')
            .get(userId) as
            | { status: 'active' | 'disabled' | 'invited'; access_revision: number }
            | null
            | undefined
          return row == null ? null : { status: row.status, accessRevision: row.access_revision }
        },
      }),
    }
    const { ws, sent } = makeFakeWs(makeActor('user'), dbBackedIdentityAccess)
    gatedSubscribe(ws, probe.spec, { kind: 'tasks-list' })
    db.$client.query("UPDATE users SET access_revision = 1 WHERE id = 'u-test'").run()
    probe.fire({ type: 'x', n: 1 })
    expect(sent).toEqual([{ type: 'hello', channel: 'probe' }])
    expect(ws.data.revalidating).toBe(true)
    db.$client.query("UPDATE users SET access_revision = 0 WHERE id = 'u-test'").run()
  })

  test('RFC-305 async gate verdict cannot send after the actor was replaced', async () => {
    let finish: ((visible: boolean) => void) | undefined
    const probe = makeProbeSpec({
      frameGate: () =>
        new Promise<boolean>((resolveVisible) => {
          finish = resolveVisible
        }),
    })
    const { ws, sent } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws, probe.spec, { kind: 'tasks-list' })
    probe.fire({ type: 'x', n: 1 })
    db.$client.query("UPDATE users SET access_revision = 1 WHERE id = 'u-test'").run()
    ws.data.actor = buildActor({
      user: {
        id: 'u-test',
        username: 'u-test',
        displayName: 'u-test',
        role: 'user',
        status: 'active',
      },
      source: 'session',
      authorityRevision: 1,
    })
    finish?.(true)
    await flush()
    expect(sent).toEqual([{ type: 'hello', channel: 'probe' }])
    db.$client.query("UPDATE users SET access_revision = 0 WHERE id = 'u-test'").run()
  })

  test('aclBypassShortCircuit sends synchronously for actors with ACL bypass', () => {
    let gateCalls = 0
    const probe = makeProbeSpec({
      shortCircuitPermission: 'resource-acl:bypass',
      frameGate: async () => {
        gateCalls += 1
        return false
      },
    })
    const { ws, sent } = makeFakeWs(makeActor('admin'))
    gatedSubscribe(ws, probe.spec, { kind: 'tasks-list' })
    probe.fire({ type: 'x', n: 1 })
    // Synchronous — visible before any await.
    expect(sent).toEqual([
      { type: 'hello', channel: 'probe' },
      { type: 'x', n: 1 },
    ])
    expect(gateCalls).toBe(0)
  })

  test('frameGate=false drops; frameGate=true sends (non-admin path)', async () => {
    const probe = makeProbeSpec({
      frameGate: async (_ctx, msg) => msg.n % 2 === 0,
    })
    const { ws, sent } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws, probe.spec, { kind: 'tasks-list' })
    probe.fire({ type: 'x', n: 1 })
    probe.fire({ type: 'x', n: 2 })
    await flush()
    expect(sent).toEqual([
      { type: 'hello', channel: 'probe' },
      { type: 'x', n: 2 },
    ])
  })

  test('throwing frameGate drops the frame without crashing the connection', async () => {
    const probe = makeProbeSpec({
      frameGate: async () => {
        throw new Error('db blip')
      },
    })
    const { ws, sent } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws, probe.spec, { kind: 'tasks-list' })
    probe.fire({ type: 'x', n: 1 })
    await flush()
    expect(sent).toEqual([{ type: 'hello', channel: 'probe' }])
    // The subscription survives — the next passing frame still arrives.
    const probe2 = makeProbeSpec({ frameGate: async () => true })
    const { ws: ws2, sent: sent2 } = makeFakeWs(makeActor('user'))
    gatedSubscribe(ws2, probe2.spec, { kind: 'tasks-list' })
    probe2.fire({ type: 'ok', n: 3 })
    await flush()
    expect(sent2).toEqual([
      { type: 'hello', channel: 'probe' },
      { type: 'ok', n: 3 },
    ])
  })

  test('task audience snapshots reach before/after members, reject outsiders, and bust stale cache', async () => {
    const gate = WS_CHANNELS['tasks-list'].frameGate!
    const taskId = 'task-audience-transition'
    const visibleUserIds = new Set([
      'before-owner',
      'removed-member',
      'after-owner',
      'added-member',
    ])
    const deliveryContext = {
      kind: 'task.members-changed-audience' as const,
      taskId,
      visibleUserIds,
    }
    const message = { type: 'task.members.changed' as const, taskId }

    for (const userId of visibleUserIds) {
      const cache = new Map([[taskId, false]])
      expect(
        await gate({ actor: makeActor('user', userId), cache }, message, deliveryContext),
      ).toBe(true)
      expect(cache.has(taskId)).toBe(false)
    }
    expect(
      await gate(
        { actor: makeActor('user', 'outsider'), cache: new Map([[taskId, true]]) },
        message,
        deliveryContext,
      ),
    ).toBe(false)
    expect(
      await gate(
        { actor: makeActor('admin', 'admin'), cache: new Map() },
        message,
        deliveryContext,
      ),
    ).toBe(true)
  })

  test('MCP runtime-test locator reaches only its owner; admin audit still requires an exact id', async () => {
    const owner = makeFakeWs(makeActor('user', 'owner-1'))
    const stranger = makeFakeWs(makeActor('user', 'stranger-1'))
    const admin = makeFakeWs(makeActor('admin', 'admin-1'))
    for (const target of [owner, stranger, admin]) {
      gatedSubscribe(target.ws, erasedSpecOf(table, 'mcp-runtime-tests'), {
        kind: 'mcp-runtime-tests',
      })
    }
    const locator = {
      type: 'mcp-runtime-test.updated',
      sessionId: 'session-1',
      sessionVersion: 2,
      inFlightTurnId: 'turn-1',
      turnStatus: 'running',
      eventCursor: 3,
      captureState: 'live',
    } as const
    topics.mcpRuntimeTests.publish(locator, {
      kind: 'mcp-runtime-test-owner',
      ownerUserId: 'owner-1',
    })
    await flush()

    expect(owner.sent).toEqual([{ type: 'hello', channel: 'mcp-runtime-tests' }, locator])
    expect(admin.sent).toEqual([{ type: 'hello', channel: 'mcp-runtime-tests' }])
    expect(stranger.sent).toEqual([{ type: 'hello', channel: 'mcp-runtime-tests' }])
    expect(JSON.stringify(owner.sent)).not.toContain('owner-1')
    owner.ws.data.unsubscribe()
    stranger.ws.data.unsubscribe()
    admin.ws.data.unsubscribe()
  })
})

// RFC-317 T56（findings TP-06 后半）—— token 可达性此前**零测试引用**。
//
// `TOKEN_ALLOWED_WS_CHANNELS` 当时是 `ReadonlySet<string>`：新增通道默认落进拒绝侧、
// 没有任何编译提示，一个拼错的字符串会静默关掉一条本该开放的通道，而
// `token-forbidden-channel` 这个错误码在全仓只出现一次（就是那处判断）。
// 现在它是穷尽 `Record<RealtimeChannelKind, boolean>`（新增通道必须表态，漏填是编译错误），
// 下面把「排除了哪几个」也钉成一份显式清单——注释曾说「排除两个」而实际排除四个。
describe('RFC-317 T56 —— WS 通道的 token 可达性是一次显式决定', () => {
  test('每个通道都声明 tokenAccess（新增通道必须表态，漏填是编译错误）', () => {
    for (const kind of ALL_KINDS) expect(typeof WS_CHANNELS[kind].tokenAccess).toBe('boolean')
  })

  test('被排除的恰好是这四个（曾经的注释说「两个」）', () => {
    const denied = ALL_KINDS.filter((kind) => !WS_CHANNELS[kind].tokenAccess).sort()
    expect(
      denied as string[],
      'token 可达性变了——改动必须同时更新 realtimeWebSocketChannels.ts 里逐条写明的理由',
    ).toEqual(['authority', 'intent-sessions', 'presence', 'repo-import'].sort())
  })
})

// RFC-633 §10 —— `/ws/observation` 的帧去向：`observation.changed` / `.backfill` / `.lag` 只说哪些范围换了
// 版本，发给通道上的每条连接（升级门已挡过 `tasks:read`）；`observation.job` 带一个统计任务的进度，只发给
// 投影随帧点名的关注者。关注者只在进程内的上下文里，不上线。
describe('RFC-633 — /ws/observation frame routing', () => {
  const flush = () => new Promise((r) => setTimeout(r, 10))
  const changed: ObservationWsMessage = {
    type: 'observation.changed',
    changed: [{ scope: 'all', version: 7 }],
    at: 1_000,
  }
  const job: ObservationWsMessage = {
    type: 'observation.job',
    id: 'job-1',
    state: 'running',
    done: 2,
    total: 5,
    step: 'units',
  }

  test('the decision: job frames only to watchers, every other frame to everyone', () => {
    const watcher = makeActor('user', 'watcher-1')
    const stranger = makeActor('user', 'stranger-1')
    const watchers = { kind: 'observation.job-watchers' as const, userIds: new Set(['watcher-1']) }
    expect(observationFrameVisible(watcher, changed, undefined)).toBe(true)
    expect(observationFrameVisible(stranger, changed, undefined)).toBe(true)
    expect(observationFrameVisible(watcher, job, watchers)).toBe(true)
    expect(observationFrameVisible(stranger, job, watchers)).toBe(false)
    // A job frame that names nobody reaches nobody.
    expect(observationFrameVisible(watcher, job, undefined)).toBe(false)
    expect(observationFrameVisible(watcher, { type: 'observation.lag', lagMs: 0 }, undefined)).toBe(
      true,
    )
    expect(
      observationFrameVisible(
        stranger,
        { type: 'observation.backfill', done: 1, total: 2, coveredFrom: null },
        undefined,
      ),
    ).toBe(true)
  })

  test('through the real broadcaster and pipeline', async () => {
    const watcher = makeFakeWs(makeActor('user', 'watcher-1'))
    const stranger = makeFakeWs(makeActor('user', 'stranger-1'))
    // RFC-668: a table over a fresh topic set; the frames go to that set's observation topic.
    const topics = testRealtimeTopics()
    const table = testChannelTable(undefined, undefined, topics)
    for (const target of [watcher, stranger]) {
      gatedSubscribe(target.ws, erasedSpecOf(table, 'observation'), { kind: 'observation' })
    }
    topics.observation.publish(changed)
    topics.observation.publish(job, {
      kind: 'observation.job-watchers',
      userIds: new Set(['watcher-1']),
    })
    await flush()
    expect(watcher.sent).toEqual([{ type: 'hello', channel: 'observation' }, changed, job])
    expect(stranger.sent).toEqual([{ type: 'hello', channel: 'observation' }, changed])
    // The watcher set never reaches the wire.
    expect(JSON.stringify(watcher.sent)).not.toContain('watcher-1')
    watcher.ws.data.unsubscribe()
    stranger.ws.data.unsubscribe()
  })
})

/** Channel access that sees everything and records what it was asked. */
function seeingAccess(visible = true): { channels: RealtimeChannelAccess; asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    channels: {
      ...STUB_REALTIME_CHANNELS,
      canViewTask: async (_actor, taskId) => {
        asked.push(`task:${taskId}`)
        return visible
      },
      canViewResource: async (_actor, type, resourceId) => {
        asked.push(`${type}:${resourceId}`)
        return visible
      },
      canViewMemory: async () => {
        asked.push('memory')
        return visible
      },
      canViewStoredMemory: async (_authority, _actor, memoryId) => {
        asked.push(`stored-memory:${memoryId}`)
        return visible
      },
    },
  }
}
const ctxOf = (role: 'admin' | 'user') => ({
  actor: makeActor(role),
  authority: TEST_DIRECT_AUTHORITY,
  cache: new Map<string, boolean>(),
})

describe('RFC-740 — workflow frames for an ordinary user', () => {
  test('workflow.created and workflow.updated: delivered for a workflow the user may see, withheld for one they may not', async () => {
    const frames: WorkflowsWsMessage[] = [
      { type: 'workflow.created', workflowId: 'W1', name: 'child', version: 1 },
      {
        type: 'workflow.updated',
        workflowId: 'W1',
        clientMutationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        version: 2,
        snapshotHash: '0'.repeat(64),
        updatedAt: 1,
      },
    ]
    for (const frame of frames) {
      for (const visible of [true, false]) {
        const { channels, asked } = seeingAccess(visible)
        const gate = testChannelTable(channels).workflows.frameGate!
        const label = `${frame.type}, visible: ${visible}`
        expect(await gate(ctxOf('user'), frame, undefined), label).toBe(visible)
        expect(asked, label).toEqual(['workflow:W1'])
      }
    }
  })
})

// RFC-740 F7 — each of the five gates now ends in a compile-time exhaustiveness check. At run time a frame from outside
// the union (only a cast can make one: both ends of a topic are typed in one process) keeps the decision it had before,
// and the gate answers instead of throwing, because a throw would add a warning to the log.
describe('RFC-740 — a frame outside the union keeps the decision it had', () => {
  test('task list: dropped, without asking whether the task is visible', async () => {
    const { channels, asked } = seeingAccess()
    const gate = testChannelTable(channels)['tasks-list'].frameGate!
    const frame = { type: 'task.future', taskId: 'T1' } as unknown as TasksListWsMessage
    expect(await gate(ctxOf('user'), frame, undefined)).toBe(false)
    expect(await gate(ctxOf('admin'), frame, undefined)).toBe(false)
    expect(asked).toEqual([])
  })

  test('workflows: judged by the visibility of its workflow', async () => {
    const frame = { type: 'workflow.future', workflowId: 'W1' } as unknown as WorkflowsWsMessage
    for (const visible of [true, false]) {
      const { channels, asked } = seeingAccess(visible)
      const gate = testChannelTable(channels).workflows.frameGate!
      const ctx = ctxOf('user')
      expect(await gate(ctx, frame, undefined)).toBe(visible)
      // Through the connection's cache, like created and updated: the second frame asks nothing.
      expect(await gate(ctx, frame, undefined)).toBe(visible)
      expect(asked).toEqual(['workflow:W1'])
    }
  })

  test('workgroups: dropped, without asking whether the workgroup is visible', async () => {
    const { channels, asked } = seeingAccess()
    const gate = testChannelTable(channels).workgroups.frameGate!
    const frame = { type: 'workgroup.future', workgroupId: 'G1' } as unknown as WorkgroupsWsMessage
    expect(await gate(ctxOf('user'), frame, undefined)).toBe(false)
    expect(asked).toEqual([])
  })

  test('memories: dropped, without asking whether the memory is visible', async () => {
    const { channels, asked } = seeingAccess()
    const gate = testChannelTable(channels).memories.frameGate!
    const frame = { type: 'memory.future', memoryId: 'M1' } as unknown as MemoryWsMessage
    expect(await gate(ctxOf('user'), frame, undefined)).toBe(false)
    expect(asked).toEqual([])
  })

  test('run observation: goes to everyone on the channel', async () => {
    const gate = testChannelTable().observation.frameGate!
    const frame = { type: 'observation.future' } as unknown as ObservationWsMessage
    expect(await gate(ctxOf('user'), frame, undefined)).toBe(true)
    expect(observationFrameVisible(makeActor('user'), frame, undefined)).toBe(true)
  })
})
