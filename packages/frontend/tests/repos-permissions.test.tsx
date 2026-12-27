import type { BatchImportSnapshot, CachedRepo, Permission, RepoGroup } from '@agent-workflow/shared'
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

import '../src/i18n'
import { ACTOR_QUERY_KEY, hasPermissionAtRequest } from '../src/hooks/useActor'
import { ReposRoute, validateReposSearch } from '../src/routes/repos'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { accountWith, askAccountAgain } from './helpers/accountAnswer'
import { installMockWebSocket } from './helpers/mockWebSocket'

const cachedRepo: CachedRepo = {
  id: 'repo-1',
  urlRedacted: 'https://example.test/org/repo-1.git',
  localPath: '/cache/repo-1',
  defaultBranch: 'main',
  lastFetchedAt: '2026-08-01T00:00:00.000Z',
  lastAutoRefreshAt: null,
  createdAt: '2026-07-01T00:00:00.000Z',
  referencingTaskCount: 2,
  hasSubmodules: false,
  lastSubmoduleSyncOk: null,
  lastSubmoduleSyncError: null,
}

const repoGroup: RepoGroup = {
  id: 'group-1',
  name: 'Browseable group',
  description: 'read users can still inspect this group',
  version: 1,
  schemaVersion: 2,
  createdByUserId: null,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  nodes: [{ path: '', attachment: null }],
  directNodeCount: 1,
  flatRepoCount: 0,
  boundMemories: 0,
}

interface RecordedCall {
  pathname: string
  search: string
  method: string
}

interface FetchControl {
  groupDeleteResponses?: Array<Response | Promise<Response>>
  /** The repositories of the list, instead of the one above. */
  repos?: readonly CachedRepo[]
  /** The answers to their deletion, by id. */
  repoDeleteResponses?: Readonly<Record<string, Promise<Response>>>
}

const importBatch: BatchImportSnapshot = {
  batchId: 'batch-1',
  state: 'completed',
  createdAt: '2026-08-01T00:00:00.000Z',
  completedAt: '2026-08-01T00:00:01.000Z',
  rows: [
    {
      rowId: 'row-1',
      inputUrl: 'https://example.test/org/new.git',
      inputUrlRedacted: 'https://example.test/org/new.git',
      status: 'failed',
      cold: null,
      fetchOk: null,
      cachedRepoId: null,
      errorCode: 'clone_failed',
      message: 'clone failed',
      queuedAt: '2026-08-01T00:00:00.000Z',
      startedAt: null,
      finishedAt: '2026-08-01T00:00:01.000Z',
    },
  ],
}

const actorPayload = accountWith

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function installFetch(
  permissions: readonly Permission[] | null,
  control: FetchControl = {},
): RecordedCall[] {
  const calls: RecordedCall[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(request.toString())
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push({ pathname: url.pathname, search: url.search, method })

      if (
        url.pathname === '/api/repo-groups/group-1' &&
        method === 'DELETE' &&
        (control.groupDeleteResponses?.length ?? 0) > 0
      ) {
        return await control.groupDeleteResponses!.shift()!
      }
      const deletion = control.repoDeleteResponses?.[url.pathname.replace('/api/cached-repos/', '')]
      if (method === 'DELETE' && deletion !== undefined) return await deletion

      let body: unknown = { ok: true }
      if (url.pathname === '/api/auth/me') {
        body = permissions === null ? { source: 'session' } : actorPayload(permissions)
      } else if (url.pathname === '/api/cached-repos' && method === 'GET') {
        // RFC-311 T28:带 limit = 分页封套;无参 = 旧全量形状(C7)。
        const items = control.repos ?? [cachedRepo]
        body = url.searchParams.has('limit')
          ? {
              items,
              nextCursor: null,
              facets: { all: 1, referenced: 1, attention: 0, unused: 0 },
            }
          : { items }
      } else if (/^\/api\/cached-repos\/(batch-import$|imports\/)/.test(url.pathname)) {
        body = importBatch
      } else if (url.pathname === '/api/repo-groups' && method === 'GET') {
        body = { items: [repoGroup] }
      } else if (url.pathname.endsWith('/layout')) {
        body = { nodes: [{ path: '', origins: [] }], repos: [] }
      } else if (url.pathname === '/api/repo-groups/preview') {
        body = { totalNodes: 1, totalRepos: 1, pendingImports: 0, nodes: [], repos: [] }
      }

      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  )
  return calls
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const reposRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/repos',
    validateSearch: validateReposSearch,
    component: ReposRoute.options.component,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([reposRoute]),
    history: createMemoryHistory({ initialEntries: ['/repos?tab=repos'] }),
  })
  render(
    <QueryClientProvider client={client}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  return { client }
}

async function waitForActor(client: QueryClient): Promise<void> {
  await waitFor(() => expect(client.getQueryData([...ACTOR_QUERY_KEY, 'tok'])).toBeTruthy())
}

function setPermissions(client: QueryClient, permissions: readonly Permission[]): void {
  act(() => client.setQueryData([...ACTOR_QUERY_KEY, 'tok'], actorPayload(permissions)))
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  localStorage.removeItem('repo-import-batch-id')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('/repos permission matrix', () => {
  test('read-only actors can browse repositories and groups without any write request', async () => {
    const calls = installFetch(['repos:read'])
    const { client } = renderPage()

    await screen.findByTestId('repos-row-repo-1')
    await waitForActor(client)
    expect(screen.queryByTestId('repos-batch-import-button')).toBeNull()
    expect(screen.queryByTestId('repos-refresh-repo-1')).toBeNull()
    expect(screen.queryByTestId('repos-delete-repo-1')).toBeNull()

    fireEvent.click(screen.getByTestId('repos-tab-groups'))
    await screen.findByTestId('repo-group-row-group-1')
    expect(screen.queryByTestId('repo-groups-new')).toBeNull()
    expect(screen.queryByTestId('repo-group-edit-group-1')).toBeNull()
    expect(screen.queryByTestId('repo-group-delete-group-1')).toBeNull()

    fireEvent.click(screen.getByTestId('repo-group-expand-group-1'))
    await screen.findByTestId('repo-group-layout-group-1')
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([])
  })

  test('malformed /me payload fails closed while preserving read rendering', async () => {
    const calls = installFetch(null)
    const { client } = renderPage()

    await screen.findByTestId('repos-row-repo-1')
    await waitForActor(client)
    expect(screen.queryByTestId('repos-batch-import-button')).toBeNull()
    expect(screen.queryByTestId('repos-refresh-repo-1')).toBeNull()
    expect(screen.queryByTestId('repos-delete-repo-1')).toBeNull()
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([])
  })

  test('asking for the account again keeps the actions; a click made meanwhile waits for the answer', async () => {
    const permissions: Permission[] = ['repos:read', 'repos:execute', 'repos:delete']
    const calls = installFetch(permissions)
    const { client } = renderPage()
    const refresh = await screen.findByTestId('repos-refresh-repo-1')
    const refreshes = () => calls.filter((call) => call.pathname.endsWith('/refresh'))

    const kept = await askAccountAgain(client)
    expect(screen.getByTestId('repos-delete-repo-1')).toBeTruthy()
    fireEvent.click(refresh)
    await act(async () => new Promise((later) => setTimeout(later, 20)))
    expect(refresh.isConnected).toBe(true)
    expect(refreshes()).toEqual([])
    await kept.answer(actorPayload(permissions))
    await waitFor(() => expect(refreshes()).toHaveLength(1))

    // The answer takes the permission away: the click made before it asks for nothing.
    await waitFor(() => expect((refresh as HTMLButtonElement).disabled).toBe(false))
    const lost = await askAccountAgain(client)
    fireEvent.click(refresh)
    await lost.answer(actorPayload(['repos:read']))
    await waitFor(() => expect(screen.queryByTestId('repos-refresh-repo-1')).toBeNull())
    expect(refreshes()).toHaveLength(1)
  })

  const importActions = [
    {
      what: 'the start of a batch import',
      needs: 'repos:create',
      open: async () => {
        fireEvent.click(await screen.findByTestId('repos-batch-import-button'))
        fireEvent.change(await screen.findByTestId('batch-import-textarea'), {
          target: { value: 'https://example.test/org/new.git' },
        })
      },
      button: 'batch-import-start',
      path: '/api/cached-repos/batch-import',
    },
    {
      what: 'the retry of a repository in a batch',
      needs: 'repos:execute',
      open: async () => {
        fireEvent.click(await screen.findByTestId('repos-batch-import-button'))
        await screen.findByTestId('batch-import-retry-row-1')
      },
      button: 'batch-import-retry-row-1',
      path: '/api/cached-repos/imports/batch-1/rows/row-1/retry',
    },
  ] as const
  test.each(importActions)(
    'asking for the account again: $what waits for the answer and goes by it',
    async ({ needs, open, button, path }) => {
      installMockWebSocket()
      if (needs === 'repos:execute') localStorage.setItem('repo-import-batch-id', 'batch-1')
      const permissions: Permission[] = ['repos:read', needs]
      const calls = installFetch(permissions)
      const { client } = renderPage()
      const sent = () => calls.filter((call) => call.method === 'POST' && call.pathname === path)
      await open()

      // The answer takes the permission away: the click made before it asks for nothing.
      const lost = await askAccountAgain(client)
      fireEvent.click(screen.getByTestId(button))
      await act(async () => new Promise((later) => setTimeout(later, 20)))
      expect(sent()).toEqual([])
      await lost.answer(actorPayload(['repos:read']))
      await waitFor(() => expect(screen.queryByTestId('batch-import-dialog')).toBeNull())
      expect(sent()).toEqual([])

      setPermissions(client, permissions)
      await open()
      const kept = await askAccountAgain(client)
      fireEvent.click(screen.getByTestId(button))
      await act(async () => new Promise((later) => setTimeout(later, 20)))
      // Nothing seems to happen, so it is pressed again. That is still one request.
      fireEvent.click(screen.getByTestId(button))
      await act(async () => new Promise((later) => setTimeout(later, 20)))
      expect(sent()).toEqual([])
      await kept.answer(actorPayload(permissions))
      await waitFor(() => expect(sent()).toHaveLength(1))
      await act(async () => new Promise((later) => setTimeout(later, 20)))
      expect(sent()).toHaveLength(1)
    },
  )

  test('a repository that is being deleted is not deleted again; another one can be', async () => {
    const answers = { 'repo-1': deferred<Response>(), 'repo-2': deferred<Response>() }
    const unused = { ...cachedRepo, referencingTaskCount: 0 }
    const calls = installFetch(['repos:read', 'repos:delete'], {
      repos: [unused, { ...unused, id: 'repo-2' }],
      repoDeleteResponses: {
        'repo-1': answers['repo-1'].promise,
        'repo-2': answers['repo-2'].promise,
      },
    })
    renderPage()
    const button = (id: string) => screen.getByTestId(`repos-delete-${id}`) as HTMLButtonElement
    const deletions = () =>
      calls.filter((call) => call.method === 'DELETE').map((call) => call.pathname)
    await screen.findByTestId('repos-delete-repo-1')

    fireEvent.click(button('repo-1'))
    await waitFor(() => expect(deletions()).toEqual(['/api/cached-repos/repo-1']))
    fireEvent.click(button('repo-1'))
    fireEvent.click(button('repo-2'))
    await waitFor(() =>
      expect(deletions()).toEqual(['/api/cached-repos/repo-1', '/api/cached-repos/repo-2']),
    )
    // The first one is still on its way, although it is no longer the last one that was started.
    fireEvent.click(button('repo-1'))
    await act(async () => new Promise((later) => setTimeout(later, 20)))
    expect(deletions()).toHaveLength(2)

    // Refused or done, its button is free again.
    answers['repo-1'].resolve(new Response('{"code":"repo-in-use"}', { status: 409 }))
    await waitFor(() => expect(button('repo-1').disabled).toBe(false))
    expect(button('repo-2').disabled).toBe(true)
    answers['repo-2'].resolve(new Response(null, { status: 204 }))
    await waitFor(() => expect(button('repo-2').disabled).toBe(false))
  })

  test('permissions end when the account cannot be read again, although the cache keeps the old answer', async () => {
    const permissions: Permission[] = ['repos:read', 'repos:execute', 'repos:delete']
    const calls = installFetch(permissions)
    const { client } = renderPage()
    const refresh = await screen.findByTestId('repos-refresh-repo-1')

    const asked = await askAccountAgain(client)
    fireEvent.click(refresh)
    await asked.fail()
    expect(client.getQueryState([...ACTOR_QUERY_KEY, 'tok'])?.status).toBe('error')
    expect(client.getQueryData([...ACTOR_QUERY_KEY, 'tok'])).toEqual(actorPayload(permissions))
    expect(hasPermissionAtRequest(client, 'repos:execute')).toBe(false)
    await waitFor(() => expect(screen.queryByTestId('repos-refresh-repo-1')).toBeNull())
    expect(screen.queryByTestId('repos-delete-repo-1')).toBeNull()
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([])
  })

  test.each([
    {
      permission: 'repos:create' as const,
      batchAction: 'create',
      refresh: false,
      repoDelete: false,
      newGroup: true,
      editGroup: false,
      deleteGroup: false,
    },
    {
      permission: 'repos:update' as const,
      batchAction: null,
      refresh: false,
      repoDelete: false,
      newGroup: false,
      editGroup: true,
      deleteGroup: false,
    },
    {
      permission: 'repos:delete' as const,
      batchAction: null,
      refresh: false,
      repoDelete: true,
      newGroup: false,
      editGroup: false,
      deleteGroup: true,
    },
    {
      permission: 'repos:execute' as const,
      batchAction: 'retry',
      refresh: true,
      repoDelete: false,
      newGroup: false,
      editGroup: false,
      deleteGroup: false,
    },
  ])('$permission exposes only its own controls', async (expected) => {
    if (expected.permission === 'repos:execute') localStorage.setItem('repo-import-batch-id', 'b1')
    installFetch(['repos:read', expected.permission])
    const { client } = renderPage()

    await screen.findByTestId('repos-row-repo-1')
    await waitForActor(client)
    const batchAction = screen.queryByTestId('repos-batch-import-button')
    expect(batchAction?.getAttribute('data-repo-action') ?? null).toBe(expected.batchAction)
    expect(screen.queryByTestId('repos-refresh-repo-1') !== null).toBe(expected.refresh)
    expect(screen.queryByTestId('repos-delete-repo-1') !== null).toBe(expected.repoDelete)

    fireEvent.click(screen.getByTestId('repos-tab-groups'))
    await screen.findByTestId('repo-group-row-group-1')
    expect(screen.queryByTestId('repo-groups-new') !== null).toBe(expected.newGroup)
    expect(screen.queryByTestId('repo-group-edit-group-1') !== null).toBe(expected.editGroup)
    expect(screen.queryByTestId('repo-group-delete-group-1') !== null).toBe(expected.deleteGroup)
  })
})

describe('/repos runtime permission downgrade', () => {
  const allPermissions: Permission[] = [
    'repos:read',
    'repos:create',
    'repos:update',
    'repos:delete',
    'repos:execute',
  ]

  test('closes create, update, and delete dialogs as soon as their grant disappears', async () => {
    const calls = installFetch(allPermissions)
    const { client } = renderPage()
    await screen.findByTestId('repos-row-repo-1')
    await waitForActor(client)

    fireEvent.click(screen.getByTestId('repos-batch-import-button'))
    expect(await screen.findByTestId('batch-import-dialog')).toBeTruthy()
    fireEvent.change(screen.getByTestId('batch-import-textarea'), {
      target: { value: 'https://example.test/new.git' },
    })
    const staleStart = screen.getByTestId('batch-import-start')
    const startClick = vi.fn()
    staleStart.addEventListener('click', startClick)
    act(() => {
      client.setQueryData(
        [...ACTOR_QUERY_KEY, 'tok'],
        actorPayload(allPermissions.filter((permission) => permission !== 'repos:create')),
      )
      expect(staleStart.isConnected).toBe(true)
      fireEvent.click(staleStart)
    })
    expect(startClick).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByTestId('batch-import-dialog')).toBeNull())
    expect(calls.filter((call) => call.pathname === '/api/cached-repos/batch-import')).toEqual([])

    setPermissions(client, allPermissions)
    fireEvent.click(screen.getByTestId('repos-tab-groups'))
    await screen.findByTestId('repo-group-row-group-1')

    fireEvent.click(screen.getByTestId('repo-groups-new'))
    expect(await screen.findByTestId('repo-group-editor-dialog')).toBeTruthy()
    setPermissions(
      client,
      allPermissions.filter((permission) => permission !== 'repos:create'),
    )
    await waitFor(() => expect(screen.queryByTestId('repo-group-editor-dialog')).toBeNull())

    setPermissions(client, allPermissions)
    fireEvent.click(await screen.findByTestId('repo-group-edit-group-1'))
    expect(await screen.findByTestId('repo-group-editor-dialog')).toBeTruthy()
    const staleSave = screen.getByTestId('repo-group-save') as HTMLButtonElement
    await waitFor(() => expect(staleSave.disabled).toBe(false))
    const saveClick = vi.fn()
    staleSave.addEventListener('click', saveClick)
    act(() => {
      client.setQueryData(
        [...ACTOR_QUERY_KEY, 'tok'],
        actorPayload(allPermissions.filter((permission) => permission !== 'repos:update')),
      )
      expect(staleSave.isConnected).toBe(true)
      fireEvent.click(staleSave)
    })
    expect(saveClick).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByTestId('repo-group-editor-dialog')).toBeNull())
    expect(
      calls.filter((call) => call.pathname === '/api/repo-groups/group-1' && call.method === 'PUT'),
    ).toEqual([])

    setPermissions(client, allPermissions)
    fireEvent.click(await screen.findByTestId('repo-group-delete-group-1'))
    await waitFor(() => expect(document.querySelector('.confirm-dialog')).not.toBeNull())
    const staleGroupDelete = document.querySelector(
      '.confirm-dialog .btn--danger',
    ) as HTMLButtonElement
    const groupDeleteClick = vi.fn()
    staleGroupDelete.addEventListener('click', groupDeleteClick)
    act(() => {
      client.setQueryData(
        [...ACTOR_QUERY_KEY, 'tok'],
        actorPayload(allPermissions.filter((permission) => permission !== 'repos:delete')),
      )
      expect(staleGroupDelete.isConnected).toBe(true)
      fireEvent.click(staleGroupDelete)
    })
    expect(groupDeleteClick).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.querySelector('.confirm-dialog')).toBeNull())
    expect(
      calls.filter(
        (call) => call.pathname === '/api/repo-groups/group-1' && call.method === 'DELETE',
      ),
    ).toEqual([])

    setPermissions(client, allPermissions)
    fireEvent.click(screen.getByTestId('repos-tab-repos'))
    fireEvent.click(await screen.findByTestId('repos-delete-repo-1'))
    expect(await screen.findByTestId('repos-delete-confirm')).toBeTruthy()
    const staleRepoDelete = screen.getByTestId('repos-delete-confirm-action')
    const repoDeleteClick = vi.fn()
    staleRepoDelete.addEventListener('click', repoDeleteClick)
    act(() => {
      client.setQueryData(
        [...ACTOR_QUERY_KEY, 'tok'],
        actorPayload(allPermissions.filter((permission) => permission !== 'repos:delete')),
      )
      expect(staleRepoDelete.isConnected).toBe(true)
      fireEvent.click(staleRepoDelete)
    })
    expect(repoDeleteClick).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByTestId('repos-delete-confirm')).toBeNull())
    expect(
      calls.filter(
        (call) => call.pathname === '/api/cached-repos/repo-1' && call.method === 'DELETE',
      ),
    ).toEqual([])
  })

  test('group delete 409 keeps the named target open and force retry sends exactly one second request', async () => {
    const control: FetchControl = {
      groupDeleteResponses: [
        new Response(
          JSON.stringify({
            ok: false,
            code: 'repo-group-has-references',
            message: 'group is referenced',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
        new Response(
          JSON.stringify({
            ok: true,
            archivedMemories: 0,
            detachedReferences: 1,
            disabledSchedules: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ],
    }
    const calls = installFetch(allPermissions, control)
    const { client } = renderPage()
    await waitForActor(client)
    fireEvent.click(screen.getByTestId('repos-tab-groups'))
    await screen.findByTestId('repo-group-delete-group-1')
    fireEvent.click(screen.getByTestId('repo-group-delete-group-1'))
    const dialog = document.querySelector('.confirm-dialog') as HTMLElement
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    const force = await screen.findByRole('button', { name: 'Force delete' })
    const forceDialog = document.querySelector('.confirm-dialog') as HTMLElement
    expect(dialog.isConnected).toBe(false)
    expect(within(forceDialog).getByText(/Browseable group/)).toBeTruthy()
    expect(within(forceDialog).queryByRole('alert')).toBeNull()
    expect(
      calls.filter(
        (call) => call.pathname === '/api/repo-groups/group-1' && call.method === 'DELETE',
      ),
    ).toHaveLength(1)

    fireEvent.click(force)
    await screen.findByTestId('repo-group-delete-report')
    await waitFor(() => expect(document.querySelector('.confirm-dialog')).toBeNull())
    expect(
      calls
        .filter((call) => call.pathname === '/api/repo-groups/group-1' && call.method === 'DELETE')
        .map((call) => call.search),
    ).toEqual(['', '?force=1'])
  })

  test('delete downgrade closes a 409 force session and its connected stale force handler is inert', async () => {
    const control: FetchControl = {
      groupDeleteResponses: [
        new Response(
          JSON.stringify({
            ok: false,
            code: 'repo-group-has-references',
            message: 'group is referenced',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ],
    }
    const calls = installFetch(allPermissions, control)
    const { client } = renderPage()
    await waitForActor(client)
    fireEvent.click(screen.getByTestId('repos-tab-groups'))
    await screen.findByTestId('repo-group-delete-group-1')
    fireEvent.click(screen.getByTestId('repo-group-delete-group-1'))
    fireEvent.click(
      within(document.querySelector('.confirm-dialog') as HTMLElement).getByRole('button', {
        name: 'Delete',
      }),
    )
    const staleForce = await screen.findByRole('button', { name: 'Force delete' })
    const forceClick = vi.fn()
    staleForce.addEventListener('click', forceClick)

    act(() => {
      client.setQueryData(
        [...ACTOR_QUERY_KEY, 'tok'],
        actorPayload(allPermissions.filter((permission) => permission !== 'repos:delete')),
      )
      expect(staleForce.isConnected).toBe(true)
      fireEvent.click(staleForce)
    })
    expect(forceClick).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.querySelector('.confirm-dialog')).toBeNull())
    expect(
      calls.filter(
        (call) => call.pathname === '/api/repo-groups/group-1' && call.method === 'DELETE',
      ),
    ).toHaveLength(1)
  })

  test('an in-flight 409 callback after delete downgrade cannot restore force UI or stale errors', async () => {
    const deleteResponse = deferred<Response>()
    const control: FetchControl = { groupDeleteResponses: [deleteResponse.promise] }
    const calls = installFetch(allPermissions, control)
    const { client } = renderPage()
    await waitForActor(client)
    fireEvent.click(screen.getByTestId('repos-tab-groups'))
    await screen.findByTestId('repo-group-delete-group-1')
    fireEvent.click(screen.getByTestId('repo-group-delete-group-1'))
    fireEvent.click(
      within(document.querySelector('.confirm-dialog') as HTMLElement).getByRole('button', {
        name: 'Delete',
      }),
    )
    await waitFor(() =>
      expect(
        calls.filter(
          (call) => call.pathname === '/api/repo-groups/group-1' && call.method === 'DELETE',
        ),
      ).toHaveLength(1),
    )

    setPermissions(
      client,
      allPermissions.filter((permission) => permission !== 'repos:delete'),
    )
    await waitFor(() => expect(document.querySelector('.confirm-dialog')).toBeNull())

    await act(async () => {
      deleteResponse.resolve(
        new Response(
          JSON.stringify({
            ok: false,
            code: 'repo-group-has-references',
            message: 'group is referenced',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      )
      await deleteResponse.promise
    })

    expect(screen.queryByRole('button', { name: 'Force delete' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    setPermissions(client, allPermissions)
    await screen.findByTestId('repo-group-delete-group-1')
    expect(screen.queryByRole('button', { name: 'Force delete' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(
      calls.filter(
        (call) => call.pathname === '/api/repo-groups/group-1' && call.method === 'DELETE',
      ),
    ).toHaveLength(1)
  })

  test('connected stale refresh and delete handlers cannot dispatch in the render-lag window', async () => {
    const calls = installFetch(allPermissions)
    const { client } = renderPage()
    await screen.findByTestId('repos-row-repo-1')
    await waitForActor(client)
    const staleRefresh = screen.getByTestId('repos-refresh-repo-1')
    const staleDelete = screen.getByTestId('repos-delete-repo-1')
    const refreshClick = vi.fn()
    const deleteClick = vi.fn()
    staleRefresh.addEventListener('click', refreshClick)
    staleDelete.addEventListener('click', deleteClick)

    act(() => {
      client.setQueryData([...ACTOR_QUERY_KEY, 'tok'], actorPayload(['repos:read']))
      expect(staleRefresh.isConnected).toBe(true)
      expect(staleDelete.isConnected).toBe(true)
      fireEvent.click(staleRefresh)
      fireEvent.click(staleDelete)
    })
    expect(refreshClick).toHaveBeenCalledTimes(1)
    expect(deleteClick).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(screen.queryByTestId('repos-refresh-repo-1')).toBeNull()
      expect(screen.queryByTestId('repos-delete-repo-1')).toBeNull()
    })

    expect(
      calls.filter(
        (call) =>
          call.pathname.includes('/refresh') ||
          (call.pathname === '/api/cached-repos/repo-1' && call.method === 'DELETE'),
      ),
    ).toEqual([])
  })
})
