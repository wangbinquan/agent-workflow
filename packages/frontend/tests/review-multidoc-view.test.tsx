// RFC-079 — multi-document review view: document list + approve gate +
// per-document selection. Locks the user-facing contract that the approve
// button is disabled until every document is decided and that the per-document
// Accept button hits the selection endpoint for the active document.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type * as ApiClientModule from '../src/api/client'
import type * as UseActorModule from '../src/hooks/useActor'
import type { DocVersion, ReviewDetail } from '@agent-workflow/shared'
import { ExecutionStatusContext } from '../src/hooks/useExecutionAvailability'

vi.mock('../src/api/client', async () => {
  const actual = await vi.importActual<typeof ApiClientModule>('../src/api/client')
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }
})
// useTaskSync opens a websocket; stub it out.
vi.mock('../src/hooks/useTaskSync', () => ({ useTaskSync: () => {} }))
vi.mock('../src/hooks/useActor', async () => {
  const actual = await vi.importActual<typeof UseActorModule>('../src/hooks/useActor')
  return {
    ...actual,
    useActor: () => ({
      status: 'success',
      data: {
        source: 'session',
        user: {
          id: 'reviewer',
          username: 'reviewer',
          displayName: 'Reviewer',
          role: 'user',
          status: 'active',
        },
      },
    }),
    usePermission: () => true,
  }
})

import { api } from '../src/api/client'
import { MultiDocReviewView } from '../src/components/review/MultiDocReviewView'

function doc(id: string): DocVersion {
  return {
    id,
    taskId: 't',
    reviewNodeId: 'rev',
    reviewNodeRunId: 'run',
    sourceNodeId: 'src',
    sourcePortName: 'cases',
    versionIndex: 1,
    reviewIteration: 0,
    bodyPath: `runs/t/${id}.md`,
    commentsJson: '[]',
    decision: 'pending',
    decisionReason: null,
    promptSnapshot: null,
    createdAt: 0,
    decidedAt: null,
    decidedBy: null,
  }
}

const detail: ReviewDetail = {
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
    nodeRunId: 'run',
    taskId: 't',
    taskName: 'T',
    workflowId: 'w',
    workflowName: 'W',
    reviewNodeId: 'rev',
    title: 'Review cases',
    description: '',
    currentVersionIndex: 1,
    reviewIteration: 0,
    decision: 'pending',
    awaitingReview: true,
    shardKey: null,
    isMultiDoc: true,
    createdAt: 0,
    decidedAt: null,
  },
  currentVersion: doc('d0'),
  // Distinct from the list titles so findByText('Case A') only matches the list.
  currentBody: '# Active document body\n\ntext',
  comments: [],
  rerunnableOnReject: [],
  rerunnableOnIterate: [],
  documents: [
    {
      docVersionId: 'd0',
      itemIndex: 0,
      itemPath: 'cases/a.md',
      title: 'Case A',
      selection: 'accepted',
      commentCount: 0,
    },
    {
      docVersionId: 'd1',
      itemIndex: 1,
      itemPath: 'cases/b.md',
      title: 'Case B',
      selection: 'unselected',
      commentCount: 0,
    },
    {
      docVersionId: 'd2',
      itemIndex: 2,
      itemPath: 'cases/c.md',
      title: 'Case C',
      selection: 'not_accepted',
      commentCount: 2,
    },
  ],
}

function wrap(node: React.ReactElement): ReturnType<typeof render> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  // The multi-doc header now renders a <Link to="/tasks/$id"> (jump to the
  // owning task), which needs a router context. Mount under a minimal memory
  // router that registers that route so the Link resolves.
  const rootRoute = createRootRoute({
    component: () => (
      <>
        {node}
        <Outlet />
      </>
    ),
  })
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => null,
  })
  const tasksRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/$id',
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, tasksRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  return render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

test('RFC-370 unavailable Task execution preserves document selection while preventing every round decision', async () => {
  const allSelected: ReviewDetail = {
    ...detail,
    documents: detail.documents!.map((item) => ({ ...item, selection: 'accepted' as const })),
  }
  ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) =>
    url === '/api/reviews/run' ? allSelected : undefined,
  )
  wrap(
    <ExecutionStatusContext.Provider
      value={{ mode: 'crewstation', state: 'standby', reason: null }}
    >
      <MultiDocReviewView nodeRunId="run" />
    </ExecutionStatusContext.Provider>,
  )
  await screen.findByText('Case A')
  expect((screen.getByTestId('multidoc-approve') as HTMLButtonElement).disabled).toBe(true)
  expect(
    (screen.getByRole('button', { name: /Revise per comments/i }) as HTMLButtonElement).disabled,
  ).toBe(true)
  const accept = screen.getByTestId('multidoc-accept') as HTMLButtonElement
  expect(accept.disabled).toBe(false)
  fireEvent.click(accept)
  await waitFor(() =>
    expect(api.patch).toHaveBeenCalledWith('/api/reviews/run/documents/d0/selection', {
      selection: 'accepted',
    }),
  )
  expect(vi.mocked(api.post).mock.calls.some(([url]) => String(url).endsWith('/decision'))).toBe(
    false,
  )
})

beforeEach(() => {
  ;(api.get as ReturnType<typeof vi.fn>).mockReset()
  ;(api.post as ReturnType<typeof vi.fn>).mockReset()
  ;(api.patch as ReturnType<typeof vi.fn>).mockReset()
  ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
    if (url === '/api/reviews/run') return Promise.resolve(detail)
    if (url === '/api/config') return Promise.resolve({})
    return Promise.resolve(undefined)
  })
  ;(api.post as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
    if (url === '/api/users/lookup') return Promise.resolve([])
    return Promise.resolve({ ok: true })
  })
  ;(api.patch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
})

describe('MultiDocReviewView', () => {
  test('node-scoped reviewer sees documents but no task link, selection, decision, or Q/W writes', async () => {
    const reviewerDetail: ReviewDetail = {
      ...detail,
      capabilities: {
        scope: 'review-node',
        canAddComment: true,
        canEditOwnComments: true,
        canDeleteOwnComments: false,
        canManageAnyComments: false,
        canSelectDocuments: false,
        canDecide: false,
      },
      comments: [
        {
          id: 'own-comment',
          docVersionId: 'd0',
          anchor: {
            sectionPath: '# Active document body',
            paragraphIdx: 0,
            offsetStart: 0,
            offsetEnd: 6,
            selectedText: 'Active',
            contextBefore: '',
            contextAfter: ' document body',
            occurrenceIndex: 1,
          },
          commentText: 'My review opinion',
          author: 'reviewer',
          authorRole: 'reviewer',
          createdAt: 1,
        },
        {
          id: 'other-comment',
          docVersionId: 'd0',
          anchor: {
            sectionPath: '# Active document body',
            paragraphIdx: 0,
            offsetStart: 0,
            offsetEnd: 6,
            selectedText: 'Active',
            contextBefore: '',
            contextAfter: ' document body',
            occurrenceIndex: 1,
          },
          commentText: 'Someone else opinion',
          author: 'other',
          authorRole: 'user',
          createdAt: 2,
        },
      ],
    }
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === '/api/reviews/run') return Promise.resolve(reviewerDetail)
      if (url === '/api/config') return Promise.resolve({})
      return Promise.resolve(undefined)
    })
    wrap(<MultiDocReviewView nodeRunId="run" />)
    expect(await screen.findByText('Case A')).toBeTruthy()
    expect(screen.queryByTestId('review-multidoc-task-link')).toBeNull()
    expect(screen.getByTestId('review-multidoc-task-label')).toBeTruthy()
    expect(screen.queryByTestId('multidoc-approve')).toBeNull()
    expect(screen.queryByTestId('multidoc-accept')).toBeNull()
    expect(screen.queryByTestId('multidoc-not-accept')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByDisplayValue('My review opinion')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'q' })
    fireEvent.keyDown(window, { key: 'w' })
    expect(api.patch).not.toHaveBeenCalled()
  })

  test('renders the document list and gates approve until all decided', async () => {
    wrap(<MultiDocReviewView nodeRunId="run" />)
    expect(await screen.findByText('Case A')).toBeTruthy()
    expect(screen.getByText('Case B')).toBeTruthy()
    expect(screen.getByText('Case C')).toBeTruthy()
    // d1 is 'unselected' → approve disabled.
    const approve = screen.getByTestId('multidoc-approve') as HTMLButtonElement
    expect(approve.disabled).toBe(true)
  })

  test('per-document Accept hits the selection endpoint for the active document', async () => {
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')
    fireEvent.click(screen.getByTestId('multidoc-accept'))
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith('/api/reviews/run/documents/d0/selection', {
        selection: 'accepted',
      })
    })
  })

  test('selection failure keeps the document visible and exposes a working Retry', async () => {
    let fail = true
    ;(api.patch as ReturnType<typeof vi.fn>).mockImplementation(() =>
      fail ? Promise.reject(new Error('selection failed')) : Promise.resolve({ ok: true }),
    )
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')

    fireEvent.click(screen.getByTestId('multidoc-accept'))
    expect((await screen.findByRole('alert')).textContent).toContain('selection failed')
    expect(screen.getByText('Active document body')).toBeTruthy()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Active document body')).toBeTruthy()
  })

  test('decision failure stays in the dialog; pending controls lock and Retry does not reject globally', async () => {
    let rejectDecision: ((reason?: unknown) => void) | undefined
    ;(api.post as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectDecision = reject
          }),
      )
      .mockResolvedValueOnce({ ok: true })
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')

    fireEvent.click(screen.getByRole('button', { name: 'Revise per comments' }))
    const dialog = await screen.findByRole('dialog')
    const confirm = within(dialog).getByRole('button', { name: 'Confirm' }) as HTMLButtonElement
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    fireEvent.click(confirm)

    await waitFor(() => expect(confirm.disabled).toBe(true))
    expect(confirm.getAttribute('aria-busy')).toBe('true')
    expect(cancel.disabled).toBe(true)
    expect(screen.getByRole('dialog')).toBeTruthy()

    await act(async () => {
      rejectDecision?.(new Error('decision failed'))
      await Promise.resolve()
    })
    expect((await within(dialog).findByRole('alert')).textContent).toContain('decision failed')
    expect(confirm.disabled).toBe(false)
    expect(screen.getByRole('dialog')).toBeTruthy()

    fireEvent.click(confirm)
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  // RFC-090: keyboard navigation for the review queue.
  test('ArrowDown / ArrowUp move the active document and clamp at the ends', async () => {
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')
    const current = (title: string): string | null =>
      screen.getByText(title).closest('button')?.getAttribute('aria-current') ?? null
    expect(current('Case A')).toBe('true') // first doc active by default
    // A check editor and a listbox portalled next to it own their key events.
    const modal = render(
      <>
        <div role="dialog" aria-modal="true" />
        <div role="listbox" data-testid="portalled" />
      </>,
    )
    fireEvent.keyDown(screen.getByTestId('portalled'), { key: 'ArrowDown' })
    expect(current('Case A')).toBe('true')
    modal.unmount()
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    await waitFor(() => expect(current('Case B')).toBe('true'))
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    await waitFor(() => expect(current('Case C')).toBe('true'))
    // Clamp: ArrowDown on the last document stays put (no wraparound).
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    expect(current('Case C')).toBe('true')
    // ArrowUp walks back.
    fireEvent.keyDown(window, { key: 'ArrowUp' })
    await waitFor(() => expect(current('Case B')).toBe('true'))
  })

  test('Q sets the active document to accepted', async () => {
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')
    fireEvent.keyDown(window, { key: 'q' })
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith('/api/reviews/run/documents/d0/selection', {
        selection: 'accepted',
      })
    })
  })

  test('W sets the active document to not_accepted', async () => {
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')
    fireEvent.keyDown(window, { key: 'w' })
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith('/api/reviews/run/documents/d0/selection', {
        selection: 'not_accepted',
      })
    })
  })

  // The per-document accept / reject buttons must advertise their Q / W
  // shortcut with the same inline <kbd> chip the cross-clarify scope picker
  // uses (.kbd-shortcut). Mirrors cross-clarify-scope-shortcut.test.tsx's
  // "(Q)/(W) shortcut hint chips" lock. The chip is aria-hidden so it never
  // leaks into the button's accessible name, and it must reuse the shared
  // .kbd-shortcut primitive rather than fork a per-component class.
  test('accept / reject buttons render Q / W shortcut chips reusing .kbd-shortcut', async () => {
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')
    const acceptKbd = screen.getByTestId('multidoc-accept-kbd')
    const rejectKbd = screen.getByTestId('multidoc-not-accept-kbd')
    expect(acceptKbd.textContent).toBe('Q')
    expect(rejectKbd.textContent).toBe('W')
    // Shared primitive, not a fork.
    expect(acceptKbd.classList.contains('kbd-shortcut')).toBe(true)
    expect(rejectKbd.classList.contains('kbd-shortcut')).toBe(true)
    // aria-hidden keeps the button's accessible name as the label alone.
    expect(acceptKbd.getAttribute('aria-hidden')).toBe('true')
    expect(rejectKbd.getAttribute('aria-hidden')).toBe('true')
    // The chips live inside their respective action buttons.
    expect(acceptKbd.closest('[data-testid="multidoc-accept"]')).not.toBeNull()
    expect(rejectKbd.closest('[data-testid="multidoc-not-accept"]')).not.toBeNull()
  })

  // The popover / inline-edit comment textareas (and the reject-reason textarea)
  // are all form controls; focus inside any of them must mute Q/W so a typed
  // 'q'/'w' edits the comment instead of flipping the doc's selection.
  test('Q/W do not fire while focus is in a form control', async () => {
    wrap(<MultiDocReviewView nodeRunId="run" />)
    await screen.findByText('Case A')
    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.focus()
    expect(document.activeElement).toBe(ta)
    fireEvent.keyDown(window, { key: 'q' })
    fireEvent.keyDown(window, { key: 'w' })
    expect(api.patch).not.toHaveBeenCalled()
    document.body.removeChild(ta)
  })
})
