// RFC-734 — the steps around the routes of the HTTP application: their order, and the decisions that left `server.ts`.
//
// Why it exists: `server.ts` was one closure, and part of what it decided was seen by end-to-end tests alone (the request
// log, through `e2e/route-journal.ts`) or by nothing (the page's `/api/` and `/ws/` branch; a frozen source leaving no
// token-call record was a match on the source text). RFC-734 split it into the assembly (`bootstrap/httpApplication.ts`),
// the platform's HTTP mechanisms (`platform/http/{requestLog,unmatchedRequest}.ts`) and identity-access's bindings
// (`inbound/http/{tokenCallRecord,whoamiRoute}.ts`). The order and each decision are pinned here, in process and without a
// database (the records themselves, on both engines: `rfc247-token-audit.test.ts`):
// ① the order of the steps, from the application's own table;
// ② one log line per request, whoever answered it;
// ③ the public routes answer before any identity exists;
// ④ which answered requests leave a token-call record;
// ⑤ `GET /api/whoami` states the identity of the request;
// ⑥ the JSON 404, and the embedded page, which takes neither an API nor a socket path.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { createHttpRequestApp, type HttpRequestAppDeps } from '@/bootstrap/httpApplication'
import type { DirectAuthorityIdentity } from '@/modules/identity-access/public/participants'
import { UnauthorizedError } from '@/platform/errors/domainErrors'
import { captureDeleteSnapshot } from '@/platform/http/deleteSnapshot'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { registerRoute } from '@/platform/http/routeRegistry'
import { createEmbeddedPageHandler } from '@/platform/http/unmatchedRequest'
import {
  configureLogger,
  resetLoggerForTest,
  setLoggerStdoutWriterForTest,
} from '@/platform/logging/logger'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'

type Source = 'session' | 'pat' | 'daemon'
type TokenCall = Parameters<HttpRequestAppDeps['core']['tokenCallAudit']['record']>[0]

const actorOf = (source: Source) => ({
  user: {
    id: `u-${source}`,
    username: `name-${source}`,
    displayName: `Display ${source}`,
    role: 'manager',
    status: 'active',
  },
  source,
  permissions: new Set(),
  ...(source === 'pat' ? { patId: 'pat-1', purpose: 'general' } : {}),
})

/** The application over stubs: `X-As` names the credential, no header is refused, `/api/open` needs none. */
function application(options: { readonly writable?: () => boolean } = {}) {
  const calls: TokenCall[] = []
  const app = createHttpRequestApp({
    authentication: {
      async authenticate(request) {
        if (request.path === '/api/open') return { kind: 'public' }
        const as = request.header('X-As')
        if (as === null) throw new UnauthorizedError('no credential')
        return {
          kind: 'authenticated',
          identity: { actor: actorOf(as as Source) } as unknown as DirectAuthorityIdentity,
        }
      },
    },
    core: {
      tokenCallAudit: {
        async record(call: TokenCall) {
          calls.push(call)
        },
      },
      sourceWriteWindow: { writable: options.writable ?? (() => true) },
    } as unknown as HttpRequestAppDeps['core'],
    publicRoutes: {
      // Under /api/ on purpose: only its place in front of the authentication lets it answer without a credential.
      health: (routes: Hono) => void routes.get('/api/health', (c) => c.json({ step: 'health' })),
      wellKnown: (routes: Hono) => void routes.get('/.well-known/probe', (c) => c.json({})),
      webhookIngress: (routes: Hono) => void routes.post('/webhooks/probe', (c) => c.json({})),
      crewStationEvents: (routes: Hono) => void routes.post('/events/probe', (c) => c.json({})),
    },
    frontendMarker: null,
    mountApi(routes) {
      registerRoute(
        routes,
        {
          method: 'DELETE',
          path: '/api/probes/:id',
          permissions: [],
          publicReason: 'fixture route',
          tokenAccess: 'allow',
          summary: 'fixture',
        },
        (c) => {
          const actor = requestPrincipalOf(c)
          captureDeleteSnapshot(c, actor, { id: c.req.param('id') })
          return c.json({ ok: true }, 202)
        },
      )
      routes.get('/api/open', (c) => c.json({ step: 'open' }))
      routes.post('/api/mcp', (c) => c.json({ step: 'mcp' }))
      routes.get('/api/broken', () => {
        throw new Error('fixture failure')
      })
      routes.get('/api/slow', async (c) => {
        await Bun.sleep(40)
        return c.json({})
      })
    },
  })
  const request = (path: string, as?: Source, method = 'GET') =>
    app.request(path, { method, headers: as === undefined ? {} : { 'X-As': as } })
  return { app, calls, request }
}

let lines: string[]

beforeEach(() => {
  useScopedRouteRegistry({ reset: true })
  lines = []
  configureLogger({ level: 'debug' })
  setLoggerStdoutWriterForTest((line) => {
    lines.push(line)
  })
})
afterEach(() => {
  resetLoggerForTest()
})

/** The request lines, without their clock: `METHOD path status`. */
const requestLines = (): string[] =>
  lines
    .filter((line) => line.includes('[http]') && / req\b/.test(line))
    .map((line) => {
      const field = (name: string): string =>
        new RegExp(`\\b${name}=(\\S+)`).exec(line)?.[1] ?? `no ${name}`
      expect(field('ms')).toMatch(/^\d+$/)
      return `${field('method')} ${field('path')} ${field('status')}`
    })

const NOT_FOUND = (path: string) => ({
  ok: false,
  code: 'route-not-found',
  message: `no route for ${path}`,
})

describe('RFC-734 ① — the order of the steps', () => {
  test('log, public routes, authentication, token-call record, whoami, then the API routes', () => {
    const { app } = application()
    expect(app.routes.map((route) => `${route.method} ${route.path}`)).toEqual([
      'ALL /*',
      'GET /api/health',
      'GET /.well-known/probe',
      'POST /webhooks/probe',
      'POST /events/probe',
      'ALL /api/*',
      'ALL /api/*',
      ...app.routes
        .filter((route) => route.path === '/api/whoami')
        .map((route) => `${route.method} ${route.path}`),
      ...app.routes
        .filter((route) => route.path === '/api/probes/:id')
        .map((route) => `${route.method} ${route.path}`),
      'GET /api/open',
      'POST /api/mcp',
      'GET /api/broken',
      'GET /api/slow',
    ])
    expect(app.routes.filter((route) => route.path === '/api/whoami').length).toBeGreaterThan(0)
  })
})

describe('RFC-734 ② — the request log', () => {
  test('one debug line per request, with the status it got: a public route, a refusal, a route, a failure, a 404', async () => {
    const { request } = application()
    await request('/api/health')
    await request('/api/whoami')
    await request('/api/whoami', 'session')
    await request('/api/probes/7', 'pat', 'DELETE')
    await request('/api/broken', 'session')
    await request('/nowhere')
    expect(requestLines()).toEqual([
      'GET /api/health 200',
      'GET /api/whoami 401',
      'GET /api/whoami 200',
      'DELETE /api/probes/7 202',
      'GET /api/broken 500',
      'GET /nowhere 404',
    ])
  })

  test('the line says how long the answer took, the route behind it included', async () => {
    const { request } = application()
    await request('/api/slow', 'session')
    expect(requestLines()).toEqual(['GET /api/slow 200'])
    // A timer may fire a little early; nothing else in this file takes a tenth of it.
    expect(Number(/\bms=(\d+)/.exec(lines.join('\n'))?.[1])).toBeGreaterThanOrEqual(30)
  })

  test('the daemon’s default level (info) writes none of them', async () => {
    const { request } = application()
    configureLogger({ level: 'info' })
    await request('/api/health')
    await request('/nowhere')
    expect(requestLines()).toEqual([])
  })
})

describe('RFC-734 ③ — the public routes', () => {
  test('they answer without a credential, also under /api/; what stands behind the authentication does not', async () => {
    const { request } = application()
    expect((await request('/api/health')).status).toBe(200)
    expect((await request('/api/probes/7', undefined, 'DELETE')).status).toBe(401)
    expect((await request('/api/nowhere')).status).toBe(401)
    // The adapter itself may call a path behind it public (the login routes): no identity, but an answer.
    expect((await request('/api/open')).status).toBe(200)
  })
})

describe('RFC-734 ④ — which requests leave a token-call record', () => {
  test('a token call, with the status it got and the row its delete captured', async () => {
    const { calls, request } = application()
    await request('/api/probes/7', 'pat', 'DELETE')
    await request('/api/broken', 'pat')
    await request('/api/nowhere', 'pat')
    expect(calls.map(({ actor, ...call }) => ({ ...call, patId: actor.patId }))).toEqual([
      {
        channel: 'rest',
        method: 'DELETE',
        path: '/api/probes/7',
        statusCode: 202,
        deletedSnapshot: { id: '7' },
        patId: 'pat-1',
      },
      {
        channel: 'rest',
        method: 'GET',
        path: '/api/broken',
        statusCode: 500,
        deletedSnapshot: undefined,
        patId: 'pat-1',
      },
      {
        channel: 'rest',
        method: 'GET',
        path: '/api/nowhere',
        statusCode: 404,
        deletedSnapshot: undefined,
        patId: 'pat-1',
      },
    ])
  })

  test('no record for a session, the daemon, a refused or an absent credential, nor for the MCP endpoint', async () => {
    const { calls, request } = application()
    await request('/api/whoami', 'session')
    await request('/api/whoami', 'daemon')
    await request('/api/whoami')
    await request('/api/open')
    await request('/api/health', 'pat')
    // The tool transport records its own calls, one per tool.
    await request('/api/mcp', 'pat', 'POST')
    expect(calls).toEqual([])
  })

  test('no record while the source is frozen; the window is read per request', async () => {
    let open = false
    const { calls, request } = application({ writable: () => open })
    expect((await request('/api/whoami', 'pat')).status).toBe(200)
    expect(calls).toEqual([])
    open = true
    await request('/api/whoami', 'pat')
    expect(calls.map((call) => call.path)).toEqual(['/api/whoami'])
  })
})

describe('RFC-734 ⑤ — GET /api/whoami', () => {
  test.each(['session', 'pat', 'daemon'] as const)(
    'states the identity of a %s',
    async (source) => {
      const response = await application().request('/api/whoami', source)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        ok: true,
        pid: process.pid,
        uptime: expect.any(Number),
        user: {
          id: `u-${source}`,
          username: `name-${source}`,
          displayName: `Display ${source}`,
          role: 'manager',
          status: 'active',
        },
        source,
      })
    },
  )
})

describe('RFC-734 ⑥ — a request no route took', () => {
  test('the JSON 404 names the path, inside and outside /api/', async () => {
    const { request } = application()
    for (const [path, as] of [
      ['/api/nowhere', 'session'],
      ['/nowhere', undefined],
      ['/ws/nowhere', undefined],
    ] as const) {
      const response = await request(path, as)
      expect([path, response.status, await response.json()]).toEqual([path, 404, NOT_FOUND(path)])
    }
  })

  test('the embedded page answers every other path; an API or a socket path stays a JSON 404', async () => {
    const files: Readonly<Record<string, string>> = {
      'index.html': '<head></head><main>page</main>',
      'assets/app-12345678.js': 'export {}',
    }
    const asked: string[] = []
    const { Hono } = await import('hono')
    const app = new Hono()
    app.get(
      '*',
      createEmbeddedPageHandler('fixture-deployment', async (path) => {
        asked.push(path)
        const text = files[path]
        if (text === undefined) return null
        return {
          body: new TextEncoder().encode(text).buffer as ArrayBuffer,
          contentType: path.endsWith('.js') ? 'application/javascript' : 'text/html; charset=utf-8',
        }
      }),
    )
    for (const path of ['/api/nowhere', '/ws/nowhere']) {
      const response = await app.request(path)
      expect([path, response.status, await response.json()]).toEqual([path, 404, NOT_FOUND(path)])
    }
    expect(asked, 'an API or a socket path never reaches the files').toEqual([])

    const page = await app.request('/tasks/01ABC')
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('<main>page</main>')
    // The deployment is stated to the page (RFC-370 M0).
    expect(html).toContain('fixture-deployment')
    expect(await (await app.request('/assets/app-12345678.js')).text()).toBe('export {}')

    // A hashed file of an older build is not the page.
    const missing = await app.request('/assets/app-87654321.js')
    expect([missing.status, await missing.json()]).toEqual([
      404,
      NOT_FOUND('/assets/app-87654321.js'),
    ])
  })
})
