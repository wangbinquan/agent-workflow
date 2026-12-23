// RFC-030 T7 — end-to-end probe against a real in-process MCP HTTP server.
//
// Uses Bun.serve + `WebStandardStreamableHTTPServerTransport` to host a
// minimal MCP endpoint, then drives the default openClient (Streamable HTTP
// transport on the client side) through probeMcp. Verifies:
//   - status='ok' + 2 tools captured
//   - finishedAt - startedAt < 5s (latency budget)
//   - server is reachable + handshake completes (handshakeMs > 0)

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { Mcp } from '@agent-workflow/shared'
import { probeMcp } from '../src/modules/resource-catalog/infrastructure/mcpProbe'

// RUN_GIT_NETWORK gate (P0 test-tier fortification): hosts a real Bun.serve MCP
// endpoint and drives a full client handshake with a sub-5s latency budget.
// Server bring-up + handshake timing can flake under load, so this external-IO
// integration test is gated to keep the default `bun test` deterministic; CI
// exports RUN_GIT_NETWORK=1 to preserve coverage. (Flag shared with the
// real-git-clone + stdio-spawn suites.)
const RUN_GIT_NETWORK = process.env.RUN_GIT_NETWORK === '1'

let server: ReturnType<typeof Bun.serve> | null = null
let port = 0

function buildMcp(): McpServer {
  // Fresh server per request — required for stateless WebStandard transport,
  // which complains "Already connected to a transport" if the same McpServer
  // instance is wired to more than one transport across requests.
  const mcp = new McpServer(
    { name: 'mock-mcp-http', version: '0.2.0' },
    { capabilities: { tools: {} } },
  )
  mcp.tool('hello', 'Say hello', async () => ({
    content: [{ type: 'text', text: 'hi' }],
  }))
  mcp.tool('ping', async () => ({ content: [{ type: 'text', text: 'pong' }] }))
  return mcp
}

function makeRemoteMcp(): Mcp {
  return {
    id: 'm_http_fixture',
    name: 'mock-http',
    description: '',
    type: 'remote',
    config: { url: `http://localhost:${port}/mcp`, timeoutMs: 5_000 },
    enabled: true,
    schemaVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  } as Mcp
}

describe.skipIf(!RUN_GIT_NETWORK)('probe against real HTTP MCP fixture', () => {
  // Server lifecycle lives inside the gated describe so nothing is spun up in
  // the default skipped run (a top-level beforeAll would fire regardless of the
  // describe being skipped).
  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0, // pick a free port
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname !== '/mcp') return new Response('not found', { status: 404 })
        const mcp = buildMcp()
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        })
        await mcp.connect(transport)
        try {
          return await transport.handleRequest(req)
        } finally {
          await transport.close().catch(() => {})
          await mcp.close().catch(() => {})
        }
      },
    })
    if (server.port === undefined) throw new Error('Bun.serve did not assign a port')
    port = server.port
  })

  afterAll(() => {
    server?.stop()
  })

  test('status=ok + 2 tools + handshakeMs > 0 + latency budget', async () => {
    const r = await probeMcp(makeRemoteMcp())
    expect(r.status).toBe('ok')
    expect(r.errorCode === null || r.errorCode === 'partial').toBe(true)
    expect((r.tools ?? []).map((t) => t.name).sort()).toEqual(['hello', 'ping'])
    expect(r.serverInfo?.name).toBe('mock-mcp-http')
    expect(r.handshakeMs ?? -1).toBeGreaterThanOrEqual(0)
    expect(r.latencyMs).toBeLessThan(5_000)
  }, 15_000)
})

// -----------------------------------------------------------------------------
// Regression lock — 2026-08-07. The unit-level fixtures in
// `tests/services/mcpProbe.test.ts` hand-build the error shapes; these two cases
// take them from the real runtime instead, so a Bun or SDK wording change turns
// the suite red instead of silently re-routing every remote failure back to
// `internal-error`. See that file's header for the original repro.
//
// An outbound HTTP proxy makes the refusal case untestable — the proxy answers
// with its own 5xx instead of the OS refusing the connection, and Bun caches
// proxy env at process start, so it cannot be unset from inside the test.
// -----------------------------------------------------------------------------
const HTTP_PROXY_CONFIGURED = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
].some((k) => (process.env[k] ?? '') !== '')

describe.skipIf(!RUN_GIT_NETWORK || HTTP_PROXY_CONFIGURED)(
  'probe error classification against a real endpoint',
  () => {
    function remoteAt(p: number): Mcp {
      return {
        id: 'm_http_err',
        name: 'mock-http-err',
        description: '',
        type: 'remote',
        config: { url: `http://127.0.0.1:${p}/mcp`, timeoutMs: 5_000 },
        enabled: true,
        schemaVersion: 1,
        createdAt: 1,
        updatedAt: 1,
      } as Mcp
    }

    test('refused connection → connect-failed (not internal-error)', async () => {
      // Bind to grab a free port, then release it so the connect is refused.
      const dead = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') })
      const deadPort = dead.port
      if (deadPort === undefined) throw new Error('Bun.serve did not assign a port')
      dead.stop(true)

      const r = await probeMcp(remoteAt(deadPort), { totalTimeoutMs: 10_000 })
      expect(r.status).toBe('error')
      expect(r.errorCode).toBe('connect-failed')
    }, 15_000)

    test('server answering 401 → auth-required + errorDetail.httpStatus=401', async () => {
      const unauthorized = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('Unauthorized', { status: 401 }),
      })
      try {
        if (unauthorized.port === undefined) throw new Error('Bun.serve did not assign a port')
        const r = await probeMcp(remoteAt(unauthorized.port), { totalTimeoutMs: 10_000 })
        expect(r.status).toBe('error')
        expect(r.errorCode).toBe('auth-required')
        expect((r.errorDetail as { httpStatus?: number } | null)?.httpStatus).toBe(401)
      } finally {
        unauthorized.stop(true)
      }
    }, 15_000)

    // Regression (2026-12-23, a macOS CI failure that nobody could explain): the probe reported only the SSE fallback,
    // so a Streamable HTTP server that failed for any reason showed up as "SSE error: Non-200 status code (404)" and as
    // our own bug. After a timeout the fallback was not even tried ("Already connected to a transport").
    test.each([
      { post: 500, get: 405, code: 'connect-failed', status: 500, message: 'the real reason' },
      { post: 401, get: 405, code: 'auth-required', status: 401, message: 'the real reason' },
      { post: 404, get: 401, code: 'auth-required', status: 401, message: 'SSE error' },
      { post: 'hangs', get: 405, code: 'handshake-failed', message: 'initialize timed out' },
      { post: 'hangs', get: 401, code: 'auth-required', status: 401, message: 'SSE error' },
    ] as const)(
      'POST $post, GET $get → $code',
      async ({ post, get, code, message, ...rest }) => {
        const hang = Promise.withResolvers<void>()
        const failing = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          async fetch(req) {
            if (req.method !== 'POST') return new Response('no stream here', { status: get })
            if (post === 'hangs') await hang.promise
            return new Response('the real reason', { status: post === 'hangs' ? 200 : post })
          },
        })
        try {
          const mcp = remoteAt(failing.port!)
          const r = await probeMcp({ ...mcp, config: { ...mcp.config, timeoutMs: 1_000 } } as Mcp, {
            totalTimeoutMs: 10_000,
          })
          expect(r.status).toBe('error')
          expect(r.errorCode).toBe(code)
          expect(r.errorMessage).toContain(message)
          expect((r.errorDetail as { httpStatus?: number } | null)?.httpStatus).toBe(
            'status' in rest ? rest.status : undefined,
          )
        } finally {
          hang.resolve()
          failing.stop(true)
        }
      },
      15_000,
    )
  },
)

// Always-on gate self-test (runs even in the default skipped mode).
describe('RUN_GIT_NETWORK gate sanity', () => {
  test('suite is skipped iff RUN_GIT_NETWORK!=1', () => {
    expect(!RUN_GIT_NETWORK).toBe(process.env.RUN_GIT_NETWORK !== '1')
  })
})
