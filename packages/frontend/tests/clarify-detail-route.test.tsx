// RFC-023 PR-C T23 — locks /clarify/$nodeRunId page contract.
//
// Three locks:
//   1. Context card renders the asking agent + iteration, AND the
//      Shard line appears when sourceShardKey is non-null.
//   2. Truncation warning banner renders only when session.truncationWarnings
//      is populated.
//   3. Shard switcher renders only when ≥ 2 awaiting_human peer sessions
//      share the same (taskId, clarifyNodeId).
//
// Source-code-level: the detail file MUST reference the field name
// `sourceShardKey` so the grep guard in T23 protects against a
// rename. (Sentinel string check at the bottom of this file.)

import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from '@tanstack/react-router'
import {
  clarifyAnswerBasis,
  type ClarifyAnswer,
  type ClarifyRound,
  type ClarifyRoundSummary,
} from '@agent-workflow/shared'
import { api, ApiError } from '../src/api/client'
import * as clarifyDraftStore from '../src/lib/clarify/draftStore'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { ClarifyDetailPage } from '../src/routes/clarify.detail'
import i18n from '../src/i18n'
import { stopClarifyDraftSaves, trackClarifyDraftSaves } from './helpers/clarifyDraftSaves'

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  trackClarifyDraftSaves()
})

afterEach(() => {
  // Unmount queries before restoring fetch. Clearing body.innerHTML alone
  // leaves the React tree subscribed, so a late query can escape through the
  // real network after vi.restoreAllMocks().
  cleanup()
  // A queued draft save outlives the page by design; drop what a case left behind.
  stopClarifyDraftSaves()
  vi.restoreAllMocks()
})

// RFC-058: fixtures accept legacy aliases so older test cases stay readable.
type LegacySessionOverrides = Partial<{
  sourceAgentNodeId: string
  sourceAgentNodeRunId: string
  sourceShardKey: string | null
  clarifyNodeId: string
  clarifyNodeTitle: string | null
  clarifyNodeRunId: string
  iterationIndex: number
}> &
  Partial<ClarifyRound>

function mkSession(overrides: LegacySessionOverrides = {}): ClarifyRound {
  const {
    sourceAgentNodeId,
    sourceAgentNodeRunId,
    sourceShardKey,
    clarifyNodeId,
    clarifyNodeTitle,
    clarifyNodeRunId,
    iterationIndex,
    ...rest
  } = overrides
  return {
    id: 'sess_1',
    taskId: 'task_a',
    kind: 'self',
    askingNodeId: sourceAgentNodeId ?? 'designer',
    askingNodeRunId: sourceAgentNodeRunId ?? 'nr_src',
    askingShardKey: sourceShardKey ?? null,
    intermediaryNodeId: clarifyNodeId ?? 'c1',
    intermediaryNodeRunId: clarifyNodeRunId ?? 'nr_clarify',
    intermediaryNodeTitle: clarifyNodeTitle ?? null,
    targetConsumerNodeId: null,
    loopIter: 0,
    iteration: iterationIndex ?? 0,
    questions: [
      {
        id: 'q1',
        title: 'Pick DB',
        kind: 'single',
        recommended: false,
        options: [
          { label: 'Postgres', description: '', recommended: false, recommendationReason: '' },
          { label: 'MySQL', description: '', recommended: false, recommendationReason: '' },
        ],
      },
    ],
    status: 'awaiting_human',
    terminatedAs: null,
    createdAt: 1_700_000_000_000,
    answeredAt: null,
    answeredBy: null,
    directive: null,
    sessionMode: null,
    designerRunTriggeredAt: null,
    abandonedAt: null,
    ...rest,
  }
}

function mockApi(session: ClarifyRound, peers: ClarifyRoundSummary[] = [], taskSnapshot?: unknown) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: RequestInfo | URL) => {
    const s = typeof url === 'string' ? url : url.toString()
    if (s.includes(`/api/clarify/${session.intermediaryNodeRunId}`) && !s.endsWith('/answers')) {
      return new Response(JSON.stringify(session), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (s.includes('/api/clarify?')) {
      return new Response(JSON.stringify(peers), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    // 2026-07-02: optional frozen workflowSnapshot on the task fetch — drives the
    // page's node display-name resolution (节点名 vs 节点 id).
    if (taskSnapshot !== undefined && s.includes(`/api/tasks/${session.taskId}`)) {
      return new Response(
        JSON.stringify({ name: 'fixture-task', workflowSnapshot: taskSnapshot }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
}

function renderRoute(initialPath = '/clarify/nr_clarify') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const detail = createRoute({
    getParentRoute: () => rootRoute,
    path: '/clarify/$nodeRunId',
    component: ClarifyDetailPage,
  })
  const list = createRoute({
    getParentRoute: () => rootRoute,
    path: '/clarify',
    component: () => null,
  })
  const tasks = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/$id',
    component: () => null,
  })
  const tree = rootRoute.addChildren([detail, list, tasks])
  const router = createRouter({
    routeTree: tree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  })
  return render(
    <QueryClientProvider client={qc}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * RFC-750: this browser keeps every answer as a row of its own. Here it holds none, and `write` says how each change of
 * them ends.
 */
function stubRows(
  write: (change: clarifyDraftStore.ClarifyRowsChange) => Promise<void> = () => Promise.resolve(),
) {
  const nothing = { rows: [], damaged: [], draftArray: null }
  vi.spyOn(clarifyDraftStore, 'readClarifyRows').mockResolvedValue(nothing)
  return vi
    .spyOn(clarifyDraftStore, 'changeClarifyRows')
    .mockImplementation(async (_round, change) => {
      await write(change)
      return { applied: true, gone: [] }
    })
}

/** The page reads this browser first, and until then there is nothing to submit. */
function enabledButton(testid: string): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const button = screen.getByTestId<HTMLButtonElement>(testid)
    expect(button.disabled).toBe(false)
    return button
  })
}

describe('/clarify/$nodeRunId detail (RFC-023 T23)', () => {
  test('context card includes asking agent + iteration, plus shard line when shardKey is set', async () => {
    // 无快照 → 节点名解析回退原 id（'designer'）——本用例同时锁住回退路径。
    mockApi(mkSession({ sourceShardKey: 'shard-A', iterationIndex: 2 }))
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-context-card'))
    const card = screen.getByTestId('clarify-context-card')
    expect(card.textContent ?? '').toContain('designer')
    expect(screen.getByTestId('clarify-context-shard')).toBeTruthy()
  })

  // 2026-07-02 (用户拍板) — 上下文卡的提问节点显示节点名（任务快照 title → agentName → id
  // 回退，lib/node-names 同一 oracle），不再裸渲染 askingNodeId。
  test('context card 提问节点显示节点名（快照解析），不显示裸节点 ID', async () => {
    mockApi(mkSession({ sourceAgentNodeId: 'node-a3' }), [], {
      nodes: [{ id: 'node-a3', kind: 'agent-single', agentName: 'coder', title: '设计师' }],
    })
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-context-card'))
    const card = screen.getByTestId('clarify-context-card')
    await waitFor(() => expect(card.textContent ?? '').toContain('设计师'))
    expect(card.textContent ?? '').not.toContain('node-a3')
  })

  // RFC-202 — a closed round says why it closed, by the cause recorded when it closed; its footer says the round is
  // read-only. (RFC-735: only the i18n keys were looked for in the route's text before.)
  test.each([
    ['task-canceled', 'clarify.roundSealedByTaskTerminal'],
    ['wg-clarify-disabled', 'clarify.roundDismissedNoHuman'],
    ['wrapper-started-anew', 'clarify.roundTakenBack'],
    [undefined, 'clarify.detail.roundSealedFooter'],
  ] as const)('a round closed by %s says so', async (sealedCause, key) => {
    mockApi(
      mkSession({
        status: 'canceled',
        terminatedAs: 'canceled',
        ...(sealedCause === undefined ? {} : { sealedCause }),
      }),
    )
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-context-card'))
    expect(document.querySelector('.clarify-round-sealed')?.textContent).toBe(i18n.t(key))
    expect(document.body.textContent).toContain(i18n.t('clarify.detail.roundSealedFooter'))
  })

  test('truncation warning renders only when session.truncationWarnings is populated', async () => {
    // Case A: no warnings → banner absent.
    mockApi(mkSession())
    const { unmount } = renderRoute()
    await waitFor(() => screen.getByTestId('clarify-context-card'))
    expect(document.querySelector('[data-testid="clarify-truncation-warning"]')).toBeNull()
    unmount()
    // Case B: warning present → banner renders.
    vi.restoreAllMocks()
    mockApi(
      mkSession({
        truncationWarnings: [{ code: 'clarify-options-too-many', detail: 'sliced 5 → 4' }],
      }),
    )
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-truncation-warning'))
  })

  test('shard switcher renders only when ≥ 2 awaiting_human peers share the same (taskId, intermediaryNodeId)', async () => {
    const session = mkSession({ sourceShardKey: 'shard-A' })
    const peers: ClarifyRoundSummary[] = [
      {
        id: 'sess_a',
        taskId: 'task_a',
        taskName: 'fixture-task',
        kind: 'self',
        askingNodeId: 'designer',
        askingShardKey: 'shard-A',
        intermediaryNodeId: 'c1',
        intermediaryNodeRunId: 'nr_clarify',
        targetConsumerNodeId: null,
        loopIter: 0,
        iteration: 0,
        questionCount: 1,
        status: 'awaiting_human',
        terminatedAs: null,
        directive: null,
        createdAt: 0,
        answeredAt: null,
      },
      {
        id: 'sess_b',
        taskId: 'task_a',
        taskName: 'fixture-task',
        kind: 'self',
        askingNodeId: 'designer',
        askingShardKey: 'shard-B',
        intermediaryNodeId: 'c1',
        intermediaryNodeRunId: 'nr_clarify_b',
        targetConsumerNodeId: null,
        loopIter: 0,
        iteration: 0,
        questionCount: 1,
        status: 'awaiting_human',
        terminatedAs: null,
        directive: null,
        createdAt: 0,
        answeredAt: null,
      },
    ]
    mockApi(session, peers)
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-shard-switcher'))
    // Both shards rendered, sorted ascending.
    expect(screen.getByTestId('clarify-shard-shard-A')).toBeTruthy()
    expect(screen.getByTestId('clarify-shard-shard-B')).toBeTruthy()
  })

  test('shard peers are current-page links in a named nav and preserve current search', async () => {
    const session = mkSession({ sourceShardKey: 'shard-A' })
    const peers: ClarifyRoundSummary[] = [
      {
        id: 'sess_a',
        taskId: 'task_a',
        taskName: 'fixture-task',
        kind: 'self',
        askingNodeId: 'designer',
        askingShardKey: 'shard-A',
        intermediaryNodeId: 'c1',
        intermediaryNodeRunId: 'nr_clarify',
        targetConsumerNodeId: null,
        loopIter: 0,
        iteration: 0,
        questionCount: 1,
        status: 'awaiting_human',
        terminatedAs: null,
        directive: null,
        createdAt: 0,
        answeredAt: null,
      },
      {
        id: 'sess_b',
        taskId: 'task_a',
        taskName: 'fixture-task',
        kind: 'self',
        askingNodeId: 'designer',
        askingShardKey: 'shard-B',
        intermediaryNodeId: 'c1',
        intermediaryNodeRunId: 'nr_clarify_b',
        targetConsumerNodeId: null,
        loopIter: 0,
        iteration: 0,
        questionCount: 1,
        status: 'awaiting_human',
        terminatedAs: null,
        directive: null,
        createdAt: 0,
        answeredAt: null,
      },
    ]
    mockApi(session, peers)
    renderRoute('/clarify/nr_clarify?focus=q1')
    const switcher = await screen.findByTestId('clarify-shard-switcher')
    const nav = switcher.querySelector('nav')
    expect(nav?.getAttribute('aria-label')).toBeTruthy()
    expect(nav?.querySelector('[role="tablist"]')).toBeNull()

    const current = screen.getByTestId('clarify-shard-shard-A') as HTMLAnchorElement
    const sibling = screen.getByTestId('clarify-shard-shard-B') as HTMLAnchorElement
    expect(current.getAttribute('aria-current')).toBe('page')
    expect(sibling.getAttribute('aria-current')).toBeNull()
    expect(current.className).not.toContain('tabs__tab')
    expect(sibling.getAttribute('href')).toContain('/clarify/nr_clarify_b')
    expect(sibling.getAttribute('href')).toContain('focus=q1')
  })

  test('peer lookup failure stays visible and can be retried without hiding the loaded round', async () => {
    const session = mkSession({ sourceShardKey: 'shard-A' })
    let peerAttempts = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: RequestInfo | URL) => {
      const s = typeof url === 'string' ? url : url.toString()
      if (s.includes(`/api/clarify/${session.intermediaryNodeRunId}`) && !s.endsWith('/answers')) {
        return new Response(JSON.stringify(session), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (s.includes('/api/clarify?')) {
        peerAttempts += 1
        if (peerAttempts === 1) {
          return new Response(JSON.stringify({ error: 'peer lookup unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    renderRoute()

    await waitFor(() => expect(screen.getByTestId('clarify-context-card')).toBeTruthy())
    await waitFor(() => expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy())
    expect(await screen.findByText('Pick DB')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /retry/i }))

    await waitFor(() => expect(screen.queryByRole('button', { name: /retry/i })).toBeNull())
    expect(peerAttempts).toBe(2)
    expect(screen.getByText('Pick DB')).toBeTruthy()
  })

  test('source-level grep: shard_key field name survives in clarify.detail.tsx', () => {
    // RFC-058: `sourceShardKey` → `askingShardKey` (renamed on the unified
    // ClarifyRound shape). The user-facing DOM shard testids are unchanged.
    const src = readFileSync(join(__dirname, '..', 'src', 'routes', 'clarify.detail.tsx'), 'utf8')
    expect(src).toContain('askingShardKey')
  })

  // RFC-037 follow-up: H1 reads "{taskName} / {clarifyNodeTitle || clarifyNodeId}"
  // — the same pattern reviews.detail.tsx uses, so the two pages are visually
  // interchangeable. Test the title path; the taskName mock is intentionally
  // left undefined so we isolate the node-label branch.
  test('H1 prefers clarifyNodeTitle when present, falls back to clarifyNodeId otherwise', async () => {
    // With title.
    mockApi(mkSession({ clarifyNodeTitle: 'Ask user about the DB' }))
    const { unmount } = renderRoute()
    await waitFor(() => screen.getByTestId('clarify-context-card'))
    expect(document.querySelector('h1')?.textContent ?? '').toContain('Ask user about the DB')
    unmount()
    vi.restoreAllMocks()

    // Without title — H1 keeps the id so it's never empty.
    mockApi(mkSession({ clarifyNodeTitle: null }))
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-context-card'))
    const heading = document.querySelector('h1')?.textContent ?? ''
    expect(heading).toContain('c1')
    expect(heading).not.toContain('Ask user about the DB')
  })
})

describe('/clarify/$nodeRunId draft durability (RFC-250 T15-T17)', () => {
  test('rapid edit queues the immutable IDB snapshot before unmount and the writer survives cleanup', async () => {
    const editWrite = deferred<void>()
    const snapshots: Array<Array<{ questionId: string; selectedOptionIndices: number[] }>> = []
    const change = stubRows(async ({ add = [] }) => {
      snapshots.push(
        add.map(({ answer }) => ({
          questionId: answer.questionId,
          selectedOptionIndices: [...answer.selectedOptionIndices],
        })),
      )
      await editWrite.promise
    })
    const put = vi.spyOn(api, 'put').mockResolvedValue(undefined as never)
    mockApi(mkSession())

    const view = renderRoute()
    const question = await screen.findByTestId('clarify-question-q1')
    await waitFor(() =>
      expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
    )
    expect(screen.getByTestId('clarify-draft-indicator').textContent).toBe(
      'Draft saved (safe to close the tab)',
    )

    fireEvent.click(within(question).getAllByRole('radio')[0]!)
    // No 500 ms debounce is allowed in front of local durability.
    await waitFor(() => expect(change).toHaveBeenCalledTimes(1))
    expect(snapshots[0]).toEqual([{ questionId: 'q1', selectedOptionIndices: [0] }])
    view.unmount()

    editWrite.resolve()
    await editWrite.promise
    // Server sync is independent and may finish after React has unsubscribed.
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1), { timeout: 2_000 })
  })

  // See tests/helpers/clarifyDraftSaves.ts.
  test('a save queued behind one still in flight is not sent once the case is over', async () => {
    const first = deferred<void>()
    stubRows()
    const put = vi.spyOn(api, 'put').mockImplementation(() => first.promise as never)
    mockApi(mkSession())
    renderRoute()
    const question = await screen.findByTestId('clarify-question-q1')
    fireEvent.click(within(question).getAllByRole('radio')[0]!)
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    fireEvent.click(within(question).getAllByRole('radio')[1]!)
    // Runs after the hooks above, as the next case would: the first save is answered now,
    // which is what sends the second one.
    onTestFinished(async () => {
      first.resolve()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(put).toHaveBeenCalledTimes(1)
    })
  })

  test('blocked navigation Save locally and leave waits for IDB but not server sync', async () => {
    const localWrite = deferred<void>()
    const serverWrite = deferred<void>()
    stubRows(() => localWrite.promise)
    const put = vi.spyOn(api, 'put').mockImplementation(() => serverWrite.promise as never)
    mockApi(mkSession(), [], { nodes: [] })
    renderRoute()

    const question = await screen.findByTestId('clarify-question-q1')
    fireEvent.click(within(question).getAllByRole('radio')[0]!)
    await waitFor(() =>
      expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saving'),
    )
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1), { timeout: 2_000 })
    fireEvent.click(await screen.findByRole('link', { name: 'fixture-task' }))
    const guard = await screen.findByTestId('unsaved-guard-dialog')

    const saveAndLeave = within(guard).getByTestId('unsaved-save-and-proceed')
    expect(saveAndLeave.textContent).toBe('Save locally and leave')
    fireEvent.click(saveAndLeave)
    expect(screen.getByTestId('clarify-detail-page')).toBeTruthy()
    localWrite.resolve()

    await waitFor(() => expect(screen.queryByTestId('clarify-detail-page')).toBeNull())
    // Still unresolved: route navigation did not wait for server synchronization.
    serverWrite.resolve()
  })

  test('blocked navigation Leave without saving goes at once and takes back only what was not written yet, after that write', async () => {
    const secondWrite = deferred<void>()
    let writes = 0
    const change = stubRows(() => (++writes === 2 ? secondWrite.promise : Promise.resolve()))
    // Once the server has an answer, there is nothing left to discard.
    vi.spyOn(api, 'put').mockImplementation(() => new Promise(() => undefined))
    mockApi(mkSession(), [], { nodes: [] })
    renderRoute()

    const question = await screen.findByTestId('clarify-question-q1')
    fireEvent.click(within(question).getAllByRole('radio')[0]!)
    await waitFor(() => expect(change).toHaveBeenCalledTimes(1))
    fireEvent.click(within(question).getAllByRole('radio')[1]!)
    await waitFor(() => expect(change).toHaveBeenCalledTimes(2))
    fireEvent.click(await screen.findByRole('link', { name: 'fixture-task' }))
    const guard = await screen.findByTestId('unsaved-guard-dialog')
    fireEvent.click(within(guard).getByTestId('unsaved-discard'))

    // The page is gone while the write is still open; a deletion now would be overwritten by it.
    await waitFor(() => expect(screen.queryByTestId('clarify-detail-page')).toBeNull())
    expect(change).toHaveBeenCalledTimes(2)

    secondWrite.resolve()
    await waitFor(() => expect(change).toHaveBeenCalledTimes(3))
    const [, second, last] = change.mock.calls.map(([, made]) => made)
    expect(last!.remove).toEqual([second!.add![0]!.id])
    // What this browser had written before is what it holds again.
    expect(last!.add!.map(({ answer }) => answer.selectedOptionIndices)).toEqual([[0]])
  })

  test('submit success waits for an active IDB transaction before deleting what this browser kept', async () => {
    const localWrite = deferred<void>()
    const session = mkSession()
    const change = stubRows(() => localWrite.promise)
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      ok: true,
      kind: 'autodispatch',
      taskId: session.taskId,
      sealedQuestionIds: ['q1'],
    } as never)
    vi.spyOn(api, 'put').mockResolvedValue(undefined as never)
    mockApi(session)
    renderRoute()

    const question = await screen.findByTestId('clarify-question-q1')
    fireEvent.click(within(question).getAllByRole('radio')[0]!)
    await waitFor(() => expect(change).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId('clarify-submit-continue'))
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    expect(change).toHaveBeenCalledTimes(1)

    localWrite.resolve()
    await waitFor(() => expect(change).toHaveBeenCalledTimes(2))
    const [answer] = change.mock.calls[0]![1].add!
    expect(change).toHaveBeenLastCalledWith(
      { taskId: 'task_a', intermediaryNodeRunId: 'nr_clarify', roundId: 'sess_1' },
      expect.objectContaining({ remove: [answer!.id], removeDraftArray: true }),
    )
  })

  test('latest IDB failure shows error and Retry clears it only after that generation persists', async () => {
    let writeAttempt = 0
    stubRows(async ({ add = [] }) => {
      if (add.length === 0) return
      writeAttempt += 1
      if (writeAttempt === 1) throw new Error('indexeddb quota exceeded')
    })
    // Once the server has the answer, it does not matter any more that this browser has not.
    const serverWrite = deferred<void>()
    vi.spyOn(api, 'put').mockImplementation(() => serverWrite.promise as never)
    mockApi(mkSession())
    renderRoute()

    const question = await screen.findByTestId('clarify-question-q1')
    await waitFor(() =>
      expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
    )
    fireEvent.click(within(question).getAllByRole('radio')[0]!)

    const error = await screen.findByTestId('clarify-draft-local-error')
    const errorIndicator = screen.getByTestId('clarify-draft-indicator')
    expect(errorIndicator.dataset.draftStatus).toBe('error')
    expect(errorIndicator.textContent).toBe('The latest draft was not saved. Retry before leaving.')
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByTestId('clarify-draft-local-error')).toBeNull())
    serverWrite.resolve()
    await waitFor(
      () => expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
      { timeout: 2_000 },
    )
    expect(writeAttempt).toBe(2)
  })

  test('server 409 keeps the IDB draft local-only and exposes no misleading retry', async () => {
    stubRows()
    vi.spyOn(api, 'put').mockRejectedValue(
      new ApiError(409, 'clarify-round-sealed', 'round sealed'),
    )
    mockApi(mkSession())
    renderRoute()

    const question = await screen.findByTestId('clarify-question-q1')
    await waitFor(() =>
      expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
    )
    fireEvent.click(within(question).getAllByRole('radio')[0]!)

    const warning = await screen.findByTestId('clarify-draft-local-only', undefined, {
      timeout: 2_000,
    })
    expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('local-only')
    expect(warning.textContent).toContain('Saved on this device, but not yet synced to the server.')
    expect(within(warning).queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  test('transient server failure is local-only with Retry, then becomes fully saved', async () => {
    let attempts = 0
    stubRows()
    vi.spyOn(api, 'put').mockImplementation(async () => {
      attempts += 1
      if (attempts === 1) throw new ApiError(0, 'network-unreachable', 'offline')
      return undefined as never
    })
    mockApi(mkSession())
    renderRoute()

    const question = await screen.findByTestId('clarify-question-q1')
    await waitFor(() =>
      expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
    )
    fireEvent.click(within(question).getAllByRole('radio')[0]!)

    const warning = await screen.findByTestId('clarify-draft-local-only', undefined, {
      timeout: 2_000,
    })
    fireEvent.click(within(warning).getByRole('button', { name: 'Retry' }))
    await waitFor(
      () => expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
      { timeout: 2_000 },
    )
    expect(attempts).toBe(2)
  })
})

// Reviewer keyboard ergonomics: once the form is loaded, digit / Enter
// keystrokes should hop between questions without a mouse click; the last
// question's "advance" should land focus on the submit button so a final
// Enter actually submits. These tests pin the page-level wiring (parent
// route → QuestionForm refs + advanceFromQuestion + initial focus).
describe('/clarify/$nodeRunId reviewer keyboard nav', () => {
  function twoQuestionSession(): ClarifyRound {
    return mkSession({
      questions: [
        {
          id: 'q1',
          title: 'Pick DB',
          kind: 'single',
          recommended: false,
          options: [
            { label: 'Postgres', description: '', recommended: false, recommendationReason: '' },
            { label: 'MySQL', description: '', recommended: false, recommendationReason: '' },
          ],
        },
        {
          id: 'q2',
          title: 'Pick lang',
          kind: 'single',
          recommended: false,
          options: [
            { label: 'TS', description: '', recommended: false, recommendationReason: '' },
            { label: 'Go', description: '', recommended: false, recommendationReason: '' },
          ],
        },
      ],
    })
  }

  test('initial focus lands on the first question once the draft loads', async () => {
    mockApi(twoQuestionSession())
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-question-q1'))
    // Initial focus is scheduled via rAF after draft load.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    )
    expect(document.activeElement).toBe(screen.getByTestId('clarify-question-q1'))
  })

  test('Enter on the first question moves focus to the second', async () => {
    mockApi(twoQuestionSession())
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-question-q1'))
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    )
    const q1 = screen.getByTestId('clarify-question-q1')
    fireEvent.keyDown(q1, { key: 'Enter' })
    expect(document.activeElement).toBe(screen.getByTestId('clarify-question-q2'))
  })

  test('Enter on the last question moves focus to the submit button', async () => {
    mockApi(twoQuestionSession())
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-question-q2'))
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    )
    const q2 = screen.getByTestId('clarify-question-q2')
    q2.focus()
    fireEvent.keyDown(q2, { key: 'Enter' })
    // RFC-023 directive iteration: the primary "submit & keep clarifying"
    // button absorbs Enter from the last question (continue is the default).
    expect(document.activeElement).toBe(screen.getByTestId('clarify-submit-continue'))
  })

  test('keyboard hint is rendered for awaiting_human sessions', async () => {
    mockApi(twoQuestionSession())
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-keyboard-hint'))
  })
})

// RFC-023 directive iteration: the footer renders TWO buttons. Each one POSTs
// /answers with the matching directive so the runtime can either keep the
// clarify channel open ('continue') or suppress the <workflow-clarify>
// protocol block for the source agent's next rerun ('stop'). Locks the
// wire format the backend now consumes — renaming the POST field would be a
// silent contract break with deployed clients.
describe('/clarify/$nodeRunId directive submit buttons (RFC-023 iter)', () => {
  test('continue button POSTs directive="continue"; stop button POSTs directive="stop"', async () => {
    const session = mkSession()
    let capturedPosts: Array<Record<string, unknown>> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const s = typeof url === 'string' ? url : url.toString()
        if (s.includes(`/api/clarify/${session.intermediaryNodeRunId}`) && s.endsWith('/answers')) {
          const body =
            typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
          capturedPosts.push(body)
          return new Response(
            JSON.stringify({
              ok: true,
              session: { ...session, status: 'answered' },
              rerunNodeRunId: 'nr_rerun',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (s.includes(`/api/clarify/${session.intermediaryNodeRunId}`)) {
          return new Response(JSON.stringify(session), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    )
    // First render: click continue.
    const { unmount } = renderRoute()
    fireEvent.click(await enabledButton('clarify-submit-continue'))
    await waitFor(() => expect(capturedPosts.length).toBe(1))
    expect(capturedPosts[0]?.directive).toBe('continue')
    unmount()

    // Second render: click stop → confirm in the unified stop modal.
    // 2026-05-26: self- and cross-clarify share one confirm-modal flow now
    // (testid `clarify-stop-modal`); a bare stop click only opens the
    // modal, the directive does not fire until Confirm.
    capturedPosts = []
    renderRoute()
    fireEvent.click(await enabledButton('clarify-submit-stop'))
    await waitFor(() => screen.getByTestId('clarify-stop-modal'))
    expect(capturedPosts.length).toBe(0)
    fireEvent.click(screen.getByTestId('clarify-stop-confirm'))
    await waitFor(() => expect(capturedPosts.length).toBe(1))
    expect(capturedPosts[0]?.directive).toBe('stop')
  })

  test('both buttons render with the i18n-keyed labels and continue is the primary action', async () => {
    mockApi(mkSession())
    renderRoute()
    await waitFor(() => screen.getByTestId('clarify-submit-continue'))
    const cont = screen.getByTestId('clarify-submit-continue')
    const stop = screen.getByTestId('clarify-submit-stop')
    // Primary vs ghost — visual ranking encodes "continue is default".
    expect(cont.className).toContain('btn--primary')
    expect(stop.className).toContain('btn--ghost')
    // Both carry their directive in a data-attribute the e2e layer can grep.
    expect(cont.getAttribute('data-directive')).toBe('continue')
    expect(stop.getAttribute('data-directive')).toBe('stop')
  })
})

describe('RFC-378 mindmap decision review uses the original submission', () => {
  for (const kind of ['self', 'cross'] as const)
    for (const directive of ['stop', 'continue'] as const)
      test(`${kind} ${directive}: locate, edit, save, reconfirm and submit the latest decision once`, async () => {
        const session = mkSession({ kind })
        const question = { ...session.questions[0]!, mindmap: { categoryPath: ['Scope'] } }
        session.questions = [question]
        const value: ClarifyAnswer = {
          questionId: question.id,
          selectedOptionIndices: [0],
          selectedOptionLabels: [],
          customText: '',
          decision: {
            status: 'provisional',
            uncertainty: 'No baseline',
            tradeoff: 'Accept an observation period',
          },
        }
        session.draftAnswers = {
          q1: { ...value, confirmedBasis: clarifyAnswerBasis(question, value) },
        }
        stubRows()
        const writes: unknown[] = []
        vi.spyOn(api, 'put').mockImplementation(async (_path, body) => {
          writes.push(body)
          return {} as never
        })
        const post = vi.spyOn(api, 'post').mockResolvedValue({
          ok: true,
          kind,
          outcome: { kind: 'designer-waiting', pendingCrossClarifyNodeIds: [] },
        } as never)
        mockApi(session, [], { nodes: [] })
        renderRoute()
        fireEvent.click(await enabledButton('mindmap-review-open'))
        expect(screen.getByTestId('mindmap-review').textContent).toContain('No baseline')
        expect(post).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: 'Locate / edit' }))
        expect(screen.queryByTestId('mindmap-review')).toBeNull()
        // RFC-490 (C13): the "Decision context" fold that had to be opened first is
        // gone from the mindmap. The rationale and the maturity sit under the answer,
        // and because this decision is provisional its remaining notes are already
        // unfolded, so the located question is edited in place.
        expect(screen.queryByText(/Decision context/)).toBeNull()
        expect(screen.getByLabelText('My rationale (optional)')).toBeTruthy()
        expect(
          document.querySelector<HTMLDetailsElement>('details.mindmap-decision__more')?.open,
        ).toBe(true)
        fireEvent.change(screen.getByLabelText('Accepted tradeoff'), {
          target: { value: 'My revised cost' },
        })
        fireEvent.click(screen.getByTestId('mindmap-review-open'))
        expect(screen.getByTestId('mindmap-review').textContent).toContain('My revised cost')
        expect(screen.getByTestId('mindmap-review-submit').hasAttribute('disabled')).toBe(true)
        fireEvent.click(screen.getByRole('button', { name: 'Back to answers' }))
        fireEvent.click(screen.getByRole('button', { name: 'Confirm this answer' }))
        await waitFor(
          () =>
            expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
          { timeout: 3000 },
        )
        expect(writes).toContainEqual(
          expect.objectContaining({
            decision: expect.objectContaining({ tradeoff: 'My revised cost' }),
            confirmedBasis: expect.stringMatching(/^v2:/),
          }),
        )
        fireEvent.click(screen.getByTestId('mindmap-review-open'))
        if (directive === 'continue')
          fireEvent.click(screen.getByRole('radio', { name: 'Keep clarifying' }))
        const submit = screen.getByTestId('mindmap-review-submit')
        expect(submit.hasAttribute('disabled')).toBe(false)
        fireEvent.click(submit)
        fireEvent.click(submit)
        await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
        expect(post).toHaveBeenCalledWith(
          '/api/clarify/nr_clarify/answers',
          expect.objectContaining({
            directive,
            questionSetKey: expect.stringMatching(/^v2:/),
            answers: [
              expect.objectContaining({
                decision: {
                  status: 'provisional',
                  uncertainty: 'No baseline',
                  tradeoff: 'My revised cost',
                },
              }),
            ],
          }),
        )
      })

  test('a saving failure blocks review submission without discarding the decision', async () => {
    const session = mkSession()
    session.questions[0] = { ...session.questions[0]!, mindmap: { categoryPath: ['Scope'] } }
    const question = session.questions[0]!
    const value: ClarifyAnswer = {
      questionId: 'q1',
      selectedOptionIndices: [0],
      selectedOptionLabels: [],
      customText: '',
      decision: { uncertainty: 'Retain this unknown' },
    }
    session.draftAnswers = { q1: { ...value, confirmedBasis: clarifyAnswerBasis(question, value) } }
    stubRows(() => Promise.reject(new Error('IDB unavailable')))
    // Nor does the server get to have it, which would do as well.
    vi.spyOn(api, 'put').mockImplementation(() => new Promise(() => undefined))
    const post = vi.spyOn(api, 'post').mockResolvedValue({} as never)
    mockApi(session)
    renderRoute()
    // Opening the page writes nothing, so there has to be an edit; the answer stays confirmed.
    fireEvent.click(await enabledButton('mindmap-review-open'))
    fireEvent.click(screen.getByRole('button', { name: 'Locate / edit' }))
    fireEvent.change(await screen.findByLabelText('My rationale (optional)'), {
      target: { value: 'Retain this reason' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm this answer' }))
    await waitFor(() =>
      expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('error'),
    )
    fireEvent.click(screen.getByTestId('mindmap-review-open'))
    const review = screen.getByTestId('mindmap-review')
    expect(review.textContent).toContain('Retain this unknown')
    expect(review.textContent).toContain('Retain this reason')
    expect(review.textContent).toContain('The latest draft was not saved. Retry before leaving.')
    expect(screen.getByTestId('mindmap-review-submit').hasAttribute('disabled')).toBe(true)
    expect(post).not.toHaveBeenCalled()
  })
})

test('RFC-378 review reads sealed decisions and submits only the remaining questions', async () => {
  const session = mkSession()
  const first = { ...session.questions[0]!, mindmap: { categoryPath: ['Scope'] } }
  const second = { ...first, id: 'q2', title: 'Second decision' }
  session.questions = [first, second]
  const sealed: ClarifyAnswer = {
    questionId: first.id,
    selectedOptionIndices: [],
    selectedOptionLabels: [],
    customText: 'Original sealed choice',
    decision: { status: 'decided', uncertainty: 'Still unknown after sealing' },
  }
  const pending: ClarifyAnswer = {
    questionId: second.id,
    selectedOptionIndices: [0],
    selectedOptionLabels: [],
    customText: '',
  }
  session.answers = [sealed]
  session.draftAnswers = { q2: { ...pending, confirmedBasis: clarifyAnswerBasis(second, pending) } }
  stubRows()
  const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true } as never)
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const path = String(url)
    const body = path.endsWith('/api/tasks/task_a/questions')
      ? [{ originNodeRunId: 'nr_clarify', questionId: 'q1', sealed: true, phase: 'done' }]
      : path.includes('/api/clarify/nr_clarify')
        ? session
        : path.includes('/api/clarify?')
          ? []
          : {}
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  })
  renderRoute()
  await waitFor(() =>
    expect(screen.getByTestId('clarify-draft-indicator').dataset.draftStatus).toBe('saved'),
  )
  fireEvent.click(await enabledButton('mindmap-review-open'))
  expect(screen.getByTestId('mindmap-review').textContent).toContain('Original sealed choice')
  expect(screen.getByTestId('mindmap-review').textContent).toContain('Still unknown after sealing')
  await waitFor(() =>
    expect(screen.getByTestId('mindmap-review-submit').hasAttribute('disabled')).toBe(false),
  )
  fireEvent.click(screen.getByTestId('mindmap-review-submit'))
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
  expect(post).toHaveBeenCalledWith(
    '/api/clarify/nr_clarify/answers',
    expect.objectContaining({ answers: [expect.objectContaining({ questionId: 'q2' })] }),
  )
})

// 2026-11-12 hands-on review: a sealed mindmap round kept the primary "Review
// decisions and submit" button although nothing could be submitted any more.
describe('mindmap round footer says what the review dialog will do', () => {
  function mindmapSession(overrides: Partial<ClarifyRound> = {}): ClarifyRound {
    const session = mkSession(overrides)
    session.questions = [{ ...session.questions[0]!, mindmap: { categoryPath: ['Scope'] } }]
    return session
  }

  test('an open round offers review and submission as the primary action', async () => {
    mockApi(mindmapSession())
    renderRoute()
    const open = await screen.findByTestId('mindmap-review-open')
    expect(open.textContent).toBe('Review decisions and submit')
    expect(open.className).toContain('btn--primary')
  })

  test('a sealed round offers its decision summary and no submission', async () => {
    mockApi(
      mindmapSession({
        status: 'answered',
        answeredAt: 1_700_000_100_000,
        answers: [
          {
            questionId: 'q1',
            selectedOptionIndices: [0],
            selectedOptionLabels: ['Postgres'],
            customText: '',
            decision: { status: 'decided', rationale: 'Already operated by the team' },
          },
        ],
      }),
    )
    renderRoute()
    const open = await screen.findByTestId('mindmap-review-open')
    await waitFor(() => expect(open.hasAttribute('disabled')).toBe(false))
    expect(open.textContent).toBe('View decision summary')
    expect(open.className).not.toContain('btn--primary')
    fireEvent.click(open)
    expect(screen.getByRole('dialog', { name: 'Decision summary for this round' })).toBeTruthy()
    const summary = screen.getByTestId('mindmap-review')
    expect(summary.textContent).toContain('Postgres')
    expect(summary.textContent).toContain('Already operated by the team')
    expect(screen.queryByTestId('mindmap-review-submit')).toBeNull()
    expect(within(summary).queryByRole('radio', { name: 'Keep clarifying' })).toBeNull()
  })
})
