import type { ReviewNodeReviewerConfig, TaskMembers } from '@agent-workflow/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { api } from '../src/api/client'
import i18n from '../src/i18n'
import { Route as ReviewersRoute } from '../src/routes/tasks.reviewers'
import { clearToken, setToken } from '../src/stores/auth'

const reviewer = {
  id: 'reviewer',
  username: 'reviewer',
  displayName: 'Review Person',
  role: 'user' as const,
  status: 'active' as const,
}

const config: ReviewNodeReviewerConfig = {
  taskId: 'task-1',
  canManage: true,
  nodes: [
    {
      reviewNodeId: 'review-a',
      title: 'Architecture review',
      description: 'Read the proposal.',
      reviewers: [reviewer],
    },
  ],
}

const members: TaskMembers = {
  taskId: 'task-1',
  ownerUserId: 'owner',
  owner: {
    id: 'owner',
    username: 'owner',
    displayName: 'Owner',
    role: 'user',
    status: 'active',
  },
  members: [],
  canManage: true,
  canOperate: true,
}

function renderPage() {
  const lightRoot = createRootRoute({ component: () => <Outlet /> })
  const reviewersRoute = createRoute({
    getParentRoute: () => lightRoot,
    path: '/tasks/$taskId/reviewers',
    component: ReviewersRoute.options.component,
  })
  const taskStub = createRoute({
    getParentRoute: () => lightRoot,
    path: '/tasks/$taskId',
    component: () => null,
  })
  const router = createRouter({
    routeTree: lightRoot.addChildren([reviewersRoute, taskStub]),
    history: createMemoryHistory({ initialEntries: ['/tasks/task-1/reviewers'] }),
  })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  setToken('test-token')
  vi.spyOn(api, 'get').mockImplementation(((url: string) => {
    if (url === '/api/tasks/task-1/reviewers') return Promise.resolve(config)
    if (url === '/api/tasks/task-1/members') return Promise.resolve(members)
    return Promise.resolve([])
  }) as typeof api.get)
  vi.spyOn(api, 'put').mockResolvedValue({
    ...config,
    nodes: [{ ...config.nodes[0], reviewers: [] }],
  })
})

afterEach(() => {
  cleanup()
  clearToken()
  vi.restoreAllMocks()
})

describe('RFC-340 task reviewer configuration page', () => {
  test('shows the opinion-only rule and saves a full replacement', async () => {
    renderPage()
    expect(await screen.findByText('Architecture review')).toBeTruthy()
    expect(
      screen.getByText(
        /They cannot delete comments, approve, regenerate, reject, or select documents/,
      ),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Remove Review Person' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(api.put).toHaveBeenCalledWith('/api/tasks/task-1/reviewers', {
        nodes: [{ reviewNodeId: 'review-a', reviewerUserIds: [] }],
      })
    })
    expect(await screen.findByText('Reviewer configuration saved.')).toBeTruthy()
  })
})
