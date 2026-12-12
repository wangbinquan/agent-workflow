// RFC-640 — HTTP 操作机制归 platform/http（RFC-294 S14 第三步）。
//
// 为什么存在：legacy `routes/` 里所有模块入站绑定共用的 HTTP 操作机制搬进 `platform/http`：
// - 路由登记表与闸门：`routes/registry.ts` → `platform/http/routeRegistry.ts`；
// - 操作路由：`routes/operationRoute.ts` → `platform/http/operationRoute.ts`。
// platform 不得取模块，登记表又要读请求主体，所以 platform 读的那几项事实成了 `platform/http/requestPrincipal.ts` 里的中立合同，
// Hono 上下文的键只有一处字面量。`routes/operationAuthority.ts` 删除：它只是对 identity-access 授权绑定的调用，以值转出会让 5 个 context
// 多出越 DAG 的值边，所以组合出来的操作授权成了绑定上的方法。
//
// 锁五件事：
// ① 三个旧文件不在，`routes/` 下没有文件（RFC-641 把最后一个迁走）。全仓“没有说明符再解析到它们”的扫描登记在
//    `architecture/rfc624-migration-reference-guard.test.ts`（规则 `RFC640_RULE`）。
// ② platform 中立：
//    - `platform/` 下没有说明符解析到 `auth/`、`routes/`、`ws/`、`mcp/` 或任何模块；
//    - 登记表取请求主体只经 `./requestPrincipal`；`RequestPrincipal` 正好四项；
//    - `src` 里没有对上下文键 `'actor'` 的字面量读写，只有常量声明一处。
// ③ 授权：绑定接口有新方法，identity-access 的实现是旧函数的同一组合；三个旧函数名在 `src` 里既不声明也不调用。
// ④ 闸门行为（纯 platform，不需要数据库）：五种结局、`never` 先于用途、MCP 传输标记的放行、操作记录不记守护进程。
// ⑤ 负对照：本文件的判据认得出伪造的违例。
//
// 覆盖范围（C12）：① 覆盖三个旧位置与 `routes/` 目录；② 的 platform 扫描覆盖整棵 `platform/`，上下文键扫描覆盖整棵 `src`（语料下限
// 2,500）；③ 覆盖整棵 `src` 与 identity-access 的指定文件；④ 只在合成路由上判定。
import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import { Hono, type MiddlewareHandler } from 'hono'
import type { Permission } from '@agent-workflow/shared'
import ts from 'typescript'
import { errorHandler } from '@/platform/http/errorResponse'
import { REQUEST_PRINCIPAL_KEY, type RequestPrincipal } from '@/platform/http/requestPrincipal'
import { attachRouteOperationSink, type RouteOperationRecord } from '@/platform/http/routeRegistry'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'
import { RFC640_OLD } from './helpers/rfc624MigrationReferenceRules'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const IA = 'modules/identity-access/'
const OLD_HELPERS = [
  'directRequestAuthority',
  'directOperationAuthority',
  'directMcpOperationAuthority',
] as const

function read(srcRelative: string): string {
  return readFileSync(join(SRC, srcRelative), 'utf8')
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')

/** Every module specifier named on the syntax tree (imports, re-exports, `import()`, `require`, `mock.module`). */
function specifiers(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      out.push(node.moduleSpecifier.text)
    // `typeof import('…')` in a type position names a module too.
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      out.push(node.argument.literal.text)
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression.getText(source)
      const first = node.arguments[0]!
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          callee === 'require' ||
          callee === 'mock.module') &&
        ts.isStringLiteralLike(first)
      )
        out.push(first.text)
    }
    node.forEachChild(visit)
  }
  visit(source)
  return out
}

/** A specifier resolved to a `src/`-relative stem, or null for packages. */
function targetOf(fromSrcRelative: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

/** What `platform/` must not reach (②): the legacy horizontal directories and every module. */
function platformOffender(path: string, specifier: string): boolean {
  return /^(?:auth|routes|ws|mcp|modules)\//.test(targetOf(path, specifier) ?? '')
}

/**
 * Reads and writes of the context key that bypass the constant (② the key has one literal): `get` / `set` with the
 * string literal `'actor'`, Hono's `c.var.actor`, and any other declaration initialised to `'actor'`.
 */
function literalKeyAccesses(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'actor' &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'var'
    )
      out.push(node.getText(source))
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isStringLiteralLike(node.initializer) &&
      node.initializer.text === 'actor'
    )
      out.push(node.getText(source))
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ['get', 'set'].includes(node.expression.name.text) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]!) &&
      node.arguments[0].text === 'actor'
    )
      out.push(node.getText(source))
    node.forEachChild(visit)
  }
  visit(source)
  return out
}

/** Member names of an interface declared at the top level of a file. */
function interfaceMembers(path: string, text: string, name: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const declaration = source.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === name,
  )
  return (declaration?.members ?? [])
    .map((member) => member.name?.getText(source) ?? '')
    .filter((member) => member !== '')
    .sort()
}

/** Declarations of, or calls to, the three retired helper names (③). */
function retiredHelperUses(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      (OLD_HELPERS as readonly string[]).includes(node.name.text)
    )
      out.push(`declare ${node.name.text}`)
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (OLD_HELPERS as readonly string[]).includes(node.expression.text)
    )
      out.push(`call ${node.expression.text}`)
    node.forEachChild(visit)
  }
  visit(source)
  return out
}

describe('RFC-640 ① —— 旧文件不在', () => {
  test('三个旧文件不在，routes/ 下没有文件（RFC-641 清空），共用扫描的规则覆盖它们', () => {
    for (const target of RFC640_OLD)
      expect([target, existsSync(join(SRC, `${target}.ts`))]).toEqual([target, false])
    expect(walk(join(SRC, 'routes')).map(srcRelative)).toEqual([])
    expect([...RFC640_OLD].sort()).toEqual([
      'routes/operationAuthority',
      'routes/operationRoute',
      'routes/registry',
    ])
  })

  // RFC-629: this rule's full-corpus scan is registered in architecture/rfc624-migration-reference-guard.test.ts.
})

describe('RFC-640 ② —— platform 中立', () => {
  test('platform/ 不取 legacy 目录与任何模块；登记表取请求主体只经 ./requestPrincipal', () => {
    const platform = walk(join(SRC, 'platform')).map(srcRelative)
    expect(platform.length).toBeGreaterThan(150)
    for (const path of platform) {
      const offenders = specifiers(path, read(path)).filter((specifier) =>
        platformOffender(path, specifier),
      )
      expect([path, offenders]).toEqual([path, []])
    }
    const registry = 'platform/http/routeRegistry.ts'
    const found = specifiers(registry, read(registry))
    expect(found).toContain('./requestPrincipal')
    expect(read(registry)).not.toContain('tryActorOf')
  })

  test('RequestPrincipal 正好四项；上下文键全仓只有常量声明这一处字面量', () => {
    const contract = 'platform/http/requestPrincipal.ts'
    expect(interfaceMembers(contract, read(contract), 'RequestPrincipal')).toEqual([
      'permissions',
      'purpose',
      'source',
      'user',
    ])
    expect(read(contract)).toContain("export const REQUEST_PRINCIPAL_KEY = 'actor'")
    const production = walk(SRC).map(srcRelative)
    expect(production.length).toBeGreaterThanOrEqual(2500)
    const literal = production.flatMap((path) => {
      const text = read(path)
      return text.includes("'actor'") || text.includes('"actor"') || text.includes('.var.actor')
        ? literalKeyAccesses(path, text).map((call) => `${path}: ${call}`)
        : []
    })
    // The constant's own declaration is the one literal.
    expect(literal).toEqual(["platform/http/requestPrincipal.ts: REQUEST_PRINCIPAL_KEY = 'actor'"])
  }, 60_000)
})

describe('RFC-640 ③ —— 授权经 identity-access 绑定上的方法', () => {
  test('绑定接口有新方法；identity-access 的实现是旧函数的同一组合', () => {
    const participants = IA + 'public/participants.ts'
    expect(interfaceMembers(participants, read(participants), 'DirectAuthorityBinding')).toEqual([
      'authenticatedAuthorityForLegacyProjection',
      'authorityForLegacyProjection',
      'legacyProjectionForAuthority',
    ])
    expect(read(IA + 'application/operationContext.ts')).toContain(
      'return this.legacyProjectionForAuthority(this.authorityForLegacyProjection(projection))',
    )
  })

  test('三个旧函数名在 src 里既不声明也不调用', () => {
    const production = walk(SRC).map(srcRelative)
    expect(production.length).toBeGreaterThanOrEqual(2500)
    const uses = production.flatMap((path) => {
      const text = read(path)
      return OLD_HELPERS.some((name) => text.includes(name))
        ? retiredHelperUses(path, text).map((use) => `${path}: ${use}`)
        : []
    })
    expect(uses).toEqual([])
  }, 60_000)
})

describe('RFC-640 ④ —— 闸门行为（纯 platform）', () => {
  beforeEach(() => {
    useScopedRouteRegistry({ reset: true })
  })

  const OK = () => new Response('ok')

  function principal(
    source: RequestPrincipal['source'],
    permissions: Permission[],
    purpose?: RequestPrincipal['purpose'],
  ): RequestPrincipal {
    return {
      user: { id: 'u-640' },
      source,
      permissions: new Set(permissions),
      ...(purpose === undefined ? {} : { purpose }),
    }
  }

  function app(who: RequestPrincipal | null, transport?: 'mcp'): Hono {
    const result = new Hono()
    const inject: MiddlewareHandler = async (c, next) => {
      if (who !== null) c.set(REQUEST_PRINCIPAL_KEY, who)
      if (transport !== undefined) c.set('operationTransport', transport)
      await next()
    }
    result.use('*', inject)
    result.onError(errorHandler)
    return result
  }

  async function call(target: Hono, path: string): Promise<[number, string | null]> {
    const response = await target.request(path)
    const body = response.status === 200 ? null : ((await response.json()) as { code?: string })
    return [response.status, body?.code ?? null]
  }

  test('没有请求主体：无权限点的公开路由放行，有权限点的路由 401', async () => {
    const routeRegistry = useScopedRouteRegistry()
    const target = app(null)
    routeRegistry.registerRoute(
      target,
      {
        method: 'GET',
        path: '/rfc640/public',
        permissions: [],
        publicReason: 'probe',
        tokenAccess: 'allow',
        summary: 's',
      },
      OK,
    )
    routeRegistry.registerRoute(
      target,
      {
        method: 'GET',
        path: '/rfc640/private',
        permissions: ['agents:read'],
        tokenAccess: 'allow',
        summary: 's',
      },
      OK,
    )
    expect((await call(target, '/rfc640/public'))[0]).toBe(200)
    expect((await call(target, '/rfc640/private'))[0]).toBe(401)
  })

  test('never 路由拒 PAT（先于用途检查），仅限 MCP 的 PAT 走 REST 被拒、带 MCP 传输标记时放行，缺权限点 forbidden', async () => {
    const routeRegistry = useScopedRouteRegistry()
    const routes = (target: Hono) => {
      routeRegistry.registerRoute(
        target,
        {
          method: 'GET',
          path: '/rfc640/never',
          permissions: ['agents:read'],
          tokenAccess: 'never',
          summary: 's',
        },
        OK,
      )
      routeRegistry.registerRoute(
        target,
        {
          method: 'GET',
          path: '/rfc640/allow',
          permissions: ['agents:read'],
          tokenAccess: 'allow',
          summary: 's',
        },
        OK,
      )
      return target
    }
    const mcpOnly = principal('pat', ['agents:read'], 'mcp_only')
    expect(await call(routes(app(mcpOnly)), '/rfc640/never')).toEqual([
      403,
      'token-forbidden-route',
    ])
    routeRegistry.reset()
    expect(await call(routes(app(mcpOnly)), '/rfc640/allow')).toEqual([403, 'token-mcp-only'])
    routeRegistry.reset()
    expect((await call(routes(app(mcpOnly, 'mcp')), '/rfc640/allow'))[0]).toBe(200)
    routeRegistry.reset()
    expect(await call(routes(app(principal('session', []))), '/rfc640/allow')).toEqual([
      403,
      'forbidden',
    ])
    routeRegistry.reset()
    expect(
      (await call(routes(app(principal('session', ['agents:read']))), '/rfc640/never'))[0],
    ).toBe(200)
  })

  test('操作记录读请求主体的 user.id，守护进程令牌的调用不记', async () => {
    const routeRegistry = useScopedRouteRegistry()
    const records: RouteOperationRecord[] = []
    const build = (who: RequestPrincipal) => {
      const target = app(who)
      attachRouteOperationSink(target, { record: async (record) => void records.push(record) })
      routeRegistry.registerRoute(
        target,
        {
          method: 'POST',
          path: '/rfc640/tasks/:id/cancel',
          permissions: ['agents:read'],
          tokenAccess: 'allow',
          summary: 's',
          observe: { action: 'task.cancel', mode: 'each', subject: { kind: 'task', param: 'id' } },
        },
        OK,
      )
      return target
    }
    await build(principal('session', ['agents:read'])).request('/rfc640/tasks/t1/cancel', {
      method: 'POST',
    })
    routeRegistry.reset()
    await build(principal('daemon', ['agents:read'])).request('/rfc640/tasks/t2/cancel', {
      method: 'POST',
    })
    expect(records.map((record) => [record.subjectId, record.actorUserId])).toEqual([
      ['t1', 'u-640'],
    ])
  })
})

describe('RFC-640 ⑤ 负对照：本文件的判据认得出伪造的违例', () => {
  test('specifiers、targetOf 与 platformOffender：legacy 目录与模块都认得出，platform 自己与包名不算', () => {
    const path = 'platform/http/probe.ts'
    const fabricated = [
      "import { tryActorOf } from '@/auth/actor'",
      "import { registerRoute } from '../../routes/registry'",
      "const lazy = () => import('@/modules/identity-access/public/participants')",
      "mock.module('@/ws/revalidationHook', () => ({}))",
      "import { x } from './requestPrincipal'",
      "import { Hono } from 'hono'",
      "type Leak = typeof import('@/mcp/server')",
      "const quoted = 'from \\'@/mcp/tools\\''",
    ].join('\n')
    const found = specifiers(path, fabricated)
    expect(found.filter((specifier) => platformOffender(path, specifier))).toEqual([
      '@/auth/actor',
      '../../routes/registry',
      '@/modules/identity-access/public/participants',
      '@/ws/revalidationHook',
      '@/mcp/server',
    ])
  })

  test('literalKeyAccesses、interfaceMembers 与 retiredHelperUses 认得出伪造的读写、成员与旧函数', () => {
    expect(
      literalKeyAccesses(
        'x.ts',
        "c.set('actor', a)\nconst b = c.get('actor')\nc.get(REQUEST_PRINCIPAL_KEY)\nconst note = \"c.get('actor')\"\nconst who = c.var.actor\nconst KEY = 'actor'",
      ),
    ).toEqual(["c.set('actor', a)", "c.get('actor')", 'c.var.actor', "KEY = 'actor'"])
    expect(
      interfaceMembers(
        'x.ts',
        'interface RequestPrincipal { user: U; source: S; role: R }',
        'RequestPrincipal',
      ),
    ).toEqual(['role', 'source', 'user'])
    expect(
      retiredHelperUses(
        'x.ts',
        'export function directRequestAuthority(f, a) { return f.authorityForLegacyProjection(a) }\n' +
          'const b = directOperationAuthority(f, a)\nconst c = "directMcpOperationAuthority(f, a)"',
      ),
    ).toEqual(['declare directRequestAuthority', 'call directOperationAuthority'])
  })
})
