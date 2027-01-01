// RFC-750 — the world that the random walk over the clarify answers goes through (design §8.6).
//
// Two tabs of one browser, a network in which requests come late or get lost, the server, and a colleague. The save
// queues of the tabs are the real ones; the clock, the network and this browser reach them through the parameters they
// have for that. Whatever a page adds to its queue (who gets the keys, what is submitted, when it may be left) is
// written down here again, as `clarify.detail.tsx` and `CentralizedAnswerDialog.tsx` do it.
//
// An event is plain data and does nothing where it does not apply. So a part of a sequence is a sequence too, and one
// that fails can be shortened. A step ends when this browser has written and nothing goes on without the next event.
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { ClarifyAnswer, ClarifyDraftValue, ClarifyRound } from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import { isAnswerFilled } from '@/lib/clarify/answers'
import type {
  ClarifyDraftKey,
  ClarifyRowsChange,
  ClarifyRowsChanged,
  ClarifyRowsRead,
  UnconfirmedRow,
} from '@/lib/clarify/draftStore'
import {
  CLARIFY_WAIT_LIMIT_MS,
  type ClarifyDraftSave,
  type ClarifyQuestionDraft,
} from '@/lib/clarify/durability'
import {
  createClarifyRoundQueues,
  type ClarifyRoundQueues,
  type ClarifyRoundSession,
  type ClarifyRoundView,
} from '@/lib/clarify/roundQueue'
import {
  ClarifyRequest,
  clarifyRound,
  createClarifyDraftServer,
  type ClarifyDraftServer,
  type ServerReply,
} from './clarifyDraftServer'
import { clarifyAnswer, createMemoryRowStore } from './clarifyRowStore'
import {
  QueueNotes,
  ServerHistory,
  contentOf,
  valueOf,
  type Content,
  type Sender,
  type Shown,
} from './clarifyWalkModel'
import {
  ClarifyWalkWatcher,
  type Exemption,
  type OpenPage,
  type WalkBrowser,
  type WalkFailure,
} from './clarifyWalkWatcher'

// ---------------------------------------------------------------------------
// What can happen
// ---------------------------------------------------------------------------

export type TabId = 0 | 1
export type RoundId = 0 | 1
export type QuestionId = 0 | 1

/** What becomes of a request that is on its way, or of its answer. */
export type Fate =
  | 'arrives'
  /** The server has read which questions of the round have a draft, and not yet the times. */
  | 'is being read'
  | 'is answered'
  /** The server has handled it, and the page hears nothing of that. */
  | 'loses its answer'
  | 'is lost'
  /** The page gives up on it. It can still arrive. */
  | 'times out'
  /** Something before the server answers with `status`. */
  | 'fails'

export type WalkEvent =
  /**
   * `click`: into the question first. Otherwise the user goes on with the keyboard, wherever the cursor is. `late`: the
   * page has not drawn yet what the last step brought, and shows what it showed before that.
   */
  | {
      do: 'type'
      tab: TabId
      question: QuestionId
      click: boolean
      answer: Partial<ClarifyDraftValue>
      late?: boolean
    }
  /** Back to something that the form has shown before; a low `pick` means the server's answer. */
  | { do: 'type back'; tab: TabId; question: QuestionId; pick: number }
  /** 500 ms without a key: for all questions, or for the one that has waited longest. */
  | { do: 'pause'; tab: TabId; all: boolean }
  /** 5 s: a submission does not wait any longer. */
  | { do: 'wait'; tab: TabId }
  | { do: 'request'; what: Fate; pick: number; status?: number }
  | { do: 'open'; tab: TabId; round: RoundId; cache: 'new' | 'old' }
  | { do: 'leave'; tab: TabId }
  | { do: 'reload'; tab: TabId }
  /** The page gets the round again, as it is now or as it was a while ago. */
  | { do: 'refetch'; tab: TabId; pick: number }
  /** One of the buttons of a notice. `late`: as above; only "use this answer" depends on what the form shows. */
  | { do: 'press'; tab: TabId; use: boolean; pick: number; late?: boolean }
  | { do: 'retry'; tab: TabId; what: 'server' | 'browser' | 'read' }
  | { do: 'discard changes'; tab: TabId }
  /** `all`: the whole round, as the detail page does; otherwise what is filled in, as the dialog does. */
  | { do: 'submit'; tab: TabId; all: boolean; stay: boolean }
  /** "Some answers are not synced to the server yet". */
  | { do: 'answer the question'; tab: TabId; anyway: boolean }
  | {
      do: 'colleague'
      what: 'looks' | 'writes' | 'clears'
      round: RoundId
      question: QuestionId
      text: string
    }
  | { do: 'colleague submits'; round: RoundId; question: QuestionId | null; text: string }
  | { do: 'close the round'; round: RoundId }
  | { do: 'repair'; round: RoundId }
  | { do: 'browser fails'; at: 'read' | 'write' }
  /** In the second tab somebody else signs in, or the first user again. */
  | { do: 'other account'; round: RoundId; cache: 'new' | 'old' }
  | { do: 'sign out'; tab: TabId }
  | { do: 'server clock'; to: 'stand still' | 'run' | 'go back' }
  /** What a version before RFC-750 left in this browser. */
  | { do: 'old array'; round: RoundId; texts: readonly [string, string] }

type Of<Kind extends WalkEvent['do']> = Extract<WalkEvent, { do: Kind }>

export interface WalkOptions {
  /** Something the checks have to find. */
  fault?: 'saves without a condition' | 'browser that keeps nothing'
  /** Told around every look at what would be shown if the round was opened now. */
  onReopening?: (running: boolean) => void
}

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

const ME = 'me'
const SOMEBODY_ELSE = 'somebody-else'
const COLLEAGUE = 'colleague'

const QUESTIONS = ['q1', 'q2'] as const
const ROUNDS = [
  { id: 'round-1', nodeRunId: 'run-1' },
  { id: 'round-2', nodeRunId: 'run-2' },
] as const

const keyOf = (round: RoundId): ClarifyDraftKey => ({
  taskId: 'task-1',
  intermediaryNodeRunId: ROUNDS[round].nodeRunId,
  roundId: ROUNDS[round].id,
})
const roundOf = (roundId: string): RoundId => (roundId === ROUNDS[0].id ? 0 : 1)

/** How often the pages may still send after everybody has stopped. */
const LAST_TURNS = 30

const never = (): Promise<never> => new Promise(() => undefined)

/** Nothing here waits for a timer, so one turn of the event loop is enough for everything that follows from a step. */
const settle = (): Promise<void> => nextTurn()

function asError({ status, body }: ServerReply): ApiError {
  const { code, message, details } = body as { code: string; message: string; details?: unknown }
  return new ApiError(status, code, message, details)
}

function pickFrom<T>(all: readonly T[], pick: number): T | undefined {
  return all[Math.floor(pick * all.length)]
}

type RequestKind = 'save' | 'round' | 'submission'

class WalkRequest extends ClarifyRequest {
  /** It will not arrive any more. */
  gone = false
  /** The round when the server began to read it. */
  begun: Shown | null = null
  /** The round when the server had handled it. */
  shown: Shown | null = null

  constructor(
    kind: RequestKind,
    readonly round: RoundId,
    readonly sender: Sender,
    account: string,
    body: unknown,
    handle: (request: WalkRequest) => ServerReply,
  ) {
    super(kind, account, ROUNDS[round].nodeRunId, body, () => handle(this))
  }

  get canArrive(): boolean {
    return this.reply === null && !this.gone
  }

  get isOpen(): boolean {
    return !this.over || this.canArrive
  }
}

/** What the user does on the screen while the form shows another answer already does not count (design §12, item 57). */
function hasMadeWay(drawn: ClarifyQuestionDraft, now: ClarifyQuestionDraft): boolean {
  return drawn.formKey !== now.formKey || contentOf(drawn.answer) !== contentOf(now.answer)
}

interface Timer {
  readonly run: () => void
  readonly delayMs: number
}

interface Submission {
  readonly questionIds: readonly string[]
  /** What the user saw when pressing the button. */
  readonly clicked: ClarifyRoundView
  /** Typed just before, so nothing asked for storing them first (design §5.5 step 2). */
  readonly fresh: ReadonlySet<string>
  readonly stay: boolean
  /** Set while the page asks whether to submit what is not stored yet. */
  ask: ((anyway: boolean) => void) | null
  /** Its page was reloaded. */
  over: boolean
}

/** One visit to a round. */
class Page {
  /** Where the next key goes, unless that form has been replaced. */
  cursor: { questionId: string; formKey: string } | null = null
  submission: Submission | null = null
  last: ClarifyRoundView | null = null
  /** What is on the screen as long as the page has not drawn what the last step brought. */
  earlier: ClarifyRoundView | null = null
  /** Everything that the form of a question has shown, the latest last. */
  readonly forms = new Map<string, Map<Content, ClarifyAnswer>>()
  readonly notices = new Map<string, Set<Content>>()

  constructor(
    readonly round: RoundId,
    readonly session: ClarifyRoundSession,
    readonly queue: QueueNotes,
  ) {}

  remember(view: ClarifyRoundView, touched: string | null): void {
    // What the user has just typed is there at once.
    const own = touched === null ? {} : { [touched]: view.questions[touched]! }
    this.earlier = this.last && { ...this.last, questions: { ...this.last.questions, ...own } }
    this.last = view
    for (const [questionId, { answer, notices }] of Object.entries(view.questions)) {
      const forms = valueOf(this.forms, questionId, () => new Map<Content, ClarifyAnswer>())
      forms.delete(contentOf(answer))
      forms.set(contentOf(answer), answer)
      const shown = valueOf(this.notices, questionId, () => new Set<Content>())
      for (const notice of notices) shown.add(contentOf(notice.answer))
    }
  }
}

interface Tab {
  readonly id: TabId
  account: string
  /** Replaced when the tab is reloaded. */
  registry: ClarifyRoundQueues
  timers: Set<Timer>
  /** Its save queues by round. They outlive their pages. */
  readonly queues: Map<RoundId, QueueNotes>
  /** The rounds as this tab last got them. */
  readonly cache: Map<RoundId, Shown>
  /** The latest request of a queue for its round, and what the server had done by the time it was made. */
  readonly fetches: Map<RoundId, WalkRequest>
  readonly fetchedAt: Map<RoundId, number>
  readonly submissions: Set<Submission>
  page: Page | null
  /** This queue takes up what is read from this browser now. */
  reading: QueueNotes | null
}

export class ClarifyWalk implements WalkBrowser {
  private readonly history = new ServerHistory()
  private readonly watcher = new ClarifyWalkWatcher(this.history)
  private readonly server: ClarifyDraftServer
  private readonly browser = createMemoryRowStore()
  private readonly tabs: readonly [Tab, Tab]
  /** On their way, the oldest first. */
  private requests: WalkRequest[] = []
  private touched: { page: Page; questionId: string } | null = null
  /** The versions that the colleague saw the last time he looked. */
  private readonly looked = new Map<RoundId, Map<string, number>>()

  private serverTime = 1_000
  /** The server's clock is not set back behind a version that a repair may have left over (design §7). */
  private earliest = 0
  private clockRuns = true
  private browserTime = 0
  private rowCount = 0
  private reopened = new Map<string, { view: ClarifyRoundView; shown: Shown }>()

  constructor(private readonly options: WalkOptions = {}) {
    this.server = createClarifyDraftServer({
      now: () => {
        if (this.clockRuns) this.serverTime += 1
        return this.serverTime
      },
      accounts: {
        [ME]: { role: 'owner' },
        [SOMEBODY_ELSE]: { role: 'user' },
        [COLLEAGUE]: { role: 'user' },
      },
    })
    for (const { id, nodeRunId } of ROUNDS) {
      this.server.addRound(clarifyRound({ id, intermediaryNodeRunId: nodeRunId }))
      this.history.record(this.server.shown(nodeRunId), null)
    }
    this.tabs = [this.newTab(0), this.newTab(1)]
  }

  get failure(): WalkFailure | null {
    return this.watcher.failure
  }

  get passed(): Readonly<Record<Exemption, number>> {
    return this.watcher.passed
  }

  /** What the server and this browser hold, to compare two walks. */
  get stored(): unknown {
    return { rounds: this.server.rounds(), browser: [...this.browser.contents] }
  }

  /** One event, and everything that follows from it by itself. */
  async play(event: WalkEvent): Promise<void> {
    this.watcher.step += 1
    this.touched = null
    await this.perform(event)
    await settle()
    await this.check()
  }

  /** Nobody does anything any more, and every request gets its answer. */
  async finish(): Promise<void> {
    for (let turn = 0; turn < LAST_TURNS && this.failure === null; turn += 1) {
      await this.play({ do: 'pause', tab: 0, all: true })
      await this.play({ do: 'pause', tab: 1, all: true })
      const waiting = this.requests.length
      if (waiting === 0) return
      for (let index = 0; index < waiting && this.failure === null; index += 1) {
        await this.play({ do: 'request', what: 'is answered', pick: 0 })
      }
    }
    this.watcher.fail('endless', 'the pages go on sending although nobody does anything')
  }

  private perform(event: WalkEvent): void | Promise<unknown> {
    switch (event.do) {
      case 'type':
        return this.type(event)
      case 'type back':
        return this.typeBack(event)
      case 'pause':
        return this.pause(this.tabs[event.tab], event.all)
      case 'wait':
        return this.wait(this.tabs[event.tab])
      case 'request':
        return this.decideFate(event)
      case 'open':
        return this.open(this.tabs[event.tab], event.round, event.cache)
      case 'leave':
        return this.leave(this.tabs[event.tab])
      case 'reload':
        return this.reload(this.tabs[event.tab])
      case 'refetch':
        return this.refetch(this.tabs[event.tab], event.pick)
      case 'press':
        return this.press(event)
      case 'retry':
        return this.retry(event)
      case 'discard changes':
        return this.discardChanges(this.tabs[event.tab])
      case 'submit':
        return this.submit(event)
      case 'answer the question':
        return this.tabs[event.tab].page?.submission?.ask?.(event.anyway)
      case 'colleague':
        return this.colleague(event)
      case 'colleague submits':
        return this.colleagueSubmits(event)
      case 'close the round':
        return this.closeRound(event.round)
      case 'repair':
        return this.repair(event.round)
      case 'browser fails':
        return event.at === 'read' ? this.browser.failNextRead() : this.browser.failNextWrite()
      case 'other account':
        return this.switchAccount(event.round, event.cache)
      case 'sign out':
        return this.signOut(this.tabs[event.tab])
      case 'server clock':
        return this.setClock(event.to)
      case 'old array':
        return this.browser.setDraftArray(
          keyOf(event.round),
          event.texts.map((text, index) => clarifyAnswer(QUESTIONS[index as QuestionId], text)),
        )
    }
  }

  private async check(): Promise<void> {
    this.requests = this.requests.filter(({ isOpen }) => isOpen)
    const pages: OpenPage[] = []
    for (const { id } of ROUNDS) this.watcher.found(id, this.rows(id))
    for (const { page } of this.tabs) {
      if (page === null) continue
      const { queue, last: before } = page
      const view = page.session.getView()
      const touched = this.touched?.page === page ? this.touched.questionId : null
      const open: OpenPage = { visit: page, queue, view, before, touched }
      this.watcher.look(open, this.rows(queue.roundId))
      page.remember(view, touched)
      pages.push(open)
    }
    await this.watcher.checkAnswers(pages, this)
    if (this.requests.length === 0) this.watcher.checkDiscarded(this)
  }

  // --- this browser ---

  rows(roundId: string): UnconfirmedRow[] {
    return this.browser.rows(keyOf(roundOf(roundId)))
  }

  async reopen(
    account: string,
    roundId: string,
  ): Promise<{ view: ClarifyRoundView; shown: Shown }[]> {
    const round = roundOf(roundId)
    const cached = this.tabs.map(({ cache }) => cache.get(round))
    const rounds = new Set([this.history.latest(roundId), ...cached])
    const stored = JSON.stringify([...this.browser.contents])
    const visits: { view: ClarifyRoundView; shown: Shown }[] = []
    for (const shown of rounds) {
      if (shown === undefined) continue
      // Many steps change neither of the two.
      const key = `${account} ${roundId} ${shown.serial} ${stored}`
      let visit = this.reopened.get(key)
      if (visit === undefined) {
        visit = { view: await this.visit(account, shown), shown }
        if (this.reopened.size > 50) this.reopened.clear()
        this.reopened.set(key, visit)
      }
      visits.push(visit)
    }
    return visits
  }

  /** Opens the round with copies of everything, in a tab that nobody has. */
  private async visit(userId: string, { round }: Shown): Promise<ClarifyRoundView> {
    let ids = 0
    const registry = createClarifyRoundQueues({
      now: () => this.browserTime,
      newId: () => `visit-${(ids += 1)}`,
      schedule: () => () => undefined,
      send: never,
      store: this.browser.clone(),
    })
    this.options.onReopening?.(true)
    const session = registry.open({
      round: structuredClone(round),
      userId,
      fetchRound: never,
    })
    await settle()
    this.options.onReopening?.(false)
    const view = session.getView()
    session.close()
    return view
  }

  private async read(tab: Tab, key: ClarifyDraftKey): Promise<ClarifyRowsRead> {
    const found = await this.browser.read(key)
    const { reading: queue } = tab
    if (queue?.roundId === key.roundId) {
      this.watcher.read(
        queue,
        found.rows.filter(({ userId }) => userId === queue.account),
      )
    }
    return found
  }

  private async change(
    tab: Tab,
    key: ClarifyDraftKey,
    change: ClarifyRowsChange,
  ): Promise<ClarifyRowsChanged> {
    const queue = tab.queues.get(roundOf(key.roundId))
    try {
      const changed =
        this.options.fault === 'browser that keeps nothing'
          ? { applied: true, gone: [] }
          : await this.browser.change(key, change)
      if (queue !== undefined) this.watcher.wrote(queue, changed.applied ? change : {})
      return changed
    } catch (error) {
      if (queue !== undefined) {
        this.watcher.couldNotWrite(queue, change, this.rows(queue.roundId))
      }
      throw error
    }
  }

  // --- a tab ---

  private newTab(id: TabId): Tab {
    const tab: Omit<Tab, 'registry'> = {
      id,
      account: ME,
      timers: new Set(),
      queues: new Map(),
      cache: new Map(),
      fetches: new Map(),
      fetchedAt: new Map(),
      submissions: new Set(),
      page: null,
      reading: null,
    }
    return Object.assign(tab, { registry: this.newRegistry(() => this.tabs[id]) })
  }

  private newRegistry(tab: () => Tab): ClarifyRoundQueues {
    return createClarifyRoundQueues({
      now: () => (this.browserTime += 1),
      newId: () => `row-${(this.rowCount += 1)}`,
      schedule: (run, delayMs) => {
        const { timers } = tab()
        const timer = { run, delayMs }
        timers.add(timer)
        return () => void timers.delete(timer)
      },
      send: (save) => this.send(tab(), save),
      store: {
        read: (key) => this.read(tab(), key),
        change: (key, change) => this.change(tab(), key, change),
      },
    })
  }

  private pause(tab: Tab, all: boolean): void {
    const waiting = [...tab.timers].filter(({ delayMs }) => delayMs < CLARIFY_WAIT_LIMIT_MS)
    this.elapse(tab, all ? waiting : waiting.slice(0, 1))
  }

  private async wait(tab: Tab): Promise<void> {
    const waiting = [...tab.timers]
    this.pause(tab, true)
    await settle()
    this.elapse(tab, waiting)
  }

  private elapse({ timers }: Tab, waiting: readonly Timer[]): void {
    for (const timer of waiting) if (timers.delete(timer)) timer.run()
  }

  // --- opening and leaving a round ---

  private async open(tab: Tab, round: RoundId, cache: 'new' | 'old'): Promise<void> {
    if (!(await this.leave(tab))) return
    const shown = await this.cached(tab, round, cache)
    const known = tab.queues.get(round)
    if (known !== undefined) {
      known.tell(shown, false)
      known.nextIsFresh = false
    }
    const queue = known ?? new QueueNotes(tab.id, tab.account, shown)
    tab.queues.set(round, queue)
    const session = tab.registry.open({
      round: structuredClone(shown.round),
      userId: tab.account,
      fetchRound: () => this.fetchRound(tab, round),
    })
    const page = new Page(round, session, queue)
    tab.page = page
    await this.takeUp(tab, page)
    if (!tab.fetches.has(round)) queue.goesByRounds()
  }

  /** The page reads this browser. */
  private async takeUp(tab: Tab, { queue }: Page): Promise<void> {
    tab.reading = queue
    await settle()
    tab.reading = null
  }

  /** The round that a page starts with. Without a cached one it waits for the server, as with a new one. */
  private async cached(tab: Tab, round: RoundId, cache: 'new' | 'old'): Promise<Shown> {
    const known = tab.cache.get(round)
    if (cache === 'old' && known !== undefined) return known
    this.dropFetches(tab, round)
    await settle()
    const shown = this.history.latest(ROUNDS[round].id)
    tab.cache.set(round, shown)
    return shown
  }

  /** false: this browser does not hold the last change, and the page stays. */
  private async leave(tab: Tab): Promise<boolean> {
    const { page } = tab
    if (page === null) return true
    try {
      await page.session.flushLocal()
    } catch {
      return false
    }
    this.close(tab, page)
    return true
  }

  private close(tab: Tab, page: Page): void {
    // A question that nobody can answer any more counts as "go back".
    page.submission?.ask?.(false)
    // The page has looked at everything up to now. Nobody tells it of what comes later.
    page.session.getView()
    page.session.close()
    page.queue.left()
    tab.page = null
  }

  /** Nothing of the tab is left but the requests that are on their way. */
  private async reload(tab: Tab): Promise<void> {
    for (const queue of tab.queues.values()) queue.ended = true
    for (const submission of tab.submissions) submission.over = true
    for (const { id } of ROUNDS) this.dropFetches(tab, roundOf(id))
    await tab.registry.signOut()
    tab.registry = this.newRegistry(() => tab)
    tab.timers = new Set()
    tab.queues.clear()
    tab.cache.clear()
    tab.fetches.clear()
    tab.fetchedAt.clear()
    tab.submissions.clear()
    tab.page = null
  }

  /** ... and in again. */
  private async signOut(tab: Tab): Promise<void> {
    await this.reload(tab)
    this.browser.contents.clear()
    this.watcher.signedOut()
  }

  private async switchAccount(round: RoundId, cache: 'new' | 'old'): Promise<void> {
    const tab = this.tabs[1]
    const { page } = tab
    if (tab.submissions.size > 0) return
    tab.account = tab.account === ME ? SOMEBODY_ELSE : ME
    for (const queue of tab.queues.values()) queue.ended = true
    tab.queues.clear()
    tab.fetches.clear()
    if (page === null) return this.open(tab, round, cache)

    const queue = new QueueNotes(tab.id, tab.account, tab.cache.get(page.round)!)
    tab.queues.set(page.round, queue)
    page.session.setUser(tab.account)
    tab.page = new Page(page.round, page.session, queue)
    await this.takeUp(tab, tab.page)
  }

  // --- the round, once more ---

  /** The page asks for it, for example because somebody has changed it. */
  private async refetch(tab: Tab, pick: number): Promise<void> {
    const { page } = tab
    if (page === null) return
    const cached = tab.cache.get(page.round)!
    const earliest = Math.max(cached.serial, tab.fetchedAt.get(page.round) ?? 0)
    const all = this.history.shownOf(page.queue.roundId)
    const shown = pickFrom(
      all.filter(({ serial }) => serial >= earliest),
      pick,
    )
    if (shown === undefined || shown === cached) return
    // There is one query for the round: a new request takes the place of the one that is under way.
    this.dropFetches(tab, page.round)
    await settle()
    this.load(tab, page, shown)
  }

  private load(tab: Tab, page: Page, shown: Shown): void {
    const { queue, session, round } = page
    tab.cache.set(round, shown)
    queue.tell(shown, queue.nextIsFresh)
    queue.nextIsFresh = false
    session.loadRound(structuredClone(shown.round))
    // One that needs a later round has asked for it by now.
    if (!tab.fetches.has(round)) queue.goesByRounds()
  }

  /** The save queue asks for it. */
  private fetchRound(tab: Tab, round: RoundId): Promise<ClarifyRound> {
    this.dropFetches(tab, round)
    const { id, nodeRunId } = ROUNDS[round]
    const queue = tab.queues.get(round)!
    const request = this.request(tab, 'round', round, null, (one) => {
      one.shown = one.begun === null ? this.history.latest(id) : this.history.readSince(one.begun)
      return this.server.get(nodeRunId)
    })
    tab.fetches.set(round, request)
    tab.fetchedAt.set(round, this.history.latest(id).serial)
    const isLatest = (): boolean => tab.fetches.get(round) === request
    const failed = (error: ApiError): never => {
      if (isLatest()) {
        tab.fetches.delete(round)
        queue.nextIsFresh = true
      }
      throw error
    }
    return request.outcome.then(
      (reply) => {
        const { shown } = request
        if (reply.status !== 200 || shown === null) return failed(asError(reply))
        const { page } = tab
        tab.cache.set(round, shown)
        if (isLatest()) {
          tab.fetches.delete(round)
          queue.tell(shown, true)
        } else if (page?.round === round) {
          // Nobody waits for it any more, but it is what the page has now.
          this.load(tab, page, shown)
        }
        return structuredClone(shown.round)
      },
      () => failed(new ApiError(0, 'network-unreachable', 'offline')),
    )
  }

  private dropFetches(tab: Tab, round: RoundId): void {
    for (const request of this.requests) {
      if (request.kind !== 'round' || request.round !== round) continue
      if (request.sender.tab !== tab.id || request.over) continue
      request.gone = true
      request.lose()
    }
  }

  // --- requests ---

  private request(
    tab: Tab,
    kind: RequestKind,
    round: RoundId,
    body: unknown,
    handle: (request: WalkRequest) => ServerReply,
  ): WalkRequest {
    const sender = { tab: tab.id, sentAt: this.watcher.step }
    const request = new WalkRequest(kind, round, sender, tab.account, body, handle)
    this.requests.push(request)
    return request
  }

  private decideFate({ what, pick, status = 503 }: Of<'request'>): void {
    const request = pickFrom(
      this.requests.filter(({ isOpen }) => isOpen),
      pick,
    )
    if (request === undefined) return
    if (what === 'is being read') {
      if (request.kind !== 'round' || !request.canArrive) return
      request.begun ??= this.history.latest(ROUNDS[request.round].id)
      return
    }
    if (request.over) {
      // The page has given up on it: it arrives or it does not.
      if (what === 'is lost' || what === 'fails') request.gone = true
      else request.arrive()
      return
    }
    if (what === 'is answered') {
      request.answer()
      return
    }
    if (what === 'arrives' || what === 'loses its answer') request.arrive()
    if (what === 'is lost' || what === 'fails') request.gone = true
    if (what === 'fails') request.refuse(status)
    else if (what !== 'arrives') request.lose()
  }

  private send(tab: Tab, save: ClarifyDraftSave): Promise<unknown> {
    const { roundId, questionId, answer, on } = save
    const round = roundOf(roundId)
    const queue = tab.queues.get(round)!
    const notes = queue.of(questionId)
    const content = contentOf(answer)
    this.watcher.sending(queue, questionId, content)

    const { selectedOptionIndices, customText, decision, confirmedBasis } = answer
    const condition = this.options.fault === 'saves without a condition' ? {} : { ifUpdatedAt: on }
    const body = {
      roundId,
      questionId,
      selectedOptionIndices,
      customText,
      decision,
      confirmedBasis,
      ...condition,
    }
    const request = this.request(tab, 'save', round, body, (one) => {
      const before = this.history.latest(roundId).held[questionId]!
      const reply = this.server.save(queue.account, one.nodeRunId, body)
      one.shown = this.record(round, one.sender)
      if (reply.status === 200) {
        this.watcher.stored(queue, one.sender, questionId, content, before)
      }
      return reply
    })
    /** Otherwise nobody listens any more: the tab was reloaded, or the question has been submitted. */
    const isHeard = (): boolean => !queue.ended && queue.of(questionId) === notes
    return request.outcome.then(
      (reply) => {
        const held = request.shown?.held[questionId]
        if (reply.status === 200 && held !== undefined) {
          if (isHeard()) this.watcher.saved(queue, questionId, content, on, held)
          return reply.body
        }
        const error = asError(reply)
        const isAwaited = error.code === 'clarify-round-not-awaiting'
        if (isHeard()) {
          if (error.details !== undefined && held !== undefined) {
            this.watcher.refused(queue, questionId, content, on, held)
            if (held.state !== 'draft') tab.fetches.delete(round)
          } else {
            this.watcher.failed(queue, questionId, content, isAwaited)
            if (isAwaited) tab.fetches.delete(round)
          }
        }
        throw error
      },
      () => {
        if (isHeard()) this.watcher.failed(queue, questionId, content, false)
        throw new ApiError(0, 'network-unreachable', 'offline')
      },
    )
  }

  /** The server has done something with this round. */
  private record(round: RoundId, from: Sender | null): Shown {
    return this.history.record(this.server.shown(ROUNDS[round].nodeRunId), from)
  }

  // --- what the user does ---

  /** The page of a tab. While it submits, its forms and the buttons of its notices are disabled. */
  private usable(tabId: TabId): { tab: Tab; page: Page; view: ClarifyRoundView } | null {
    const tab = this.tabs[tabId]
    const { page } = tab
    if (page === null || page.submission !== null) return null
    return { tab, page, view: page.session.getView() }
  }

  private type({ tab, question, click, answer, late = false }: Of<'type'>): void {
    const open = this.usable(tab)
    if (open === null) return
    const { page, view } = open
    const screen = (late ? page.earlier : null) ?? view
    const questionId = click ? QUESTIONS[question] : page.cursor?.questionId
    const draft = questionId === undefined ? undefined : screen.questions[questionId]
    if (questionId === undefined || draft?.editable !== true) return
    if (click) page.cursor = { questionId, formKey: draft.formKey }
    // The page has taken the focus out of a form that was replaced, and the key goes nowhere.
    if (page.cursor?.formKey !== draft.formKey) return
    // An option, or nothing at all, can be chosen twice; every text is a new one.
    const isNew = answer.customText !== undefined || answer.decision !== undefined
    this.edit(page, questionId, draft, clarifyAnswer(questionId, '', answer), isNew)
  }

  private typeBack({ tab, question, pick }: Of<'type back'>): void {
    const open = this.usable(tab)
    const questionId = QUESTIONS[question]
    const draft = open?.view.questions[questionId]
    if (open === null || draft?.editable !== true) return
    const { page } = open
    const now = contentOf(draft.answer)
    const earlier = new Map(page.forms.get(questionId))
    earlier.delete(now)
    const ofServer = earlier.get(page.queue.of(questionId).goesBy.content)
    const answer =
      pick < 0.5 && ofServer !== undefined ? ofServer : pickFrom([...earlier.values()], pick)
    if (answer === undefined) return
    page.cursor = { questionId, formKey: draft.formKey }
    this.edit(page, questionId, draft, answer, false)
  }

  /** `draft`: the question as it is on the screen. */
  private edit(
    page: Page,
    questionId: string,
    draft: ClarifyQuestionDraft,
    answer: ClarifyAnswer,
    isNew: boolean,
  ): void {
    const { queue, session } = page
    const over = contentOf(draft.answer)
    const content = contentOf(answer)
    if (over === content) return
    const now = session.getView().questions[questionId]!
    const counts = now.editable && !hasMadeWay(draft, now)
    // Typed back to where it began: the form shows what the server holds by now.
    const isBack = page.forms.get(questionId)!.has(content)
    session.edit(questionId, answer, draft)
    const isTaken =
      contentOf(session.getView().questions[questionId]!.answer) !== contentOf(now.answer)
    if (isTaken !== counts && !(counts && isBack)) {
      const what = counts ? 'is not in the form' : 'counts, though the form showed another answer'
      this.watcher.fail('form', `${content}, typed over ${over}, ${what}`)
    }
    if (!counts) return
    this.touched = { page, questionId }
    this.watcher.typed(queue, questionId, over, content, isNew)
  }

  private async press({ tab, use, pick, late = false }: Of<'press'>): Promise<void> {
    const open = this.usable(tab)
    if (open === null) return
    const { page } = open
    const { queue, session } = page
    const view = (late && use ? page.earlier : null) ?? open.view
    const notices = Object.entries(view.questions).flatMap(([questionId, question]) =>
      question.notices.filter(({ busy }) => !busy).map((notice) => ({ questionId, notice })),
    )
    const pressed = pickFrom(notices, pick)
    if (pressed === undefined) return
    const { questionId, notice } = pressed
    const { rowId, kind } = notice
    const content = contentOf(notice.answer)
    this.touched = { page, questionId }
    if (kind === 'read-only') {
      this.watcher.giveUp(queue, questionId, content)
      session.acknowledge(rowId)
      return
    }
    if (!use) {
      this.watcher.declining(queue, page, questionId, rowId, content)
      session.declineAnswer(rowId)
      return
    }
    const screen = view.questions[questionId]!
    const over = contentOf(screen.answer)
    const now = (): ClarifyQuestionDraft => session.getView().questions[questionId]!
    const isOffered = (): boolean => now().notices.some((one) => one.rowId === rowId && !one.busy)
    const wasOffered = isOffered()
    const counts = wasOffered && now().editable && !hasMadeWay(screen, now())
    // The save may go out at once.
    if (counts) this.watcher.choosing(queue, questionId, content)
    session.takeAnswer(rowId, screen)
    if (wasOffered && isOffered() === counts) {
      const what = counts ? 'does nothing' : 'counts, though the form showed another answer,'
      this.watcher.fail('form', `"use this answer" ${what} for ${content}`)
    }
    if (!counts) return
    await settle()
    // Where the form showed just that before, only the notice went away: the other tab was done with it (§5.4).
    if (over !== content && contentOf(now().answer) === content) {
      this.watcher.chose(queue, questionId, over, content)
    }
  }

  private async retry({ tab: tabId, what }: Of<'retry'>): Promise<void> {
    const open = this.usable(tabId)
    if (open === null) return
    const { tab, page, view } = open
    const { status, readFailed } = view
    if (what === 'read' && readFailed) {
      page.session.retryRead()
      await this.takeUp(tab, page)
    }
    if (what === 'browser' && status.kind === 'error') page.session.retryLocal()
    if (what === 'server' && status.kind === 'local-only' && status.canRetryServer) {
      page.session.retryServer()
    }
  }

  /** The page offers that only while this browser does not hold the last change, and is gone right after. */
  private discardChanges(tab: Tab): void {
    const open = this.usable(tab.id)
    if (open === null || !open.view.localDirty) return
    const { page, view } = open
    const { queue, session } = page
    // A row that could not be deleted does not count, even if it says the same as the form.
    const rows = this.rows(queue.roundId).filter(
      ({ id, userId }) => userId === queue.account && !queue.leftOver.has(id),
    )
    const holds = (id: string, content: Content): boolean =>
      rows.some((row) => row.questionId === id && contentOf(row.answer) === content)
    for (const questionId of Object.keys(view.questions)) {
      const { own } = queue.of(questionId)
      if (own !== null && !holds(questionId, own)) this.watcher.giveUp(queue, questionId, own)
    }
    session.discardUnwritten()
    for (const [questionId, { answer }] of Object.entries(session.getView().questions)) {
      const over = contentOf(view.questions[questionId]!.answer)
      const back = contentOf(answer)
      this.watcher.restored(queue, questionId, over, back, holds(questionId, back))
    }
    this.close(tab, page)
  }

  // --- submitting (design §5.5) ---

  private submit({ tab: tabId, all, stay }: Of<'submit'>): void {
    const open = this.usable(tabId)
    if (open === null) return
    const { tab, page, view } = open
    const questions = Object.entries(view.questions).filter(
      ([, { editable, answer }]) => editable && (all || isAnswerFilled(answer)),
    )
    if (questions.length === 0) return
    const questionIds = questions.map(([questionId]) => questionId)
    const submission: Submission = {
      questionIds,
      clicked: view,
      fresh: new Set(questionIds.filter((id) => page.queue.of(id).isFresh)),
      stay,
      ask: null,
      over: false,
    }
    page.submission = submission
    tab.submissions.add(submission)
    const { session } = page
    const isStopped = (): boolean => session.replacedSince(view, questionIds).length > 0
    void tab.registry.prepareSubmit([{ session, view, questionIds }]).then((check) => {
      if (submission.over) return
      if (isStopped()) {
        this.endSubmission(tab, page, submission)
        return
      }
      const unsaved = new Set(check.unsaved.map(({ questionId }) => questionId))
      if (unsaved.size === 0) {
        this.post(tab, page, submission, unsaved)
        return
      }
      let isAsking = true
      let release = (): void => undefined
      submission.ask = (anyway) => {
        isAsking = false
        submission.ask = null
        release()
        if (anyway) this.post(tab, page, submission, unsaved)
        else this.endSubmission(tab, page, submission)
      }
      // What changes a form only now closes the question.
      release = check.onStopped(() => submission.ask?.(false))
      if (!isAsking) release()
      else if (tab.page !== page) submission.ask(false)
    })
  }

  private post(tab: Tab, page: Page, submission: Submission, unsaved: ReadonlySet<string>): void {
    const { questionIds, clicked, fresh, stay } = submission
    const { queue, session, round } = page
    const { questions } = session.getView()
    // The user meant to submit what stood in the forms.
    if (session.replacedSince(clicked, questionIds).length > 0) {
      this.endSubmission(tab, page, submission)
      return
    }
    const answers = questionIds.map((id) => questions[id]!.answer)
    const posted = questionIds.map((questionId, index) => {
      const notes = queue.of(questionId)
      return {
        questionId,
        content: contentOf(answers[index]!),
        clicked: contentOf(clicked.questions[questionId]!.answer),
        forms: new Set(page.forms.get(questionId)?.keys()),
        notices: new Set(page.notices.get(questionId)),
        goesBy: notes.goesBy.serial,
        anyway: unsaved.has(questionId),
        // Also typed on top of one that had to be stored first, and has been by now (design §5.1).
        fresh: fresh.has(questionId) || notes.isFresh,
        compared: notes.compared,
      }
    })
    const body = { defer: true, questionIds, answers }
    const request = this.request(tab, 'submission', round, body, (one) => {
      const { held: before } = this.history.latest(queue.roundId)
      const reply = this.server.submit(queue.account, one.nodeRunId, body)
      one.shown = this.record(round, one.sender)
      if (reply.status === 200) {
        for (const question of posted) {
          this.watcher.submitted(queue, question, before[question.questionId]!)
        }
      }
      return reply
    })
    const heard = async ({ status }: ServerReply): Promise<void> => {
      if (submission.over) return
      if (status === 200 && request.shown !== null) {
        if (!queue.ended) {
          tab.fetches.delete(round)
          queue.submitted(questionIds, request.shown)
        }
        await session.submitted(answers)
        if (!stay && tab.page === page) this.close(tab, page)
      }
      this.endSubmission(tab, page, submission)
    }
    void request.outcome.then(heard, () => this.endSubmission(tab, page, submission))
  }

  private endSubmission(tab: Tab, page: Page, submission: Submission): void {
    tab.submissions.delete(submission)
    page.submission = null
  }

  // --- everybody else ---

  private look(round: RoundId): Map<string, number> {
    const { drafts } = this.server.stored(ROUNDS[round].nodeRunId)
    const versions = new Map(Object.entries(drafts).map(([id, { updatedAt }]) => [id, updatedAt]))
    this.looked.set(round, versions)
    return versions
  }

  /** He saves on the version he has seen, however long ago that was. */
  private colleague({ what, round, question, text }: Of<'colleague'>): void {
    const seen = what === 'looks' ? this.look(round) : (this.looked.get(round) ?? this.look(round))
    if (what === 'looks') return
    const { id: roundId, nodeRunId } = ROUNDS[round]
    const questionId = QUESTIONS[question]
    const reply = this.server.save(COLLEAGUE, nodeRunId, {
      roundId,
      questionId,
      customText: what === 'clears' ? '' : text,
      ifUpdatedAt: seen.get(questionId) ?? null,
    })
    const { version } = this.record(round, null).held[questionId]!
    if (reply.status === 200 && version !== null) seen.set(questionId, version)
    // Refused: his page shows him what is there now.
    else this.look(round)
  }

  private colleagueSubmits({ round, question, text }: Of<'colleague submits'>): void {
    const { nodeRunId } = ROUNDS[round]
    const { status, answers, drafts } = this.server.stored(nodeRunId)
    if (status !== 'awaiting_human') return
    const open = QUESTIONS.filter(
      (id, index) =>
        (question === null || question === index) &&
        !answers.some(({ questionId }) => questionId === id),
    )
    if (open.length === 0) return
    this.server.submitQuestions(
      COLLEAGUE,
      nodeRunId,
      Object.fromEntries(
        open.map((id) => [id, drafts[id]?.answer ?? { customText: `${text} ${id}` }]),
      ),
    )
    this.record(round, null)
  }

  private closeRound(round: RoundId): void {
    const { nodeRunId } = ROUNDS[round]
    if (this.server.stored(nodeRunId).status !== 'awaiting_human') return
    this.server.cancel(nodeRunId)
    this.record(round, null)
  }

  private repair(round: RoundId): void {
    const { id, nodeRunId } = ROUNDS[round]
    if (this.server.stored(nodeRunId).status === 'awaiting_human') return
    this.watcher.repairing(id)
    this.earliest = Math.max(this.serverTime, this.history.highestVersion) + 1
    this.serverTime = this.earliest
    this.server.reopen(nodeRunId)
    this.record(round, null)
  }

  private setClock(to: Of<'server clock'>['to']): void {
    this.clockRuns = to !== 'stand still'
    if (to === 'go back') this.serverTime = Math.max(this.earliest, this.serverTime - 50)
  }
}
