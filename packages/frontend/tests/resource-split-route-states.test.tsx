// RFC-198 PR4 — rendered wiring gate for the four ResourceSplitPage routes.
// The shared component owns no-match behavior; each real route must still
// provide its contextual genuine-empty copy/icon and wire query refetch to the
// visible retry action. These assertions intentionally render the actual route
// layouts instead of source-scanning JSX props.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { fullAccessActorResponse, seedFullAccessActor } from './unexpectedNetwork'
import { IndexRoute as agentsIndexRoute, Route as agentsRoute } from '../src/routes/agents'
import { IndexRoute as mcpsIndexRoute, Route as mcpsRoute } from '../src/routes/mcps'
import { IndexRoute as pluginsIndexRoute, Route as pluginsRoute } from '../src/routes/plugins'
import { IndexRoute as skillsIndexRoute, Route as skillsRoute } from '../src/routes/skills'
import '../src/i18n'

const lightRoot = createRootRoute({ component: () => <Outlet /> })
const makeSplitPair = (
  path: string,
  layoutComp: typeof agentsRoute.options.component,
  indexComp: typeof agentsIndexRoute.options.component,
) => {
  const layout = createRoute({
    getParentRoute: () => lightRoot,
    path,
    component: layoutComp,
  })
  const index = createRoute({
    getParentRoute: () => layout,
    path: '/',
    component: indexComp,
  })
  return layout.addChildren([index])
}

const routeTree = lightRoot.addChildren([
  makeSplitPair('/agents', agentsRoute.options.component, agentsIndexRoute.options.component),
  makeSplitPair('/skills', skillsRoute.options.component, skillsIndexRoute.options.component),
  makeSplitPair('/mcps', mcpsRoute.options.component, mcpsIndexRoute.options.component),
  makeSplitPair('/plugins', pluginsRoute.options.component, pluginsIndexRoute.options.component),
])

let failList = false
let listRequestCount = 0

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const CASES = [
  {
    path: '/agents',
    apiPath: '/api/agents',
    description: 'Define reusable roles, prompts, and ports for workflows and workgroups.',
    icon: 'agent',
    newLabel: '+ New agent',
  },
  {
    path: '/skills',
    apiPath: '/api/skills',
    description: 'Create or import reusable expertise, then assign it to an agent.',
    icon: 'skill',
    newLabel: '+ New skill',
  },
  {
    path: '/mcps',
    apiPath: '/api/mcps',
    description: 'Register a local or remote MCP server so agents can use its tools.',
    icon: 'mcp',
    newLabel: '+ New MCP',
  },
  {
    path: '/plugins',
    apiPath: '/api/plugins',
    description: 'Register an npm, local, or Git plugin, then assign it to an agent.',
    icon: 'plugin',
    newLabel: '+ New plugin',
  },
] as const

function renderList(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seedFullAccessActor(queryClient)
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  render(
    <QueryClientProvider client={queryClient}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  failList = false
  listRequestCount = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0]!
    if (path === '/api/auth/me') return fullAccessActorResponse()
    if (path === '/api/runtimes') return json({ runtimes: [] })
    if (path === '/api/mcps/probes') return json([])
    if (CASES.some((item) => item.apiPath === path)) {
      listRequestCount += 1
      if (failList) return json({ code: 'offline', message: 'offline' }, 503)
      return json([])
    }
    return json({ error: 'not found' }, 404)
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('resource split route list states', () => {
  test.each(CASES)(
    '$path genuine empty has context and one persistent New action',
    async (item) => {
      renderList(item.path)

      const empty = await screen.findByTestId('split-empty')
      expect(empty.textContent).toContain(item.description)
      expect(empty.querySelector(`[data-icon="${item.icon}"]`)).not.toBeNull()
      expect(screen.getAllByRole('link', { name: item.newLabel })).toHaveLength(1)
      expect(empty.querySelector('a, button')).toBeNull()
    },
  )

  test.each(CASES)('$path initial error exposes the route query retry', async (item) => {
    failList = true
    renderList(item.path)

    await screen.findByRole('alert')
    const callsBeforeRetry = listRequestCount
    expect(callsBeforeRetry).toBeGreaterThanOrEqual(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(listRequestCount).toBeGreaterThan(callsBeforeRetry))
  })
})
