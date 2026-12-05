// RFC-641 — 资源 ACL 端点挂载归 resource-catalog（RFC-294 S14 第四步）。
//
// 为什么存在：legacy `routes/` 的最后一个文件 `resourceAcl.ts`（按模板为任一 ACL 资源类型挂出 `GET/PUT {base}/:id/acl`）迁入
// resource-catalog 的 `inbound/http/resourceAclRoutes.ts`，`routes/` 清空。code-capability 的能力模版路由原来直接取它；改为由 bootstrap
// 注入挂载函数，路由里那一处调用逐字不变（两道既有守卫按调用原文认它：`api-contract-coverage`、`rfc317-acl-write-gate-guard`）。
//
// 锁四件事：
// ① 旧文件不在，`routes/` 下没有文件；全仓“没有说明符再解析到它、也没有文件落进 `routes/`”的扫描登记在
//    `architecture/rfc624-migration-reference-guard.test.ts`（规则 `RFC641_RULE`，旧前缀 `routes/`）。
// ② 归位：挂载函数在 resource-catalog 的入站层、由模块根转出；code-capability 不取 resource-catalog 的内部，挂载函数从依赖取。
// ③ 装配：bootstrap 把模块根转出的挂载函数放进能力模版路由依赖。
// ④ 行为（不需要数据库）：按能力模版的配置形状挂出的端点，缺省 404 码、PAT 拒写、载荷校验、内置只读与读写结局。
//
// 覆盖范围（C12）：② 的 code-capability 扫描覆盖它的全部源文件；④ 只在合成路由上判定。
import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import { Hono, type MiddlewareHandler } from 'hono'
import type { Permission, ResourceAcl, UpdateResourceAclBody } from '@agent-workflow/shared'
import ts from 'typescript'
import type { Actor } from './helpers/auth/actor'
import { errorHandler } from '@/platform/errors/domainErrors'
import { REQUEST_PRINCIPAL_KEY } from '@/platform/http/requestPrincipal'
import { resetRouteMetaRegistry } from '@/platform/http/routeRegistry'
import { mountAclEndpoints } from '@/modules/resource-catalog/composition'
import { mountCapabilityTemplateRoutes } from '@/modules/code-capability/composition/routes'
import type { CapabilityTemplateAclMount } from '@/modules/code-capability/inbound/http/capabilityTemplateRoutes'
import { RFC641_OLD, RFC641_RULE } from './helpers/rfc624MigrationReferenceRules'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const RC = 'modules/resource-catalog/'
const CC = 'modules/code-capability/'
const MOUNTER = RC + 'inbound/http/resourceAclRoutes.ts'
const CAPABILITY_ROUTES = CC + 'inbound/http/capabilityTemplateRoutes.ts'

function read(srcRelative: string): string {
  return readFileSync(join(SRC, srcRelative), 'utf8')
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')

/** Every module specifier named on the syntax tree (imports, re-exports, `import()`, `typeof import()`). */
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
  visit(source)
  return out
}

function targetOf(fromSrcRelative: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

/**
 * What code-capability must not reach (②): resource-catalog outside its exact public and its required-SPI contract
 * (`composition/required-ports`, RFC-294's one sanctioned composition edge), and the emptied routes/.
 */
function capabilityOffender(path: string, specifier: string): boolean {
  const target = targetOf(path, specifier) ?? ''
  return (
    /^routes\//.test(target) ||
    (target.startsWith(RC) &&
      !/^modules\/resource-catalog\/(?:public\/[a-z]+|composition\/required-ports)$/.test(target))
  )
}

describe('RFC-641 ① —— 旧文件不在，routes/ 清空', () => {
  test('routes/resourceAcl.ts 不在，routes/ 下没有文件，共用扫描的规则按路径与前缀覆盖它们', () => {
    expect([...RFC641_OLD]).toEqual(['routes/resourceAcl'])
    expect(RFC641_RULE.oldPrefixes).toEqual(['routes/'])
    expect(existsSync(join(SRC, 'routes/resourceAcl.ts'))).toBe(false)
    expect(walk(join(SRC, 'routes')).map(srcRelative)).toEqual([])
  })

  // RFC-629: this rule's full-corpus scan is registered in architecture/rfc624-migration-reference-guard.test.ts.
})

describe('RFC-641 ② —— 归位', () => {
  test('挂载函数在 resource-catalog 的入站层，由模块根转出', () => {
    expect(read(MOUNTER)).toContain(
      'export function mountAclEndpoints<Row extends AclEndpointRow>(',
    )
    expect(read(RC + 'composition.ts')).toContain(
      "export { mountAclEndpoints } from './inbound/http/resourceAclRoutes'",
    )
    expect(specifiers(MOUNTER, read(MOUNTER))).toContain('../../domain/systemResources')
  })

  test('code-capability 不取 resource-catalog 的内部，挂载函数从依赖取、调用的类型与基路径不变', () => {
    const files = walk(join(SRC, 'modules', 'code-capability')).map(srcRelative)
    expect(files.length).toBeGreaterThan(20)
    for (const path of files) {
      const offenders = specifiers(path, read(path)).filter((specifier) =>
        capabilityOffender(path, specifier),
      )
      expect([path, offenders]).toEqual([path, []])
    }
    const route = read(CAPABILITY_ROUTES)
    expect(route).toContain('const { mountAclEndpoints } = deps')
    expect(route).toContain('readonly mountAclEndpoints: CapabilityTemplateAclMount')
    expect(route).toMatch(
      /mountAclEndpoints\(app, \{\s*type: 'capability_template',\s*base: '\/api\/capability-templates',\s*param: 'id',/,
    )
  })
})

describe('RFC-641 ③ —— 装配', () => {
  test('bootstrap 从模块根具名取挂载函数，放进能力模版路由依赖', () => {
    const path = 'bootstrap/daemonHttpComposition.ts'
    const http = read(path)
    const source = ts.createSourceFile(path, http, ts.ScriptTarget.Latest, true)
    const named = source.statements.flatMap((statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === '@/modules/resource-catalog/composition' &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
        ? statement.importClause.namedBindings.elements.map((element) => element.name.text)
        : [],
    )
    expect(named).toContain('mountAclEndpoints')
    expect(http).toMatch(
      /capabilityTemplates: Object\.freeze\(\{[\s\S]{0,200}?capabilityTemplateAcl,[\s\S]{0,200}?mountAclEndpoints,/,
    )
  })
})

describe('RFC-641 ④ —— 经能力模版路由的注入函数挂出的端点（不需要数据库）', () => {
  beforeEach(() => {
    resetRouteMetaRegistry()
  })

  interface Row {
    readonly id: string
    readonly ownerUserId: string | null
    readonly visibility: 'private' | 'public'
    readonly builtin?: boolean
  }

  const ACL = {
    resourceType: 'capability_template',
    resourceId: 't1',
    ownerUserId: 'owner',
    owner: null,
    visibility: 'private',
    grants: [],
  } as unknown as ResourceAcl

  function actor(source: Actor['source'], permissions: Permission[]): Actor {
    return {
      user: { id: 'u-641', username: 'u', displayName: 'U', role: 'user', status: 'active' },
      source,
      permissions: new Set(permissions),
      ...(source === 'pat' ? { purpose: 'general' as const } : {}),
    }
  }

  const ROWS: Record<string, Row> = {
    t1: { id: 't1', ownerUserId: 'owner', visibility: 'private' },
    hidden: { id: 'hidden', ownerUserId: 'owner', visibility: 'private' },
    builtin: { id: 'builtin', ownerUserId: null, visibility: 'public', builtin: true },
  }
  const READ_WRITE: Permission[] = ['capability-templates:read', 'capability-templates:update']

  /** Mounts the real capability template binding; the injected mount is a spy that forwards to resource-catalog's. */
  function app(
    who: Actor,
    updates: unknown[],
    seen: Parameters<CapabilityTemplateAclMount>[1][] = [],
  ) {
    const target = new Hono()
    const inject: MiddlewareHandler = async (c, next) => {
      c.set(REQUEST_PRINCIPAL_KEY, who)
      await next()
    }
    target.use('*', inject)
    target.onError(errorHandler)
    const acl = {
      load: async (key: string) => ROWS[key] ?? null,
      canView: async (_actor: Actor, row: Row) => row.id !== 'hidden',
      read: async () => ACL,
      update: async (_actor: Actor, _row: Row, body: UpdateResourceAclBody) => {
        updates.push(body)
        return ACL
      },
    }
    const spy: CapabilityTemplateAclMount = (mounted, config) => {
      seen.push(config)
      mountAclEndpoints(mounted, config)
    }
    mountCapabilityTemplateRoutes(target, {
      codeHistoryQueries: { templateUpstream: {} as never },
      capabilityTemplates: {} as never,
      capabilityTemplateAcl: acl,
      mountAclEndpoints: spy,
    })
    return { target, acl }
  }

  async function outcome(response: Response): Promise<[number, string | null]> {
    if (response.status === 200) return [200, null]
    return [response.status, ((await response.json()) as { code?: string }).code ?? null]
  }

  test('路由把自己的四个回调、类型与基路径原样交给注入的挂载函数，只挂一次', () => {
    const seen: Parameters<CapabilityTemplateAclMount>[1][] = []
    const { acl } = app(actor('session', READ_WRITE), [], seen)
    expect(seen).toHaveLength(1)
    const config = seen[0]!
    expect([config.type, config.base, config.param]).toEqual([
      'capability_template',
      '/api/capability-templates',
      'id',
    ])
    expect(config.load).toBe(acl.load)
    expect(config.canView).toBe(acl.canView)
    expect(config.read).toBe(acl.read)
    expect(config.update).toBe(acl.update)
    expect(Object.keys(config).sort()).toEqual([
      'base',
      'canView',
      'load',
      'param',
      'read',
      'type',
      'update',
    ])
  })

  test('读：不存在与不可见同一个缺省 404 码 capability_template-not-found，可见的行返回读取结果', async () => {
    const { target } = app(actor('session', READ_WRITE), [])
    for (const id of ['missing', 'hidden'])
      expect([
        id,
        ...(await outcome(await target.request(`/api/capability-templates/${id}/acl`))),
      ]).toEqual([id, 404, 'capability_template-not-found'])
    const visible = await target.request('/api/capability-templates/t1/acl')
    expect(visible.status).toBe(200)
    expect(await visible.json()).toEqual(JSON.parse(JSON.stringify(ACL)))
  })

  test('写：PAT 被拒、载荷不合法给 acl-invalid、内置行 builtin-readonly、会话的合法载荷交给更新回调', async () => {
    const bodyFor = (id: string) =>
      JSON.stringify({
        visibility: 'public',
        grants: [],
        expectedResourceId: id,
        expectedAclRevision: 0,
      })
    const headers = { 'content-type': 'application/json' }
    const put = (who: Actor, id: string, body: string, updates: unknown[] = []) =>
      app(who, updates).target.request(`/api/capability-templates/${id}/acl`, {
        method: 'PUT',
        body,
        headers,
      })
    expect(await outcome(await put(actor('pat', READ_WRITE), 't1', bodyFor('t1')))).toEqual([
      403,
      'token-forbidden-route',
    ])
    resetRouteMetaRegistry()
    expect(
      await outcome(
        await put(actor('session', READ_WRITE), 't1', JSON.stringify({ visibility: 'nobody' })),
      ),
    ).toEqual([422, 'acl-invalid'])
    resetRouteMetaRegistry()
    const updates: unknown[] = []
    expect(
      await outcome(
        await put(actor('session', READ_WRITE), 'builtin', bodyFor('builtin'), updates),
      ),
    ).toEqual([403, 'builtin-readonly'])
    expect(updates).toEqual([])
    resetRouteMetaRegistry()
    expect(
      await outcome(await put(actor('session', READ_WRITE), 't1', bodyFor('t1'), updates)),
    ).toEqual([200, null])
    expect(updates).toEqual([
      { visibility: 'public', grants: [], expectedResourceId: 't1', expectedAclRevision: 0 },
    ])
  })
})

describe('RFC-641 负对照：本文件的判据认得出伪造的违例', () => {
  test('capabilityOffender：resource-catalog 的内部与 routes/ 都认得出，exact public 与本模块不算', () => {
    const path = CC + 'inbound/http/probe.ts'
    const fabricated = [
      "import { mountAclEndpoints } from '@/modules/resource-catalog/inbound/http/resourceAclRoutes'",
      "import { x } from '../../../resource-catalog/composition'",
      "type Old = typeof import('@/routes/resourceAcl')",
      "import type { Mcp } from '@/modules/resource-catalog/public/types'",
      "import { y } from '../../application/capabilityTemplateOperations'",
      "import type { Port } from '@/modules/resource-catalog/composition/required-ports'",
    ].join('\n')
    expect(
      specifiers(path, fabricated).filter((specifier) => capabilityOffender(path, specifier)),
    ).toEqual([
      '@/modules/resource-catalog/inbound/http/resourceAclRoutes',
      '../../../resource-catalog/composition',
      '@/routes/resourceAcl',
    ])
  })
})
