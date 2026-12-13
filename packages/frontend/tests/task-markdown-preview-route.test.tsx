// RFC-105 — /tasks/$id/preview standalone Markdown preview route.
//
// Four states: file mode renders the markdown via Prose (heading + table roles),
// inline-port mode rebuilds the body from the node-runs outputs, an invalid
// search shows "无效预览链接", and an oversized file shows the size hint with no
// Prose. Asserts via roles (the Prose contract), not DOM structure.

import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from '@tanstack/react-router'
import '../src/i18n'
import { TaskMarkdownPreviewPage } from '../src/routes/tasks.preview'
import { validatePreviewSearch } from '../src/lib/markdown-preview'
import { api } from '@/api/client'

let apiGetSpy: MockInstance

beforeEach(() => {
  apiGetSpy = vi.spyOn(api, 'get')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderRoute(initialPath: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const preview = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/$id/preview',
    validateSearch: (raw: Record<string, unknown>) => validatePreviewSearch(raw),
    component: TaskMarkdownPreviewPage,
  })
  const taskDetail = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/$id',
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([preview, taskDetail]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  })
  const view = render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  )
  return { qc, view }
}

const MD = '# Hello\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n'

describe('TaskMarkdownPreviewPage', () => {
  test('file mode renders markdown via Prose (heading + table)', async () => {
    apiGetSpy.mockResolvedValue({
      path: 'docs/report.md',
      content: MD,
      oversized: false,
      size: MD.length,
    })
    renderRoute('/tasks/T1/preview?path=docs/report.md')
    expect(await screen.findByRole('heading', { name: 'Hello' })).toBeTruthy()
    expect(await screen.findByRole('table')).toBeTruthy()
    expect(screen.queryByTestId('md-preview-back')).toBeNull()
  })

  test('inline-port mode rebuilds body from node-runs outputs', async () => {
    apiGetSpy.mockResolvedValue({
      runs: [],
      outputs: [{ nodeRunId: 'r1', port: 'doc', value: '# FromPort', kind: 'markdown' }],
    })
    renderRoute('/tasks/T1/preview?runId=r1&port=doc')
    expect(await screen.findByRole('heading', { name: 'FromPort' })).toBeTruthy()
  })

  test('invalid search shows the invalid-link message, no fetch', async () => {
    renderRoute('/tasks/T1/preview')
    expect(await screen.findByTestId('md-preview-invalid')).toBeTruthy()
    expect(apiGetSpy).not.toHaveBeenCalled()
  })

  test('oversized file shows the size hint and no Prose', async () => {
    apiGetSpy.mockResolvedValue({
      path: 'big.md',
      content: '',
      oversized: true,
      size: 5_000_000,
    })
    renderRoute('/tasks/T1/preview?path=big.md')
    expect(await screen.findByTestId('md-preview-oversized')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Hello' })).toBeNull()
  })

  test('file error exposes retry and recovers without leaving the preview route', async () => {
    apiGetSpy.mockRejectedValueOnce(new Error('file preview unavailable')).mockResolvedValueOnce({
      path: 'docs/report.md',
      content: MD,
      oversized: false,
      size: MD.length,
    })
    renderRoute('/tasks/T1/preview?path=docs/report.md')

    expect((await screen.findByRole('alert')).textContent).toContain('file preview unavailable')
    fireEvent.click(screen.getByRole('button', { name: /retry|重试/i }))
    expect(await screen.findByRole('heading', { name: 'Hello' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByTestId('md-preview-back')).toBeNull()
  })

  test('file stale refetch failure keeps rendered markdown and retry refreshes it', async () => {
    apiGetSpy
      .mockResolvedValueOnce({
        path: 'docs/report.md',
        content: MD,
        oversized: false,
        size: MD.length,
      })
      .mockRejectedValueOnce(new Error('background preview refresh failed'))
      .mockResolvedValueOnce({
        path: 'docs/report.md',
        content: '# Refreshed',
        oversized: false,
        size: 11,
      })
    const { qc } = renderRoute('/tasks/T1/preview?path=docs/report.md')
    expect(await screen.findByRole('heading', { name: 'Hello' })).toBeTruthy()

    await qc.refetchQueries({ queryKey: ['worktreeFile', 'T1', 'docs/report.md'], exact: true })
    expect((await screen.findByRole('alert')).textContent).toContain(
      'background preview refresh failed',
    )
    expect(screen.getByRole('heading', { name: 'Hello' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /retry|重试/i }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await screen.findByRole('heading', { name: 'Refreshed' })).toBeTruthy()
  })
})
