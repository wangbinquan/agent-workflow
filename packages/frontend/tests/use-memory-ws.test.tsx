// RFC-041 PR4 — useMemoryWs hook contract.
//
// /ws/memories carries memory.* events. Hook invalidates:
//   ['memories','pending-count'], ['memories','candidates'],
//   ['memories','all'], ['memories','scoped'], ['memories','detail', id]
//
// MockSocket pattern follows use-clarify-ws.test.tsx.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { render, act, cleanup, screen } from '@testing-library/react'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { useMemoryWs } from '../src/hooks/useMemoryWs'

class MockSocket {
  static instances: MockSocket[] = []
  url: string
  listeners: Record<string, ((e: unknown) => void)[]> = {
    message: [],
    open: [],
    close: [],
    error: [],
  }
  constructor(url: string) {
    this.url = url
    MockSocket.instances.push(this)
  }
  addEventListener(name: string, fn: (e: unknown) => void): void {
    this.listeners[name] = (this.listeners[name] ?? []).concat(fn)
  }
  removeEventListener(): void {}
  close(): void {
    for (const fn of this.listeners.close ?? []) fn(null)
  }
  fireMessage(data: unknown): void {
    for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(data) })
  }
  fireOpen(): void {
    for (const fn of this.listeners.open ?? []) fn(null)
  }
  /** The other side is gone. */
  fireClose(): void {
    for (const fn of this.listeners.close ?? []) fn({ code: 1006 })
  }
}

function Probe() {
  useMemoryWs()
  return null
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  MockSocket.instances = []
  vi.stubGlobal('WebSocket', MockSocket as unknown as typeof WebSocket)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useMemoryWs', () => {
  test('memory.candidate.created invalidates list + pending-count + detail', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(MockSocket.instances.length).toBeGreaterThanOrEqual(1)
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => {
      sock.fireOpen()
      sock.fireMessage({
        type: 'memory.candidate.created',
        memory: {
          id: 'mem_new1',
          scopeType: 'workflow',
          scopeId: 'wf_a',
          title: 'X',
          status: 'candidate',
          tags: [],
          approvedAt: null,
          version: 1,
          distillAction: 'new',
        },
      })
    })
    const keys = invalidateSpy.mock.calls
      .map((c) => JSON.stringify((c[0] as { queryKey?: unknown[] }).queryKey ?? []))
      .filter((s) => s.includes('memories'))
    expect(keys.some((k) => k.includes('"pending-count"'))).toBe(true)
    expect(keys.some((k) => k.includes('"candidates"'))).toBe(true)
    expect(keys.some((k) => k.includes('"all"'))).toBe(true)
    expect(keys.some((k) => k.includes('"detail"') && k.includes('mem_new1'))).toBe(true)
  })

  test('memory.archived invalidates by memoryId', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => {
      sock.fireOpen()
      sock.fireMessage({ type: 'memory.archived', memoryId: 'mem_arch_77' })
    })
    const keys = invalidateSpy.mock.calls
      .map((c) => JSON.stringify((c[0] as { queryKey?: unknown[] }).queryKey ?? []))
      .filter((s) => s.includes('memories'))
    expect(keys.some((k) => k.includes('mem_arch_77'))).toBe(true)
  })

  // RFC-746 B: the comparison of a candidate with this memory may be open. Without its detail being
  // read again it would go on offering to replace a memory that is already replaced.
  test('memory.superseded reads the old memory again, and the lists', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => {
      sock.fireOpen()
    })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    act(() => {
      sock.fireMessage({ type: 'memory.superseded', oldId: 'mem_old', newId: 'mem_new' })
    })
    for (const queryKey of [
      ['memories', 'detail', 'mem_old'],
      ['memories', 'candidates'],
      ['memories', 'all'],
    ]) {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey })
    }
  })

  // RFC-746 B: no message tells of what changed while the connection was away. An open comparison would go on showing the
  // old text, and offer to replace a memory that nobody has read as it is now.
  test('a memory that is open is read again when the connection comes back', async () => {
    vi.useFakeTimers()
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
      let text = 'the text of before'
      function Shown() {
        const { data } = useQuery({
          queryKey: ['memories', 'detail', 'mem_a'],
          queryFn: () => text,
        })
        return <p>{data}</p>
      }
      render(
        <QueryClientProvider client={qc}>
          <Probe />
          <Shown />
        </QueryClientProvider>,
      )
      const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
      await wait(0)
      act(() => MockSocket.instances.at(-1)!.fireOpen())
      await wait(50)
      expect(screen.getByText('the text of before')).toBeTruthy()

      const before = MockSocket.instances.length
      text = 'the text of now'
      act(() => MockSocket.instances.at(-1)!.fireClose())
      await wait(60_000)
      expect(MockSocket.instances.length).toBe(before + 1)
      expect(screen.getByText('the text of before')).toBeTruthy()

      act(() => MockSocket.instances.at(-1)!.fireOpen())
      await wait(50)
      expect(screen.getByText('the text of now')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  test('non-memory messages are ignored', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => {
      sock.fireOpen()
    })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['memories', 'pending-count'] })
    invalidateSpy.mockClear()
    act(() => {
      sock.fireMessage({ type: 'task.something-else', payload: 1 })
    })
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
