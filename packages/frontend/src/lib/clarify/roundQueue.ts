// RFC-750 §5 — the save queues of this tab, and the steps that the clarify page and the
// centralized answer dialog share: opening a round, submitting, another account, signing out.
//
// There is one queue per round and account until the tab is reloaded. A page only attaches to it:
// what is under way goes on after the page has gone, and coming back finds the answers as they are
// now. `lib/` takes no hook, so a page hands in the signed-in user and a way to fetch the round.

import {
  terminatedAsForStatus,
  type ClarifyAnswer,
  type ClarifyRound,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { api } from '@/api/client'
import { answersEqual, submittedAnswer } from './answers'
import {
  changeClarifyRows,
  clarifyDraftKey,
  readClarifyRows,
  type ClarifyDraftKey,
  type ClarifyRowsRead,
  type ClarifyRowStore,
} from './draftStore'
import {
  CLARIFY_WAIT_LIMIT_MS,
  closedQuestion,
  createClarifyDraftDurabilityController,
  type ClarifyDraftDurabilityController,
  type ClarifyDraftSave,
  type ClarifyDraftStatus,
  type ClarifyQuestionDraft,
} from './durability'
import { emptyClarifyAnswer, isEmptyClarifyAnswer, type ServerHolds } from './unconfirmed'

export interface ClarifyRoundQueuesOptions {
  now: () => number
  /** Run once after `delayMs`; the result cancels it. */
  schedule: (run: () => void, delayMs: number) => () => void
  /** Resolves with the reply of the server, rejects with the `ApiError`. */
  send: (save: ClarifyDraftSave) => Promise<unknown>
  store: ClarifyRowStore
  newId?: () => string
}

/** Which questions of the round a page shows. Omitted: all of them, for a first answer. */
export interface ClarifyRoundScope {
  /** For a first answer. */
  questionIds?: readonly string[]
  /**
   * Submitted, and shown to be answered again: nothing of that is stored before it is submitted.
   */
  reanswerIds?: readonly string[]
}

export interface ClarifyRoundOpenOptions extends ClarifyRoundScope {
  /** What the page has, a cached one too. */
  round: ClarifyRound
  /**
   * `round` was fetched after the page had opened. What a cached one holds of a question in
   * `reanswerIds` may be the submission before the last.
   */
  isRoundFresh?: boolean
  /** null: not known, or not known yet. */
  userId: string | null
  /**
   * A new request: one that is under way already may have been answered too early. It must not
   * resolve with anything older either, as a query does that is canceled because its page has gone.
   */
  fetchRound: () => Promise<ClarifyRound>
  /** A save was told that its question is submitted, so a list of open questions is out of date. */
  onSubmittedElsewhere?: () => void
}

/** A row of this browser that cannot be read. */
export interface ClarifyDamagedRow {
  rowId: string
  /** "Got it" was pressed and is being carried out. */
  busy: boolean
  /** That did not go through: "try again". */
  failed: boolean
}

/** What a page shows. */
export interface ClarifyRoundView {
  /**
   * 'loading': this browser is being read. No form, no "saved", nothing to submit (§5.2 step 2).
   */
  phase: 'loading' | 'ready'
  /** The questions this page shows, by id; none while loading. */
  questions: Readonly<Record<string, ClarifyQuestionDraft>>
  /** About the questions shown for a first answer. */
  status: ClarifyDraftStatus
  /** This browser does not hold the last change yet: a reload would lose it. */
  localDirty: boolean
  /** What this browser keeps could not be read, or whose it is is not known (§3.2). */
  readFailed: boolean
  damaged: readonly ClarifyDamagedRow[]
  /** The questions with a notice, in the order of the round. */
  noticeQuestionIds: readonly string[]
  /** An answer of the user to a submitted question was not used: the line on the card (§5.3). */
  unusedAnswers: boolean
}

/** One round on one page, from opening it to leaving it. */
export interface ClarifyRoundSession {
  /**
   * A page that changes to another round still has the session of the previous one for a moment. It
   * must not use that for the new round: both may have questions with the same ids.
   */
  readonly roundId: string
  /**
   * The same object until something changes. After `close` nobody tells of a change, so each call
   * builds it anew from what the queue holds then, for a submission that is still to go out.
   */
  getView: () => ClarifyRoundView
  /** Called after every change. The page then takes the new view and keeps it as its own state. */
  subscribe: (listener: () => void) => () => void
  /**
   * Those of these questions whose form shows another answer than the one that was submitted with
   * this view, or is closed by now. Asked once more right before the request goes out (§5.5 step 3).
   */
  replacedSince: (clicked: ClarifyRoundView, questionIds: readonly string[]) => ClarifyStop[]

  /** Every later version of the round that the page gets, also when nothing in it has changed. */
  loadRound: (round: ClarifyRound) => void
  setScope: (scope: ClarifyRoundScope) => void
  /** null changes nothing: it only means that nobody knows just now. */
  setUser: (userId: string | null) => void

  /**
   * What the form shows after an edit of the user. `drawn`: the question as it was on the screen
   * then, which may be older than the view.
   */
  edit: (questionId: string, answer: ClarifyAnswer, drawn?: ClarifyQuestionDraft) => void
  /** The buttons of a notice (§5.4), and "Got it" for a row that cannot be read. */
  takeAnswer: (rowId: string, drawn?: ClarifyQuestionDraft) => void
  declineAnswer: (rowId: string) => void
  acknowledge: (rowId: string) => void
  dismissDamaged: (rowId: string) => void

  retryRead: () => void
  retryLocal: () => void
  retryServer: () => void
  /** Before leaving: until this browser holds every change. Rejects if it cannot be written. */
  flushLocal: () => Promise<void>
  /**
   * Until the server has every answer. Rejects with the error of a save, and with a
   * `ClarifyAnswerChangedError` where the user has to choose first.
   */
  flushServer: () => Promise<void>
  /** "Discard changes": only what this browser does not hold yet (§5.6). */
  discardUnwritten: () => void

  /**
   * These answers were submitted (§5.5 step 5). Works after `close` too: the page may show another
   * round by now. Resolves when this browser is up to date, and never rejects.
   */
  submitted: (answers: readonly ClarifyAnswer[]) => Promise<void>
  /** The page is gone. What it left is still written and sent. */
  close: () => void
}

/**
 * Why a question stands in the way of a submission or a follow-up. `changed`: its form shows another
 * answer than before. `submitted`: somebody has submitted it. `closed`: its round has ended without
 * that, and takes no answers any more.
 */
export type ClarifyStopReason = 'changed' | 'submitted' | 'closed'

export interface ClarifyStop {
  questionId: string
  reason: ClarifyStopReason
}

/** One round of a submission: the view it was submitted with, and the questions that it submits. */
export interface ClarifySubmitRound {
  session: ClarifyRoundSession
  view: ClarifyRoundView
  questionIds: readonly string[]
}

export interface ClarifySubmitQuestion {
  roundId: string
  questionId: string
}

export interface ClarifySubmitCheck {
  /**
   * Could not be saved first, or not in time: ask before submitting anything (§5.5 step 4). Without
   * the rounds that must not be submitted any more, see `replacedSince`.
   */
  unsaved: readonly ClarifySubmitQuestion[]
  /**
   * While that is being asked, another round may turn out to be such a one: close the question, and
   * submit nothing. Told when all that has changed is known, like the check itself. The result ends
   * this; call it whatever the user chose.
   */
  onStopped: (listener: () => void) => () => void
}

export interface ClarifyRoundQueues {
  open: (options: ClarifyRoundOpenOptions) => ClarifyRoundSession
  /**
   * §5.5 steps 2 to 4, for all rounds that are submitted together. Only answers whose save has
   * failed, or that were left by an earlier visit, are saved first; without one of them it resolves
   * at once and sends nothing. For a round that must not be submitted any more it waits until all
   * that has changed is known.
   */
  prepareSubmit: (rounds: readonly ClarifySubmitRound[]) => Promise<ClarifySubmitCheck>
  /** §5.7: stop all queues and forget them. Clear what this browser holds only after this. */
  signOut: () => Promise<void>
  /** Between tests: forget the queues without stopping them (§5.8). */
  reset: () => void
}

/** The page that shows a round, as its queue sees it. */
interface QueuePage {
  fetchRound: () => Promise<ClarifyRound>
  manages: (questionId: string) => boolean
  submittedElsewhere: () => void
}

interface QueueEntry {
  readonly roundKey: string
  /** null: the user was not known when it was made, and still is not. */
  userId: string | null
  readonly queue: ClarifyDraftDurabilityController
  /** null: nobody shows the round, and the queue goes on by itself. */
  page: QueuePage | null
}

class QueueTable {
  private entries: QueueEntry[] = []
  /** Stopped, but perhaps still writing to this browser. */
  private readonly stopping = new Set<ClarifyDraftDurabilityController>()

  constructor(readonly options: ClarifyRoundQueuesOptions) {}

  of(roundKey: string): QueueEntry[] {
    return this.entries.filter((entry) => entry.roundKey === roundKey)
  }

  find(roundKey: string, userId: string | null): QueueEntry | undefined {
    return this.of(roundKey).find((entry) => entry.userId === userId)
  }

  /** The queue of a round and an account, a new one if there is none. */
  open(key: ClarifyDraftKey, userId: string | null): QueueEntry {
    const roundKey = clarifyDraftKey(key)
    const known = this.find(roundKey, userId)
    if (known !== undefined) return known
    const { now, schedule, send, store, newId = ulid } = this.options
    const entry: QueueEntry = {
      roundKey,
      userId,
      page: null,
      queue: createClarifyDraftDurabilityController({
        key,
        userId,
        now,
        schedule,
        newId,
        send,
        read: () => store.read(key),
        change: (change) => store.change(key, change),
        fetchRound: () => entry.page?.fetchRound() ?? null,
        isManaged: (questionId) => entry.page?.manages(questionId) ?? true,
        onSubmittedElsewhere: () => entry.page?.submittedElsewhere(),
      }),
    }
    this.entries.push(entry)
    return entry
  }

  /** `userId` is signed in and opens this round. */
  arrive(roundKey: string, userId: string): void {
    // §5.7: nothing more is sent for anybody else. Their rows stay in this browser.
    for (const entry of [...this.entries]) {
      if (entry.userId !== null && entry.userId !== userId) this.drop(entry)
    }
    // §5.1: learning who the user is does not start anything anew.
    const unnamed = this.find(roundKey, null)
    if (unnamed === undefined) return
    const own = this.find(roundKey, userId)
    if (own === undefined) {
      unnamed.userId = userId
      unnamed.queue.setUser(userId)
    } else {
      own.queue.takeOver(unnamed.queue.handOver())
      this.drop(unnamed)
    }
  }

  private drop(entry: QueueEntry): void {
    const { queue } = entry
    this.entries = this.entries.filter((other) => other !== entry)
    this.stopping.add(queue)
    void queue.seal().then(() => this.stopping.delete(queue))
  }

  /** Resolves when none of the queues writes to this browser any more. */
  async abandon(): Promise<void> {
    const queues = [...this.entries.map((entry) => entry.queue), ...this.stopping]
    this.forget()
    await Promise.all(queues.map((queue) => queue.abandon()))
  }

  forget(): void {
    this.entries = []
    this.stopping.clear()
  }
}

/** A submitted question that is being answered again (§5.2). */
interface Reanswer {
  /**
   * Where it starts: the submitted answer, or the empty one if a round fetched since then has none.
   * null: not known yet, and the form stays closed. An empty form would replace what was submitted.
   */
  from: ClarifyAnswer | null
  /** What the user made of it. null: nothing yet, and the form follows what somebody submits. */
  answer: ClarifyAnswer | null
}

/** A read of this browser, with the rows that the queues knew to be there when it began. */
interface RowsReading {
  stored: ReadonlyMap<QueueEntry, ReadonlySet<string>>
}

const LOADING: ClarifyRoundView = {
  phase: 'loading',
  questions: {},
  status: { kind: 'saving' },
  localDirty: false,
  readFailed: false,
  damaged: [],
  noticeQuestionIds: [],
  unusedAnswers: false,
}

/**
 * What a page shows of a round that takes no answers any more, before its session is ready: nothing
 * that this browser keeps changes these forms, it only puts notices next to them. null: the round is
 * open, and its forms wait.
 */
export function closedRoundView(round: ClarifyRound): ClarifyRoundView | null {
  if (round.status === 'awaiting_human') return null
  const questions = Object.fromEntries(
    round.questions.map(({ id }) => [id, closedQuestion(round, id)]),
  )
  return { ...LOADING, phase: 'ready', questions, status: { kind: 'sealed' } }
}

/**
 * What the pages say about the saves. null: nothing, because "saved" would also speak for what this
 * browser keeps, and that could not be read (§5.2 step 2).
 */
export function shownDraftStatus(view: ClarifyRoundView): ClarifyDraftStatus | null {
  return view.readFailed && view.status.kind === 'saved' ? null : view.status
}

function sameIds(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === null || b === null) return a === b
  return a.size === b.size && [...a].every((id) => b.has(id))
}

/** Unlike the key of any form that a queue shows of the same question. */
function reanswerFormKey({ from }: Reanswer): string {
  return from === null ? 'again-closed' : 'again'
}

/** As for a first answer: the one that the user still saw has made way for another one. */
function isOutdated(reanswer: Reanswer, drawn: ClarifyQuestionDraft | undefined): boolean {
  if (drawn === undefined) return false
  if (drawn.formKey !== reanswerFormKey(reanswer)) return true
  const { from, answer } = reanswer
  return answer === null && from !== null && !answersEqual(drawn.answer, from)
}

class RoundSession implements ClarifyRoundSession, QueuePage {
  readonly roundId: string
  private readonly key: ClarifyDraftKey
  private readonly roundKey: string
  private round: ClarifyRound
  private userId: string | null
  /** null: all questions of the round. */
  private questionIds: ReadonlySet<string> | null = null
  private readonly reanswers = new Map<string, Reanswer>()

  /** null: loading. It stays after `close`, for the answer to a submission that is still out. */
  private entry: QueueEntry | null = null
  private detachQueue: (() => void) | null = null
  private closed = false
  private reading: RowsReading | null = null
  /** The last read that succeeded; null: none has. */
  private found: (RowsReading & { rows: ClarifyRowsRead }) | null = null
  private damaged = new Map<string, Omit<ClarifyDamagedRow, 'rowId'>>()
  private expired = false
  private cancelLimit: (() => void) | null = null

  private view: ClarifyRoundView | null = null
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly table: QueueTable,
    private readonly options: ClarifyRoundOpenOptions,
    private readonly onClose: (session: RoundSession) => void,
  ) {
    const { round } = options
    this.roundId = round.id
    this.key = {
      taskId: round.taskId,
      intermediaryNodeRunId: round.intermediaryNodeRunId,
      roundId: round.id,
    }
    this.roundKey = clarifyDraftKey(this.key)
    this.round = round
    this.userId = options.userId
    this.applyScope(options, options.isRoundFresh)
    this.begin()
  }

  // --- what the queue asks ---

  fetchRound = (): Promise<ClarifyRound> => this.options.fetchRound()

  manages = (questionId: string): boolean =>
    !this.reanswers.has(questionId) && (this.questionIds?.has(questionId) ?? true)

  submittedElsewhere = (): void => this.options.onSubmittedElsewhere?.()

  // --- opening (§5.2) ---

  private begin(): void {
    this.expired = false
    this.cancelLimit = this.table.options.schedule(() => {
      this.cancelLimit = null
      this.expired = true
      this.advance()
      this.changed()
    }, CLARIFY_WAIT_LIMIT_MS)
    this.lookUp()
  }

  /** Whose queue it will be comes first: one that hands over its rows does so before the read. */
  private lookUp(): void {
    if (this.userId !== null) this.table.arrive(this.roundKey, this.userId)
    this.read()
  }

  private read(): void {
    const known = this.table.of(this.roundKey)
    const reading: RowsReading = {
      stored: new Map(known.map((entry) => [entry, entry.queue.storedRowIds()])),
    }
    this.reading = reading
    void this.table.options.store.read(this.key).then(
      (rows) => this.wasRead(reading, rows),
      () => this.wasRead(reading, null),
    )
  }

  private wasRead(reading: RowsReading, rows: ClarifyRowsRead | null): void {
    if (this.closed || this.reading !== reading) return
    this.reading = null
    if (rows !== null) {
      this.found = { ...reading, rows }
      const before = this.damaged
      this.damaged = new Map(
        rows.damaged.map((id) => [id, before.get(id) ?? { busy: false, failed: false }]),
      )
      // Later than five seconds, or after a retry: what the page has meanwhile stays as it is.
      if (this.entry !== null) this.entry.queue.restore(rows, this.storedIn(this.entry))
    }
    this.advance()
    this.changed()
  }

  private storedIn(entry: QueueEntry): ReadonlySet<string> {
    return this.found?.stored.get(entry) ?? new Set()
  }

  /** Answers are kept for some account, and nobody knows yet whether it is this user's. */
  private get lacksUser(): boolean {
    if (this.userId !== null) return false
    const named = ({ userId }: { userId: string | null }): boolean => userId !== null
    return (this.found?.rows.rows.some(named) ?? false) || this.table.of(this.roundKey).some(named)
  }

  private get readFailed(): boolean {
    return this.entry !== null && (this.found === null || this.lacksUser)
  }

  private advance(): void {
    if (this.entry !== null) return
    if (!this.expired && (this.reading !== null || this.lacksUser)) return
    this.cancelLimit?.()
    this.cancelLimit = null
    const entry = this.table.open(this.key, this.userId)
    const { queue } = entry
    // Attaching asks the page already which questions it shows.
    entry.page = this
    this.entry = entry
    queue.attach(this.round, this.found?.rows ?? null, this.storedIn(entry))
    const offs = [
      queue.subscribe(() => this.changed()),
      queue.onFreshRound((round) => {
        this.round = round
        this.learnReanswers(round, true)
      }),
    ]
    this.detachQueue = () => {
      for (const off of offs) off()
      if (entry.page === this) entry.page = null
    }
    if (this.awaitsReanswers) void queue.refresh()
  }

  private leaveQueue(): void {
    this.cancelLimit?.()
    this.cancelLimit = null
    this.detachQueue?.()
    this.detachQueue = null
  }

  /** null while loading, and after the page has gone. */
  private get queue(): ClarifyDraftDurabilityController | null {
    return this.closed ? null : (this.entry?.queue ?? null)
  }

  // --- what the page learns ---

  loadRound(round: ClarifyRound): void {
    // The detail page stays mounted while it changes to another round, and ids of questions are
    // unique only within one.
    if (this.closed || round.id !== this.roundId) return
    // The same one again only matters to a question that waits for it.
    if (round === this.round && !this.awaitsReanswers) return
    this.round = round
    this.learnReanswers(round, false)
    this.queue?.loadRound(round)
    this.changed()
  }

  setScope(scope: ClarifyRoundScope): void {
    if (this.closed) return
    const before = this.round.questions.filter(({ id }) => this.manages(id))
    if (!this.applyScope(scope)) return
    const { queue } = this
    if (queue !== null) {
      queue.scopeChanged()
      // Another request says that these are submitted. With what, only the round tells, and it
      // takes that to say whether an answer of the user was not used.
      const unexplained = before.some(
        ({ id }) =>
          !this.manages(id) &&
          queue.unconfirmedAnswers(id).length > 0 &&
          queue.serverHolds(id)?.state !== 'submitted',
      )
      if (unexplained || this.awaitsReanswers) void queue.refresh()
    }
    this.changed()
  }

  private applyScope(
    { questionIds, reanswerIds = [] }: ClarifyRoundScope,
    isRoundFresh = false,
  ): boolean {
    const shown = questionIds === undefined ? null : new Set(questionIds)
    const again = new Set(reanswerIds)
    if (sameIds(this.questionIds, shown) && sameIds(new Set(this.reanswers.keys()), again)) {
      return false
    }
    this.questionIds = shown
    for (const id of [...this.reanswers.keys()]) if (!again.has(id)) this.reanswers.delete(id)
    for (const id of again) {
      if (!this.reanswers.has(id)) this.reanswers.set(id, { from: null, answer: null })
    }
    this.learnReanswers(this.round, isRoundFresh)
    return true
  }

  /**
   * An answer that is given again starts from the last submission. Only a round that was fetched
   * since (`fresh`) tells which one that is, or that a repair has taken it away.
   */
  private learnReanswers(round: ClarifyRound, fresh: boolean): void {
    for (const [id, reanswer] of this.reanswers) {
      const submitted = submittedAnswer(round, id)
      if (!fresh && (submitted === undefined || reanswer.from === null)) continue
      reanswer.from =
        submitted === undefined
          ? emptyClarifyAnswer(id)
          : { ...submitted, selectedOptionLabels: [] }
    }
  }

  private get awaitsReanswers(): boolean {
    return [...this.reanswers.values()].some(({ from }) => from === null)
  }

  setUser(userId: string | null): void {
    if (this.closed || userId === null || userId === this.userId) return
    const before = this.userId
    const again = this.readFailed
    this.userId = userId
    if (this.entry === null) {
      this.lookUp()
    } else if (before === null && this.table.find(this.roundKey, userId) === undefined) {
      this.table.arrive(this.roundKey, userId)
      if (again) {
        // What was read may include rows of this user that were left alone. It does not count as
        // read before it has been read again.
        this.found = null
        this.read()
      }
    } else {
      this.leaveQueue()
      this.entry = null
      this.found = null
      this.begin()
    }
    this.changed()
  }

  // --- what the user does ---

  edit(questionId: string, answer: ClarifyAnswer, drawn?: ClarifyQuestionDraft): void {
    const reanswer = this.reanswers.get(questionId)
    if (reanswer === undefined) {
      if (this.manages(questionId)) this.queue?.edit(questionId, answer, drawn)
      return
    }
    if (this.closed || reanswer.from === null || isOutdated(reanswer, drawn)) return
    reanswer.answer = answer
    this.changed()
  }

  takeAnswer(rowId: string, drawn?: ClarifyQuestionDraft): void {
    this.queue?.take(rowId, drawn)
  }

  declineAnswer(rowId: string): void {
    this.queue?.decline(rowId)
  }

  acknowledge(rowId: string): void {
    this.queue?.acknowledge(rowId)
  }

  dismissDamaged(rowId: string): void {
    const { queue } = this
    if (queue === null || this.damaged.get(rowId)?.busy !== false) return
    this.damaged.set(rowId, { busy: true, failed: false })
    queue.removeDamaged(rowId, (deleted) => {
      if (deleted) this.damaged.delete(rowId)
      else this.damaged.set(rowId, { busy: false, failed: true })
    })
  }

  retryRead(): void {
    if (this.queue !== null) this.read()
  }

  retryLocal(): void {
    // The status says so if it fails again.
    this.flushLocal().catch(() => undefined)
  }

  retryServer(): void {
    this.queue?.retryServer()
  }

  flushLocal(): Promise<void> {
    return this.entry?.queue.flushLocal() ?? Promise.resolve()
  }

  flushServer(): Promise<void> {
    return this.queue?.flushServer() ?? Promise.resolve()
  }

  discardUnwritten(): void {
    this.queue?.discardUnwritten()
  }

  // --- submitting, leaving ---

  /** What `prepareSubmit` needs of this round: its queue, and which of the questions that saves. */
  forSubmit(
    questionIds: readonly string[],
  ): { queue: ClarifyDraftDurabilityController; ids: string[] } | null {
    const { queue } = this
    if (queue === null) return null
    return { queue, ids: questionIds.filter((id) => this.manages(id)) }
  }

  replacedSince(clicked: ClarifyRoundView, questionIds: readonly string[]): ClarifyStop[] {
    const { questions } = this.getView()
    const replaced = questionIds.filter((id) => {
      const before = clicked.questions[id]
      const now = questions[id]
      if (before === undefined || now === undefined || now.formKey !== before.formKey) return true
      // The page that submits keeps the user from changing its forms. They follow what a colleague
      // stores all the same, and nobody has looked at that. Once the page is gone, the user may
      // also have come back to the round and typed on.
      return !answersEqual(now.answer, before.answer)
    })
    const over = terminatedAsForStatus(this.round.status) === null ? 'submitted' : 'closed'
    return replaced.map((questionId): ClarifyStop => {
      // A question that was submitted leaves the page, is closed, or is there to be answered again.
      const isOpen = questions[questionId]?.editable === true && !this.reanswers.has(questionId)
      return { questionId, reason: isOpen ? 'changed' : over }
    })
  }

  submitted(answers: readonly ClarifyAnswer[]): Promise<void> {
    for (const answer of answers) {
      const reanswer = this.reanswers.get(answer.questionId)
      if (reanswer === undefined) continue
      reanswer.from = answer
      reanswer.answer = null
    }
    const stored = this.entry?.queue.submitted(answers) ?? Promise.resolve()
    this.changed()
    return stored
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.leaveQueue()
    this.onClose(this)
  }

  // --- what the page shows ---

  getView(): ClarifyRoundView {
    if (this.closed) this.view = null
    return (this.view ??= this.build())
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    this.view = null
    for (const listener of [...this.listeners]) listener()
  }

  private build(): ClarifyRoundView {
    if (this.entry === null) return LOADING
    const { queue } = this.entry
    const ids = this.round.questions.map(({ id }) => id)
    const first = ids.filter((id) => this.manages(id))
    const questions: Record<string, ClarifyQuestionDraft> = {}
    for (const id of ids) {
      const question = this.show(queue, id)
      if (question !== null) questions[id] = question
    }
    const isOpen = first.length === 0 || first.some((id) => questions[id]?.editable)
    const state = queue.getState(first)
    return {
      phase: 'ready',
      questions,
      status: isOpen ? queue.getStatus(first) : { kind: 'sealed' },
      localDirty: !state.sealed && state.latestGeneration > state.localAckGeneration,
      readFailed: this.readFailed,
      damaged: [...this.damaged].map(([rowId, row]) => ({ rowId, ...row })),
      noticeQuestionIds: ids.filter((id) => (questions[id]?.notices.length ?? 0) > 0),
      unusedAnswers: ids.some((id) => this.hasUnused(queue, id)),
    }
  }

  private show(queue: ClarifyDraftDurabilityController, id: string): ClarifyQuestionDraft | null {
    const reanswer = this.reanswers.get(id)
    if (reanswer !== undefined) {
      const { answer, from } = reanswer
      return {
        // Closed for as long as `from` is not known, with what the round at hand holds.
        answer: answer ?? from ?? submittedAnswer(this.round, id) ?? emptyClarifyAnswer(id),
        formKey: reanswerFormKey(reanswer),
        editable: from !== null,
        notices: [],
      }
    }
    const question = this.manages(id) ? queue.question(id) : null
    if (question === null || this.questionIds === null) return question
    // The dialog says that on the card of the round: the question is about to leave it.
    const notices = question.notices.filter(({ kind }) => kind !== 'read-only')
    return { ...question, notices }
  }

  private hasUnused(queue: ClarifyDraftDurabilityController, id: string): boolean {
    const last = this.reanswers.get(id)?.from ?? finalAnswer(queue.serverHolds(id), id)
    if (last === null) return false
    return queue
      .unconfirmedAnswers(id)
      .some((answer) => !isEmptyClarifyAnswer(answer) && !answersEqual(answer, last))
  }
}

/** What a question ends with. null: it still takes an answer, or nobody knows yet. */
function finalAnswer(holds: ServerHolds | null, questionId: string): ClarifyAnswer | null {
  if (holds?.state === 'closed') return holds.answer ?? emptyClarifyAnswer(questionId)
  return holds?.state === 'submitted' ? holds.answer : null
}

async function prepareSubmit(
  { schedule }: ClarifyRoundQueuesOptions,
  rounds: readonly ClarifySubmitRound[],
): Promise<ClarifySubmitCheck> {
  /** Called after every change: for the first wait, then for the page. */
  let onChange = (): void => undefined
  let cancelLimit = (): void => undefined

  const parts = rounds.flatMap(({ session, view, questionIds }) => {
    const part = session instanceof RoundSession ? session.forSubmit(questionIds) : null
    if (part === null) return []
    const { queue, ids } = part
    const { roundId } = session
    // From the click until the request goes out: the form shows another answer than the one the user
    // meant to submit.
    const isStopped = (): boolean => session.replacedSince(view, questionIds).length > 0
    const off = queue.subscribe(() => onChange())
    const first = queue.saveFirst(ids)
    /** Those that have to be saved first, with one of these results. */
    const left = (...results: string[]): ClarifySubmitQuestion[] =>
      first
        .filter((id) => results.includes(queue.saveResult(id)))
        .map((questionId) => ({ roundId, questionId }))
    // The page names everything that has changed and scrolls to that. A notice that came later would
    // push it out of sight again.
    const isWaiting = (): boolean =>
      isStopped() ? queue.isCatchingUp(ids) : left('pending').length > 0
    return [{ isStopped, isWaiting, left, off }]
  })

  /** Go on once nothing is waited for, five seconds later at most. */
  const wait = (isWaiting: () => boolean, goOn: () => void): void => {
    const end = (): void => {
      cancelLimit()
      onChange = () => undefined
      goOn()
    }
    cancelLimit = schedule(end, CLARIFY_WAIT_LIMIT_MS)
    onChange = () => {
      if (!isWaiting()) end()
    }
    onChange()
  }
  await new Promise<void>((resolve) =>
    wait(() => parts.some(({ isWaiting }) => isWaiting()), resolve),
  )

  const release = (): void => {
    cancelLimit()
    onChange = () => undefined
    for (const { off } of parts) off()
  }
  // A round that is stopped already is not submitted anyway.
  const going = parts.filter(({ isStopped }) => !isStopped())
  const unsaved = going.flatMap(({ left }) => left('pending', 'failed'))
  if (unsaved.length === 0) release()
  return {
    unsaved,
    onStopped: (listener) => {
      const stopped = () => going.filter(({ isStopped }) => isStopped())
      onChange = () => {
        if (stopped().length === 0) return
        wait(() => stopped().some(({ isWaiting }) => isWaiting()), listener)
      }
      onChange()
      return release
    },
  }
}

export function createClarifyRoundQueues(options: ClarifyRoundQueuesOptions): ClarifyRoundQueues {
  const table = new QueueTable(options)
  const sessions = new Set<RoundSession>()
  return {
    open: (round) => {
      const session = new RoundSession(table, round, (closed) => sessions.delete(closed))
      sessions.add(session)
      return session
    },
    prepareSubmit: (rounds) => prepareSubmit(options, rounds),
    signOut: () => {
      for (const session of [...sessions]) session.close()
      return table.abandon()
    },
    reset: () => {
      sessions.clear()
      table.forget()
    },
  }
}

/** The queues of this tab. */
export const clarifyRoundQueues: ClarifyRoundQueues = createClarifyRoundQueues({
  now: () => Date.now(),
  schedule: (run, delayMs) => {
    const timer = setTimeout(run, delayMs)
    return () => clearTimeout(timer)
  },
  // Both are looked up once per queue, which outlives the page it was made for: what is still to be
  // sent or written then goes where the page would have sent it.
  get send(): ClarifyRoundQueuesOptions['send'] {
    const { put } = api
    return ({ taskId: _taskId, intermediaryNodeRunId, roundId, questionId, answer, on }) => {
      const { selectedOptionIndices, customText, decision, confirmedBasis } = answer
      return put(`/api/clarify/${intermediaryNodeRunId}/draft`, {
        roundId,
        questionId,
        selectedOptionIndices,
        customText,
        decision,
        ...(confirmedBasis ? { confirmedBasis } : {}),
        ifUpdatedAt: on,
      })
    }
  },
  get store(): ClarifyRowStore {
    return { read: readClarifyRows, change: changeClarifyRows }
  },
})

// The queues live in the module, so without this they would reach from one test file into the next.
;(
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for('agent-workflow.vitest.moduleResets')] as
    | Set<() => void>
    | undefined
)?.add(clarifyRoundQueues.reset)
