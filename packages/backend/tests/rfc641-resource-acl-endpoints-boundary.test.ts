// RFC-641 — 资源授权端点由 resource-catalog 的一个挂载函数给出（RFC-294 S14 第四步）。锁它的行为：每类资源原样交出自己的回调、类型与基路径，
// 只挂一次；读与写各种答复。归位本身由一般规则管（顶层名单、RFC-376 的跨模块门）。
import { beforeEach, describe, expect, test } from 'bun:test'
import { Hono, type MiddlewareHandler } from 'hono'
import type { Permission, ResourceAcl, UpdateResourceAclBody } from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { errorHandler } from '@/platform/http/errorResponse'
import { REQUEST_PRINCIPAL_KEY } from '@/platform/http/requestPrincipal'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'
import { mountAclEndpoints } from '@/modules/resource-catalog/composition'
import { mountCapabilityTemplateRoutes } from '@/modules/development-automation/composition'
import type { CapabilityTemplateAclMount } from '@/modules/development-automation/inbound/http/capabilityTemplateRoutes'

describe('RFC-641 ④ —— 经能力模版路由的注入函数挂出的端点（不需要数据库）', () => {
  beforeEach(() => {
    useScopedRouteRegistry({ reset: true })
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
      templateUpstream: {} as never,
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
    useScopedRouteRegistry({ reset: true })
    expect(
      await outcome(
        await put(actor('session', READ_WRITE), 't1', JSON.stringify({ visibility: 'nobody' })),
      ),
    ).toEqual([422, 'acl-invalid'])
    useScopedRouteRegistry({ reset: true })
    const updates: unknown[] = []
    expect(
      await outcome(
        await put(actor('session', READ_WRITE), 'builtin', bodyFor('builtin'), updates),
      ),
    ).toEqual([403, 'builtin-readonly'])
    expect(updates).toEqual([])
    useScopedRouteRegistry({ reset: true })
    expect(
      await outcome(await put(actor('session', READ_WRITE), 't1', bodyFor('t1'), updates)),
    ).toEqual([200, null])
    expect(updates).toEqual([
      { visibility: 'public', grants: [], expectedResourceId: 't1', expectedAclRevision: 0 },
    ])
  })
})
