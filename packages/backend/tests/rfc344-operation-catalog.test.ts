import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-344 — closed operation catalog and single inbound-root locks.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { Hono } from 'hono'
import type { Permission } from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { createBoundOperationInvoker } from '../src/platform/operations/boundOperationInvoker'
// RFC-672: the tools moved to their owners; the surface (and each tool's binding) is the composition root's assembly.
import { ALL_TOOLS } from './helpers/mcpToolSurface'
import {
  operationDependencies,
  operationId,
  lookupDeclaredHttpOperation,
  registerOperationAlias,
  registerHttpOperationProjection,
  validateOperationCatalogSnapshot,
  type DeclaredHttpOperation,
  type OperationCatalogRouteProjection,
  type OperationCatalogSnapshot,
  type OperationCatalogToolProjection,
  type OperationDescriptorProjection,
} from '../src/platform/operations/catalog'
import type { OperationAlias } from '../src/platform/operations/contracts'
import { defineQueryOperation } from '../src/platform/operations/definitions'
import { invokeOperation, OperationContractViolation } from '../src/platform/operations/invoke'
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '../src/platform/errors/domainErrors'
import { errorHandler } from '../src/platform/http/errorResponse'
import { HTTP_STATUS_BY_CATEGORY } from '../src/platform/http/errorStatus'
import { APP_ERROR_CATEGORIES, type AppErrorCategory } from '../src/platform/errors/errorCategory'
import { registerRouteMiddleware } from '../src/platform/http/routeRegistry'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'
import { registerOperationRoute } from '../src/platform/http/operationRoute'
import {
  AuthorityClaimRegistry,
  DirectAuthorityRuntime,
  DirectOperationContextFactory,
} from '../src/modules/identity-access/application/operationContext'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { composeDevelopmentActivityOperations } from '../src/modules/development-automation/composition/activityOperations'

const ROOT = join(import.meta.dir, '..')

// Route projections are process-global because production owns one daemon
// root. This test deliberately registers synthetic routes, so each case snapshots
// and restores both routeRegistry and OperationCatalog via useScopedRouteRegistry.
beforeEach(() => {
  useScopedRouteRegistry({ reset: true })
})

async function trustedDirectFixture(patScopes: ReadonlyArray<Permission> = []) {
  const registry = new AuthorityClaimRegistry()
  const directAuthority = new DirectAuthorityRuntime(
    {
      resolveCurrentSubject: async (userId) => ({
        userId,
        username: 'rfc344',
        displayName: 'RFC 344',
        role: 'user',
        status: 'active',
        additionalPermissions: [],
        accessRevision: 7,
      }),
    },
    registry,
  )
  const identity = await admitTestDirectAuthority(directAuthority, {
    userId: 'u-rfc344',
    source: 'pat',
    patScopes,
    patPurpose: 'mcp_only',
    patId: 'pat-rfc344',
  })
  if (identity === null) throw new Error('trusted direct fixture was not admitted')
  return {
    directAuthority,
    contexts: new DirectOperationContextFactory({ id: () => 'op-1', now: () => 1 }, registry),
    identity,
  }
}

const declaration = Object.freeze({
  id: operationId('rfc344.read-probe.v1'),
  kind: 'query',
  method: 'GET',
  path: '/api/rfc344-probe',
  implementation: 'compatibility',
} satisfies DeclaredHttpOperation)

const route = Object.freeze({
  kind: 'http',
  operationId: declaration.id,
  operationKind: declaration.kind,
  method: declaration.method,
  path: declaration.path,
  tokenAccess: 'allow',
  permissions: Object.freeze([]),
  publicReason: 'rfc344-test-fixture',
  summary: 'Read the RFC-344 probe',
  legacyHttpAdapter: true,
} satisfies OperationCatalogRouteProjection)

const tool = Object.freeze({
  name: 'rfc344_probe',
  title: 'RFC-344 probe',
  description: 'Pure catalog validation fixture',
  permissions: Object.freeze([]),
  binding: Object.freeze({
    kind: 'mcp-direct',
    toolName: 'rfc344_probe',
    operationId: declaration.id,
  }),
} satisfies OperationCatalogToolProjection)

const snapshot = (overrides: Partial<OperationCatalogSnapshot> = {}): OperationCatalogSnapshot => ({
  declarations: [declaration],
  routes: [route],
  tools: [tool],
  ...overrides,
})

const aliasTargetDeclaration = Object.freeze({
  id: operationId('rfc344.alias-primary.v1'),
  kind: 'query',
  method: 'GET',
  path: '/api/rfc344-alias',
  implementation: 'descriptor',
} satisfies DeclaredHttpOperation)
const aliasDeclaration = Object.freeze({
  ...aliasTargetDeclaration,
  id: operationId('legacy-http.read-rfc344-alias.v1'),
  implementation: 'alias',
} satisfies DeclaredHttpOperation)
const aliasTargetRoute = Object.freeze({
  ...route,
  operationId: aliasTargetDeclaration.id,
  operationKind: aliasTargetDeclaration.kind,
  method: aliasTargetDeclaration.method,
  path: aliasTargetDeclaration.path,
  legacyHttpAdapter: false,
} satisfies OperationCatalogRouteProjection)
const aliasTargetDescriptor = Object.freeze({
  id: aliasTargetDeclaration.id,
  kind: 'query',
  contextKind: 'authenticated-query',
  summary: aliasTargetRoute.summary,
  inputCodec: { name: 'rfc344.alias.input', version: 1 },
  outputCodec: { name: 'rfc344.alias.output', version: 1 },
  publicErrors: ['internal-error'],
  permissions: [],
  publicReason: aliasTargetRoute.publicReason,
} satisfies OperationDescriptorProjection)
const operationAlias = Object.freeze({
  alias: aliasDeclaration.id,
  target: aliasTargetDeclaration.id,
  removeAfter: 'explicit-consumer-zero-decision',
} satisfies OperationAlias)
const aliasSnapshot = (
  overrides: Partial<OperationCatalogSnapshot> = {},
): OperationCatalogSnapshot => ({
  declarations: [aliasTargetDeclaration, aliasDeclaration],
  aliases: [operationAlias],
  descriptors: [aliasTargetDescriptor],
  routes: [aliasTargetRoute],
  tools: [],
  ...overrides,
})

describe('RFC-344 closed operation catalog', () => {
  test('accepts a fully closed declaration / route / tool projection', () => {
    expect(() => validateOperationCatalogSnapshot(snapshot())).not.toThrow()
  })

  test('rejects duplicate ids, unknown dependencies and projection drift', () => {
    const duplicate = Object.freeze({ ...declaration, path: '/api/rfc344-duplicate' })
    expect(() =>
      validateOperationCatalogSnapshot(snapshot({ declarations: [declaration, duplicate] })),
    ).toThrow(/duplicate operation ids/)

    const unknown = operationId('rfc344.unknown-probe.v1')
    expect(() =>
      validateOperationCatalogSnapshot(
        snapshot({
          tools: [
            {
              ...tool,
              binding: { ...tool.binding, operationId: unknown },
            },
          ],
        }),
      ),
    ).toThrow(/unknown operation dependency/)

    expect(() =>
      validateOperationCatalogSnapshot(
        snapshot({ routes: [{ ...route, legacyHttpAdapter: false }] }),
      ),
    ).toThrow(/compatibility projection/)
  })

  test('rejects incomplete or wildcard parameterized bindings', () => {
    const parameterized = (selectors: readonly string[]): OperationCatalogToolProjection => ({
      ...tool,
      binding: {
        kind: 'mcp-parameterized',
        toolName: tool.name,
        cases: selectors.map((selector) => ({ selector, operationId: declaration.id })),
      },
    })
    expect(() =>
      validateOperationCatalogSnapshot(snapshot({ tools: [parameterized(['default'])] })),
    ).toThrow(/wildcard\/default selector/)
    expect(() =>
      validateOperationCatalogSnapshot(snapshot({ tools: [parameterized(['list', 'list'])] })),
    ).toThrow(/duplicate parameterized selector/)
  })

  test('rejects context mismatch, unknown public errors, orphan descriptors and admission drift', () => {
    const descriptorDeclaration = {
      ...declaration,
      implementation: 'descriptor' as const,
    }
    const descriptorRoute = { ...route, legacyHttpAdapter: false }
    const descriptor: OperationDescriptorProjection = {
      id: declaration.id,
      kind: 'query',
      contextKind: 'authenticated-query',
      summary: route.summary,
      inputCodec: { name: 'rfc344.probe.input', version: 1 },
      outputCodec: { name: 'rfc344.probe.output', version: 1 },
      publicErrors: ['internal-error'],
      permissions: [],
      publicReason: route.publicReason,
    }
    const described = (overrides: Partial<OperationCatalogSnapshot> = {}) =>
      snapshot({
        declarations: [descriptorDeclaration],
        descriptors: [descriptor],
        routes: [descriptorRoute],
        ...overrides,
      })

    expect(() =>
      validateOperationCatalogSnapshot(
        described({
          descriptors: [{ ...descriptor, contextKind: 'authenticated-command' }],
        }),
      ),
    ).toThrow(/cannot use context/)
    expect(() =>
      validateOperationCatalogSnapshot(
        described({
          descriptors: [
            {
              ...descriptor,
              publicErrors: ['not-a-public-code'] as OperationDescriptorProjection['publicErrors'],
            },
          ],
        }),
      ),
    ).toThrow(/unknown public errors/)
    expect(() =>
      validateOperationCatalogSnapshot(
        described({
          descriptors: [descriptor, { ...descriptor, id: operationId('rfc344.orphan.v1') }],
        }),
      ),
    ).toThrow(/orphan operation descriptor/)
    expect(() =>
      validateOperationCatalogSnapshot(
        described({ tools: [{ ...tool, permissions: ['tasks:execute'] }] }),
      ),
    ).toThrow(/tool admission does not match/)
  })

  test('keeps compatibility MCP admission presentation-owned until descriptor cutover', () => {
    const protectedCompatibilityRoute: OperationCatalogRouteProjection = {
      kind: route.kind,
      operationId: route.operationId,
      operationKind: route.operationKind,
      method: route.method,
      path: route.path,
      tokenAccess: route.tokenAccess,
      permissions: ['tasks:read'],
      summary: route.summary,
      legacyHttpAdapter: route.legacyHttpAdapter,
    }
    expect(() =>
      validateOperationCatalogSnapshot(
        snapshot({
          routes: [protectedCompatibilityRoute],
        }),
      ),
    ).not.toThrow()
  })

  test('accepts one-hop, same-kind, same-major data-only aliases', () => {
    expect(() => validateOperationCatalogSnapshot(aliasSnapshot())).not.toThrow()
  })

  test('rejects duplicate, one-to-many, unknown and stale aliases', () => {
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({ aliases: [operationAlias, operationAlias] }),
      ),
    ).toThrow(/duplicate operation alias/)
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          aliases: [
            operationAlias,
            { ...operationAlias, target: operationId('rfc344.alias-other.v1') },
          ],
        }),
      ),
    ).toThrow(/one-to-many/)
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          aliases: [{ ...operationAlias, target: operationId('rfc344.alias-unknown.v1') }],
        }),
      ),
    ).toThrow(/unknown operation alias target/)
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          declarations: [
            { ...aliasTargetDeclaration, implementation: 'compatibility' },
            aliasDeclaration,
          ],
          descriptors: [],
          routes: [{ ...aliasTargetRoute, legacyHttpAdapter: true }],
        }),
      ),
    ).toThrow(/stale operation alias target/)
  })

  test('rejects alias cycles, chains, wrong kinds, major drift and owned handlers', () => {
    const chainedAliasId = operationId('legacy-http.read-rfc344-alias-chain.v1')
    const chainedDeclaration = {
      ...aliasDeclaration,
      id: chainedAliasId,
    } satisfies DeclaredHttpOperation
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          declarations: [aliasDeclaration, chainedDeclaration],
          aliases: [
            { ...operationAlias, target: chainedAliasId },
            {
              alias: chainedAliasId,
              target: operationAlias.alias,
              removeAfter: operationAlias.removeAfter,
            },
          ],
          descriptors: [],
          routes: [],
        }),
      ),
    ).toThrow(/operation alias cycle/)
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          declarations: [aliasTargetDeclaration, aliasDeclaration, chainedDeclaration],
          aliases: [
            { ...operationAlias, target: chainedAliasId },
            {
              alias: chainedAliasId,
              target: aliasTargetDeclaration.id,
              removeAfter: operationAlias.removeAfter,
            },
          ],
        }),
      ),
    ).toThrow(/operation alias chain/)
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          declarations: [aliasTargetDeclaration, { ...aliasDeclaration, kind: 'command' }],
        }),
      ),
    ).toThrow(/operation alias kind mismatch/)
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          declarations: [
            aliasTargetDeclaration,
            { ...aliasDeclaration, path: '/api/rfc344-alias-drift' },
          ],
        }),
      ),
    ).toThrow(/operation alias binding mismatch/)

    const majorTwoAlias = operationId('legacy-http.read-rfc344-alias.v2')
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          declarations: [aliasTargetDeclaration, { ...aliasDeclaration, id: majorTwoAlias }],
          aliases: [{ ...operationAlias, alias: majorTwoAlias }],
        }),
      ),
    ).toThrow(/codec major mismatch/)
    expect(() =>
      validateOperationCatalogSnapshot(
        aliasSnapshot({
          descriptors: [
            aliasTargetDescriptor,
            { ...aliasTargetDescriptor, id: operationAlias.alias },
          ],
        }),
      ),
    ).toThrow(/cannot own codec or handler/)
  })

  test('all 54 tools have one exact direct, parameterized, composite or local binding', () => {
    const toolNames = ALL_TOOLS.map((entry) => entry.name).sort()
    const bindingNames = ALL_TOOLS.map((entry) => entry.binding.toolName).sort()
    expect(toolNames).toHaveLength(54)
    expect(bindingNames).toEqual(toolNames)
    for (const binding of ALL_TOOLS.map((entry) => entry.binding)) {
      expect(operationDependencies(binding).length).toBeGreaterThan(0)
      if (binding.kind !== 'mcp-parameterized') continue
      const selectors = binding.cases.map((entry) => entry.selector)
      expect(new Set(selectors).size).toBe(selectors.length)
      expect(selectors).not.toContain('*')
      expect(selectors).not.toContain('default')
    }
  })

  test('legacy declarations keep exact and wildcard route identities distinct', () => {
    const exact = registerHttpOperationProjection({
      method: 'GET',
      path: '/api/rfc344-legacy/:id',
      permissions: [],
      tokenAccess: 'allow',
      summary: 'Read one legacy probe',
    })
    const wildcard = registerHttpOperationProjection({
      method: 'GET',
      path: '/api/rfc344-legacy/:id/*',
      permissions: [],
      tokenAccess: 'allow',
      summary: 'Read a legacy probe path',
    })

    expect(wildcard.operationId).not.toBe(exact.operationId)
    expect(wildcard.operationId).toBe(
      operationId('legacy-http.read-rfc344-legacy-by-id-wildcard.v1'),
    )
  })
})

describe('RFC-344 exact invocation pipeline', () => {
  const operation = (invoke: () => { readonly ok: true }, publicErrors = ['not-found'] as const) =>
    defineQueryOperation({
      id: 'rfc344.invoke-probe.v1',
      summary: 'Invoke pipeline fixture',
      permissions: [],
      publicReason: 'test-only fixture',
      publicErrors,
      inputSchema: z.object({ value: z.string() }).strict(),
      outputSchema: z.object({ ok: z.literal(true) }).strict(),
      invoke,
    })

  test('rejects unknown input fields before invoke and invalid output after invoke', async () => {
    let calls = 0
    await expect(
      invokeOperation(
        operation(() => ({ ok: true })),
        {},
        { value: 'x', extra: true },
      ),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(calls).toBe(0)

    await expect(
      invokeOperation(
        operation(() => {
          calls += 1
          return { ok: true, extra: true }
        }),
        {},
        { value: 'x' },
      ),
    ).rejects.toBeInstanceOf(OperationContractViolation)
    expect(calls).toBe(1)
  })

  test('passes declared error categories and collapses undeclared categories', async () => {
    const notFound = new NotFoundError('probe-not-found', 'missing')
    await expect(
      invokeOperation(
        operation(() => {
          throw notFound
        }),
        {},
        { value: 'x' },
      ),
    ).rejects.toBe(notFound)

    await expect(
      invokeOperation(
        operation(() => {
          throw new ConflictError('probe-conflict', 'conflict')
        }),
        {},
        { value: 'x' },
      ),
    ).rejects.toBeInstanceOf(OperationContractViolation)
  })
})

describe('RFC-344 trusted direct authority', () => {
  test('credential admission mints one branded handle and frozen compatibility projection', async () => {
    const permissions: Permission[] = ['tasks:read']
    const { directAuthority, identity } = await trustedDirectFixture(permissions)
    const authority = identity.actor
    permissions.splice(0)

    expect(Object.isFrozen(authority)).toBe(true)
    expect(Object.isFrozen(authority.user)).toBe(true)
    expect(authority.userId).toBe('u-rfc344')
    expect(authority.permissions.has('tasks:read')).toBe(true)
    expect(authority.purpose).toBe('mcp_only')
    expect(authority.authorityRevision).toBe(7)
    expect(directAuthority.authorityForLegacyProjection(authority)).toBe(identity.authority)
  })
})

describe('RFC-344 direct bound handler invocation', () => {
  test('resolves an alias to the primary bound handler without a second binding', async () => {
    const app = new Hono()
    let calls = 0
    const descriptor = defineQueryOperation({
      id: 'rfc344.bound-alias-target.v1',
      summary: 'Bound alias target fixture',
      permissions: [],
      publicReason: 'test-only fixture',
      publicErrors: ['internal-error'],
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ calls: z.number().int().positive() }).strict(),
      invoke: () => ({ calls: ++calls }),
    })
    registerOperationRoute(app, {
      descriptor,
      method: 'GET',
      path: '/api/rfc344-bound-alias',
      tokenAccess: 'allow',
      decode: () => ({}),
      context: () => ({}),
      encode: (context, output) => context.json(output),
    })
    const alias = operationId('legacy-http.read-rfc344-bound-alias.v1')
    registerOperationAlias({
      alias,
      target: descriptor.id,
      removeAfter: 'explicit-consumer-zero-decision',
    })
    const actor = {
      user: { id: 'u-rfc344', role: 'admin', status: 'active' },
      source: 'daemon',
      permissions: new Set(),
    } as unknown as Actor
    const invoke = createBoundOperationInvoker(app, actor)

    await expect(invoke(alias)).resolves.toMatchObject({ body: { calls: 1 } })
    await expect(invoke(descriptor.id)).resolves.toMatchObject({ body: { calls: 2 } })
  })

  test('calls the registered handler chain by id without entering Hono routing', async () => {
    const app = new Hono()
    app.use('*', () => {
      throw new Error('global Hono dispatch must not run')
    })
    useScopedRouteRegistry().registerRoute(
      app,
      {
        method: 'POST',
        path: '/api/rfc344-bound/:id',
        permissions: [],
        publicReason: 'test-only fixture',
        tokenAccess: 'allow',
        summary: 'Direct bound handler fixture',
      },
      async (context) =>
        context.json({
          id: context.req.param('id'),
          query: context.req.query('q'),
          body: await context.req.json(),
        }),
    )
    const operation = lookupDeclaredHttpOperation('POST', '/api/rfc344-bound/:id')
    expect(operation).toBeDefined()
    const { directAuthority, identity } = await trustedDirectFixture()
    const authority = directAuthority.authenticatedAuthorityForLegacyProjection(
      identity.actor as Actor,
    )
    const result = await createBoundOperationInvoker(app, authority)(operation!.id, {
      params: { id: 'a/b' },
      query: { q: 'value' },
      body: { exact: true },
    })
    expect(result).toEqual({
      status: 200,
      body: { id: 'a/b', query: 'value', body: { exact: true } },
      auditSnapshot: undefined,
    })
  })

  test('preserves route-owned middleware without entering the HTTP router', async () => {
    const app = new Hono()
    const order: string[] = []
    registerRouteMiddleware(app, '/api/rfc344-owned/:id/*', async (_context, next) => {
      order.push('middleware')
      await next()
    })
    useScopedRouteRegistry().registerRoute(
      app,
      {
        method: 'GET',
        path: '/api/rfc344-owned/:id/detail',
        permissions: [],
        publicReason: 'rfc344-test-fixture',
        tokenAccess: 'allow',
        summary: 'Route-owned middleware fixture',
      },
      (context) => {
        order.push('handler')
        return context.json({ id: context.req.param('id') })
      },
    )
    const operation = lookupDeclaredHttpOperation('GET', '/api/rfc344-owned/:id/detail')!
    const actor = {
      user: { id: 'u-rfc344', role: 'admin', status: 'active' },
      source: 'daemon',
      permissions: new Set(),
    } as unknown as Actor
    const result = await createBoundOperationInvoker(app, actor)(operation.id, {
      params: { id: 'owned' },
    })
    expect(order).toEqual(['middleware', 'handler'])
    expect(result.body).toEqual({ id: 'owned' })
  })

  test('preserves the error wire of every category on both adapters', async () => {
    const app = new Hono()
    useScopedRouteRegistry().registerRoute(
      app,
      {
        method: 'GET',
        path: '/api/rfc344-error/:category',
        permissions: [],
        publicReason: 'rfc344-test-fixture',
        tokenAccess: 'allow',
        summary: 'Error parity fixture',
      },
      (context) => {
        const category = context.req.param('category') as AppErrorCategory
        throw new DomainError(`probe-${category}`, `probe ${category}`, category, {
          category,
        })
      },
    )
    app.onError(errorHandler)
    const operation = lookupDeclaredHttpOperation('GET', '/api/rfc344-error/:category')!
    const actor = {
      user: { id: 'u-rfc344', role: 'admin', status: 'active' },
      source: 'daemon',
      permissions: new Set(),
    } as unknown as Actor
    const invoke = createBoundOperationInvoker(app, actor)

    for (const category of APP_ERROR_CATEGORIES) {
      const http = await app.request(`/api/rfc344-error/${category}`)
      const direct = await invoke(operation.id, { params: { category } })
      expect(http.status).toBe(HTTP_STATUS_BY_CATEGORY[category])
      expect(direct.status).toBe(HTTP_STATUS_BY_CATEGORY[category])
      expect(direct.body).toEqual(await http.json())
    }
  })
})

describe('RFC-344 bootstrap-owned development activity participant', () => {
  // RFC-359 W11：这条用例原来锁的是「bind 之前 fail-closed、且只接受一次 bind」。
  // 那个可空槽已经拆掉——worker 现在是 `composeDevelopmentActivityOperations` 的必填实参，
  // 「还没装配」与「被第二次 bind 静默覆盖」两种状态都不再可表达（前者是编译错误 TS2554，
  // 后者没有 bind 可调）。RFC-344 真正要锁的那半——**装配归 bootstrap、operations 就地
  // 落到交进来的那台 worker 上**——原样保留在下面。
  test('operations run against exactly the worker handed in at composition', async () => {
    const operations = composeDevelopmentActivityOperations({
      publishOneChannelResult: async () => 'idle',
      runOneOutbox: async () => 'idle',
      dispatchOneReaction: async () => 'idle',
      pumpOneDelivery: async () => false,
      planOneReaction: async () => null,
      inspectOneExecution: async () => 'completed',
    })

    await expect(operations.runOneWorkerCycle()).resolves.toEqual({
      activity: 'execution',
      state: 'completed',
    })

    // 另一台 worker 交进来就是另一份 operations——没有共享的可变槽把两者串在一起。
    const otherOperations = composeDevelopmentActivityOperations({
      publishOneChannelResult: async () => 'completed',
      runOneOutbox: async () => 'idle',
      dispatchOneReaction: async () => 'idle',
      pumpOneDelivery: async () => false,
      planOneReaction: async () => null,
      inspectOneExecution: async () => 'idle',
    })
    await expect(otherOperations.runOneWorkerCycle()).resolves.toEqual({
      activity: 'channel',
      state: 'completed',
    })
    await expect(operations.runOneWorkerCycle()).resolves.toEqual({
      activity: 'execution',
      state: 'completed',
    })
  })
})

describe('RFC-344 single inbound root source locks', () => {
  test('the legacy dispatcher and private Hono root cannot return', () => {
    expect(existsSync(join(ROOT, 'src/mcp/dispatch.ts'))).toBe(false)
    expect(existsSync(join(ROOT, 'src/platform/operations/httpOperationInvoker.ts'))).toBe(false)

    const server = readFileSync(join(ROOT, 'src/platform/mcp/server.ts'), 'utf8')
    expect(server).not.toContain("from '@/bootstrap/")
    expect(server).not.toContain('mountApiRoutes')
    expect(server).not.toContain('createApp(')
    expect(server).not.toContain('new Hono')
    expect(server).not.toContain('app.request(')

    const invoker = readFileSync(
      join(ROOT, 'src/platform/operations/boundOperationInvoker.ts'),
      'utf8',
    )
    expect(invoker).not.toContain('.request(')
    expect(invoker).not.toContain('mountApiRoutes')
    expect(invoker).toContain('registerBoundOperationHandler')
    expect(invoker).toContain('registerBoundOperationMiddleware')

    const tasks = readFileSync(
      join(ROOT, 'src/modules/task-execution/inbound/http/taskRoutes.ts'),
      'utf8',
    )
    expect(tasks).not.toContain("app.use('/api/tasks/:id")
    expect(tasks.match(/registerRouteMiddleware\s*\(/g)).toHaveLength(2)
  })

  test('tool handlers cannot select HTTP methods or URL templates', () => {
    // RFC-672: the handlers live with their owners (`modules/<owner>/inbound/mcp/`; RFC-719 moved development-automation's
    // there from `infrastructure/mcp/`); refs come from the owners' `operationRefs.ts`, so no tool file spells a method or
    // a path. The scan still enumerates `infrastructure/mcp/` so a tool put back there is checked too.
    const modules = join(ROOT, 'src/modules')
    const files = [
      'src/platform/mcp/tools.ts',
      ...readdirSync(modules).flatMap((context) =>
        ['inbound', 'infrastructure'].flatMap((layer) => {
          const dir = join(modules, context, layer, 'mcp')
          return existsSync(dir)
            ? readdirSync(dir).map((name) => `src/modules/${context}/${layer}/mcp/${name}`)
            : []
        }),
      ),
    ]
    expect(files).toContain(
      'src/modules/development-automation/inbound/mcp/graphLimitationTools.ts',
    )
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) {
      const tools = readFileSync(join(ROOT, file), 'utf8')
      expect([file, tools.includes('ctx.dispatch')]).toEqual([file, false])
      expect([file, /path:\s*['"]\/api\//.test(tools)]).toEqual([file, false])
      expect([file, /method:\s*['"](?:GET|POST|PUT|PATCH|DELETE)['"]/.test(tools)]).toEqual([
        file,
        false,
      ])
    }
  })

  test('API docs read only the operation projections', () => {
    const docs = readFileSync(join(ROOT, 'src/platform/operations/apiDocs.ts'), 'utf8')
    // RFC-640: the route registry moved into platform/http, next to the docs; any spelling of the import counts.
    expect(docs).not.toMatch(/from '[^']*routeRegistry'/)
    // RFC-644: any spelling of the MCP tool table (it sits next door in platform/ now, so `../mcp/tools` would also reach it).
    expect(docs).not.toMatch(/from '[^']*mcp\/tools'/)
    expect(docs).toContain("from '@/platform/operations/catalog'")
  })

  test('development pilots receive trusted authority and the daemon composes one automation root', () => {
    for (const relative of [
      'src/modules/development-automation/application/activityOperations.ts',
      'src/modules/development-automation/application/configOperations.ts',
      'src/modules/development-automation/application/missionOperations.ts',
    ]) {
      // RFC-642: the request actor is the context's own port alias now (the legacy `@/auth/actor` is gone); the
      // pilots still receive only the trusted authority, never the actor.
      expect(readFileSync(join(ROOT, relative), 'utf8')).not.toMatch(/from '[^']*ports\/actor'/)
    }

    // RFC-640: the authority helpers left routes/; the composed operation authority is a method of identity-access's
    // DirectAuthorityBinding, implemented next to the projection lookup, and the MCP door calls it.
    const authority = readFileSync(
      join(ROOT, 'src/modules/identity-access/application/operationContext.ts'),
      'utf8',
    )
    expect(authority).not.toContain('authorityFromAuthenticatedPrincipal')
    expect(authority).toContain('authorityForLegacyProjection')
    expect(authority).toContain(
      'return this.legacyProjectionForAuthority(this.authorityForLegacyProjection(projection))',
    )

    const server = readFileSync(join(ROOT, 'src/bootstrap/httpApplication.ts'), 'utf8')
    expect(server).toContain(
      'deps.core.identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(',
    )
    const http = readFileSync(join(ROOT, 'src/bootstrap/daemonHttpComposition.ts'), 'utf8')
    expect(http).toContain('appHome: input.appHome')
    expect(http).not.toContain('dirname(runtimeDeps.configPath)')

    const start = readDaemonGraphSource()
    expect(start.match(/composeDaemonDevelopmentAutomationModules\s*\(/g)).toHaveLength(1)
    expect(start).toContain('developmentAutomation: developmentAutomationModules,')

    expect(http).toContain('const developmentMissions = developmentAutomation.missionOperations')
    const bundle = readFileSync(
      join(ROOT, 'src/bootstrap/daemonModules/developmentAutomation.ts'),
      'utf8',
    )
    expect(bundle).toContain('composeDevelopmentMissionOperations({')
    expect(bundle).toContain('automation,')

    const missionComposition = readFileSync(
      join(ROOT, 'src/modules/development-automation/composition/missionOperations.ts'),
      'utf8',
    )
    // RFC-497: the Mission operations use case moved to application; composition passes the bootstrap participant on.
    const missionHandlers = readFileSync(
      join(ROOT, 'src/modules/development-automation/application/missionOperationHandlers.ts'),
      'utf8',
    )
    expect(missionComposition).toContain('readonly automation: DevelopmentAutomationModule')
    expect(missionComposition).toContain('automation: deps.automation,')
    expect(missionHandlers).toContain('const automation = deps.automation')
    for (const source of [missionComposition, missionHandlers]) {
      expect(source).not.toContain('composeDevelopmentAutomation(')
      expect(source).not.toMatch(
        /from '@\/modules\/(?:integration|source-control|task-execution)\//,
      )
    }

    const configComposition = readFileSync(
      join(ROOT, 'src/modules/development-automation/composition/configOperations.ts'),
      'utf8',
    )
    expect(configComposition).toContain('developmentAdapter: DevelopmentConfigResourceOperations')
    expect(configComposition).not.toContain("from '@/modules/integration/")

    // RFC-509: the wake itself (find the mission, record the hint, drive it) is application code; the composition
    // file keeps the assembly entry that hands it the execution-reference reader and the Mission persistence.
    const terminalObserver = readFileSync(
      join(ROOT, 'src/modules/development-automation/composition/executionTerminalObserver.ts'),
      'utf8',
    )
    const terminalWake = readFileSync(
      join(ROOT, 'src/modules/development-automation/application/executionTerminalObserver.ts'),
      'utf8',
    )
    expect(terminalObserver).toContain('missionIdOfExecutionRef')
    expect(terminalWake).toContain('recordWakeHint')
    for (const source of [terminalObserver, terminalWake])
      expect(source).not.toContain("from '@/modules/task-execution/")

    const adapterComposition = readFileSync(
      join(ROOT, 'src/modules/integration/composition/developmentAdapterConfigOperations.ts'),
      'utf8',
    )
    expect(adapterComposition).toContain('composeDevelopmentAdapterConfigOperations')
    expect(adapterComposition).not.toContain("from '@/modules/development-automation/")
    // RFC-502: the operations moved to integration's application; the no-DA rule follows them.
    const adapterOperations = readFileSync(
      join(ROOT, 'src/modules/integration/application/developmentAdapterConfigOperations.ts'),
      'utf8',
    )
    expect(adapterOperations).toContain('createDevelopmentAdapterConfigOperations')
    expect(adapterOperations).not.toContain("from '@/modules/development-automation/")
  })

  test('pilot transport adapters depend on the narrow database port, not the composition root', () => {
    const routeContracts = new Map([
      // RFC-579: the development config HTTP binding moved into development-automation's inbound layer.
      [
        'src/modules/development-automation/inbound/http/developmentConfigRoutes.ts',
        'DevelopmentConfigOperations',
      ],
      // RFC-436: the digital-employee HTTP binding lives in its module's inbound adapter.
      [
        'src/modules/digital-employee/inbound/http/digitalEmployeeRoutes.ts',
        'DigitalEmployeeRoutePersistence',
      ],
      // RFC-641: the ACL endpoint mount moved into resource-catalog's inbound layer.
      ['src/modules/resource-catalog/inbound/http/resourceAclRoutes.ts', 'AclEndpointConfig'],
    ])
    for (const [relative, contract] of routeContracts) {
      const source = readFileSync(join(ROOT, relative), 'utf8')
      expect(source).not.toContain("from '@/bootstrap/")
      expect(source).not.toContain('AppDeps')
      expect(source).not.toContain('DbClient')
      expect(source).toContain(contract)
    }
  })
})
