// RFC-644 — MCP 面归 platform（RFC-294 S14 第七步）。
//
// 为什么存在：legacy `mcp/` 的 6 个文件（传输、工具表、操作绑定与调用句柄、资源 schema、watch）原样迁入 `platform/mcp/`。
// 对模块的两处类型依赖换掉：请求主体换成 platform 的 `McpPrincipal`（`RequestPrincipal` 加账户角色，传输按主体类型泛型），
// 配置查询换成本目录声明的读端口 `McpSurfaceSettings`；`bootstrap/httpApplication.ts`（RFC-734 前是 `server.ts`）从新位置取挂载函数。
//
// 锁五件事：
// ① 旧目录不在；全仓“没有说明符再解析到它、也没有文件落进 `mcp/`”的扫描登记在
//    `architecture/rfc624-migration-reference-guard.test.ts`（`RFC644_RULE`，旧前缀 `mcp/`）。
// ② 归位：6 个文件在 `platform/mcp/`，不取任何模块、legacy 目录或 `@/db`；`McpPrincipal` 与 `McpSurfaceSettings` 在生产代码里
//    各声明一次，`platform/mcp/` 里不再声明 `Actor`。
// ③ 装配：`bootstrap/httpApplication.ts` 从 `@/platform/mcp/server` 取 `mountMcpTransport`。
// ④ 行为（不需要数据库）：经真实的 `mountMcpTransport` 与桩依赖——
//    面关闭时先得 403（会话也一样）；面打开时非 PAT 与无主体得 401；PAT 的 `tools/list` 按权限点过滤；
//    `describe_capabilities` 读到主体的角色，审计端口与调用句柄工厂收到的是同一个主体对象。
// ⑤ 负对照：② 的判据认得出伪造的模块 / legacy / 数据库 import 与第二处声明。
//
// 覆盖范围（C12）：② 的声明扫描覆盖 `packages/backend/src` 全部源文件的顶层声明；依赖面判据覆盖 `platform/mcp/` 的全部文件；
// ④ 只在桩依赖上判定。
import { createApplicationWork } from '@/platform/background/applicationWork'
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import { Hono } from 'hono'
import ts from 'typescript'
import type { Permission } from '@agent-workflow/shared'
import { errorHandler } from '@/platform/http/errorResponse'
import { REQUEST_PRINCIPAL_KEY } from '@/platform/http/requestPrincipal'
import { mountMcpTransport, type McpTokenCallRecord } from '@/platform/mcp/server'
import type { McpPrincipal } from '@/platform/mcp/tools'
import { RFC644_OLD, RFC644_RULE } from './helpers/rfc624MigrationReferenceRules'
// RFC-672: the transport is mounted with the composition root's assembled surface.
import { MCP_TOOL_SURFACE } from './helpers/mcpToolSurface'
import { repoTsFiles, sourceUnit } from './architecture/census'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const MCP_DIR = 'platform/mcp/'
const FILES = [
  'operationBindings',
  'operationClient',
  'resourceSchemas',
  'server',
  'tools',
  'watch',
] as const

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return repoTsFiles(dir)
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')
const parse = (path: string, text: string) => sourceUnit(path, text).source
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')

/** Every module specifier on the syntax tree: imports, re-exports, `import()` and `typeof import()`. */
function specifiers(path: string, text: string): string[] {
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      out.push(node.moduleSpecifier.text)
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      out.push(node.argument.literal.text)
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    )
      out.push(node.arguments[0].text)
    node.forEachChild(visit)
  }
  visit(parse(path, text))
  return out
}

function targetOf(fromSrcRelative: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

/** What a platform/mcp file must not reach (②): a module, a legacy horizontal directory or the database client. */
function platformMcpOffender(path: string, specifier: string): boolean {
  const target = targetOf(path, specifier)
  if (target === null) return false
  return /^(?:modules|ws|mcp|services|routes|auth|platform\/persistence\/sqlite)(?:\/|$)/.test(
    target,
  )
}

/** Top-level declarations named in `names` (functions, interfaces, type aliases, classes): `<path>#<name>`. */
function declarations(path: string, text: string, names: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (const statement of parse(path, text).statements)
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name !== undefined &&
      names.has(statement.name.text)
    )
      out.push(`${path}#${statement.name.text}`)
  return out
}

/** The module a file takes `name` from, resolved below `src`, or null. */
function importSourceOf(path: string, text: string, name: string): string | null {
  for (const statement of parse(path, text).statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    if (bindings.elements.some((element) => element.name.text === name))
      return targetOf(path, statement.moduleSpecifier.text) ?? statement.moduleSpecifier.text
  }
  return null
}

describe('RFC-644 ① —— 旧目录不在', () => {
  test('mcp/ 的 6 个文件与目录不在；共用扫描的规则按路径与前缀覆盖它们', () => {
    expect([...RFC644_OLD] as string[]).toEqual(FILES.map((name) => `mcp/${name}`))
    expect(RFC644_RULE.oldPrefixes).toEqual(['mcp/'])
    for (const name of FILES)
      expect([name, existsSync(join(SRC, 'mcp', `${name}.ts`))]).toEqual([name, false])
    expect(walk(join(SRC, 'mcp'))).toEqual([])
  })

  // RFC-629: this rule's full-corpus scan is registered in architecture/rfc624-migration-reference-guard.test.ts.
})

describe('RFC-644 ② —— 归位', () => {
  test('6 个文件在 platform/mcp/，不取任何模块、legacy 目录或数据库客户端', () => {
    const present = walk(join(SRC, MCP_DIR)).map(srcRelative).sort()
    expect(present).toEqual(FILES.map((name) => `${MCP_DIR}${name}.ts`))
    const offenders = present.flatMap((path) =>
      specifiers(path, read(path))
        .filter((specifier) => platformMcpOffender(path, specifier))
        .map((specifier) => `${path} -> ${specifier}`),
    )
    expect(offenders).toEqual([])
  })

  test('McpPrincipal 与 McpSurfaceSettings 在生产代码里各声明一次；platform/mcp/ 里不再声明 Actor', () => {
    const files = walk(SRC)
    expect(files.length).toBeGreaterThan(3000)
    const names = new Set(['McpPrincipal', 'McpSurfaceSettings', 'Actor'])
    const found = files.flatMap((path) =>
      declarations(srcRelative(path), readFileSync(path, 'utf8'), names),
    )
    expect(found.filter((entry) => entry.endsWith('#McpPrincipal'))).toEqual([
      `${MCP_DIR}tools.ts#McpPrincipal`,
    ])
    expect(found.filter((entry) => entry.endsWith('#McpSurfaceSettings'))).toEqual([
      `${MCP_DIR}server.ts#McpSurfaceSettings`,
    ])
    expect(found.filter((entry) => entry.startsWith(MCP_DIR)).sort()).toEqual([
      `${MCP_DIR}server.ts#McpSurfaceSettings`,
      `${MCP_DIR}tools.ts#McpPrincipal`,
    ])
  })
})

describe('RFC-644 ③ —— 装配', () => {
  test('bootstrap/httpApplication.ts 从 platform/mcp/server 取 mountMcpTransport', () => {
    expect(
      importSourceOf(
        'bootstrap/httpApplication.ts',
        read('bootstrap/httpApplication.ts'),
        'mountMcpTransport',
      ),
    ).toBe('platform/mcp/server')
  })
})

describe('RFC-644 ④ —— 行为', () => {
  const principal = (source: 'pat' | 'session', permissions: Permission[]) =>
    Object.freeze({
      user: Object.freeze({ id: 'u-644', role: 'user' as const }),
      source,
      permissions: new Set(permissions),
      ...(source === 'pat' ? { purpose: 'mcp_only' as const } : {}),
    })

  function harness() {
    const principals: Record<string, McpPrincipal> = {
      pat: principal('pat', ['agents:read']),
      session: principal('session', ['agents:read']),
    }
    const state = { enabled: true }
    const records: McpTokenCallRecord<McpPrincipal>[] = []
    const invokedFor: McpPrincipal[] = []
    const app = new Hono()
    app.use('/api/*', async (c, next) => {
      const chosen = principals[c.req.header('x-test-principal') ?? '']
      if (chosen !== undefined) c.set(REQUEST_PRINCIPAL_KEY as never, chosen as never)
      await next()
    })
    mountMcpTransport(app, {
      work: createApplicationWork().work,
      tools: MCP_TOOL_SURFACE,
      tokenCallAudit: {
        record: (record) => {
          records.push(record)
          return Promise.resolve(null)
        },
      },
      // A plain value, not a promise: the read port takes either (design gate B1).
      configuration: { read: () => ({ mcpSurfaceEnabled: state.enabled }) },
      operationInvokerFor: (actor) => {
        invokedFor.push(actor)
        return () => Promise.reject(new Error('no operation runs in this test'))
      },
    })
    app.onError(errorHandler)
    const call = (who: string | null, method: string, params: Record<string, unknown> = {}) =>
      app.request('/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(who === null ? {} : { 'x-test-principal': who }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    return { principals, state, records, invokedFor, call }
  }

  /** The JSON-RPC result carried by the (event-stream) answer. */
  async function rpcResult(response: Response): Promise<Record<string, unknown>> {
    const text = await response.text()
    const line = text.split('\n').find((candidate) => candidate.startsWith('data: '))
    expect(line === undefined).toBe(false)
    return (JSON.parse(line!.slice('data: '.length)) as { result: Record<string, unknown> }).result
  }

  test('面关闭时先得 403（会话也一样）；面打开时会话与无主体得 401', async () => {
    const h = harness()
    h.state.enabled = false
    for (const who of ['pat', 'session']) {
      const refused = await h.call(who, 'tools/list')
      expect([who, refused.status, ((await refused.json()) as { code: string }).code]).toEqual([
        who,
        403,
        'mcp-surface-disabled',
      ])
    }
    h.state.enabled = true
    expect((await h.call('session', 'tools/list')).status).toBe(401)
    const anonymous = await h.call(null, 'tools/list')
    expect([anonymous.status, ((await anonymous.json()) as { message: string }).message]).toEqual([
      401,
      'no actor on context',
    ])
    expect(h.records).toEqual([])
  })

  test('PAT 的 tools/list 按权限点过滤；describe_capabilities 读到角色；审计与调用句柄收到同一个主体', async () => {
    const h = harness()
    const listing = await h.call('pat', 'tools/list')
    expect(listing.status).toBe(200)
    const tools = ((await rpcResult(listing)).tools as Array<{ name: string }>).map(
      (tool) => tool.name,
    )
    expect(tools).toContain('resource_read')
    expect(tools).toContain('describe_capabilities')
    expect(tools).not.toContain('launch_task')

    const described = await h.call('pat', 'tools/call', {
      name: 'describe_capabilities',
      arguments: {},
    })
    expect(described.status).toBe(200)
    const content = (await rpcResult(described)).content as Array<{ type: string; text: string }>
    expect(JSON.parse(content[0]!.text)).toMatchObject({ role: 'user', granted: ['agents:read'] })
    expect(h.records.map((record) => [record.toolName, record.statusCode, record.channel])).toEqual(
      [['describe_capabilities', 200, 'mcp']],
    )
    expect(h.records[0]!.actor).toBe(h.principals.pat!)
    expect(h.invokedFor.every((actor) => actor === h.principals.pat)).toBe(true)
    expect(h.invokedFor.length).toBeGreaterThan(0)
  })
})

describe('RFC-644 ⑤ —— 负对照', () => {
  test('依赖面判据认得出模块、legacy 目录与数据库客户端，platform 与包名不算', () => {
    const path = `${MCP_DIR}probe.ts`
    const fabricated = [
      "import type { X } from '@/modules/identity-access/public/participants'",
      "import { y } from '../../modules/system-operations/public/queries'",
      "import { z } from '@/ws/broadcaster'",
      "import { db } from '@/platform/persistence/sqlite/databaseClient'",
      "const lazy = () => import('../../mcp/tools')",
      "import { ok } from '@/platform/http/requestPrincipal'",
      "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'",
      "import { sibling } from './tools'",
    ].join('\n')
    expect(
      specifiers(path, fabricated).filter((specifier) => platformMcpOffender(path, specifier)),
    ).toEqual([
      '@/modules/identity-access/public/participants',
      '../../modules/system-operations/public/queries',
      '@/ws/broadcaster',
      '@/platform/persistence/sqlite/databaseClient',
      '../../mcp/tools',
    ])
  })

  test('声明判据认得出伪造的第二处声明', () => {
    expect(
      declarations(
        'modules/probe/application/x.ts',
        'export interface McpPrincipal { id: string }\ntype Actor = unknown\nfunction inner() { interface McpSurfaceSettings {} }',
        new Set(['McpPrincipal', 'McpSurfaceSettings', 'Actor']),
      ),
    ).toEqual([
      'modules/probe/application/x.ts#McpPrincipal',
      'modules/probe/application/x.ts#Actor',
    ])
  })
})
