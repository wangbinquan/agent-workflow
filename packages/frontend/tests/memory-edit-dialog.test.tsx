// RFC-045/RFC-342 — MemoryEditDialog content-edit + scope-move contract.
//
// Locks:
//   * Initial state mirrors the seeded Memory (title / body / tags / scope).
//   * Save fires PATCH /api/memories/:id with only the changed fields.
//   * candidate scope changes use POST /move + expectedVersion, never PATCH.
//   * approved/archived scope controls are frozen with a visible reason.
//   * Tags-only change PATCHes tags alone, version stays valid.
//   * 422 response surfaces an inline ErrorBanner; dialog stays open.
//   * 409 memory-terminal-status renders the localized friendly message.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Memory } from '@agent-workflow/shared'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { MemoryEditDialog, _planAgainstForTests } from '../src/components/memory/MemoryEditDialog'
import '../src/i18n'
import { serveMemories } from './helpers/memoryServer'

function mkMemory(overrides: Partial<Memory> = {}): Memory {
  return {
    id: 'mem_x',
    scopeType: 'agent',
    scopeId: 'agent-a',
    title: 'orig title',
    bodyMd: 'orig body',
    tags: ['t1'],
    status: 'approved',
    sourceKind: 'manual',
    sourceEventId: null,
    sourceTaskId: null,
    distillJobId: null,
    distillAction: null,
    supersedesId: null,
    supersededById: null,
    approvedByUserId: 'admin',
    approvedAt: 1000,
    createdAt: 500,
    version: 1,
    fusedIntoSkillId: null,
    ...overrides,
  }
}

function wrap(memory: Memory) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryEditDialog open onClose={() => {}} memory={memory} />
    </QueryClientProvider>,
  )
}

interface FetchCall {
  url: string
  method: string
  body: unknown
}

function installFetch(handler: (call: FetchCall) => Response | Promise<Response>): FetchCall[] {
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

describe('_planAgainstForTests — RFC-342', () => {
  test('no-op edit returns an empty content patch and no Move command', () => {
    const seed = mkMemory()
    const out = _planAgainstForTests(seed, {
      scopeType: seed.scopeType,
      scopeId: seed.scopeId,
      title: seed.title,
      bodyMd: seed.bodyMd,
      tags: seed.tags,
    })
    expect(out).toEqual({ patch: {} })
  })
  test('title-only change yields {title}', () => {
    const seed = mkMemory()
    const out = _planAgainstForTests(seed, {
      scopeType: seed.scopeType,
      scopeId: seed.scopeId,
      title: 'renamed',
      bodyMd: seed.bodyMd,
      tags: seed.tags,
    })
    expect(out).toEqual({ patch: { title: 'renamed' } })
  })
  test('scopeType→global becomes a versioned Move and never enters PATCH', () => {
    const seed = mkMemory({ scopeType: 'agent', scopeId: 'agent-a' })
    const out = _planAgainstForTests(seed, {
      scopeType: 'global',
      // Even with a stale agent id in state, the helper forces scopeId=null
      // (form UI nulls it on scope switch, but be defensive).
      scopeId: 'agent-a',
      title: seed.title,
      bodyMd: seed.bodyMd,
      tags: seed.tags,
    })
    expect(out).toEqual({
      patch: {},
      move: { expectedVersion: seed.version, scopeType: 'global', scopeId: null },
    })
  })
  test('tag reorder alone is no diff', () => {
    const seed = mkMemory({ tags: ['a', 'b', 'c'] })
    const out = _planAgainstForTests(seed, {
      scopeType: seed.scopeType,
      scopeId: seed.scopeId,
      title: seed.title,
      bodyMd: seed.bodyMd,
      tags: ['c', 'b', 'a'],
    })
    expect(out).toEqual({ patch: {} })
  })
})

describe('MemoryEditDialog — UX', () => {
  test('memoryId mode mounts one stable Dialog through detail loading and success', async () => {
    let resolveDetail: ((response: Response) => void) | undefined
    installFetch((call) => {
      if (call.url.includes('/api/memories/mem_x')) {
        return new Promise<Response>((resolve) => {
          resolveDetail = resolve
        })
      }
      return new Response('[]', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryEditDialog open onClose={() => {}} memoryId="mem_x" />
      </QueryClientProvider>,
    )

    const shell = await screen.findByTestId('memory-edit-dialog')
    expect(screen.getByTestId('loading-state')).toBeTruthy()
    expect(screen.queryByTestId('memory-edit-dialog-save')).toBeNull()

    resolveDetail?.(
      new Response(JSON.stringify({ memory: mkMemory(), ancestors: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    expect(await screen.findByTestId('memory-form-title')).toBeTruthy()
    expect(screen.getByTestId('memory-edit-dialog')).toBe(shell)
    expect(screen.getByTestId('memory-edit-dialog-save')).toBeTruthy()
  })

  test('memoryId load error stays in the Dialog and Retry resolves the form', async () => {
    let detailRequests = 0
    installFetch((call) => {
      if (call.url.includes('/api/memories/mem_x')) {
        detailRequests += 1
        if (detailRequests === 1) {
          return new Response(JSON.stringify({ code: 'detail-failed', message: 'load failed' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ memory: mkMemory(), ancestors: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('[]', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryEditDialog open onClose={() => {}} memoryId="mem_x" />
      </QueryClientProvider>,
    )

    const shell = await screen.findByTestId('memory-edit-dialog')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('load failed')
    fireEvent.click(screen.getByRole('button', { name: /Retry|重试/i }))
    expect(await screen.findByTestId('memory-form-title')).toBeTruthy()
    expect(screen.getByTestId('memory-edit-dialog')).toBe(shell)
    expect(detailRequests).toBe(2)
  })

  test('renders with seeded title / body / scope', async () => {
    installFetch(
      () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    wrap(mkMemory())
    const title = await screen.findByTestId<HTMLInputElement>('memory-form-title')
    expect(title.value).toBe('orig title')
    const body = screen.getByTestId<HTMLTextAreaElement>('memory-form-body')
    expect(body.value).toBe('orig body')
  })

  test('approved scope is frozen with a visible candidate-only explanation', async () => {
    installFetch(
      () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    wrap(mkMemory({ status: 'approved' }))
    expect(
      (await screen.findByTestId<HTMLButtonElement>('memory-form-scope-global')).disabled,
    ).toBe(true)
    expect(screen.getByTestId('memory-form-scope-disabled-reason').textContent).toMatch(
      /awaits approval|待审批/i,
    )
  })

  // RFC-746 B: when a candidate and an existing memory belong to different scopes, the comparison sends the user here
  // to move the candidate. The name it gave the other agent has to be found here, also when two agents share one.
  test('agents of the same name are told apart, as in the comparison', async () => {
    const server = serveMemories([])
    server.agents = [
      { id: '01KDAAAAAAAAAAAAAAAAAAAAAA', name: 'auditor', ownerUserId: null },
      { id: '01KDBBBBBBBBBBBBBBBBBBBBBB', name: 'auditor', ownerUserId: null },
    ]
    wrap(mkMemory({ status: 'candidate', scopeId: '01KDBBBBBBBBBBBBBBBBBBBBBB' }))
    const target = await screen.findByTestId('memory-form-scope-id')
    await waitFor(() => expect(target.textContent).toContain('auditor · #BBBBBB'))
  })

  // The form read `url`, which the server has not sent for a long time: every repository was an empty line.
  test('a repository is offered by its address', async () => {
    const server = serveMemories([])
    server.repos = [{ id: 'repo-1', urlRedacted: 'https://git.test/one.git' }]
    wrap(mkMemory({ status: 'candidate', scopeType: 'repo', scopeId: 'repo-1' }))
    const target = await screen.findByTestId('memory-form-scope-id')
    await waitFor(() => expect(target.textContent).toContain('https://git.test/one.git'))
  })

  test('candidate scope change POSTs the dedicated Move command and never smuggles scope into PATCH', async () => {
    const seed = mkMemory({ status: 'candidate', approvedByUserId: null, approvedAt: null })
    const moved: Memory = { ...seed, scopeType: 'global', scopeId: null, version: 2 }
    const calls = installFetch((call) => {
      if (call.method === 'POST' && call.url.endsWith('/move')) {
        return new Response(JSON.stringify({ memory: moved, moved: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    wrap(seed)
    fireEvent.click(await screen.findByTestId('memory-form-scope-global'))
    fireEvent.click(screen.getByTestId('memory-edit-dialog-save'))
    await waitFor(() => expect(calls.some((call) => call.url.endsWith('/move'))).toBe(true))
    const move = calls.find((call) => call.url.endsWith('/move'))
    expect(move).toMatchObject({
      method: 'POST',
      body: { expectedVersion: seed.version, scopeType: 'global', scopeId: null },
    })
    expect(calls.some((call) => call.method === 'PATCH')).toBe(false)
  })

  test('candidate scope+content save runs Move first, then PATCHes content only', async () => {
    const seed = mkMemory({ status: 'candidate', approvedByUserId: null, approvedAt: null })
    const moved: Memory = { ...seed, scopeType: 'global', scopeId: null, version: 2 }
    const patched: Memory = { ...moved, title: 'renamed', version: 3 }
    const calls = installFetch((call) => {
      if (call.method === 'POST' && call.url.endsWith('/move')) {
        return new Response(JSON.stringify({ memory: moved, moved: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (call.method === 'PATCH') {
        return new Response(JSON.stringify({ memory: patched, changedFields: ['title'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    wrap(seed)
    fireEvent.click(await screen.findByTestId('memory-form-scope-global'))
    fireEvent.change(screen.getByTestId('memory-form-title'), { target: { value: 'renamed' } })
    fireEvent.click(screen.getByTestId('memory-edit-dialog-save'))
    await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true))
    const mutations = calls.filter((call) => call.method === 'POST' || call.method === 'PATCH')
    expect(mutations.map((call) => call.method)).toEqual(['POST', 'PATCH'])
    expect(mutations[1]?.body).toEqual({ title: 'renamed' })
  })

  test('Save with no changes closes the dialog without firing PATCH', async () => {
    const calls = installFetch(
      () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    let closed = false
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryEditDialog open onClose={() => (closed = true)} memory={mkMemory()} />
      </QueryClientProvider>,
    )
    const save = await screen.findByTestId('memory-edit-dialog-save')
    fireEvent.click(save)
    await waitFor(() => expect(closed).toBe(true))
    // No mutation should have been issued (only the GET options-list pre-fetches).
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false)
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  test('Save with title change PATCHes {title} only', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'PATCH') {
        return new Response(
          JSON.stringify({
            memory: { ...mkMemory(), title: 'renamed', version: 2 },
            changedFields: ['title'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    wrap(mkMemory())
    const title = await screen.findByTestId<HTMLInputElement>('memory-form-title')
    fireEvent.change(title, { target: { value: 'renamed' } })
    fireEvent.click(screen.getByTestId('memory-edit-dialog-save'))
    await waitFor(() => {
      const patch = calls.find((c) => c.method === 'PATCH')
      expect(patch).toBeDefined()
      expect(patch!.url).toContain('/api/memories/mem_x')
      expect(patch!.body).toEqual({ title: 'renamed' })
    })
  })

  test('after Save success, the detail + candidates caches hold the FRESH memory (no stale re-open)', async () => {
    // Regression: previously, re-opening the dialog right after Save still
    // showed the pre-edit data until a manual page refresh because the
    // dialog read the cached (stale) Memory before background refetch
    // resolved.
    const updated: Memory = { ...mkMemory(), title: 'renamed', tags: ['fresh'], version: 2 }
    installFetch((call) => {
      if (call.method === 'PATCH') {
        return new Response(JSON.stringify({ memory: updated, changedFields: ['title', 'tags'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    // Seed the cache with the OLD memory shape, matching what
    // MemoryAllList / MemoryApprovalQueue would have written before edit.
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const seed = mkMemory()
    qc.setQueryData(['memories', 'detail', seed.id], { memory: seed })
    qc.setQueryData(['memories', 'candidates'], { items: [seed] })

    let closed = false
    render(
      <QueryClientProvider client={qc}>
        <MemoryEditDialog open onClose={() => (closed = true)} memory={seed} />
      </QueryClientProvider>,
    )
    fireEvent.change(await screen.findByTestId('memory-form-title'), {
      target: { value: 'renamed' },
    })
    fireEvent.click(screen.getByTestId('memory-edit-dialog-save'))
    await waitFor(() => expect(closed).toBe(true))
    // Detail cache now holds the SERVER-RETURNED memory (eager write).
    expect(qc.getQueryData(['memories', 'detail', seed.id])).toEqual({ memory: updated })
    // Candidates list item was replaced in-place.
    const cand = qc.getQueryData<{ items: Memory[] }>(['memories', 'candidates'])
    expect(cand?.items).toBeDefined()
    expect(cand!.items[0]).toEqual(updated)
  })

  test('409 memory-terminal-status renders the localized friendly message', async () => {
    installFetch((call) => {
      if (call.method === 'PATCH') {
        return new Response(
          JSON.stringify({ code: 'memory-terminal-status', message: 'terminal' }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    wrap(mkMemory())
    const title = await screen.findByTestId<HTMLInputElement>('memory-form-title')
    fireEvent.change(title, { target: { value: 'renamed' } })
    fireEvent.click(screen.getByTestId('memory-edit-dialog-save'))
    const banner = await screen.findByTestId('memory-edit-dialog-error')
    // English copy from i18n: 'This memory is in a terminal state and cannot be edited'
    expect(banner.textContent).toMatch(/terminal/i)
  })
})
