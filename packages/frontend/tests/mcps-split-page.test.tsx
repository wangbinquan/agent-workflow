// RFC-169 (T16) — the /mcps split page end-to-end (real routes + mocked API):
//   - empty pane at /mcps; card click opens the two-tab detail;
//   - Save stays in place (D2) and clears the dirty dot.
// (probeFreshness / probeUiStatus are unit-tested separately.)

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { IndexRoute as mcpsIndexRoute, Route as mcpsRoute } from '../src/routes/mcps'
import { Route as mcpDetailRoute } from '../src/routes/mcps.detail'
import { Route as mcpNewRoute } from '../src/routes/mcps.new'
import {
  beginDeferredPackageCommit,
  beginUnknownPackageCommit,
} from './resource-package-create-busy.helpers'
import { fullAccessActorResponse, seedFullAccessActor } from './unexpectedNetwork'
import '../src/i18n'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface McpRow {
  id: string
  name: string
  description: string
  type: 'local' | 'remote'
  config: { command?: string[]; url?: string; timeoutMs?: number }
  enabled: boolean
  schemaVersion: number
  createdAt: number
  updatedAt: number
  visibility: 'public' | 'private'
  ownerUserId: string | null
  operationConfigHash: string
}

let mcps: McpRow[]
let requests: Array<{ method: string; path: string; body: unknown }>
let failNextPut: boolean
let putWait: Promise<void> | null
let releasePut: (() => void) | null

function probeReceipt(mcp: McpRow, hash: string) {
  return {
    id: 'p1',
    mcpId: mcp.id,
    mcpName: mcp.name,
    status: 'ok',
    latencyMs: 1,
    handshakeMs: 1,
    serverInfo: null,
    protocolVersion: null,
    capabilities: {},
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    errorCode: null,
    errorMessage: null,
    errorDetail: null,
    startedAt: 6,
    finishedAt: 7,
    updatedAt: 7,
    configHashUsed: hash,
  }
}

function makeMcp(id: string, name: string, ownerUserId: string | null, description = ''): McpRow {
  return {
    id,
    name,
    description,
    type: 'local',
    config: { command: ['uvx', 'thing'] },
    enabled: true,
    schemaVersion: 1,
    createdAt: 0,
    updatedAt: 1,
    visibility: 'public',
    ownerUserId,
    operationConfigHash: 'a'.repeat(64),
  }
}

function installFetch() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null
      const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0]!
      if (method === 'GET' && path === '/api/auth/me') return fullAccessActorResponse()
      requests.push({ method, path, body })

      if (method === 'GET' && path === '/api/mcps') return json(mcps)
      if (method === 'GET' && path === '/api/mcps/probes') return json([])
      if (method === 'POST' && path === '/api/users/lookup') return json([])
      const detail = path.match(/^\/api\/mcps\/([^/]+)$/)
      if (detail) {
        const id = decodeURIComponent(detail[1]!)
        const m = mcps.find((x) => x.id === id)
        if (method === 'GET') return m ? json(m) : json({ error: 'nf' }, 404)
        if (method === 'PUT') {
          if (failNextPut) {
            failNextPut = false
            return json({ ok: false, code: 'save-failed', message: 'save failed' }, 500)
          }
          if (putWait !== null) await putWait
          const i = mcps.findIndex((x) => x.id === id)
          mcps[i] = {
            ...mcps[i]!,
            ...(body as object),
            updatedAt: 5,
            operationConfigHash: 'b'.repeat(64),
          }
          return json(mcps[i])
        }
        if (method === 'DELETE') {
          mcps = mcps.filter((x) => x.id !== id)
          return new Response(null, { status: 204 })
        }
      }
      const probe = path.match(/^\/api\/mcps\/([^/]+)\/probe$/)
      if (probe && method === 'GET') {
        return json({ ok: false, code: 'probe-not-found', message: 'never' }, 404)
      }
      if (probe && method === 'POST') {
        const mcp = mcps.find((x) => x.id === decodeURIComponent(probe[1]!))
        if (mcp === undefined) return json({ error: 'nf' }, 404)
        return json(probeReceipt(mcp, (body as { expectedConfigHash: string }).expectedConfigHash))
      }
      return json({ error: 'unhandled' }, 404)
    },
  )
}

function renderMcps(initial: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seedFullAccessActor(qc)
  const lightRoot = createRootRoute({ component: () => <Outlet /> })
  const layoutRoute = createRoute({
    getParentRoute: () => lightRoot,
    path: '/mcps',
    component: mcpsRoute.options.component,
  })
  const newRoute = createRoute({
    getParentRoute: () => layoutRoute,
    path: '/new',
    component: mcpNewRoute.options.component,
  })
  const detailRoute = createRoute({
    getParentRoute: () => layoutRoute,
    path: '/$id',
    component: mcpDetailRoute.options.component,
    remountDeps: mcpDetailRoute.options.remountDeps,
  })
  const indexRoute = createRoute({
    getParentRoute: () => layoutRoute,
    path: '/',
    component: mcpsIndexRoute.options.component,
  })
  const tree = lightRoot.addChildren([layoutRoute.addChildren([newRoute, detailRoute, indexRoute])])
  const router = createRouter({
    routeTree: tree,
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  render(
    <QueryClientProvider client={qc}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  return router
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  mcps = [makeMcp('db', 'db', null, 'postgres')]
  requests = []
  failNextPut = false
  putWait = null
  releasePut = null
  installFetch()
})
afterEach(() => {
  // Unmount route queries while this file's fetch mock is still installed. Restoring
  // first lets teardown-triggered auth/probe requests escape into the global guard.
  cleanup()
  vi.restoreAllMocks()
})

describe('/mcps split page', () => {
  test('empty pane; card click opens the two-tab detail', async () => {
    const router = renderMcps('/mcps')
    const card = await waitFor(() => screen.getByTestId('split-card-db'))
    expect(card.querySelector('[data-icon="mcp"]')).not.toBeNull()
    expect(card.textContent).toContain('MCP')
    expect(card.textContent).toContain('Local (stdio)')
    expect(card.querySelector('[data-testid="mcp-probe-status-unknown"]')).not.toBeNull()
    fireEvent.change(screen.getByTestId('split-search'), { target: { value: 'Local (stdio)' } })
    expect(screen.getByTestId('split-card-db')).toBeTruthy()
    expect(screen.getByText('Nothing selected')).toBeTruthy()
    expect(screen.getAllByTestId('split-new-button')).toHaveLength(1)
    expect(screen.queryByTestId('mcps-mobile-back')).toBeNull()
    expect(screen.getAllByRole('link', { name: '+ New MCP' })).toHaveLength(1)
    expect(
      screen.getByTestId('split-detail').closest('.page--split')?.getAttribute('data-mobile-view'),
    ).toBe('list')
    fireEvent.click(screen.getByTestId('split-card-db'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/mcps/db'))
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'db' }))
    for (const [key, name] of [
      ['config', 'Config'],
      ['probe', 'Tools'],
    ] as const) {
      const tab = screen.getByRole('tab', { name: new RegExp(name) })
      const panel = screen.getByTestId(`mcp-panel-${key}`)
      expect(tab.id).toBe(`mcps-detail-tab-${key}`)
      expect(tab.getAttribute('aria-controls')).toBe(panel.id)
      expect(panel.id).toBe(`mcps-detail-panel-${key}`)
      expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
    }
    expect(screen.getByTestId('mcps-mobile-back').getAttribute('href')).toBe('/mcps')
    expect(screen.getAllByTestId('mcps-mobile-back')).toHaveLength(1)
    expect(
      screen.getByTestId('split-detail').closest('.page--split')?.getAttribute('data-mobile-view'),
    ).toBe('detail')
    expect(screen.queryByTestId('export-package-mcp')).toBeNull()
    fireEvent.click(screen.getByTestId('detail-more-actions'))
    expect(screen.getByTestId('export-package-mcp').closest('.resource-action-list')).not.toBeNull()
  })

  test('new route uses the shared back and keeps the rail create CTA unique', async () => {
    renderMcps('/mcps/new')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: /New MCP/ }))
    expect(screen.getByTestId('mcps-mobile-back').getAttribute('href')).toBe('/mcps')
    expect(screen.getAllByTestId('mcps-mobile-back')).toHaveLength(1)
    expect(screen.getAllByTestId('split-new-button')).toHaveLength(1)
    expect(
      screen.getByTestId('split-detail').closest('.page--split')?.getAttribute('data-mobile-view'),
    ).toBe('detail')
    const packageTab = screen.getByTestId('mcps-create-package-tab')
    const packagePanel = document.getElementById('mcps-create-panel-package') as HTMLElement
    expect(packageTab.getAttribute('aria-controls')).toBe(packagePanel.id)
    expect(packagePanel.hidden).toBe(true)
    fireEvent.click(packageTab)
    expect(packagePanel.hidden).toBe(false)
    expect(packagePanel.contains(screen.getByTestId('package-import-file'))).toBe(true)
    expect(screen.queryByTestId('mcp-save-button')).toBeNull()
  })

  test('package commit locks creation modes and the manual create scope until it settles', async () => {
    renderMcps('/mcps/new')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: /New MCP/ }))
    const packagePanel = document.getElementById('mcps-create-panel-package') as HTMLElement
    const scope = packagePanel.closest('fieldset') as HTMLFieldSetElement
    const manualTab = document.getElementById('mcps-create-tab-manual') as HTMLButtonElement
    const packageTab = screen.getByTestId('mcps-create-package-tab') as HTMLButtonElement

    const { finish } = await beginDeferredPackageCommit('mcp', 'mcps-create-package-tab')

    await waitFor(() => expect(scope.disabled).toBe(true))
    expect(manualTab.disabled).toBe(true)
    expect(packageTab.disabled).toBe(true)
    fireEvent.click(manualTab)
    expect(packagePanel.hidden).toBe(false)

    finish()
    await waitFor(() => expect(scope.disabled).toBe(false))
    expect(manualTab.disabled).toBe(false)
    expect(packageTab.disabled).toBe(false)
  })

  test('unknown package outcome blocks manual creation but leaves retry enabled', async () => {
    renderMcps('/mcps/new')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: /New MCP/ }))
    const packagePanel = document.getElementById('mcps-create-panel-package') as HTMLElement
    const scope = packagePanel.closest('fieldset') as HTMLFieldSetElement
    const manualTab = document.getElementById('mcps-create-tab-manual') as HTMLButtonElement
    const packageTab = screen.getByTestId('mcps-create-package-tab') as HTMLButtonElement

    await beginUnknownPackageCommit('mcp', 'mcps-create-package-tab')

    await waitFor(() => expect(manualTab.disabled).toBe(true))
    expect(scope.disabled).toBe(false)
    expect(packageTab.disabled).toBe(false)
    expect((screen.getByTestId('package-import-commit') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(manualTab)
    expect(packagePanel.hidden).toBe(false)
    expect(screen.queryByTestId('mcp-save-button')).toBeNull()
  })

  test('Save stays in place, clears the dirty dot', async () => {
    const router = renderMcps('/mcps/db')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'db' }))
    const desc = screen.getByRole('textbox', { name: /Description/ }) as HTMLInputElement
    fireEvent.change(desc, { target: { value: 'edited mcp desc' } })
    await waitFor(() => expect(screen.queryByTestId('split-card-dot-db')).not.toBeNull())
    fireEvent.click(screen.getByTestId('mcp-save-button'))
    await waitFor(() => expect(screen.queryByTestId('split-card-dot-db')).toBeNull())
    expect(
      requests.find((request) => request.method === 'PUT' && request.path === '/api/mcps/db')?.body,
    ).toMatchObject({ expectedConfigHash: 'a'.repeat(64) })
    expect(router.state.location.pathname).toBe('/mcps/db')
  })

  test('RFC-223 PR-9: admin dual same-name navigation/edit/probe/delete stays on the selected id', async () => {
    mcps = [
      makeMcp('mcp-owner-a', 'shared-mcp', 'owner-a', 'tenant A'),
      makeMcp('mcp-owner-b', 'shared-mcp', 'owner-b', 'tenant B'),
    ]
    const router = renderMcps('/mcps')

    const cardA = await waitFor(() => screen.getByTestId('split-card-mcp-owner-a'))
    const cardB = screen.getByTestId('split-card-mcp-owner-b')
    expect(cardA.textContent).toContain('shared-mcp')
    expect(cardB.textContent).toContain('shared-mcp')
    expect(cardA.textContent).toContain('tenant A')
    expect(cardB.textContent).toContain('tenant B')

    fireEvent.click(cardB)
    await waitFor(() => expect(router.state.location.pathname).toBe('/mcps/mcp-owner-b'))
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'shared-mcp' }))
    expect(
      requests.some(
        (request) => request.method === 'GET' && request.path === '/api/mcps/mcp-owner-b',
      ),
    ).toBe(true)

    fireEvent.change(screen.getByRole('textbox', { name: /Description/ }), {
      target: { value: 'tenant B edited' },
    })
    fireEvent.click(screen.getByTestId('mcp-save-button'))
    await waitFor(() =>
      expect(
        requests.some(
          (request) => request.method === 'PUT' && request.path === '/api/mcps/mcp-owner-b',
        ),
      ).toBe(true),
    )
    expect(mcps.find((mcp) => mcp.id === 'mcp-owner-a')?.description).toBe('tenant A')
    expect(mcps.find((mcp) => mcp.id === 'mcp-owner-b')?.description).toBe('tenant B edited')

    fireEvent.click(screen.getByTestId('mcp-tab-probe'))
    fireEvent.click(await waitFor(() => screen.getByTestId('mcp-inventory-reprobe-mcp-owner-b')))
    await waitFor(() =>
      expect(
        requests.some(
          (request) => request.method === 'POST' && request.path === '/api/mcps/mcp-owner-b/probe',
        ),
      ).toBe(true),
    )

    fireEvent.click(screen.getByTestId('detail-more-actions'))
    fireEvent.click(await screen.findByTestId('detail-delete-button'))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByTestId('confirm-input'), {
      target: { value: 'shared-mcp' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: /^Delete$/ }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/mcps'))
    expect(
      requests.find(
        (request) => request.method === 'DELETE' && request.path === '/api/mcps/mcp-owner-b',
      )?.body,
    ).toEqual({
      confirm: 'shared-mcp',
      expectedConfigHash: 'b'.repeat(64),
    })
    expect(screen.queryByTestId('split-card-mcp-owner-b')).toBeNull()
    expect(screen.getByTestId('split-card-mcp-owner-a')).toBeTruthy()
    expect(mcps.map((mcp) => mcp.id)).toEqual(['mcp-owner-a'])
  })

  test('dirty probe offers save-and-probe and forwards only the exact PUT receipt hash', async () => {
    renderMcps('/mcps/db')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'db' }))
    fireEvent.change(screen.getByRole('textbox', { name: /Description/ }), {
      target: { value: 'probe this draft' },
    })
    fireEvent.click(screen.getByTestId('mcp-tab-probe'))
    const action = await waitFor(() => screen.getByTestId('mcp-save-and-probe'))
    expect(screen.getByTestId('mcp-probe-saved-version')).toBeTruthy()
    fireEvent.click(action)
    await waitFor(() =>
      expect(
        requests.some(
          (request) => request.method === 'POST' && request.path === '/api/mcps/db/probe',
        ),
      ).toBe(true),
    )
    const putIndex = requests.findIndex(
      (request) => request.method === 'PUT' && request.path === '/api/mcps/db',
    )
    const probeIndex = requests.findIndex(
      (request) => request.method === 'POST' && request.path === '/api/mcps/db/probe',
    )
    expect(putIndex).toBeGreaterThanOrEqual(0)
    expect(probeIndex).toBeGreaterThan(putIndex)
    expect(requests[probeIndex]?.body).toEqual({ expectedConfigHash: 'b'.repeat(64) })
  })

  test('invalid hidden Config is activated/focused and sends neither save nor probe', async () => {
    renderMcps('/mcps/db')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'db' }))
    fireEvent.change(screen.getByRole('textbox', { name: /Command/ }), { target: { value: '' } })
    fireEvent.click(screen.getByTestId('mcp-tab-probe'))
    fireEvent.click(await waitFor(() => screen.getByTestId('mcp-save-and-probe')))
    await waitFor(() =>
      expect(screen.getByTestId('mcp-tab-config').getAttribute('aria-selected')).toBe('true'),
    )
    const command = screen.getByRole('textbox', { name: /Command/ })
    await waitFor(() => expect(document.activeElement).toBe(command))
    expect(command.getAttribute('aria-invalid')).toBe('true')
    expect(document.body.textContent).toContain(
      'Command must contain at least one executable entry.',
    )
    expect(
      requests.some(
        (request) =>
          request.method === 'PUT' ||
          (request.method === 'POST' && request.path === '/api/mcps/db/probe'),
      ),
    ).toBe(false)
  })

  test('save failure keeps the draft dirty and sends zero probe requests', async () => {
    renderMcps('/mcps/db')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'db' }))
    fireEvent.change(screen.getByRole('textbox', { name: /Description/ }), {
      target: { value: 'will fail' },
    })
    fireEvent.click(screen.getByTestId('mcp-tab-probe'))
    failNextPut = true
    fireEvent.click(await waitFor(() => screen.getByTestId('mcp-save-and-probe')))
    await waitFor(() => expect(document.body.textContent).toContain('save failed'))
    expect(screen.queryByTestId('split-card-dot-db')).not.toBeNull()
    expect(
      requests.some(
        (request) => request.method === 'POST' && request.path === '/api/mcps/db/probe',
      ),
    ).toBe(false)
  })

  test('dirty secondary action probes the disclosed saved hash without a PUT', async () => {
    renderMcps('/mcps/db')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'db' }))
    fireEvent.change(screen.getByRole('textbox', { name: /Description/ }), {
      target: { value: 'leave unsaved' },
    })
    fireEvent.click(screen.getByTestId('mcp-tab-probe'))
    fireEvent.click(await waitFor(() => screen.getByTestId('mcp-probe-saved-version')))
    await waitFor(() =>
      expect(
        requests.some(
          (request) => request.method === 'POST' && request.path === '/api/mcps/db/probe',
        ),
      ).toBe(true),
    )
    expect(requests.some((request) => request.method === 'PUT')).toBe(false)
    const operation = requests.find(
      (request) => request.method === 'POST' && request.path === '/api/mcps/db/probe',
    )
    expect(operation?.body).toEqual({ expectedConfigHash: 'a'.repeat(64) })
  })

  test('edits made while Save is pending stay dirty and prevent the follow-up probe', async () => {
    renderMcps('/mcps/db')
    await waitFor(() => screen.getByRole('heading', { level: 2, name: 'db' }))
    fireEvent.change(screen.getByRole('textbox', { name: /Description/ }), {
      target: { value: 'submitted snapshot' },
    })
    putWait = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    fireEvent.click(screen.getByTestId('mcp-tab-probe'))
    fireEvent.click(await waitFor(() => screen.getByTestId('mcp-save-and-probe')))
    await waitFor(() =>
      expect(
        requests.some((request) => request.method === 'PUT' && request.path === '/api/mcps/db'),
      ).toBe(true),
    )
    fireEvent.click(screen.getByTestId('mcp-tab-config'))
    fireEvent.change(screen.getByRole('textbox', { name: /Description/ }), {
      target: { value: 'newer local edit' },
    })
    releasePut?.()
    await waitFor(() =>
      expect(document.body.textContent).toContain(
        'The form changed again while saving. No probe was sent',
      ),
    )
    expect(screen.queryByTestId('split-card-dot-db')).not.toBeNull()
    expect(
      requests.some(
        (request) => request.method === 'POST' && request.path === '/api/mcps/db/probe',
      ),
    ).toBe(false)
  })
})
