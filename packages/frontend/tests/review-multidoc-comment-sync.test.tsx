// RFC-740 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes) F7 — a comment added,
// edited or deleted elsewhere shows in an open multi-document review, whichever document is on
// screen: at once for a member of the task, within one poll for a reviewer from outside it, who
// has no live connection to the task.
//
// The first document takes its comments from the review detail; every other document takes them
// from its own version query. A refresh that reaches the detail only leaves the comments of those
// documents invisible until the page is reloaded.

import { QueryClient } from '@tanstack/react-query'
import type {
  DocVersion,
  ReviewComment,
  ReviewDetail,
  ReviewRoundSummary,
  TaskWsMessage,
} from '@agent-workflow/shared'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { api } from '../src/api/client'
import { MultiDocReviewView } from '../src/components/review/MultiDocReviewView'
import { useTaskSync } from '../src/hooks/useTaskSync'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'
import { renderWithMemoryRouter } from './helpers/memoryRouter'
import { installMockWebSocket, type InstalledMockWebSocket } from './helpers/mockWebSocket'
import { fullAccessActorPayload, seedFullAccessActor } from './unexpectedNetwork'

const RUN_ID = 'run'
const TASK_ID = 'task_a'
const OTHER_TASK_ID = 'task_b'
const BODY = '# Reviewed body\n\ntext'
/** How often an open review asks the server again. */
const POLL_MS = 8000

function doc(id: string): DocVersion {
  return {
    id,
    taskId: TASK_ID,
    reviewNodeId: 'rev',
    reviewNodeRunId: RUN_ID,
    sourceNodeId: 'src',
    sourcePortName: 'cases',
    versionIndex: 1,
    reviewIteration: 0,
    bodyPath: `runs/${id}.md`,
    commentsJson: '[]',
    decision: 'pending',
    decisionReason: null,
    promptSnapshot: null,
    createdAt: 0,
    decidedAt: null,
    decidedBy: null,
  }
}

function comment(id: string, docVersionId: string, commentText: string): ReviewComment {
  return {
    id,
    docVersionId,
    anchor: {
      sectionPath: '# Reviewed body',
      paragraphIdx: 0,
      offsetStart: 0,
      offsetEnd: 8,
      selectedText: 'Reviewed',
      contextBefore: '',
      contextAfter: ' body',
      occurrenceIndex: 1,
    },
    commentText,
    author: 'someone-else',
    authorRole: 'user',
    createdAt: 1,
  }
}

function detailWith(comments: ReviewComment[]): ReviewDetail {
  return {
    capabilities: {
      scope,
      canAddComment: true,
      canEditOwnComments: true,
      canDeleteOwnComments: true,
      canManageAnyComments: false,
      canSelectDocuments: scope === 'task',
      canDecide: scope === 'task',
    },
    summary: {
      nodeRunId: RUN_ID,
      taskId: TASK_ID,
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
    currentBody: BODY,
    comments,
    rerunnableOnReject: [],
    rerunnableOnIterate: [],
    documents: [
      {
        docVersionId: 'd0',
        itemIndex: 0,
        itemPath: 'cases/a.md',
        title: 'Case A',
        selection: 'unselected',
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
    ],
  }
}

/** An earlier round of the same review: its documents are other versions, h0 and h1. */
const HISTORICAL_ROUND: ReviewRoundSummary = {
  roundKey: 'g1',
  reviewIteration: 0,
  roundGeneration: 1,
  decision: 'iterated',
  decisionReason: null,
  decidedAt: 1,
  decidedBy: null,
  decidedByRole: null,
  createdAt: 0,
  isCurrent: false,
  members: [
    {
      docVersionId: 'h0',
      itemIndex: 0,
      itemPath: 'cases/a.md',
      title: 'Earlier case A',
      selection: 'accepted',
      commentCount: 1,
      decision: 'iterated',
    },
    {
      docVersionId: 'h1',
      itemIndex: 1,
      itemPath: 'cases/b.md',
      title: 'Earlier case B',
      selection: 'accepted',
      commentCount: 1,
      decision: 'iterated',
    },
  ],
}

/** Whether the reader belongs to the task ('task') or only reviews this node ('review-node'). */
let scope: ReviewDetail['capabilities']['scope']
/** The comments the server holds, per document. */
let stored: Record<'d0' | 'd1', ReviewComment[]>
let ws: InstalledMockWebSocket

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  ws = installMockWebSocket()
  scope = 'task'
  stored = { d0: [], d1: [] }
  vi.spyOn(api, 'get').mockImplementation(((url: string) => {
    if (url === `/api/reviews/${RUN_ID}`) return Promise.resolve(detailWith(stored.d0))
    if (url === `/api/reviews/${RUN_ID}/versions/d1`) {
      return Promise.resolve({ ...doc('d1'), body: BODY, comments: stored.d1 })
    }
    if (url === `/api/reviews/${RUN_ID}/rounds`) return Promise.resolve([HISTORICAL_ROUND])
    for (const id of ['h0', 'h1']) {
      if (url === `/api/reviews/${RUN_ID}/versions/${id}`) {
        const frozen = [comment(`c-${id}`, id, `the comment kept on ${id}`)]
        return Promise.resolve({ ...doc(id), decision: 'iterated', body: BODY, comments: frozen })
      }
    }
    if (url === '/api/auth/me') return Promise.resolve(fullAccessActorPayload())
    if (url === '/api/config') return Promise.resolve({})
    return Promise.resolve(undefined)
  }) as typeof api.get)
  // The names behind the comment authors.
  vi.spyOn(api, 'post').mockResolvedValue([] as never)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  clearToken()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function OtherTaskPage(): null {
  useTaskSync(OTHER_TASK_ID)
  return null
}

function mountReview(historicalRoundKey?: string): void {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  seedFullAccessActor(queryClient)
  renderWithMemoryRouter(
    <>
      <MultiDocReviewView nodeRunId={RUN_ID} historicalRoundKey={historicalRoundKey} />
      <OtherTaskPage />
    </>,
    { queryClient, routePaths: ['/tasks/$id', '/reviews/$nodeRunId'] },
  )
}

/** Opens the review on one document and waits until its comments are on screen. */
async function openOn(docVersionId: 'd0' | 'd1', shownText: string): Promise<void> {
  mountReview()
  const second = await screen.findByText('Case B')
  if (docVersionId === 'd1') fireEvent.click(second)
  await screen.findByText(shownText)
}

const socketOf = (taskId: string) =>
  ws.instances.find((it) => new URL(it.url).pathname === `/ws/tasks/${taskId}`)

/**
 * Sends a frame on the socket of a task. The sockets are never opened: opening one refreshes
 * every review query, and that would show the change without any rule for the frame.
 */
function send(taskId: string, frame: TaskWsMessage): void {
  const socket = socketOf(taskId)
  expect(socket, `no socket for ${taskId}`).toBeDefined()
  act(() => ws.emitMessage(frame, socket))
}

const requestsOf = (url: string): number =>
  vi.mocked(api.get).mock.calls.filter(([requested]) => requested === url).length
const bodyRequests = (): number => requestsOf(`/api/reviews/${RUN_ID}/versions/d1`)

/** Only the poll runs on the fake clock; waiting for the page keeps using real time. */
function holdThePoll(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
}

async function passTime(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe.each([
  ['the first document', 'd0'],
  ['the second document', 'd1'],
] as const)('a comment frame while %s is on screen', (_name, docVersionId) => {
  test('review.comment_added shows the new comment', async () => {
    stored[docVersionId] = [comment('c1', docVersionId, 'the comment that was there')]
    await openOn(docVersionId, 'the comment that was there')
    const added = comment('c2', docVersionId, 'the comment added elsewhere')
    stored[docVersionId] = [...stored[docVersionId], added]

    send(TASK_ID, {
      id: -1,
      type: 'review.comment_added',
      nodeRunId: RUN_ID,
      docVersionId,
      comment: added,
    })

    expect(await screen.findByText('the comment added elsewhere')).toBeTruthy()
    expect(screen.getByText('the comment that was there')).toBeTruthy()
  })

  test('review.comment_updated shows the new text', async () => {
    stored[docVersionId] = [comment('c1', docVersionId, 'the text before the edit')]
    await openOn(docVersionId, 'the text before the edit')
    const edited = comment('c1', docVersionId, 'the text after the edit')
    stored[docVersionId] = [edited]

    send(TASK_ID, {
      id: -1,
      type: 'review.comment_updated',
      nodeRunId: RUN_ID,
      docVersionId,
      comment: edited,
    })

    expect(await screen.findByText('the text after the edit')).toBeTruthy()
    expect(screen.queryByText('the text before the edit')).toBeNull()
  })

  test('review.comment_deleted takes the comment away', async () => {
    const kept = comment('c1', docVersionId, 'the comment that stays')
    stored[docVersionId] = [kept, comment('c2', docVersionId, 'the comment deleted elsewhere')]
    await openOn(docVersionId, 'the comment deleted elsewhere')
    stored[docVersionId] = [kept]

    send(TASK_ID, {
      id: -1,
      type: 'review.comment_deleted',
      nodeRunId: RUN_ID,
      docVersionId,
      commentId: 'c2',
    })

    await waitFor(() => expect(screen.queryByText('the comment deleted elsewhere')).toBeNull())
    expect(screen.getByText('the comment that stays')).toBeTruthy()
  })
})

test('a comment frame of another task leaves the comments of this review alone', async () => {
  stored.d1 = [comment('c1', 'd1', 'the text before the edit')]
  await openOn('d1', 'the text before the edit')
  const edited = comment('c1', 'd1', 'the text after the edit')
  stored.d1 = [edited]
  const before = bodyRequests()

  send(OTHER_TASK_ID, {
    id: -1,
    type: 'review.comment_updated',
    nodeRunId: 'run_of_task_b',
    docVersionId: 'd9',
    comment: comment('c9', 'd9', 'a comment of the other review'),
  })
  await act(async () => {
    await new Promise((done) => setTimeout(done, 50))
  })
  expect(bodyRequests()).toBe(before)
  expect(screen.getByText('the text before the edit')).toBeTruthy()

  // The same frame for this review does fetch: the silence above is not a dead page.
  send(TASK_ID, {
    id: -1,
    type: 'review.comment_updated',
    nodeRunId: RUN_ID,
    docVersionId: 'd1',
    comment: edited,
  })
  expect(await screen.findByText('the text after the edit')).toBeTruthy()
})

test('a reviewer from outside the task sees a comment added to the second document after one poll', async () => {
  holdThePoll()
  scope = 'review-node'
  stored.d1 = [comment('c1', 'd1', 'the comment that was there')]
  await openOn('d1', 'the comment that was there')
  expect(socketOf(TASK_ID), 'this reviewer has no live connection to the task').toBeUndefined()
  const before = bodyRequests()
  stored.d1 = [...stored.d1, comment('c2', 'd1', 'the comment added elsewhere')]

  await passTime(POLL_MS - 1)
  expect(bodyRequests()).toBe(before)
  expect(screen.queryByText('the comment added elsewhere')).toBeNull()

  await passTime(1)
  expect(await screen.findByText('the comment added elsewhere')).toBeTruthy()
  expect(screen.getByText('the comment that was there')).toBeTruthy()
  expect(bodyRequests()).toBe(before + 1)
})

test('the documents of a historical round are read once and never polled', async () => {
  holdThePoll()
  mountReview('g1')
  await screen.findByText('the comment kept on h0')
  fireEvent.click(screen.getByText('Earlier case B'))
  await screen.findByText('the comment kept on h1')
  const detailBefore = requestsOf(`/api/reviews/${RUN_ID}`)

  await passTime(POLL_MS * 3)

  // The detail is polled in every round: time did pass for this page.
  expect(requestsOf(`/api/reviews/${RUN_ID}`)).toBeGreaterThan(detailBefore)
  expect(requestsOf(`/api/reviews/${RUN_ID}/versions/h0`)).toBe(1)
  expect(requestsOf(`/api/reviews/${RUN_ID}/versions/h1`)).toBe(1)
})
