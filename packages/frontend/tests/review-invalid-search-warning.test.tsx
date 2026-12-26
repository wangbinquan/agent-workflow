// RFC-198 PR5 — unknown review version/round search values canonicalize with
// replace and surface a one-shot in-app warning that cannot replay from history.
//
// The last describe block locks another family: that replace must not happen while
// a navigation to another page is pending. The page is still mounted then, and
// replacing its own address would undo the user's click.

import { StrictMode } from 'react'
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
import type { DocVersion, ReviewDetail, ReviewRoundSummary } from '@agent-workflow/shared'

import { api } from '../src/api/client'
import i18n from '../src/i18n'
import { Route as ReviewRoute } from '../src/routes/reviews.detail'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'
import { installMockWebSocket } from './helpers/mockWebSocket'

function version(nodeRunId: string): DocVersion {
  return {
    id: `${nodeRunId}-current`,
    taskId: `task-${nodeRunId}`,
    reviewNodeId: 'review-node',
    reviewNodeRunId: nodeRunId,
    sourceNodeId: 'source-node',
    sourcePortName: 'document',
    versionIndex: 1,
    reviewIteration: 0,
    bodyPath: `runs/${nodeRunId}/current.md`,
    commentsJson: '[]',
    decision: 'pending',
    decisionReason: null,
    promptSnapshot: null,
    createdAt: 0,
    decidedAt: null,
    decidedBy: null,
  }
}

function detail(nodeRunId: string, multi: boolean): ReviewDetail {
  const current = version(nodeRunId)
  return {
    capabilities: {
      scope: 'task',
      canAddComment: true,
      canEditOwnComments: true,
      canDeleteOwnComments: true,
      canManageAnyComments: false,
      canSelectDocuments: true,
      canDecide: true,
    },
    summary: {
      nodeRunId,
      taskId: `task-${nodeRunId}`,
      taskName: `Task ${nodeRunId}`,
      workflowId: 'workflow',
      workflowName: 'Workflow',
      reviewNodeId: 'review-node',
      title: `Review ${nodeRunId}`,
      description: '',
      currentVersionIndex: 1,
      reviewIteration: 0,
      decision: 'pending',
      awaitingReview: true,
      shardKey: null,
      isMultiDoc: multi,
      createdAt: 0,
      decidedAt: null,
    },
    currentVersion: current,
    currentBody: `# Current ${nodeRunId}`,
    comments: [],
    rerunnableOnReject: [],
    rerunnableOnIterate: [],
    ...(multi
      ? {
          documents: [
            {
              docVersionId: current.id,
              itemIndex: 0,
              itemPath: 'doc.md',
              title: 'Current document',
              selection: 'unselected' as const,
              commentCount: 0,
            },
          ],
        }
      : {}),
  }
}

function currentRound(nodeRunId: string): ReviewRoundSummary {
  return {
    roundKey: 'g1',
    reviewIteration: 0,
    roundGeneration: 1,
    decision: 'pending',
    decisionReason: null,
    decidedAt: null,
    decidedBy: null,
    decidedByRole: null,
    createdAt: 0,
    isCurrent: true,
    members: [
      {
        docVersionId: `${nodeRunId}-current`,
        itemIndex: 0,
        itemPath: 'doc.md',
        title: 'Current document',
        selection: 'unselected',
        commentCount: 0,
        decision: 'pending',
      },
    ],
  }
}

/** Keeps a navigation to /before or to a review named `*-next` pending until it opens. */
let destinationGate: Promise<void> | undefined
/** Holds back the version list and the round list. */
let listGate: Promise<void> = Promise.resolve()

const lightRoot = createRootRoute({ component: () => <Outlet /> })
const reviewRoute = createRoute({
  getParentRoute: () => lightRoot,
  path: '/reviews/$nodeRunId',
  validateSearch: ReviewRoute.options.validateSearch,
  component: ReviewRoute.options.component,
  beforeLoad: ({ params }) => (params.nodeRunId.endsWith('-next') ? destinationGate : undefined),
})
const beforeRoute = createRoute({
  getParentRoute: () => lightRoot,
  path: '/before',
  component: () => <div data-testid="before-page" />,
  beforeLoad: () => destinationGate,
})
const taskRoute = createRoute({
  getParentRoute: () => lightRoot,
  path: '/tasks/$id',
  component: () => null,
})
const routeTree = lightRoot.addChildren([reviewRoute, beforeRoute, taskRoute])

function renderReview(initialEntries: string[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries }),
  })
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        {/* The test route tree intentionally omits unrelated product routes. */}
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <RouterProvider router={router as any} />
      </QueryClientProvider>
    </StrictMode>,
  )
  return { client, router }
}

beforeEach(async () => {
  destinationGate = undefined
  listGate = Promise.resolve()
  await i18n.changeLanguage('en-US')
  setBaseUrl('http://daemon.test')
  setToken('test-token')
  installMockWebSocket()
  vi.spyOn(api, 'post').mockResolvedValue([] as never)
  vi.spyOn(api, 'patch').mockResolvedValue(undefined as never)
  vi.spyOn(api, 'delete').mockResolvedValue(undefined as never)
  vi.spyOn(api, 'get').mockImplementation(((url: string) => {
    if (url === '/api/config') return Promise.resolve({})
    const versions = url.match(/^\/api\/reviews\/([^/]+)\/versions$/)
    if (versions !== null) return listGate.then(() => [version(decodeURIComponent(versions[1]!))])
    const rounds = url.match(/^\/api\/reviews\/([^/]+)\/rounds$/)
    if (rounds !== null) return listGate.then(() => [currentRound(decodeURIComponent(rounds[1]!))])
    const current = url.match(/^\/api\/reviews\/([^/]+)$/)
    if (current !== null) {
      const nodeRunId = decodeURIComponent(current[1]!)
      return Promise.resolve(detail(nodeRunId, nodeRunId.startsWith('multi')))
    }
    return Promise.reject(new Error(`unexpected GET ${url}`))
  }) as typeof api.get)
})

afterEach(() => {
  cleanup()
  clearToken()
  vi.restoreAllMocks()
})

describe('/reviews/$nodeRunId unknown search warnings', () => {
  test('unknown version survives replace, clears on route-id change, and is dismissible', async () => {
    const { router } = renderReview(['/reviews/single-one?version=missing-version'])

    const warning = await screen.findByTestId('review-invalid-version-warning')
    expect(warning.textContent).toContain('missing-version')
    await waitFor(() => expect(router.state.location.search).toEqual({}))
    expect(screen.getByTestId('review-invalid-version-warning')).toBe(warning)

    await act(async () => {
      await router.navigate({
        to: '/reviews/$nodeRunId',
        params: { nodeRunId: 'single-two' },
        search: {},
      })
    })
    await screen.findByText('Current single-two')
    expect(screen.queryByTestId('review-invalid-version-warning')).toBeNull()

    await act(async () => {
      await router.navigate({
        to: '/reviews/$nodeRunId',
        params: { nodeRunId: 'single-two' },
        search: { version: 'another-missing' },
      })
    })
    const nextWarning = await screen.findByTestId('review-invalid-version-warning')
    fireEvent.click(within(nextWarning).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('review-invalid-version-warning')).toBeNull())
  })

  test('replace removes the bad version entry, so Back/Forward and a fresh canonical mount do not replay', async () => {
    const { router } = renderReview(['/before', '/reviews/single-one?version=missing-version'])
    await screen.findByTestId('review-invalid-version-warning')
    await waitFor(() => expect(router.state.location.search).toEqual({}))

    router.history.back()
    await screen.findByTestId('before-page')
    router.history.forward()
    await screen.findByText('Current single-one')
    expect(screen.queryByTestId('review-invalid-version-warning')).toBeNull()

    cleanup()
    renderReview(['/reviews/single-one'])
    await screen.findByText('Current single-one')
    expect(screen.queryByTestId('review-invalid-version-warning')).toBeNull()
  })

  test('unknown multi-doc round survives replace, then route-id and Back/Forward cannot replay it', async () => {
    const { router } = renderReview(['/before', '/reviews/multi-one?round=missing-round'])

    const warning = await screen.findByTestId('review-invalid-round-warning')
    expect(warning.textContent).toContain('missing-round')
    await waitFor(() => expect(router.state.location.search).toEqual({}))
    expect(screen.getByTestId('review-invalid-round-warning')).toBe(warning)

    await act(async () => {
      await router.navigate({
        to: '/reviews/$nodeRunId',
        params: { nodeRunId: 'multi-two' },
        search: {},
      })
    })
    await screen.findByText('Current multi-two')
    expect(screen.queryByTestId('review-invalid-round-warning')).toBeNull()

    router.history.back()
    await screen.findByText('Current multi-one')
    expect(screen.queryByTestId('review-invalid-round-warning')).toBeNull()
    router.history.back()
    await screen.findByTestId('before-page')
    router.history.forward()
    await screen.findByText('Current multi-one')
    expect(screen.queryByTestId('review-invalid-round-warning')).toBeNull()
  })
})

function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => act(async () => open()) }
}

describe.each([
  ['version', 'single-one', 'review-invalid-version-warning'],
  ['round', 'multi-one', 'review-invalid-round-warning'],
])('/reviews/$nodeRunId — leaving is never undone by an unknown %s', (key, review, warningId) => {
  const own = `/reviews/${review}`
  const start = `${own}?${key}=missing`

  /** The page learns that the search value is unknown only once the list arrives; the case decides when. */
  async function openWaitingForTheList() {
    const list = gate()
    const destination = gate()
    listGate = list.opened
    destinationGate = destination.opened
    const { router } = renderReview([start])
    const listUrl = `/api${own}/${key}s`
    await waitFor(() =>
      expect(vi.mocked(api.get).mock.calls.some(([url]) => url === listUrl)).toBe(true),
    )
    await waitFor(() => expect(router.state.resolvedLocation?.href).toBe(start))
    expect(screen.queryByText(`Current ${review}`)).toBeNull()
    // Every URL written from now on, so a bounce shows even if something later repairs it.
    const written: string[] = []
    router.history.subscribe(({ location }) => written.push(location.href))
    return {
      router,
      written,
      async listArrives() {
        await list.open()
        // An unknown value falls back to the current body: the page has seen the list.
        await screen.findByText(`Current ${review}`)
      },
      openDestination: destination.open,
    }
  }

  test.each([
    ['another page', '/before'],
    // Same route, same mounted component: only the id tells that the user has left.
    ['another review', `${own}-next`],
  ])('the list arriving while %s loads writes nothing', async (_name, href) => {
    const { router, written, listArrives, openDestination } = await openWaitingForTheList()

    act(() => router.history.push(href))
    await listArrives()
    expect(written).toEqual([href])
    expect(screen.queryByTestId(warningId)).toBeNull()

    await openDestination()
    await waitFor(() => expect(screen.queryByText(`Current ${review}`)).toBeNull())
    expect(written).toEqual([href])
    expect(router.state.location.href).toBe(href)
  })

  test('the same list does correct the address while the user stays', async () => {
    const { written, listArrives } = await openWaitingForTheList()

    await listArrives()
    await screen.findByTestId(warningId)
    expect(written).toEqual([own])
  })

  test('a user who turns back before the other page has loaded still gets the correction', async () => {
    const { router, written, listArrives } = await openWaitingForTheList()

    act(() => router.history.push('/before'))
    await listArrives()
    act(() => router.history.back())

    await screen.findByTestId(warningId)
    expect(written).toEqual(['/before', start, own])
  })
})
