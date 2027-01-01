// RFC-023 PR-C T24 — useClarifyWs hook contract.
//
// The hook subscribes to /ws/tasks/{taskId} and on clarify.created /
// clarify.answered events invalidates three react-query keys:
//   ['clarify','detail', nodeRunId] (only when focused on a specific session)
//   ['clarify','list']
//   ['clarify','pending-count']
//
// We mock the global WebSocket constructor so the hook believes it has a
// live connection, then simulate a message and assert the invalidations
// reached the QueryClient.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, act, cleanup } from '@testing-library/react'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { useClarifyWs } from '../src/hooks/useClarifyWs'
import { TASK_QUERY_KEYS } from '../src/lib/query-keys'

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
}

function Probe({ taskId, nodeRunId }: { taskId: string | null; nodeRunId: string | null }) {
  useClarifyWs({ taskId, intermediaryNodeRunId: nodeRunId })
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

describe('useClarifyWs', () => {
  test('clarify.answered invalidates the three query keys', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    render(
      <QueryClientProvider client={qc}>
        <Probe taskId="task_a" nodeRunId="nr_clarify" />
      </QueryClientProvider>,
    )
    // Wait for the hook to mount and open the WS.
    await new Promise((r) => setTimeout(r, 0))
    expect(MockSocket.instances.length).toBeGreaterThanOrEqual(1)
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => {
      sock.fireOpen()
      sock.fireMessage({
        id: 1,
        type: 'clarify.answered',
        nodeRunId: 'nr_clarify',
        clarifyNodeId: 'c1',
        sourceShardKey: null,
        iterationIndex: 0,
        rerunNodeRunId: 'nr_rerun',
        session: { id: 's', status: 'answered' },
      })
    })
    const keys = invalidateSpy.mock.calls
      .map((c) => JSON.stringify((c[0] as { queryKey?: unknown[] }).queryKey ?? []))
      .filter((s) => s.includes('clarify'))
    expect(keys.some((k) => k.includes('"detail"') && k.includes('nr_clarify'))).toBe(true)
    expect(keys.some((k) => k.includes('"list"'))).toBe(true)
    expect(keys.some((k) => k.includes('"pending-count"'))).toBe(true)
  })

  // RFC-751 — under the picker of a question the page says what sending it does to the wrappers of the workflow. A
  // workflow sync changes that, and the nodes that can be picked; all that is heard of it are these frames. The round
  // itself is left alone: when the task ends they come before it is closed, so reading it again would show it open.
  test('task.status refreshes the task and its questions, and nothing of the round', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    render(
      <QueryClientProvider client={qc}>
        <Probe taskId="task_a" nodeRunId="nr_clarify" />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))
    const sock = MockSocket.instances.at(-1)!
    act(() => sock.fireOpen())
    // Opening the connection reconciles; only what the frame does counts.
    invalidateSpy.mockClear()
    act(() => sock.fireMessage({ id: 1, type: 'task.status', status: 'awaiting_human' }))
    expect(invalidateSpy.mock.calls).toEqual([
      [{ queryKey: TASK_QUERY_KEYS.detail('task_a') }],
      [{ queryKey: TASK_QUERY_KEYS.questions('task_a') }],
    ])
  })

  // RFC-750, implementation gate: a colleague submitted the round in the answer dialog of the task page, and the open
  // clarify page went on taking answers. No clarify frame is sent then, only that the round's own run is done.
  test('node.status refetches the round, the list and the badge for the run of the round, and for no other', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    render(
      <QueryClientProvider client={qc}>
        <Probe taskId="task_a" nodeRunId="nr_clarify" />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => sock.fireOpen())
    invalidateSpy.mockClear()
    const refetched = (nodeRunId: string): unknown[] => {
      act(() =>
        sock.fireMessage({ id: 1, type: 'node.status', nodeRunId, nodeId: 'c1', status: 'done' }),
      )
      return invalidateSpy.mock.calls.map(([filters]) => filters?.queryKey)
    }
    expect(refetched('nr_worker')).toEqual([])
    expect(refetched('nr_clarify')).toEqual([
      ['clarify', 'detail', 'nr_clarify'],
      ['clarify', 'list'],
      ['clarify', 'pending-count'],
    ])
  })

  // RFC-750, implementation gate: typed, went to the next round at once and came back within the five seconds in which a
  // round counts as fresh. The text was there, and the line below it still named the colleague who had edited it before.
  test('clarify.draft.updated of a round that is not on the screen: fetched when it is opened again', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    render(
      <QueryClientProvider client={qc}>
        <Probe taskId="task_a" nodeRunId="nr_clarify" />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 0))
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => sock.fireOpen())
    for (const run of ['nr_clarify', 'nr_left', 'nr_third']) {
      qc.setQueryData(['clarify', 'detail', run], { id: run })
    }
    act(() =>
      sock.fireMessage({
        id: -1,
        type: 'clarify.draft.updated',
        nodeRunId: 'nr_left',
        roundId: 'r1',
        questionId: 'q1',
        editor: { userId: 'u1', displayName: 'U1', role: 'user' },
        ts: 1,
      }),
    )
    const isStale = (run: string) =>
      qc.getQueryState(['clarify', 'detail', run])?.isInvalidated === true
    expect(['nr_clarify', 'nr_left', 'nr_third'].filter(isStale)).toEqual(['nr_left'])
  })
})
