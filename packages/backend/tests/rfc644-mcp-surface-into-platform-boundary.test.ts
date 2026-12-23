// RFC-644 — MCP 面在 platform（RFC-294 S14 第七步）。锁它的行为：面关闭与打开时各种主体的答复；PAT 的工具清单按权限点过滤，
// 审计与调用句柄收到同一个主体。归位本身由一般规则管（顶层名单、platform 不取模块、no-transport-to-db）。
import { createApplicationWork } from '@/platform/background/applicationWork'
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { Permission } from '@agent-workflow/shared'
import { errorHandler } from '@/platform/http/errorResponse'
import { REQUEST_PRINCIPAL_KEY } from '@/platform/http/requestPrincipal'
import { mountMcpTransport, type McpTokenCallRecord } from '@/platform/mcp/server'
import type { McpPrincipal } from '@/platform/mcp/tools'
// RFC-672: the transport is mounted with the composition root's assembled surface.
import { MCP_TOOL_SURFACE } from './helpers/mcpToolSurface'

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
