// RFC-198 PR4 — /memory must wait for the actor query before choosing its
// permission-bearing/read-only surface. These rendered regressions prevent a cold-start
// forbidden flash and keep the truthful permission branch visible when a
// background actor refresh fails.
//
// The last describe block locks a second family: the page corrects its own URL,
// and must stop doing so once a navigation to another page is pending. The
// destination's `tab` (/settings?tab=runtime) is not an unknown Memory tab.

import type { MemoryDistillJob } from '@agent-workflow/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { MeResponse } from '../src/hooks/useActor'
import i18n from '../src/i18n'
import { enUS } from '../src/i18n/en-US'
import { Route as MemoryRoute } from '../src/routes/memory'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'
import { installMockWebSocket } from './helpers/mockWebSocket'
import { giveOwnRoutePath } from './helpers/ownRoutePath'
import { askAccountAgain } from './helpers/accountAnswer'

const userActor: MeResponse = {
  user: {
    id: 'u1',
    username: 'alice',
    displayName: 'Alice',
    role: 'user',
    status: 'active',
  },
  profile: {
    displayName: 'Alice',
    gitName: 'Alice',
    email: 'alice@example.test',
    gitCommitIdentity: { name: 'Alice', email: 'alice@example.test' },
  },
  source: 'session',
  permissions: ['memory:update'],
  linkedIdentities: [],
  pats: [],
}

const distillManagerActor: MeResponse = {
  ...userActor,
  user: { ...userActor.user, id: 'distill-1', username: 'distill-manager' },
  permissions: [...userActor.permissions, 'memory-distill-jobs:manage'],
}

const distillJob: MemoryDistillJob = {
  id: 'job-1',
  debounceKey: 'scope-1',
  sourceKind: 'feedback',
  sourceEventId: 'event-1',
  taskId: null,
  scopeResolved: { agentIds: [], workflowId: null, repoId: null, includeGlobal: true },
  status: 'failed',
  attempts: 1,
  nextRunAt: 0,
  lastError: 'cached failure',
  createdAt: 1,
  startedAt: null,
  finishedAt: null,
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** `settingsGate` keeps a navigation to /settings pending, with /memory still mounted, until it opens. */
function renderMemory(
  client: QueryClient,
  initialEntry = '/memory?tab=distill-jobs',
  settingsGate: Promise<void> = Promise.resolve(),
) {
  giveOwnRoutePath(MemoryRoute)
  const root = createRootRoute({ component: () => <Outlet /> })
  const memory = createRoute({
    getParentRoute: () => root,
    path: '/memory',
    component: MemoryRoute.options.component,
    validateSearch: MemoryRoute.options.validateSearch,
  })
  const settings = createRoute({
    getParentRoute: () => root,
    path: '/settings',
    component: () => <div data-testid="settings-page" />,
    validateSearch: (raw: Record<string, unknown>): { tab?: string } =>
      typeof raw.tab === 'string' ? { tab: raw.tab } : {},
    beforeLoad: () => settingsGate,
  })
  const router = createRouter({
    routeTree: root.addChildren([memory, settings]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  })
  render(
    <QueryClientProvider client={client}>
      {/* Test route types intentionally differ from the generated app tree. */}
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  return router
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  setBaseUrl('http://daemon.test')
  setToken('tok')
  installMockWebSocket()
})

afterEach(() => {
  cleanup()
  clearToken()
  vi.restoreAllMocks()
})

describe('/memory actor query continuity', () => {
  test('invalid tab canonicalizes to All and compact navigation preserves adjacent search/hash', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
      const path = new URL(request.toString()).pathname
      if (path === '/api/memories') return json({ items: [] })
      if (path === '/api/fusions/pending-count') return json({ count: 0 })
      throw new Error(`unexpected memory request: ${path}`)
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['auth', 'me', 'tok'], userActor)

    const router = renderMemory(client, '/memory?tab=bogus&focus=mem_1&source=distill#candidate')

    await waitFor(() => {
      expect(router.state.location.search).toEqual({
        tab: 'all',
        focus: 'mem_1',
        source: 'distill',
      })
      expect(router.state.location.hash).toBe('candidate')
    })

    const selector = screen.getByRole('combobox', { name: enUS.memory.sectionNavLabel })
    fireEvent.click(selector)
    fireEvent.mouseDown(screen.getByRole('option', { name: /Fusion/ }))
    await waitFor(() => {
      expect(router.state.location.search).toEqual({
        tab: 'fusion',
        focus: 'mem_1',
        source: 'distill',
      })
      expect(router.state.location.hash).toBe('candidate')
    })
  })

  test('cold start renders LoadingState without flashing privileged or forbidden content', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
      const path = new URL(request.toString()).pathname
      if (path === '/api/auth/me') return new Promise<Response>(() => {})
      throw new Error(`unexpected memory request: ${path}`)
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    renderMemory(client)

    expect(await screen.findByRole('heading', { level: 1, name: enUS.memory.title })).toBeTruthy()
    expect(screen.getByTestId('loading-state')).toBeTruthy()
    expect(screen.queryByRole('navigation', { name: enUS.memory.sectionNavLabel })).toBeNull()
    expect(screen.queryByTestId('memory-distill-jobs')).toBeNull()
  })

  test('initial actor error hides permission content and exposes a working retry', async () => {
    let failActor = true
    let actorRequests = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
      const path = new URL(request.toString()).pathname
      if (path === '/api/auth/me') {
        actorRequests += 1
        return failActor
          ? json({ code: 'actor-unavailable', message: 'Actor lookup failed' }, 503)
          : json(userActor)
      }
      if (path === '/api/memories') return json({ items: [] })
      if (path === '/api/fusions/pending-count') return json({ count: 0 })
      throw new Error(`unexpected memory request: ${path}`)
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const router = renderMemory(client)

    expect((await screen.findByRole('alert')).textContent).toContain('Actor lookup failed')
    expect(screen.queryByRole('navigation', { name: enUS.memory.sectionNavLabel })).toBeNull()

    failActor = false
    fireEvent.click(screen.getByRole('button', { name: enUS.common.retry }))
    expect(
      await screen.findByRole('navigation', { name: enUS.memory.sectionNavLabel }),
    ).toBeTruthy()
    await waitFor(() => expect(router.state.location.search.tab).toBe('all'))
    expect(screen.getByRole('status').textContent).toContain(enUS.memory.sectionUnavailable)
    expect(actorRequests).toBe(2)
  })

  test('stale actor error hides capability-gated content and recovers in place', async () => {
    let failActorRefresh = true
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
      const path = new URL(request.toString()).pathname
      if (path === '/api/auth/me') {
        return failActorRefresh
          ? json({ code: 'actor-refresh-failed', message: 'Actor refresh failed' }, 503)
          : json(distillManagerActor)
      }
      if (path === '/api/memories') return json({ items: [] })
      if (path === '/api/fusions/pending-count') return json({ count: 0 })
      throw new Error(`unexpected memory request: ${path}`)
    })
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    })
    client.setQueryData(['auth', 'me', 'tok'], distillManagerActor)
    client.setQueryData(['memory-distill-jobs', 'list'], { items: [distillJob] })

    const router = renderMemory(client)

    const panel = await screen.findByTestId('memory-distill-jobs')
    // On its way, the answer takes nothing away: the page used to turn into a loading screen here.
    const asked = await askAccountAgain(client)
    expect(panel.isConnected).toBe(true)
    await asked.answer(distillManagerActor)
    expect(panel.isConnected).toBe(true)
    await act(async () => {
      await client.refetchQueries({ queryKey: ['auth', 'me', 'tok'], exact: true })
    })
    expect((await screen.findByRole('alert')).textContent).toContain('Actor refresh failed')
    expect(screen.queryByTestId('memory-distill-jobs')).toBeNull()
    expect(screen.queryByTestId('memory-distill-jobs-admin-only')).toBeNull()
    expect(screen.queryByRole('navigation', { name: enUS.memory.sectionNavLabel })).toBeNull()
    expect(router.state.location.search.tab).toBe('distill-jobs')

    failActorRefresh = false
    fireEvent.click(
      within(screen.getByRole('alert')).getByRole('button', { name: enUS.common.retry }),
    )
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByTestId('memory-distill-jobs')).toBeTruthy()
    expect(router.state.location.search.tab).toBe('distill-jobs')
  })
})

function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => act(async () => open()) }
}

describe('/memory — leaving /memory is never undone by the page itself', () => {
  /** Every URL written from now on, so a bounce shows even if something later repairs it. */
  function recordUrls(router: ReturnType<typeof renderMemory>): string[] {
    const urls: string[] = []
    router.history.subscribe(({ location }) => urls.push(location.href))
    return urls
  }

  function leaveForSettings(router: ReturnType<typeof renderMemory>) {
    act(() => {
      void router.navigate({ to: '/settings', search: { tab: 'runtime' } })
    })
  }

  test("the destination's tab is not corrected as an unknown Memory tab", async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
      const path = new URL(request.toString()).pathname
      if (path === '/api/memories') return json({ items: [] })
      if (path === '/api/fusions/pending-count') return json({ count: 0 })
      throw new Error(`unexpected memory request: ${path}`)
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['auth', 'me', 'tok'], userActor)
    const settingsGate = gate()
    const router = renderMemory(client, '/memory?tab=all', settingsGate.opened)
    await screen.findByRole('navigation', { name: enUS.memory.sectionNavLabel })
    await waitFor(() => expect(router.state.resolvedLocation?.href).toBe('/memory?tab=all'))
    const written = recordUrls(router)

    leaveForSettings(router)
    expect(screen.queryByTestId('settings-page')).toBeNull()
    expect(written).toEqual(['/settings?tab=runtime'])

    await settingsGate.open()
    expect(await screen.findByTestId('settings-page')).toBeTruthy()
    expect(router.state.location.href).toBe('/settings?tab=runtime')
  })

  test.each([
    ['does not replace an unavailable tab', false],
    ['still replaces it for a user who turns back', true],
  ])('the actor arriving while the destination loads %s', async (_name, turnsBack) => {
    const actorGate = gate()
    const settingsGate = gate()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
      const path = new URL(request.toString()).pathname
      if (path === '/api/auth/me') {
        await actorGate.opened
        return json(userActor)
      }
      if (path === '/api/memories') return json({ items: [] })
      if (path === '/api/fusions/pending-count') return json({ count: 0 })
      throw new Error(`unexpected memory request: ${path}`)
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const router = renderMemory(client, '/memory?tab=distill-jobs', settingsGate.opened)
    await screen.findByTestId('loading-state')
    await waitFor(() =>
      expect(router.state.resolvedLocation?.href).toBe('/memory?tab=distill-jobs'),
    )
    const written = recordUrls(router)

    leaveForSettings(router)
    await actorGate.open()
    // The section navigation is what the page shows once the actor has arrived.
    await screen.findByRole('navigation', { name: enUS.memory.sectionNavLabel })
    expect(written).toEqual(['/settings?tab=runtime'])
    if (turnsBack) {
      act(() => router.history.back())
      await waitFor(() => expect(written).toHaveLength(3))
      expect(written.slice(1)).toEqual(['/memory?tab=distill-jobs', '/memory?tab=all'])
      return
    }

    await settingsGate.open()
    expect(await screen.findByTestId('settings-page')).toBeTruthy()
    expect(router.state.location.href).toBe('/settings?tab=runtime')
  })
})
