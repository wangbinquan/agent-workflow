// RFC-750 — what the page cases of the clarify answers stand on (design §8.1, §8.4): a browser that keeps its drafts, a
// server that checks versions, and requests the case can hold back, lose or refuse.
//
//   let pages: ClarifyPages
//   beforeEach(() => { pages = startClarifyPages() })
//   afterEach(stopClarifyPages)
//
// The cases also have to load on the code before the RFC, where they show what was wrong. So nothing is imported
// here that came with it, and the keys of what the browser holds are spelled out.
import { PERMISSIONS } from '@agent-workflow/shared'
import type {
  ClarifyAnswer,
  ClarifyDraftSaveBody,
  ClarifyDraftValue,
  ClarifyRound,
  ClarifyRoundSummary,
  SubmitClarifyAnswers,
} from '@agent-workflow/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, render, type RenderResult } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { vi } from 'vitest'
import { UserMenu } from '@/components/UserMenu'
import { CentralizedAnswerDialog } from '@/components/clarify/CentralizedAnswerDialog'
import type { TaskQuestionEntry } from '@/components/tasks/TaskQuestionList'
import { resetDraftDbForTest } from '@/lib/draftDb'
import { ClarifyDetailPage } from '@/routes/clarify.detail'
import { setBaseUrl, setToken } from '@/stores/auth'
import { accountWith } from './accountAnswer'
import { stopClarifyDraftSaves, trackClarifyDraftSaves } from './clarifyDraftSaves'
import {
  ClarifyRequest,
  createClarifyDraftServer,
  type ClarifyDraftServer,
  type ServerReply,
} from './clarifyDraftServer'
import { installMemoryIndexedDb, type MemoryIndexedDb } from './memoryIndexedDb'
import {
  installMockWebSocket,
  TestMockWebSocket,
  type InstalledMockWebSocket,
} from './mockWebSocket'

/** Who works in this browser, unless the case says otherwise. */
export const ME = 'me'
/** Another member of the task, on another machine. */
export const COLLEAGUE = 'colleague'
/** Another member who signs in on this browser. */
export const SOMEBODY_ELSE = 'somebody-else'

const ACCOUNTS = {
  [ME]: { role: 'owner', displayName: 'Me' },
  [COLLEAGUE]: { role: 'user', displayName: 'A colleague' },
  [SOMEBODY_ELSE]: { role: 'user', displayName: 'Somebody else' },
} as const
type AccountName = keyof typeof ACCOUNTS

const BASE_URL = 'http://daemon.test'

export type PageRequestKind =
  /** GET /api/auth/me */
  | 'me'
  /** GET /api/clarify/:nodeRunId */
  | 'round'
  /** GET /api/clarify, the open rounds of the task */
  | 'rounds'
  /** GET /api/tasks/:id/questions */
  | 'questions'
  /** PUT /api/clarify/:nodeRunId/draft */
  | 'save'
  /** POST /api/clarify/:nodeRunId/answers */
  | 'submit'
  /** POST /api/clarify/:nodeRunId/followup. It is accepted, and no new question comes of it. */
  | 'followup'

/** How a request fails: with this status, with a status and a code, or without any answer. */
export type PageFailure = number | { status: number; code: string } | 'lost'

/** What identifies a round in the browser's keys; a `ClarifyRound` will do. */
export type RoundRef = Pick<ClarifyRound, 'id' | 'taskId' | 'intermediaryNodeRunId'>

/** One edit the server has not confirmed, as the browser keeps it (design §3.1). */
export interface PageRow {
  id: string
  questionId: string
  answer: ClarifyAnswer
  base: number | null
  sent: ClarifyAnswer[]
  userId: string | null
  editedAt: number
  refused: boolean
}

export interface OpenedPage extends RenderResult {
  readonly client: QueryClient
  /** Go to another page in the same tab: `/`, `/clarify/<node run>`, `/tasks/<id>`. */
  navigate(path: string): Promise<void>
  /** Where the tab is. */
  path(): string
  /** The page that shows the answer dialog closes or opens it by itself. */
  setDialogOpen(open: boolean): void
}

export interface ClarifyPages {
  readonly db: MemoryIndexedDb
  readonly server: ClarifyDraftServer
  /** No socket opens by itself: opening one makes the page fetch the round again. */
  readonly sockets: InstalledMockWebSocket

  // ---- pages ----
  /** The query cache of the tab in front. A reload and another tab start with an empty one. */
  readonly client: QueryClient
  /**
   * Open the detail page. `cached`: this is what the tab still has of the round, possibly outdated. `withMenu`: the
   * user menu stands next to the page, as in the app. Signing out there leads to `/auth`; `signIn` signs in again.
   */
  openDetail(nodeRunId: string, options?: { cached?: ClarifyRound; withMenu?: boolean }): OpenedPage
  /** Open the answer dialog of the task. Its links lead to the real detail page. */
  openDialog(options?: {
    taskId?: string
    cached?: readonly ClarifyRound[]
    onClose?: () => void
  }): OpenedPage
  /**
   * The whole page is loaded again: once this browser has written what it was writing, the page and everything in its
   * memory are gone, and what the browser and the server hold stays. Nothing is open afterwards.
   */
  reloadPage(): Promise<void>
  /** Pages opened from now on are in another tab of the same browser; those already open go on. */
  startAnotherTab(): void
  /** Another account in this browser. Nothing is cleared, unlike signing out in the menu. */
  signIn(account: AccountName): void

  // ---- requests ----
  /** Every request of one of the kinds above, in order; also those that are over. */
  readonly requests: readonly ClarifyRequest[]
  saves(): ClarifyDraftSaveBody[]
  /** Only those sent after the last `reloadPage()`. */
  savesSinceReload(): ClarifyDraftSaveBody[]
  submissions(): SubmitClarifyAnswers[]
  /** Those a page still waits for, the oldest first. */
  waiting(kind: PageRequestKind): ClarifyRequest[]
  /** Requests of this kind wait for the case. The returned function answers them and ends the holding. */
  hold(kind: PageRequestKind): () => void
  /** Requests of this kind fail before they reach the server, until the returned function is called. */
  fail(kind: PageRequestKind, how: PageFailure): () => void
  /** The next request of this kind fails like that. */
  failNext(kind: PageRequestKind, how: PageFailure): void
  /** The task's question list, in place of the one that follows from what was submitted. */
  listQuestions(entries: readonly TaskQuestionEntry[] | null): void
  /** One line of that list, differently: a question already dispatched, or moved back. */
  listQuestion(nodeRunId: string, questionId: string, over: Partial<TaskQuestionEntry>): void
  /** The live channel tells the open pages which drafts were changed, and which rounds answered, since the last time. */
  tellPages(): void

  // ---- what this browser holds ----
  rowKey(round: RoundRef, rowId: string): string
  /** The rows of the round, in the order of their keys. */
  rows(round: RoundRef): PageRow[]
  /** Leave a row there, as an earlier visit would have; returns its id. */
  addRow(
    round: RoundRef,
    questionId: string,
    value: Partial<ClarifyDraftValue>,
    over: Partial<PageRow> & Pick<PageRow, 'base'>,
  ): string
  draftArrayKey(round: RoundRef): string
  /** What the version before the RFC kept: one array for the whole round. */
  draftArray(round: RoundRef): ClarifyAnswer[] | null
  setDraftArray(round: RoundRef, values: Readonly<Record<string, Partial<ClarifyDraftValue>>>): void
}

/** An answer as the page keeps it. */
export function pageAnswer(questionId: string, value: Partial<ClarifyDraftValue>): ClarifyAnswer {
  return {
    questionId,
    selectedOptionIndices: [],
    selectedOptionLabels: [],
    customText: '',
    ...value,
  }
}

function runModuleResets(): void {
  const resets = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for('agent-workflow.vitest.moduleResets')
  ] as Set<() => void>
  for (const reset of resets) reset()
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

function json(reply: ServerReply): Response {
  return new Response(JSON.stringify(reply.body), {
    status: reply.status,
    headers: { 'content-type': 'application/json' },
  })
}

/** The page may stop waiting before the request is over, as when it is closed while a round is being fetched. */
function unlessAborted<T>(outcome: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return outcome
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason as Error)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    outcome.then(resolve, reject)
  })
}

/** The dialog as its host shows it: closing it takes it away. */
function DialogHost({
  taskId,
  onClose,
  host,
}: {
  taskId: string
  onClose: () => void
  host: Pick<OpenedPage, 'setDialogOpen'>
}) {
  const [open, setOpen] = useState(true)
  host.setDialogOpen = setOpen
  return (
    <CentralizedAnswerDialog
      taskId={taskId}
      open={open}
      onClose={() => {
        setOpen(false)
        onClose()
      }}
    />
  )
}

function summaryOf(round: ClarifyRound): ClarifyRoundSummary {
  return {
    id: round.id,
    taskId: round.taskId,
    taskName: 'A task',
    kind: round.kind,
    askingNodeId: round.askingNodeId,
    askingShardKey: round.askingShardKey,
    intermediaryNodeId: round.intermediaryNodeId,
    intermediaryNodeRunId: round.intermediaryNodeRunId,
    targetConsumerNodeId: round.targetConsumerNodeId,
    loopIter: round.loopIter,
    iteration: round.iteration,
    questionCount: round.questions.length,
    status: round.status,
    terminatedAs: round.terminatedAs,
    directive: round.directive,
    createdAt: round.createdAt,
    answeredAt: round.answeredAt,
  }
}

/** Call it in `beforeEach`; `server.addRound(...)` is what a case begins with. */
const FOCUSABLE = '[tabindex], a[href], button, input, select, textarea'

/** The DOM of the tests gives the focus to anything. A browser ignores the call where nothing can have it. */
function focusAsInABrowser(): void {
  const { focus } = HTMLElement.prototype
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, how) {
    if (this.matches(FOCUSABLE) && !this.matches(':disabled')) focus.call(this, how)
  })
}

export function startClarifyPages(): ClarifyPages {
  focusAsInABrowser()
  const db = installMemoryIndexedDb()
  const sockets = installMockWebSocket()
  trackClarifyDraftSaves()
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})

  // Every reading is a second later, so no two versions are equal by accident.
  let time = 1_700_000_000_000
  const server = createClarifyDraftServer({
    now: () => (time += 1000),
    accounts: ACCOUNTS,
  })

  let client = newClient()
  const requests: ClarifyRequest[] = []
  let sentBeforeReload = 0
  const holds = new Set<{ kind: PageRequestKind }>()
  const failing = new Set<{ kind: PageRequestKind; how: PageFailure }>()
  const failingOnce: { kind: PageRequestKind; how: PageFailure }[] = []

  const signIn = (account: AccountName): void => {
    setBaseUrl(BASE_URL)
    setToken(`token-of-${account}`)
  }
  signIn(ME)

  // ---- the question list ----

  let listed: readonly TaskQuestionEntry[] | null = null
  const lines = new Map<string, Partial<TaskQuestionEntry>>()
  const questionList = (taskId: string): readonly TaskQuestionEntry[] =>
    listed ??
    server
      .rounds()
      .filter((round) => round.taskId === taskId)
      .flatMap((round) => {
        const { intermediaryNodeRunId: nodeRunId, askingNodeId, kind } = round
        const submitted = server.listed(nodeRunId)
        return round.questions.map((question): TaskQuestionEntry => {
          const line = `${nodeRunId}:${question.id}`
          return {
            id: line,
            questionId: question.id,
            questionTitle: question.title,
            originNodeRunId: nodeRunId,
            sourceKind: kind,
            roleKind: kind === 'cross' ? 'questioner' : 'self',
            sourceNodeId: askingNodeId,
            defaultTargetNodeId: askingNodeId,
            overrideTargetNodeId: null,
            effectiveTargetNodeId: askingNodeId,
            phase: submitted[question.id] ?? 'pending',
            confirmation: 'open',
            staged: submitted[question.id] === 'staged',
            autoDispatchDeferred: false,
            goesOn: null,
            stepsAside: [],
            sealed: submitted[question.id] !== undefined,
            answerSummary: null,
            ...lines.get(line),
          }
        })
      })

  // ---- the requests ----

  const route = (
    method: string,
    url: URL,
    by: string | null,
    body: unknown,
  ): [kind: PageRequestKind, nodeRunId: string, handle: () => ServerReply] | null => {
    const signedIn = (answer: (account: string) => unknown) => (): ServerReply =>
      by === null
        ? { status: 401, body: { ok: false, code: 'unauthorized', message: 'not signed in' } }
        : { status: 200, body: answer(by) }
    const asked = `${method} ${url.pathname}`
    if (asked === 'GET /api/auth/me') {
      const answer = signedIn((id) => {
        const account = accountWith(PERMISSIONS)
        const { displayName } = ACCOUNTS[id as AccountName]
        return { ...account, user: { ...account.user, id, username: id, displayName } }
      })
      return ['me', '', answer]
    }
    const questions = /^GET \/api\/tasks\/([^/]+)\/questions$/.exec(asked)
    if (questions !== null) {
      return ['questions', '', signedIn(() => questionList(decodeURIComponent(questions[1]!)))]
    }
    if (asked === 'GET /api/clarify') {
      const taskId = url.searchParams.get('taskId')
      const open = () =>
        server
          .rounds()
          .filter((round) => round.taskId === taskId && round.status === 'awaiting_human')
          .map(summaryOf)
      return ['rounds', '', signedIn(open)]
    }
    const clarify = /^(GET|PUT|POST) \/api\/clarify\/([^/]+)(\/draft|\/answers|\/followup)?$/.exec(
      asked,
    )
    if (clarify === null) return null
    const nodeRunId = decodeURIComponent(clarify[2]!)
    const refused = signedIn(() => null)
    const answered = (answer: (account: string) => ServerReply) => (): ServerReply =>
      by === null ? refused() : answer(by)
    switch (`${clarify[1]} ${clarify[3] ?? ''}`) {
      case 'GET ':
        return ['round', nodeRunId, answered(() => server.get(nodeRunId))]
      case 'PUT /draft':
        return ['save', nodeRunId, answered((account) => server.save(account, nodeRunId, body))]
      case 'POST /answers':
        return ['submit', nodeRunId, answered((account) => server.submit(account, nodeRunId, body))]
      case 'POST /followup':
        return ['followup', nodeRunId, signedIn(() => ({ state: 'running' }))]
      default:
        return null
    }
  }

  const failWith = (request: ClarifyRequest, how: PageFailure): void => {
    if (how === 'lost') request.lose()
    else if (typeof how === 'number') request.refuse(how)
    else request.refuse(how.status, how.code)
  }

  const isHeld = (kind: PageRequestKind): boolean => [...holds].some((hold) => hold.kind === kind)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), BASE_URL)
    const token = new Headers(init?.headers).get('Authorization')
    const by = token?.replace(/^Bearer token-of-/, '') ?? null
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    const known = route(method, url, by, body)
    if (known === null) {
      if (url.pathname === '/api/users/lookup') {
        const accounts = Object.entries(ACCOUNTS).map(([id, { displayName }]) => ({
          id,
          username: id,
          displayName,
          role: 'user',
          status: 'active',
        }))
        return json({ status: 200, body: accounts })
      }
      if (/^\/api\/tasks\/[^/]+$/.test(url.pathname)) {
        const task = { name: 'A task', status: 'awaiting_human', workflowSnapshot: { nodes: [] } }
        return json({ status: 200, body: task })
      }
      return json({ status: 200, body: {} })
    }
    const [kind, nodeRunId, handle] = known
    const request = new ClarifyRequest(kind, by, nodeRunId, body, handle)
    requests.push(request)
    const once = failingOnce.findIndex((entry) => entry.kind === kind)
    const failure =
      once === -1
        ? [...failing].find((entry) => entry.kind === kind)
        : failingOnce.splice(once, 1)[0]
    if (once === -1 && isHeld(kind)) {
      // The case decides when it arrives, and how it ends.
    } else if (failure === undefined) request.answer()
    else failWith(request, failure.how)
    return json(await unlessAborted(request.outcome, init?.signal))
  })

  const sent = (kind: PageRequestKind, from = 0): unknown[] =>
    requests
      .slice(from)
      .filter((request) => request.kind === kind)
      .map((request) => request.body)
  const waiting = (kind: PageRequestKind): ClarifyRequest[] =>
    requests.filter((request) => request.kind === kind && !request.over)

  // ---- the pages ----

  const open = (
    path: string,
    taskId: string,
    onClose: () => void,
    menu: ReactNode = null,
  ): OpenedPage => {
    const root = createRootRoute({
      component: () => (
        <>
          {menu}
          <Outlet />
        </>
      ),
    })
    const page = (at: string, component: () => ReactNode) =>
      createRoute({ getParentRoute: () => root, path: at, component })
    const host: Pick<OpenedPage, 'setDialogOpen'> = { setDialogOpen: () => undefined }
    const router = createRouter({
      routeTree: root.addChildren([
        page('/', () => <DialogHost taskId={taskId} onClose={onClose} host={host} />),
        page('/clarify', () => null),
        page('/clarify/$nodeRunId', ClarifyDetailPage),
        page('/tasks/$id', () => null),
        page('/auth', () => null),
      ]),
      history: createMemoryHistory({ initialEntries: [path] }),
    })
    const view = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
    return {
      ...view,
      client,
      navigate: (to) => router.navigate({ to } as never) as Promise<void>,
      path: () => router.state.location.pathname,
      setDialogOpen: (isOpen) => act(() => host.setDialogOpen(isOpen)),
    }
  }
  const remember = (round: ClarifyRound): void => {
    client.setQueryData(['clarify', 'detail', round.intermediaryNodeRunId], round)
  }

  // ---- what this browser holds ----

  const inRound = ({ id, taskId, intermediaryNodeRunId }: RoundRef): string =>
    `${taskId}:${intermediaryNodeRunId}:${id}`
  const rowKey: ClarifyPages['rowKey'] = (round, rowId) =>
    `clarify-unconfirmed:${inRound(round)}:${rowId}`
  const draftArrayKey: ClarifyPages['draftArrayKey'] = (round) => `clarify-round:${inRound(round)}`
  let rowsAdded = 0

  // ---- the live channel ----

  let told = 0
  const answeredBefore = new Set<string>()

  return {
    db,
    server,
    sockets,
    requests,
    get client() {
      return client
    },

    openDetail(nodeRunId, { cached, withMenu = false } = {}) {
      if (cached !== undefined) remember(cached)
      return open(`/clarify/${nodeRunId}`, 'task-1', () => {}, withMenu && <UserMenu />)
    },
    openDialog({ taskId = 'task-1', cached = [], onClose = () => {} } = {}) {
      cached.forEach(remember)
      return open('/', taskId, onClose)
    },
    async reloadPage() {
      cleanup()
      await db.settled()
      stopClarifyDraftSaves()
      runModuleResets()
      resetDraftDbForTest()
      client = newClient()
      sentBeforeReload = requests.length
    },
    startAnotherTab() {
      runModuleResets()
      client = newClient()
    },
    signIn,

    saves: () => sent('save') as ClarifyDraftSaveBody[],
    savesSinceReload: () => sent('save', sentBeforeReload) as ClarifyDraftSaveBody[],
    submissions: () => sent('submit') as SubmitClarifyAnswers[],
    waiting,
    hold(kind) {
      const hold = { kind }
      holds.add(hold)
      return () => {
        holds.delete(hold)
        if (!isHeld(kind)) for (const request of waiting(kind)) request.answer()
      }
    },
    fail(kind, how) {
      const failure = { kind, how }
      failing.add(failure)
      return () => void failing.delete(failure)
    },
    failNext(kind, how) {
      failingOnce.push({ kind, how })
    },
    listQuestions(entries) {
      listed = entries
    },
    listQuestion(nodeRunId, questionId, over) {
      const line = `${nodeRunId}:${questionId}`
      lines.set(line, { ...lines.get(line), ...over })
    },
    tellPages() {
      const frames: object[] = server.announced.slice(told).map((frame) => ({ id: -1, ...frame }))
      told = server.announced.length
      for (const round of server.rounds()) {
        const nodeRunId = round.intermediaryNodeRunId
        if (round.status !== 'answered') answeredBefore.delete(nodeRunId)
        else if (!answeredBefore.has(nodeRunId)) {
          answeredBefore.add(nodeRunId)
          const type = round.kind === 'cross' ? 'cross-clarify.answered' : 'clarify.answered'
          frames.push({ id: -1, type, nodeRunId })
        }
      }
      for (const socket of sockets.instances) {
        const listens =
          socket.url.includes('/ws/tasks/') && socket.readyState !== TestMockWebSocket.CLOSED
        if (listens) for (const frame of frames) socket.emitMessage(frame)
      }
    },

    rowKey,
    rows: (round) =>
      db
        .entries()
        .filter(([key]) => key.startsWith(rowKey(round, '')))
        .map(([, stored]) => JSON.parse(stored as string) as PageRow),
    addRow(round, questionId, value, over) {
      const row: PageRow = {
        id: `row-${(rowsAdded += 1)}`,
        questionId,
        answer: pageAnswer(questionId, value),
        sent: [],
        userId: ME,
        editedAt: rowsAdded,
        refused: false,
        ...over,
      }
      db.put(rowKey(round, row.id), JSON.stringify(row))
      return row.id
    },
    draftArrayKey,
    draftArray(round) {
      const stored = db.get(draftArrayKey(round))
      return stored === undefined ? null : (JSON.parse(stored as string) as ClarifyAnswer[])
    },
    setDraftArray(round, values) {
      const answers = Object.entries(values).map(([id, value]) => pageAnswer(id, value))
      db.put(draftArrayKey(round), JSON.stringify(answers))
    },
  }
}

/** Call it in `afterEach`: the pages are closed, and saves still waiting for their delay are dropped. */
export function stopClarifyPages(): void {
  cleanup()
  stopClarifyDraftSaves()
}
