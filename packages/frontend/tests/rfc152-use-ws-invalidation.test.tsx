// RFC-152 — useWsInvalidation contract:
//
//   1. rules table dispatch: rules[msg.type] returns query keys →
//      one invalidateQueries per key; void return = side-effect-only rule
//      (the slot carrying useWorkflowSync's version gate and useClarifyWs's
//      onDraftUpdated); unmatched types are ignored.
//   2. socket sharing (D5): two hooks on the SAME path ride ONE physical
//      WebSocket (refcounted) — the mock constructor count is the oracle.
//      Releasing one subscriber keeps the socket; releasing the last closes
//      it. Different paths get different sockets.
//   3. path === null ⇒ no subscription.
//   4. RFC-633: the opt-in `cancelRefetch: false` invalidates without cancelling a refetch in
//      flight (frames, trailing edge and reconcile alike); without it the call is unchanged.
//   5. RFC-740 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes): a rules table names every
//      frame type of its channel; NO_REFRESH is the answer "nothing here depends on it".

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { render, act, cleanup } from '@testing-library/react'
import { setBaseUrl, setToken } from '../src/stores/auth'
import * as webSocket from '../src/hooks/useWebSocket'
import {
  NO_REFRESH,
  useWsInvalidation,
  type WsInvalidationRules,
} from '../src/hooks/useWsInvalidation'

class MockSocket {
  static instances: MockSocket[] = []
  url: string
  closed = false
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
    this.closed = true
    for (const fn of this.listeners.close ?? []) fn(null)
  }
  fireMessage(data: unknown): void {
    for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(data) })
  }
}

type ProbeMsg = { type: 'ping'; n: number } | { type: 'side'; payload: string } | { type: 'zap' }

/** A case writes only the rules it is about; `fullRules` answers the rest before the hook sees the table. */
type ProbeRules = Partial<WsInvalidationRules<ProbeMsg>>
const fullRules = (rules: ProbeRules): WsInvalidationRules<ProbeMsg> => ({
  ping: NO_REFRESH,
  side: NO_REFRESH,
  zap: NO_REFRESH,
  ...rules,
})

function Probe({
  path,
  rules,
  reconcileKeys,
}: {
  path: string | null
  rules: ProbeRules
  reconcileKeys?: readonly (readonly unknown[])[]
}) {
  useWsInvalidation<ProbeMsg>(
    path,
    fullRules(rules),
    undefined,
    reconcileKeys === undefined
      ? undefined
      : { reconcileOnOpen: () => reconcileKeys as readonly (readonly string[])[] },
  )
  return null
}

function mountProbe(
  path: string | null,
  rules: ProbeRules,
  reconcileKeys?: readonly (readonly unknown[])[],
) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
  const utils = render(
    <QueryClientProvider client={qc}>
      <Probe path={path} rules={rules} reconcileKeys={reconcileKeys} />
    </QueryClientProvider>,
  )
  return { qc, invalidateSpy, ...utils }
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

describe('useWsInvalidation — rules table dispatch', () => {
  test('every physical open reconciles configured queries even when no frame arrives', () => {
    const { invalidateSpy } = mountProbe('/ws/probe', {}, [['surface'], ['surface', 'detail']])
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!

    act(() => {
      for (const fn of sock.listeners.open ?? []) fn(null)
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['surface'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['surface', 'detail'] })
  })

  test('rule returning keys invalidates each; unmatched types are ignored', () => {
    const { invalidateSpy } = mountProbe('/ws/probe', {
      ping: (msg) => [['a'], ['b', msg.n]],
    })
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => {
      sock.fireMessage({ type: 'ping', n: 7 })
      sock.fireMessage({ type: 'zap' })
      sock.fireMessage({ type: 'unknown-type' })
      sock.fireMessage('not-an-object')
    })
    expect(invalidateSpy).toHaveBeenCalledTimes(2)
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['a'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['b', 7] })
  })

  test('void rule is side-effect-only (no invalidation)', () => {
    const side = vi.fn()
    const { invalidateSpy } = mountProbe('/ws/probe', {
      side: (msg) => {
        side(msg.payload)
      },
    })
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    act(() => {
      sock.fireMessage({ type: 'side', payload: 'fx' })
    })
    expect(side).toHaveBeenCalledWith('fx')
    expect(invalidateSpy).not.toHaveBeenCalled()
  })

  test('path null ⇒ no socket at all', () => {
    mountProbe(null, { ping: () => [['a']] })
    expect(MockSocket.instances.length).toBe(0)
  })
})

describe('useWsInvalidation — same-path socket sharing (D5 refcount)', () => {
  test('two rule sets on one path share ONE socket and both dispatch', () => {
    const a = mountProbe('/ws/shared', { ping: () => [['from-a']] })
    const b = mountProbe('/ws/shared', { ping: () => [['from-b']] })
    // The oracle: one physical connection despite two subscribers.
    expect(MockSocket.instances.length).toBe(1)
    const sock = MockSocket.instances[0]!
    act(() => {
      sock.fireMessage({ type: 'ping', n: 1 })
    })
    expect(a.invalidateSpy).toHaveBeenCalledWith({ queryKey: ['from-a'] })
    expect(b.invalidateSpy).toHaveBeenCalledWith({ queryKey: ['from-b'] })
  })

  test('releasing one subscriber keeps the socket; releasing the last closes it', () => {
    const a = mountProbe('/ws/shared', { ping: () => [['from-a']] })
    const b = mountProbe('/ws/shared', { ping: () => [['from-b']] })
    expect(MockSocket.instances.length).toBe(1)
    const sock = MockSocket.instances[0]!

    a.unmount()
    expect(sock.closed).toBe(false)
    act(() => {
      sock.fireMessage({ type: 'ping', n: 2 })
    })
    // Unmounted subscriber no longer dispatches; the survivor still does.
    expect(a.invalidateSpy).not.toHaveBeenCalled()
    expect(b.invalidateSpy).toHaveBeenCalledWith({ queryKey: ['from-b'] })

    b.unmount()
    expect(sock.closed).toBe(true)
    // No reconnect after the last release.
    expect(MockSocket.instances.length).toBe(1)
  })

  test('different paths do NOT share a socket', () => {
    mountProbe('/ws/one', { ping: () => [['a']] })
    mountProbe('/ws/two', { ping: () => [['b']] })
    expect(MockSocket.instances.length).toBe(2)
    expect(MockSocket.instances[0]!.url).toContain('/ws/one')
    expect(MockSocket.instances[1]!.url).toContain('/ws/two')
  })

  test('after the last release a fresh mount reconnects (new socket)', () => {
    const a = mountProbe('/ws/shared', { ping: () => [['a']] })
    a.unmount()
    expect(MockSocket.instances[0]!.closed).toBe(true)
    const b = mountProbe('/ws/shared', { ping: () => [['b']] })
    expect(MockSocket.instances.length).toBe(2)
    const sock = MockSocket.instances[1]!
    act(() => {
      sock.fireMessage({ type: 'ping', n: 3 })
    })
    expect(b.invalidateSpy).toHaveBeenCalledWith({ queryKey: ['b'] })
  })

  test('changing to an already-open path reconciles even when both sockets have the same epoch', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    const view = (movingPath: string) => (
      <QueryClientProvider client={qc}>
        <Probe path={movingPath} rules={{}} reconcileKeys={[['rotated']]} />
        <Probe path="/ws/b" rules={{}} />
      </QueryClientProvider>
    )
    const utils = render(view('/ws/a'))
    expect(MockSocket.instances).toHaveLength(2)
    act(() => {
      for (const sock of MockSocket.instances) {
        for (const fn of sock.listeners.open ?? []) fn(null)
      }
    })
    invalidateSpy.mockClear()

    // The moving hook carries epoch=1 from /ws/a; the resident /ws/b socket is
    // also epoch=1. Reconciliation must follow the path identity, not only the
    // numeric epoch.
    utils.rerender(view('/ws/b'))
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['rotated'] })
  })
})

// RFC-633 §10: a surface whose refetch can outlast the interval between frames (the observation
// page) must not have each frame cancel the refetch in flight — TanStack Query 5 cancels by
// default, so the slow refetch would never finish. `cancelRefetch: false` is opt-in; every other
// surface keeps the exact single-argument call.
describe('RFC-633 — cancelRefetch: false keeps the refetch in flight', () => {
  function OptionProbe({
    rules,
    options,
  }: {
    rules: ProbeRules
    options: Parameters<typeof useWsInvalidation<ProbeMsg>>[3]
  }) {
    useWsInvalidation<ProbeMsg>('/ws/probe', fullRules(rules), undefined, options)
    return null
  }

  function mountWith(options: Parameters<typeof useWsInvalidation<ProbeMsg>>[3]) {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
    render(
      <QueryClientProvider client={qc}>
        <OptionProbe rules={{ ping: () => [['list']] }} options={options} />
      </QueryClientProvider>,
    )
    return { qc, invalidateSpy, sock: MockSocket.instances[MockSocket.instances.length - 1]! }
  }

  test('frames, the trailing edge and the reconcile all pass cancelRefetch: false', () => {
    vi.useFakeTimers()
    try {
      const { invalidateSpy, sock } = mountWith({
        cancelRefetch: false,
        reconcileOnOpen: () => [['surface']],
      })
      act(() => {
        sock.fireMessage({ type: 'ping', n: 1 })
        sock.fireMessage({ type: 'ping', n: 2 })
      })
      act(() => {
        vi.advanceTimersByTime(1_100)
      })
      act(() => {
        for (const fn of sock.listeners.open ?? []) fn(null)
      })
      const list = invalidateSpy.mock.calls.filter(
        (call) => JSON.stringify((call[0] as { queryKey: unknown }).queryKey) === '["list"]',
      )
      // Leading and trailing edge, each without cancelling what is in flight.
      expect(list).toHaveLength(2)
      for (const call of list) expect(call[1]).toEqual({ cancelRefetch: false })
      expect(invalidateSpy).toHaveBeenCalledWith(
        { queryKey: ['surface'] },
        { cancelRefetch: false },
      )
    } finally {
      vi.useRealTimers()
    }
  })

  test('without the option the call is exactly as before: one argument', () => {
    const { invalidateSpy, sock } = mountWith(undefined)
    act(() => {
      sock.fireMessage({ type: 'ping', n: 1 })
    })
    expect(invalidateSpy).toHaveBeenCalledTimes(1)
    expect(invalidateSpy.mock.calls[0]).toEqual([{ queryKey: ['list'] }])
  })

  test('a refetch in flight survives a frame, and its answer is kept', async () => {
    const answers: ((value: string) => void)[] = []
    const { qc, sock } = mountWith({ cancelRefetch: false })
    qc.setQueryData(['list'], 'first')
    // An observer keeps the query active, as a mounted page does.
    const observer = new QueryObserver<string>(qc, {
      queryKey: ['list'],
      staleTime: Infinity,
      queryFn: () =>
        new Promise<string>((done) => {
          answers.push(done)
        }),
    })
    const unsubscribe = observer.subscribe(() => undefined)
    const inFlight = observer.refetch()
    expect(answers).toHaveLength(1)
    act(() => {
      sock.fireMessage({ type: 'ping', n: 1 })
    })
    // The frame neither cancelled the request in flight nor started another one.
    expect(answers).toHaveLength(1)
    act(() => answers[0]!('second'))
    await act(async () => {
      await inFlight
    })
    expect(qc.getQueryData(['list'])).toBe('second')
    unsubscribe()
  })

  // Regression lock (2026-12-06): frame-driven invalidation supports an opt-in `predicate` so a
  // surface (e.g. observability backfill-refused windows) can skip ineligible queries on change
  // frames while `reconcileOnOpen` still reconciles every key unconditionally.
  test('opt-in predicate filters frame invalidations without filtering reconcileOnOpen', () => {
    vi.useFakeTimers()
    try {
      const predicate = vi.fn(() => true)
      const { invalidateSpy, sock } = mountWith({
        cancelRefetch: false,
        predicate,
        reconcileOnOpen: () => [['surface']],
      })
      act(() => {
        sock.fireMessage({ type: 'ping', n: 1 })
        sock.fireMessage({ type: 'ping', n: 2 })
      })
      act(() => {
        vi.advanceTimersByTime(1_100)
      })
      act(() => {
        for (const fn of sock.listeners.open ?? []) fn(null)
      })
      const list = invalidateSpy.mock.calls.filter(
        (call) => JSON.stringify((call[0] as { queryKey: unknown }).queryKey) === '["list"]',
      )
      expect(list).toHaveLength(2)
      for (const call of list) {
        expect(call[0]).toEqual({ queryKey: ['list'], predicate })
        expect(call[1]).toEqual({ cancelRefetch: false })
      }
      expect(invalidateSpy).toHaveBeenCalledWith(
        { queryKey: ['surface'] },
        { cancelRefetch: false },
      )
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RFC-311 — leading+trailing invalidation coalescing', () => {
  test('a burst on one key invalidates once now and once on the trailing edge', () => {
    vi.useFakeTimers()
    try {
      const { invalidateSpy } = mountProbe('/ws/probe', {
        ping: () => [['list']],
      })
      const sock = MockSocket.instances[MockSocket.instances.length - 1]!
      const listCalls = () =>
        invalidateSpy.mock.calls.filter(
          (c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey) === '["list"]',
        ).length

      act(() => {
        for (let n = 0; n < 8; n += 1) sock.fireMessage({ type: 'ping', n })
      })
      // Leading edge: exactly one immediate invalidate for the whole burst.
      expect(listCalls()).toBe(1)

      act(() => {
        vi.advanceTimersByTime(1_100)
      })
      // Trailing edge: the coalesced remainder fires exactly once.
      expect(listCalls()).toBe(2)

      // A later isolated frame (outside the window) is immediate again.
      act(() => {
        vi.advanceTimersByTime(2_000)
        sock.fireMessage({ type: 'ping', n: 99 })
      })
      expect(listCalls()).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RFC-740 — every frame type of a channel has an answer', () => {
  test('a table that leaves out a frame type does not compile', () => {
    // The type check is the oracle: with optional keys the directive below is unused, which is an error.
    // @ts-expect-error -- `zap` has no rule
    const incomplete: WsInvalidationRules<ProbeMsg> = { ping: () => [['a']], side: NO_REFRESH }
    expect(Object.keys(incomplete)).toEqual(['ping', 'side'])
  })

  test('NO_REFRESH neither refreshes nor occupies the merge window', () => {
    vi.useFakeTimers()
    try {
      const { invalidateSpy } = mountProbe('/ws/probe', { ping: () => [['a']], zap: NO_REFRESH })
      const sock = MockSocket.instances[MockSocket.instances.length - 1]!
      act(() => {
        sock.fireMessage({ type: 'zap' })
      })
      expect(invalidateSpy).not.toHaveBeenCalled()
      // The next frame with a rule is still the leading edge: it refreshes at once, once.
      act(() => {
        sock.fireMessage({ type: 'ping', n: 1 })
      })
      expect(invalidateSpy.mock.calls).toEqual([[{ queryKey: ['a'] }]])
      // And nothing was left for a trailing edge.
      act(() => {
        vi.advanceTimersByTime(1_100)
      })
      expect(invalidateSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a frame outside the table is still ignored silently', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { invalidateSpy } = mountProbe('/ws/probe', {
      ping: () => [['a']],
      side: () => [['b']],
      zap: () => [['c']],
    })
    const sock = MockSocket.instances[MockSocket.instances.length - 1]!
    // A newer daemon's frame, then two control frames every channel may carry. (The connection
    // itself acts on `resource-acl.changed`, through the app's own client, not this one.)
    for (const type of ['unknown-type', 'hello', 'resource-acl.changed']) {
      act(() => {
        sock.fireMessage({ type })
      })
    }
    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    // The subscription survived them.
    act(() => {
      sock.fireMessage({ type: 'ping', n: 1 })
    })
    expect(invalidateSpy.mock.calls).toEqual([[{ queryKey: ['a'] }]])
  })

  test('a frame outside the table is skipped by the hook, not by the error guard of the shared socket', () => {
    // The shared socket swallows what a listener throws, so the case above cannot tell "ignored" from
    // "crashed on a missing rule". Call the hook's own listener.
    const subscribe = vi.spyOn(webSocket, 'useWebSocket')
    const { invalidateSpy } = mountProbe('/ws/probe', { ping: () => [['a']] })
    const listener = subscribe.mock.lastCall![0].onMessage
    for (const type of ['unknown-type', 'hello', 'resource-acl.changed']) {
      expect(() => listener({ type }), type).not.toThrow()
    }
    expect(invalidateSpy).not.toHaveBeenCalled()
    // It is the live listener: a frame with a rule refreshes through it.
    listener({ type: 'ping', n: 1 })
    expect(invalidateSpy.mock.calls).toEqual([[{ queryKey: ['a'] }]])
  })
})
