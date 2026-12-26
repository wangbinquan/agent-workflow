// RFC-152 (D5) — same-task double-mount elimination + invalidation-surface
// non-regression.
//
// Why this file exists: reviews.detail (single-doc page) mounts
// useTaskSync(taskId) while clarify surfaces mount useClarifyWs on the SAME
// /ws/tasks/{taskId} path — pre-RFC-152 that meant two physical WebSocket
// connections per task. The design gate flipped the fix from "remove the
// call sites" (proved wrong: MultiDocReviewView's useTaskSync is the multi-
// doc route's ONLY live subscription — removing call sites would kill all
// review.*/task invalidation there) to hook-layer socket sharing. Locks:
//
//   1. useTaskSync + useClarifyWs on one task ⇒ exactly ONE mock WebSocket
//      construction (the physical-connection oracle).
//   2. The multi-doc invalidation surface does NOT regress: review.* frames
//      still invalidate ['reviews','rounds',nodeRunId] +
//      ['reviews','pending-count'] (+ detail/list) through the shared
//      socket — RFC-142 round history + sidebar badge keys.
//   3. Both rule sets ride the one socket: a clarify.draft.updated frame
//      still fires useClarifyWs's onDraftUpdated callback + detail
//      invalidation while useTaskSync ignores it.
//   4. RFC-740 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes):
//      the exact queries each of the six review frames refreshes. A missing
//      key leaves other tabs waiting for the 8-second poll; an extra one costs
//      a request per frame in every open tab.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, act, cleanup } from '@testing-library/react'
import type { ReviewComment, TaskWsMessage } from '@agent-workflow/shared'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { useTaskSync } from '../src/hooks/useTaskSync'
import { useClarifyWs } from '../src/hooks/useClarifyWs'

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
}

function DoubleMountHost({
  taskId,
  onDraftUpdated,
}: {
  taskId: string
  onDraftUpdated: (f: { questionId: string }) => void
}) {
  // reviews.detail single-doc scenario: the page's task sync…
  useTaskSync(taskId)
  // …plus a clarify surface subscribed to the SAME task.
  useClarifyWs({ taskId, intermediaryNodeRunId: 'nr_focus', onDraftUpdated })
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

function mountHost() {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  const invalidateSpy = vi.spyOn(qc, 'invalidateQueries')
  const onDraftUpdated = vi.fn()
  render(
    <QueryClientProvider client={qc}>
      <DoubleMountHost taskId="task_a" onDraftUpdated={onDraftUpdated} />
    </QueryClientProvider>,
  )
  return { invalidateSpy, onDraftUpdated }
}

const keysOf = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown[] }).queryKey ?? []))

type ReviewFrame = Extract<TaskWsMessage, { type: `review.${string}` }>

const COMMENT: ReviewComment = {
  id: 'c1',
  docVersionId: 'dv1',
  anchor: {
    sectionPath: 'Intro',
    paragraphIdx: 0,
    offsetStart: 0,
    offsetEnd: 4,
    selectedText: 'text',
    contextBefore: '',
    contextAfter: '',
    occurrenceIndex: 1,
  },
  commentText: 'a comment',
  author: 'u1',
  createdAt: 1,
}

/** What each review frame refreshes. Only the comment frames change what a version body carries. */
const REVIEW_FRAMES: {
  [T in ReviewFrame['type']]: {
    frame: Extract<ReviewFrame, { type: T }>
    refreshed: readonly (readonly string[])[]
  }
} = {
  'review.created': {
    frame: {
      id: 1,
      type: 'review.created',
      nodeRunId: 'nr_r',
      reviewNodeId: 'rev',
      docVersionId: 'dv1',
      versionIndex: 1,
      reviewIteration: 0,
    },
    refreshed: [
      ['reviews', 'detail', 'nr_r'],
      ['reviews', 'list'],
      ['reviews', 'pending-count'],
      ['reviews', 'rounds', 'nr_r'],
    ],
  },
  'review.decision_made': {
    frame: {
      id: 2,
      type: 'review.decision_made',
      nodeRunId: 'nr_r',
      decision: 'approved',
      reviewIteration: 1,
      docVersionDecision: 'approved',
    },
    refreshed: [
      ['reviews', 'detail', 'nr_r'],
      ['reviews', 'list'],
      ['reviews', 'pending-count'],
      ['reviews', 'rounds', 'nr_r'],
      ['tasks', 'task_a'],
      ['tasks', 'task_a', 'node-runs'],
    ],
  },
  'review.comment_added': {
    frame: {
      id: 3,
      type: 'review.comment_added',
      nodeRunId: 'nr_r',
      docVersionId: 'dv1',
      comment: COMMENT,
    },
    refreshed: [
      ['reviews', 'detail', 'nr_r'],
      ['reviews', 'list'],
      ['reviews', 'pending-count'],
      ['reviews', 'rounds', 'nr_r'],
      ['reviews', 'version-body', 'nr_r'],
    ],
  },
  'review.comment_deleted': {
    frame: {
      id: 4,
      type: 'review.comment_deleted',
      nodeRunId: 'nr_r',
      docVersionId: 'dv1',
      commentId: 'c1',
    },
    refreshed: [
      ['reviews', 'detail', 'nr_r'],
      ['reviews', 'list'],
      ['reviews', 'pending-count'],
      ['reviews', 'rounds', 'nr_r'],
      ['reviews', 'version-body', 'nr_r'],
    ],
  },
  'review.comment_updated': {
    frame: {
      id: 5,
      type: 'review.comment_updated',
      nodeRunId: 'nr_r',
      docVersionId: 'dv1',
      comment: COMMENT,
    },
    refreshed: [
      ['reviews', 'detail', 'nr_r'],
      ['reviews', 'list'],
      ['reviews', 'pending-count'],
      ['reviews', 'rounds', 'nr_r'],
      ['reviews', 'version-body', 'nr_r'],
    ],
  },
  'review.selection_changed': {
    frame: {
      id: 6,
      type: 'review.selection_changed',
      nodeRunId: 'nr_r',
      docVersionId: 'dv1',
      selection: 'accepted',
    },
    refreshed: [
      ['reviews', 'detail', 'nr_r'],
      ['reviews', 'list'],
      ['reviews', 'pending-count'],
      ['reviews', 'rounds', 'nr_r'],
    ],
  },
}

describe('RFC-152 — same-task double mount rides ONE physical connection', () => {
  test('useTaskSync + useClarifyWs on one task construct exactly one WebSocket', () => {
    mountHost()
    expect(MockSocket.instances.length).toBe(1)
    expect(MockSocket.instances[0]!.url).toContain('/ws/tasks/task_a?token=tok')
  })

  test('review.* invalidation surface does not regress (rounds + pending-count via shared socket)', () => {
    const { invalidateSpy } = mountHost()
    const sock = MockSocket.instances[0]!
    act(() => {
      sock.fireMessage({
        id: 1,
        type: 'review.decision_made',
        nodeRunId: 'nr_r',
        decision: 'approved',
        reviewIteration: 1,
        docVersionDecision: 'approved',
      })
    })
    const keys = keysOf(invalidateSpy as unknown as ReturnType<typeof vi.fn>)
    expect(keys).toContain(JSON.stringify(['reviews', 'detail', 'nr_r']))
    expect(keys).toContain(JSON.stringify(['reviews', 'list']))
    expect(keys).toContain(JSON.stringify(['reviews', 'pending-count']))
    // RFC-142 round history — the multi-doc historical view keys off it.
    expect(keys).toContain(JSON.stringify(['reviews', 'rounds', 'nr_r']))
    // decision_made also moves the host task between statuses.
    expect(keys).toContain(JSON.stringify(['tasks', 'task_a']))
    expect(keys).toContain(JSON.stringify(['tasks', 'task_a', 'node-runs']))
  })

  test('review.selection_changed keeps the multi-doc surface too', () => {
    const { invalidateSpy } = mountHost()
    const sock = MockSocket.instances[0]!
    act(() => {
      sock.fireMessage({
        id: 2,
        type: 'review.selection_changed',
        nodeRunId: 'nr_r',
        docVersionId: 'dv1',
        selection: 'accepted',
      })
    })
    const keys = keysOf(invalidateSpy as unknown as ReturnType<typeof vi.fn>)
    expect(keys).toContain(JSON.stringify(['reviews', 'detail', 'nr_r']))
    expect(keys).toContain(JSON.stringify(['reviews', 'rounds', 'nr_r']))
    expect(keys).toContain(JSON.stringify(['reviews', 'pending-count']))
  })

  test.each(Object.values(REVIEW_FRAMES))(
    '$frame.type refreshes exactly its review surfaces, each once',
    ({ frame, refreshed }) => {
      const { invalidateSpy } = mountHost()
      act(() => MockSocket.instances[0]!.fireMessage(frame))
      const keys = keysOf(invalidateSpy as unknown as ReturnType<typeof vi.fn>)
      // useClarifyWs on the same socket adds nothing.
      expect([...keys].sort()).toEqual(refreshed.map((key) => JSON.stringify(key)).sort())
    },
  )

  test('clarify.draft.updated still reaches useClarifyWs through the shared socket', () => {
    const { invalidateSpy, onDraftUpdated } = mountHost()
    const sock = MockSocket.instances[0]!
    act(() => {
      sock.fireMessage({
        id: -1,
        type: 'clarify.draft.updated',
        nodeRunId: 'nr_focus',
        roundId: 'r1',
        questionId: 'q1',
        editor: { userId: 'u1', displayName: 'U1', role: 'user' },
        ts: 1,
      })
    })
    expect(onDraftUpdated).toHaveBeenCalledTimes(1)
    expect(onDraftUpdated).toHaveBeenCalledWith(expect.objectContaining({ questionId: 'q1' }))
    const keys = keysOf(invalidateSpy as unknown as ReturnType<typeof vi.fn>)
    expect(keys).toContain(JSON.stringify(['clarify', 'detail', 'nr_focus']))
    // A frame for a DIFFERENT node_run does not fire the callback.
    act(() => {
      sock.fireMessage({
        id: -1,
        type: 'clarify.draft.updated',
        nodeRunId: 'nr_other',
        roundId: 'r1',
        questionId: 'q2',
        editor: { userId: 'u1', displayName: 'U1', role: 'user' },
        ts: 2,
      })
    })
    expect(onDraftUpdated).toHaveBeenCalledTimes(1)
  })
})
