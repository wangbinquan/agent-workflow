// RFC-041 PR4 — MemoryApprovalQueue contract.
//
// Locks:
// 1. Empty state when GET /api/memories?status=candidate returns [].
// 2. Each row renders title + scope chip + action buttons.
// 3. Admin sees buttons enabled; non-admin sees them disabled + the
//    "Admin only" banner.
// 4. [Approve] POSTs { action: 'approve' } to /promote.
// 5. [Reject] POSTs { action: 'reject' }.
// 6. RFC-746 B: [Compare] stands on every candidate whose distillation named an existing memory,
//    whatever it said about it. The name used to be looked for in `supersedesId`, which no
//    candidate has: the button never appeared and the label read "Conflicts with ?". The case that
//    gave a candidate such a `supersedesId` therefore gives it a `referenceMemoryId` now.
// 7. RFC-746 B: the comparison shows the candidate as the queue has it, and outlives an empty queue.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Memory } from '@agent-workflow/shared'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { MemoryApprovalQueue } from '../src/components/memory/MemoryApprovalQueue'
import { MEMORY_QUERY_KEYS } from '../src/hooks/useMemoryWs'
import i18n from '../src/i18n'
import { memoryRow, serveMemories } from './helpers/memoryServer'

function mkCandidate(overrides: Partial<Memory> = {}): Memory {
  return {
    id: 'mem_cand_1',
    scopeType: 'workflow',
    scopeId: 'wf_a',
    title: 'Prefer plural collection paths',
    bodyMd: 'When generating list endpoints, use /items not /item.',
    tags: ['api-naming'],
    status: 'candidate',
    sourceKind: 'clarify',
    sourceEventId: 'sess_1',
    sourceTaskId: 'task_a',
    distillJobId: 'job_1',
    distillAction: 'new',
    supersedesId: null,
    supersededById: null,
    approvedByUserId: null,
    approvedAt: null,
    createdAt: 1000,
    version: 1,
    fusedIntoSkillId: null,
    canManage: true,
    ...overrides,
  }
}

function wrap(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryApprovalQueue />
    </QueryClientProvider>,
  )
  return qc
}

interface FetchCall {
  url: string
  method: string
  body: unknown
}

function installFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      let body: unknown = null
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          body = JSON.parse(init.body)
        } catch {
          body = init.body
        }
      }
      const call: FetchCall = { url, method, body }
      calls.push(call)
      return handler(call)
    },
  )
  return calls
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('MemoryApprovalQueue', () => {
  test('empty state shown when no candidates', async () => {
    installFetch(
      () =>
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    wrap()
    await waitFor(() => {
      expect(screen.getByTestId('memory-approval-queue-empty')).toBeTruthy()
    })
  })

  test('admin sees enabled approve / reject buttons', async () => {
    installFetch(
      () =>
        new Response(JSON.stringify({ items: [mkCandidate()] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    wrap()
    const approve = (await screen.findByTestId(
      'memory-candidate-mem_cand_1-approve',
    )) as HTMLButtonElement
    const reject = screen.getByTestId('memory-candidate-mem_cand_1-reject') as HTMLButtonElement
    expect(approve.disabled).toBe(false)
    expect(reject.disabled).toBe(false)
    expect(screen.queryByTestId('memory-admin-only-banner')).toBeNull()
  })

  test('rows without server canManage are excluded from this actor approval queue', async () => {
    installFetch(
      () =>
        new Response(JSON.stringify({ items: [mkCandidate({ canManage: false })] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    wrap()
    expect(await screen.findByTestId('memory-approval-queue-empty')).toBeTruthy()
    expect(screen.queryByTestId('memory-candidate-mem_cand_1-approve')).toBeNull()
  })

  test('approve click posts { action: "approve" } to /promote', async () => {
    const calls = installFetch(({ method }) => {
      if (method === 'GET') {
        return new Response(JSON.stringify({ items: [mkCandidate()] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ memory: mkCandidate({ status: 'approved' }) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    wrap()
    const btn = await screen.findByTestId('memory-candidate-mem_cand_1-approve')
    fireEvent.click(btn)
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST')
      expect(post?.url).toContain('/api/memories/mem_cand_1/promote')
      expect((post?.body as { action: string }).action).toBe('approve')
    })
  })

  // Regression: the approval card MUST render bodyMd, otherwise admins
  // can't actually approve anything. Locks in:
  //  - GET /api/memories?status=candidate is called with include=body
  //    (so the backend returns full Memory rows, not stripped MemorySummary).
  //  - Short bodies (≤ COLLAPSE_LINE_THRESHOLD lines) render fully with no toggle.
  test('list fetch includes include=body and short body renders without a toggle', async () => {
    const calls = installFetch(
      () =>
        new Response(
          JSON.stringify({
            items: [mkCandidate({ bodyMd: 'short body across\ntwo lines only' })],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    )
    wrap()
    const body = await screen.findByTestId('memory-candidate-mem_cand_1-body')
    expect(body.textContent).toBe('short body across\ntwo lines only')
    expect(screen.queryByTestId('memory-candidate-mem_cand_1-body-toggle')).toBeNull()
    // GET must request include=body — the listMemories default returns
    // MemorySummary which lacks bodyMd / sourceKind / etc.
    const getCall = calls.find((c) => c.method === 'GET')
    expect(getCall).toBeTruthy()
    expect(getCall!.url).toContain('include=body')
    expect(getCall!.url).toContain('status=candidate')
  })

  // Regression: long bodies must be foldable so a queue of 20+ candidates
  // stays scannable. Threshold = 8 newline-separated lines.
  test('long body (> 8 lines) defaults to clamped and toggles open / closed', async () => {
    const longBody = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n')
    installFetch(
      () =>
        new Response(JSON.stringify({ items: [mkCandidate({ bodyMd: longBody })] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    wrap()
    const body = await screen.findByTestId('memory-candidate-mem_cand_1-body')
    expect(body.getAttribute('data-expanded')).toBe('false')
    expect(body.className).toContain('memory-candidate-card__body--clamped')
    // Full text is still in the DOM (CSS-clamped, not text-truncated) so a
    // screen reader / Ctrl-F can still find the rest.
    expect(body.textContent).toContain('line 12')
    const toggle = screen.getByTestId('memory-candidate-mem_cand_1-body-toggle')
    fireEvent.click(toggle)
    expect(body.getAttribute('data-expanded')).toBe('true')
    expect(body.className).not.toContain('memory-candidate-card__body--clamped')
    fireEvent.click(toggle)
    expect(body.getAttribute('data-expanded')).toBe('false')
    expect(body.className).toContain('memory-candidate-card__body--clamped')
  })

  test('reject click posts { action: "reject" } to /promote', async () => {
    const calls = installFetch(({ method }) => {
      if (method === 'GET') {
        return new Response(JSON.stringify({ items: [mkCandidate()] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ memory: mkCandidate({ status: 'rejected' }) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    wrap()
    const btn = await screen.findByTestId('memory-candidate-mem_cand_1-reject')
    fireEvent.click(btn)
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST')
      expect(post?.url).toContain('/api/memories/mem_cand_1/promote')
      expect((post?.body as { action: string }).action).toBe('reject')
    })
  })

  test('owner-manageable conflict keeps Compare approve/reject actions enabled', async () => {
    const server = serveMemories([
      memoryRow({ id: 'mem_existing' }),
      mkCandidate({
        scopeType: 'global',
        scopeId: null,
        distillAction: 'conflict_with',
        referenceMemoryId: 'mem_existing',
      }),
    ])
    wrap()

    fireEvent.click(await screen.findByTestId('memory-candidate-mem_cand_1-compare'))
    const approve = await screen.findByTestId('memory-compare-approve-supersede')
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false))
    expect(screen.getByTestId('memory-compare-reject')).toBeTruthy()
    fireEvent.click(approve)

    await waitFor(() =>
      expect(server.decisions).toEqual([
        {
          id: 'mem_cand_1',
          body: { action: 'approve_and_supersede', supersedeIds: ['mem_existing'] },
        },
      ]),
    )
    // Decided: the dialog is closed, and the candidate no longer waits.
    expect(await screen.findByTestId('memory-approval-queue-empty')).toBeTruthy()
    await waitFor(() => expect(screen.queryByTestId('memory-conflict-compare-dialog')).toBeNull())
  })
})

describe('what a card says of the memory that its candidate was compared with (RFC-746)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
  })

  test.each([
    {
      distillAction: 'update_of',
      named: 'Updates mem_existing',
      unnamed: 'Updates an existing memory (not recorded which)',
    },
    {
      distillAction: 'duplicate_of',
      named: 'Duplicate of mem_existing',
      unnamed: 'Repeats an existing memory (not recorded which)',
    },
    {
      distillAction: 'conflict_with',
      named: 'Conflicts with mem_existing',
      unnamed: 'Conflicts with an existing memory (not recorded which)',
    },
  ] as const)(
    '$distillAction: its id and Compare; without an id a sentence and no button',
    async ({ distillAction, named, unnamed }) => {
      serveMemories([
        mkCandidate({ id: 'mem_named', distillAction, referenceMemoryId: 'mem_existing' }),
        mkCandidate({ id: 'mem_unnamed', distillAction, referenceMemoryId: null }),
      ])
      wrap()

      const card = within(await screen.findByTestId('memory-candidate-mem_named'))
      expect(card.getByText(named)).toBeTruthy()
      expect(card.getByTestId('memory-candidate-mem_named-compare')).toBeTruthy()

      const other = within(screen.getByTestId('memory-candidate-mem_unnamed'))
      // The sentence is longer than a phone is wide: this tag, unlike the short ones, may wrap.
      expect(other.getByText(unnamed).className).toContain(
        'memory-candidate-card__action-tag--unnamed',
      )
      expect(other.queryByTestId('memory-candidate-mem_unnamed-compare')).toBeNull()
    },
  )

  test('a new one was compared with nothing', async () => {
    serveMemories([mkCandidate({ distillAction: 'new', referenceMemoryId: null })])
    wrap()

    const card = within(await screen.findByTestId('memory-candidate-mem_cand_1'))
    expect(card.getByText('New').className).not.toContain('--unnamed')
    expect(card.queryByTestId('memory-candidate-mem_cand_1-compare')).toBeNull()
  })
})

describe('somebody else is quicker while a dialog is open (RFC-746)', () => {
  const EXISTING = memoryRow({ id: 'mem_existing', bodyMd: 'The text in use' })
  const CANDIDATE = memoryRow({
    id: 'mem_candidate',
    status: 'candidate',
    distillAction: 'update_of',
    referenceMemoryId: 'mem_existing',
    bodyMd: 'The new text',
  })
  const OTHER = memoryRow({ id: 'mem_other', status: 'candidate' })

  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
  })

  /** What the live message about a memory does (useMemoryWs). */
  async function newsArrives(qc: QueryClient) {
    await act(async () => {
      await qc.invalidateQueries({ queryKey: MEMORY_QUERY_KEYS.candidates })
    })
  }

  async function openComparison() {
    fireEvent.click(await screen.findByTestId('memory-candidate-mem_candidate-compare'))
    const dialog = await screen.findByTestId('memory-conflict-compare-dialog')
    expect(await within(dialog).findByText('The text in use')).toBeTruthy()
    return dialog
  }

  test('an edited candidate is compared as it is now', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    const qc = wrap()
    const dialog = await openComparison()
    server.memories.set('mem_candidate', { ...CANDIDATE, bodyMd: 'Edited meanwhile', version: 2 })
    await newsArrives(qc)

    expect(await within(dialog).findByText('Edited meanwhile')).toBeTruthy()
    expect(within(dialog).queryByText('The new text')).toBeNull()
  })

  test.each([
    { name: 'others are still waiting', waiting: [OTHER] },
    { name: 'it was the last one in the queue', waiting: [] },
  ])('a decided candidate: the dialog stays and says so ($name)', async ({ waiting }) => {
    const server = serveMemories([EXISTING, CANDIDATE, ...waiting])
    const qc = wrap()
    const dialog = await openComparison()
    server.memories.set('mem_candidate', { ...CANDIDATE, status: 'approved' })
    await newsArrives(qc)

    expect(await within(dialog).findByText('This candidate has already been decided.')).toBeTruthy()
    expect(dialog.isConnected).toBe(true)
    expect(within(dialog).queryByText('The new text')).toBeNull()
    expect(within(dialog).queryByTestId('memory-compare-reject')).toBeNull()
    expect(within(dialog).queryByTestId('memory-compare-approve-supersede')).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('memory-conflict-compare-dialog')).toBeNull())
  })

  test('a refusal in the dialog is not told on the page behind it as well', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    wrap()
    const dialog = await openComparison()
    server.refusal = { status: 409, code: 'supersede-target-not-approved' }
    fireEvent.click(within(dialog).getByTestId('memory-compare-approve-supersede'))

    expect(await within(dialog).findByTestId('memory-compare-error')).toBeTruthy()
    expect(screen.queryByTestId('memory-approve-error')).toBeNull()
  })

  test('a refusal on the last card can still be read when the card is gone', async () => {
    const server = serveMemories([CANDIDATE])
    wrap()
    const approve = await screen.findByTestId('memory-candidate-mem_candidate-approve')
    server.memories.set('mem_candidate', { ...CANDIDATE, status: 'rejected' })
    server.refusal = { status: 409, code: 'memory-not-candidate' }
    fireEvent.click(approve)

    expect(await screen.findByTestId('memory-approval-queue-empty')).toBeTruthy()
    const error = within(screen.getByTestId('memory-approve-error'))
    expect(error.getByText('This candidate has already been decided.')).toBeTruthy()
  })

  test('what is being typed into the edit form is not lost with the last card', async () => {
    const server = serveMemories([CANDIDATE])
    const qc = wrap()
    fireEvent.click(await screen.findByTestId('memory-candidate-mem_candidate-edit'))
    fireEvent.change(await screen.findByTestId('memory-form-title'), {
      target: { value: 'Half a title' },
    })
    server.memories.set('mem_candidate', { ...CANDIDATE, status: 'approved' })
    await newsArrives(qc)

    expect(await screen.findByTestId('memory-approval-queue-empty')).toBeTruthy()
    expect(screen.getByTestId<HTMLInputElement>('memory-form-title').value).toBe('Half a title')
  })
})
