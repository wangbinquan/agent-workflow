// RFC-650 — WebSocket 协议机制迁入 platform，频道表归 runtime-management（RFC-294 S14 第十四步）。
//
// 锁四件事（design §4）：
// ① `src/ws/` 不在（全仓说明符扫描在 `architecture/rfc624-migration-reference-guard.test.ts` 的 `RFC650_RULE`）；
//    `platform/websocket/` 不取任何模块、legacy 目录或 `@/db`；没有权限字面量与按频道名的分支；
// ② 频道表在 runtime-management 的 infrastructure，每个频道都声明 `tokenAccess`，被排除的恰是四个；
// ③ 账户围栏的三种结果与读失败（经真实 identity-access 判定）：当前 → 发；关闭 / 读失败 → 4401 auth-expired；
//    修订过期 → 冻结并请求按账户重扫；
// ④ 负对照：① 的判据认得出伪造的模块 import、权限字面量与按频道名分支。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import ts from 'typescript'
import type { ServerWebSocket } from 'bun'
import { createAuthorityFence } from '@/modules/identity-access/application/authorityFence'
import type { DirectRequestAuthority } from '@/modules/identity-access/public/participants'
import { WS_CLOSE_AUTH_REVOKED, createWebSocketConnections } from '@/platform/websocket/connections'
import { sendJson, type WsConnectionData } from '@/platform/websocket/registry'
import { buildActor, type Actor } from './helpers/auth/actor'
import { TEST_DIRECT_AUTHORITY } from './helpers/identityAccessWs'
import { STUB_REALTIME_RUNTIME, stubRealtimeCredential } from './helpers/realtimeRuntime'
import { testSpecOf, WS_CHANNELS } from './helpers/realtimeWebSocketChannels'
import { RFC650_OLD, RFC650_RULE } from './helpers/rfc624MigrationReferenceRules'

const SRC = resolve(import.meta.dir, '..', 'src')
const PLATFORM_WS = 'platform/websocket'
const TABLE = 'modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts'
const KINDS = Object.keys(WS_CHANNELS)

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(join(dir, entry.name))
      : /\.[cm]?tsx?$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')

function targetOf(fromSrcRelative: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

/** ①: what a platform/websocket file must not do — reach a module / legacy dir / db, name a permission, branch on a channel. */
export function platformWebSocketFindings(path: string, text: string): string[] {
  const findings: string[] = []
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    const specifier =
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
        ? node.moduleSpecifier.text
        : ts.isImportTypeNode(node) &&
            ts.isLiteralTypeNode(node.argument) &&
            ts.isStringLiteral(node.argument.literal)
          ? node.argument.literal.text
          : ts.isCallExpression(node) &&
              node.expression.kind === ts.SyntaxKind.ImportKeyword &&
              node.arguments[0] !== undefined &&
              ts.isStringLiteralLike(node.arguments[0])
            ? node.arguments[0].text
            : null
    if (specifier !== null) {
      const target = targetOf(path, specifier)
      if (
        target !== null &&
        /^(?:modules|ws|mcp|services|routes|auth|platform\/persistence\/sqlite)(?:\/|$)/.test(
          target,
        )
      )
        findings.push(`${path}: import ${specifier}`)
    }
    // A permission literal (`'<domain>:<action>'`) in a value position: type positions (`LiteralTypeNode`) and module
    // specifiers (`'node:fs'`, `import('…')`) are not permission checks.
    if (
      ts.isStringLiteral(node) &&
      /^[a-z-]+:[a-z:-]+$/.test(node.text) &&
      !ts.isLiteralTypeNode(node.parent) &&
      !(
        (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)) &&
        node.parent.moduleSpecifier === node
      ) &&
      !(
        ts.isCallExpression(node.parent) &&
        node.parent.expression.kind === ts.SyntaxKind.ImportKeyword
      )
    )
      findings.push(`${path}: literal '${node.text}'`)
    // A branch on a channel name: `case '<kind>'` or `=== '<kind>'`.
    if (
      ts.isCaseClause(node) &&
      ts.isStringLiteral(node.expression) &&
      KINDS.includes(node.expression.text)
    )
      findings.push(`${path}: case '${node.expression.text}'`)
    if (
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(
        node.operatorToken.kind,
      ) &&
      [node.left, node.right].some((side) => ts.isStringLiteral(side) && KINDS.includes(side.text))
    )
      findings.push(`${path}: compares a channel name`)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return findings
}

describe('RFC-650 ① 旧目录不在，platform/websocket 只是机制', () => {
  test('src/ws/ 不在；迁移规则登记了它的五个旧路径与旧前缀', () => {
    expect(existsSync(join(SRC, 'ws'))).toBe(false)
    expect([...RFC650_OLD].sort() as string[]).toEqual(
      [
        'ws/broadcaster',
        'ws/connections',
        'ws/registry',
        'ws/revalidationHook',
        'ws/server',
      ].sort(),
    )
    expect(RFC650_RULE.oldPrefixes).toEqual(['ws/'])
  })

  test('platform/websocket 的全部文件不取模块、legacy 目录或数据库；没有权限字面量与按频道名的分支', () => {
    const files = walk(join(SRC, PLATFORM_WS))
    // Corpus floor: an empty walk would make the findings below vacuously empty.
    expect(files.length).toBeGreaterThanOrEqual(6)
    expect(files.map(srcRelative).sort()).toEqual(
      ['broadcaster', 'connections', 'ports', 'registry', 'revalidation', 'server'].map(
        (name) => `${PLATFORM_WS}/${name}.ts`,
      ),
    )
    expect(
      files.flatMap((file) =>
        platformWebSocketFindings(srcRelative(file), readFileSync(file, 'utf8')),
      ),
    ).toEqual([])
  })
})

describe('RFC-650 ② 频道表归 runtime-management', () => {
  test('频道表在 runtime-management 的 infrastructure；每个频道声明 tokenAccess，被排除的恰是四个', () => {
    expect(existsSync(join(SRC, TABLE))).toBe(true)
    expect(KINDS).toHaveLength(13)
    for (const kind of KINDS)
      expect([kind, typeof WS_CHANNELS[kind as keyof typeof WS_CHANNELS].tokenAccess]).toEqual([
        kind,
        'boolean',
      ])
    expect(
      KINDS.filter((kind) => !WS_CHANNELS[kind as keyof typeof WS_CHANNELS].tokenAccess).sort(),
    ).toEqual(['authority', 'intent-sessions', 'presence', 'repo-import'])
    // The row-level fast path is the channel's declaration, on exactly the three ACL-filtered channels.
    expect(
      KINDS.filter(
        (kind) =>
          WS_CHANNELS[kind as keyof typeof WS_CHANNELS].shortCircuitPermission !== undefined,
      ).sort(),
    ).toEqual(['memories', 'workflows', 'workgroups'])
  })
})

describe('RFC-650 ③ 账户围栏经 identity-access 判定', () => {
  function fenced(fence: () => { status: 'active' | 'disabled'; accessRevision: number } | null) {
    const connections = createWebSocketConnections()
    const closes: Array<{ code: number; reason: string }> = []
    const sent: unknown[] = []
    const actor = buildActor({
      user: { id: 'u-650', username: 'u', displayName: 'u', role: 'admin', status: 'active' },
      source: 'session',
      authorityRevision: 2,
    })
    const data: WsConnectionData<Actor, DirectRequestAuthority> = {
      lifecycle: connections,
      channel: { kind: 'tasks-list' },
      spec: testSpecOf('tasks-list'),
      actor,
      authority: TEST_DIRECT_AUTHORITY,
      accountFence: createAuthorityFence({ readAuthorityFence: fence }),
      credentials: STUB_REALTIME_RUNTIME.credentials,
      credential: stubRealtimeCredential({ kind: 'session', hash: 'h', expiresAt: null }),
      closing: false,
      revalidating: false,
      upgradeEpoch: 0,
      unsubscribe: () => {},
      visibilityCache: new Map(),
    }
    const ws = {
      data,
      send: (payload: string) => {
        sent.push(JSON.parse(payload))
        return payload.length
      },
      close: (code: number, reason: string) => closes.push({ code, reason }),
    } as unknown as ServerWebSocket<WsConnectionData<Actor, DirectRequestAuthority>>
    connections.track(ws)
    sendJson(ws, { type: 'hello', channel: 'tasks' })
    return { ws, closes, sent, connections }
  }

  test('当前：发出', () => {
    const { sent, closes } = fenced(() => ({ status: 'active', accessRevision: 2 }))
    expect(sent).toEqual([{ type: 'hello', channel: 'tasks' }])
    expect(closes).toEqual([])
  })

  test('关闭（查无此人 / 停用）与读失败：4401 auth-expired', () => {
    for (const fence of [
      () => null,
      () => ({ status: 'disabled' as const, accessRevision: 2 }),
      () => {
        throw new Error('fence read failed')
      },
    ]) {
      const { sent, closes, connections } = fenced(fence)
      expect(sent).toEqual([])
      expect(closes).toEqual([{ code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-expired' }])
      expect(connections.count()).toBe(0)
    }
  })

  test('修订过期：丢帧、冻结并请求按账户重扫（代数前进）', () => {
    const { sent, closes, ws, connections } = fenced(() => ({
      status: 'active',
      accessRevision: 3,
    }))
    expect(sent).toEqual([])
    expect(closes).toEqual([])
    expect(ws.data.revalidating).toBe(true)
    expect(connections.epoch()).toBe(1)
  })
})

describe('RFC-650 ④ 负对照', () => {
  test('判据认得出模块 import、权限字面量与按频道名分支；类型位置与普通字符串不算', () => {
    const probe = [
      "import type { X } from '@/modules/identity-access/public/participants'",
      "import { y } from '../../ws/registry'",
      "const p = actor.permissions.has('resource-acl:bypass')",
      "if (ws.data.channel.kind === 'presence') {}",
      "switch (kind) { case 'task': break }",
      "const note = 'hello world'",
      "import { readFileSync } from 'node:fs'",
      "type Scope = 'tasks:read'",
    ].join('\n')
    expect(platformWebSocketFindings(`${PLATFORM_WS}/probe.ts`, probe)).toEqual([
      `${PLATFORM_WS}/probe.ts: import @/modules/identity-access/public/participants`,
      `${PLATFORM_WS}/probe.ts: import ../../ws/registry`,
      `${PLATFORM_WS}/probe.ts: literal 'resource-acl:bypass'`,
      `${PLATFORM_WS}/probe.ts: compares a channel name`,
      `${PLATFORM_WS}/probe.ts: case 'task'`,
    ])
  })
})
