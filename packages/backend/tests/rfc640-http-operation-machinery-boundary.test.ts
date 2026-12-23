// RFC-640 — HTTP 操作机制在 platform（RFC-294 S14 第三步）。锁它的行为：没有请求主体时公开路由放行、有权限点的路由 401；PAT 与仅限 MCP 的
// PAT 各走哪条拒绝；操作记录读请求主体。归位本身由一般规则管（顶层名单、platform 不取模块）。
//
// 另锁一处单一来处：请求主体的上下文键只由 `REQUEST_PRINCIPAL_KEY` 写明。按字面量读写能过编译、行为也一样，别的守卫不会说（RFC-735 植入过）。
import { beforeEach, describe, expect, test } from 'bun:test'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { Hono, type MiddlewareHandler } from 'hono'
import type { Permission } from '@agent-workflow/shared'
import { errorHandler } from '@/platform/http/errorResponse'
import { REQUEST_PRINCIPAL_KEY, type RequestPrincipal } from '@/platform/http/requestPrincipal'
import { attachRouteOperationSink, type RouteOperationRecord } from '@/platform/http/routeRegistry'
import { portable, repoTsFiles, repositoryText, sourceUnit } from './architecture/census'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'

/** Reads, writes and declarations that spell the value of the context key instead of naming the constant. */
function literalContextKeys(path: string, text: string): string[] {
  if (!/['"`]actor['"`]|\.var\.actor/.test(text)) return []
  const source = sourceUnit(path, text).source
  const isKey = (node: ts.Node | undefined): boolean =>
    node !== undefined && ts.isStringLiteralLike(node) && node.text === 'actor'
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    const spelled = ts.isCallExpression(node)
      ? /\.(?:get|set)$/.test(node.expression.getText(source)) && isKey(node.arguments[0])
      : ts.isVariableDeclaration(node)
        ? isKey(node.initializer)
        : ts.isPropertyAccessExpression(node) && /\.var\.actor$/.test(node.getText(source))
    if (spelled) found.push(node.getText(source))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

describe('RFC-640 ② —— 请求主体的上下文键单一来处', () => {
  const SRC = resolve(import.meta.dir, '..', 'src')

  test('键的字面量只在常量的声明里', () => {
    const production = repoTsFiles(SRC)
    expect(production.length).toBeGreaterThanOrEqual(3000)
    expect(
      production.flatMap((path) =>
        literalContextKeys(path, repositoryText(path)).map(
          (use) => `${portable(relative(SRC, path))}: ${use}`,
        ),
      ),
    ).toEqual(["platform/http/requestPrincipal.ts: REQUEST_PRINCIPAL_KEY = 'actor'"])
  }, 60_000)

  test('负对照：按字面量读写、经 var 读与另起的常量都认得出，经常量的不算', () => {
    expect(
      literalContextKeys(
        'probe.ts',
        [
          "c.set('actor', principal)",
          'const seen = c.get("actor")',
          'const same = c.var.actor',
          "const KEY = 'actor'",
          'c.set(REQUEST_PRINCIPAL_KEY, principal)',
          "const row = { kind: 'actor' }",
        ].join('\n'),
      ),
    ).toEqual(["c.set('actor', principal)", 'c.get("actor")', 'c.var.actor', "KEY = 'actor'"])
  })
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
