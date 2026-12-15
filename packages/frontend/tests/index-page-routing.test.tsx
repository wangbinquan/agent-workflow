// RFC-032 PR3 index route — locks `routes/index.tsx`'s first-run vs.
// non-first-run branches, and the source-code guard that the legacy
// `<Navigate to="/agents">` fallback is gone.
//
// Why this test exists: the previous fallback silently forced `/agents`
// to be the de-facto home; PR3 replaces it with `<Homepage />` and
// keeps Onboarding intact for first-run environments. A regression
// that puts the Navigate back, or drops Onboarding, would break a
// well-trodden UX path. The cases below cover both branches plus a
// source-level grep to keep the contract explicit.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { QueryClient } from '@tanstack/react-query'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import '../src/i18n'
import { Route as IndexRoute } from '../src/routes/index'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { renderWithMemoryRouter } from './helpers/memoryRouter'
import { fullAccessActorResponse, seedFullAccessActor } from './unexpectedNetwork'

const IndexPage = IndexRoute.options.component as React.ComponentType

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const SAMPLE_AGENT = {
  id: 'agent-1',
  name: 'sample-agent',
  description: '',
  outputs: [],
  syncOutputsOnIterate: true,
  permission: {},
  skills: [],
  dependsOn: [],
  mcp: [],
  plugins: [],
  frontmatterExtra: {},
  bodyMd: '',
  visibility: 'public',
  ownerUserId: null,
  inputs: [],
  updatedAt: 1,
  aclRevision: 1,
}

function wrap(
  node: React.ReactElement,
  qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  }),
) {
  seedFullAccessActor(qc)
  return renderWithMemoryRouter(node, {
    queryClient: qc,
    initialPath: '/',
    routePaths: ['/', '/agents', '/onboarding', '/workflows', '/workgroups', '/tasks'],
  })
}

function mockHomeFetch(
  opts: {
    agents?: () => Response | Promise<Response>
    workflows?: () => Response | Promise<Response>
  } = {},
): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: RequestInfo | URL) => {
    const s = typeof url === 'string' ? url : url.toString()
    const path = new URL(s, 'http://daemon.test').pathname
    if (path === '/api/auth/me') return fullAccessActorResponse()
    if (path === '/api/agents' && opts.agents) return opts.agents()
    if (path === '/api/workflows' && opts.workflows) return opts.workflows()
    // RFC-135: the hero reads the registry status endpoint (per-enabled-runtime
    // rows, version-gate free) instead of the legacy /api/runtime/opencode.
    if (path === '/api/runtimes/status') {
      return json({
        runtimes: [
          {
            name: 'opencode',
            protocol: 'opencode',
            binary: '/usr/local/bin/opencode',
            ok: true,
            version: '0.13.2',
            isDefault: true,
          },
        ],
      })
    }
    // RFC-190: the homepage branch fetches /api/overview — the fallback `[]`
    // is not a legal OverviewResponse, so answer with an empty-but-valid one.
    if (path === '/api/overview') {
      return json({
        resources: {
          agents: 0,
          skills: 0,
          mcps: 0,
          plugins: 0,
          workflows: 0,
          workgroups: 0,
          repos: 0,
          scheduled: 0,
          memories: 0,
        },
        tasks: { running: 0, awaiting: 0, done7d: 0, failed7d: 0 },
        generatedAt: '2026-07-15T00:00:00.000Z',
      })
    }
    return json([])
  })
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('RFC-032 / route — locks first-run vs. non-first-run branching', () => {
  test('isFirstRun:true → Onboarding renders (P-5-10 path)', async () => {
    mockHomeFetch({
      agents: () => json([]),
      workflows: () => json([]),
    })
    wrap(<IndexPage />)
    await waitFor(() => {
      // RFC-211: the first-run surface hands off to the guided tour instead of
      // importing a demo workflow (the old demo referenced an agent that was
      // never created, so its first click failed at launch).
      expect(screen.queryByTestId('onboarding-start')).not.toBeNull()
    })
    expect(screen.queryByTestId('homepage')).toBeNull()
  })

  test('isFirstRun:false → Homepage renders (no Navigate)', async () => {
    mockHomeFetch({
      agents: () => json([SAMPLE_AGENT]),
      workflows: () => json([]),
    })
    const { navigateSpy } = wrap(<IndexPage />)
    await waitFor(() => {
      expect(screen.queryByTestId('homepage')).not.toBeNull()
    })
    // No redirect to /agents — we replaced the legacy Navigate with <Homepage />.
    expect(navigateSpy).not.toHaveBeenCalled()
  })

  test('initial probe loading uses the shared page header/loading state', async () => {
    mockHomeFetch({
      agents: () => new Promise<Response>(() => {}),
      workflows: () => new Promise<Response>(() => {}),
    })
    wrap(<IndexPage />)
    expect(screen.getByTestId('home-probe-state')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Home|首页/)
    expect(screen.getByTestId('loading-state')).toBeTruthy()
    expect(screen.queryByTestId('homepage')).toBeNull()
  })

  test('initial probe failure never masquerades as Homepage and exposes retry', async () => {
    let agentCalls = 0
    mockHomeFetch({
      agents: () => {
        agentCalls += 1
        return json({ code: 'probe-failed', message: 'agents probe failed' }, 500)
      },
      workflows: () => json([]),
    })
    wrap(<IndexPage />)
    expect((await screen.findByRole('alert')).textContent).toContain('agents probe failed')
    expect(screen.queryByTestId('homepage')).toBeNull()
    const before = agentCalls
    fireEvent.click(screen.getByRole('button', { name: /Retry|重试/ }))
    await waitFor(() => expect(agentCalls).toBeGreaterThan(before))
  })

  test('background probe failure keeps stale Homepage visible with retry feedback', async () => {
    let agentCalls = 0
    mockHomeFetch({
      agents: () => {
        agentCalls += 1
        return json({ code: 'refresh-failed', message: 'refresh failed' }, 500)
      },
      workflows: () => json([]),
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
    qc.setQueryData(['agents'], [SAMPLE_AGENT])
    qc.setQueryData(['workflows'], [])
    wrap(<IndexPage />, qc)
    expect(await screen.findByTestId('homepage')).toBeTruthy()
    expect((await screen.findByRole('alert')).textContent).toContain('refresh failed')
    const before = agentCalls
    fireEvent.click(screen.getByRole('button', { name: /Retry|重试/ }))
    await waitFor(() => expect(agentCalls).toBeGreaterThan(before))
  })

  test('background probe failure keeps stale Onboarding visible', async () => {
    mockHomeFetch({
      agents: () => json({ code: 'refresh-failed', message: 'refresh failed' }, 500),
      workflows: () => json([]),
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
    qc.setQueryData(['agents'], [])
    qc.setQueryData(['workflows'], [])
    wrap(<IndexPage />, qc)
    expect(await screen.findByTestId('onboarding-hero')).toBeTruthy()
    expect((await screen.findByRole('alert')).textContent).toContain('refresh failed')
  })

  test('source guard: routes/index.tsx no longer ships Navigate.*/agents', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(resolve(here, '..', 'src', 'routes', 'index.tsx'), 'utf8')
    expect(src).not.toMatch(/Navigate\b.*to=["'`]\/agents["'`]/)
    expect(src).toContain('<Homepage />')
    expect(src).toContain('useOnboardingProbe')
  })
})
