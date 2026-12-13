// RFC-105 — WorktreeFilePreview "预览" button gate.
//
// A markdown file (`.md`/`.markdown`, not oversized) shows a Preview link to the
// standalone preview route; other extensions and oversized files do not.

import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import '../src/i18n'
import { api } from '@/api/client'
import { WorktreeFilePreview } from '../src/components/WorktreeFilesPanel'
import { validatePreviewSearch } from '../src/lib/markdown-preview'

let apiGetSpy: MockInstance

beforeEach(() => {
  apiGetSpy = vi.spyOn(api, 'get')
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

async function renderPreview(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const index = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => <WorktreeFilePreview taskId="T1" path={path} />,
  })
  const preview = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/$id/preview',
    validateSearch: (raw: Record<string, unknown>) => validatePreviewSearch(raw),
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([index, preview]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  return render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  )
}

describe('WorktreeFilePreview preview button', () => {
  test('.md file shows a Preview link to the preview route', async () => {
    apiGetSpy.mockResolvedValue({
      path: 'docs/report.md',
      content: '# Doc',
      oversized: false,
      size: 5,
    })
    await renderPreview('docs/report.md')
    const link = (await screen.findByTestId('worktree-files-preview-btn')) as HTMLAnchorElement
    const href = link.getAttribute('href') ?? ''
    expect(href).toContain('/tasks/T1/preview')
    expect(href).toContain('report.md')
  })

  test('non-markdown file shows no Preview link', async () => {
    apiGetSpy.mockResolvedValue({
      path: 'docs/notes.txt',
      content: 'plain',
      oversized: false,
      size: 5,
    })
    await renderPreview('docs/notes.txt')
    expect(await screen.findByTestId('worktree-files-download')).toBeTruthy()
    expect(screen.queryByTestId('worktree-files-preview-btn')).toBeNull()
  })

  test('oversized .md file shows no Preview link', async () => {
    apiGetSpy.mockResolvedValue({
      path: 'docs/huge.md',
      content: '',
      oversized: true,
      size: 5_000_000,
    })
    await renderPreview('docs/huge.md')
    expect(await screen.findByTestId('worktree-files-preview-oversized')).toBeTruthy()
    expect(screen.queryByTestId('worktree-files-preview-btn')).toBeNull()
  })
})
