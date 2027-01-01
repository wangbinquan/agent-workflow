// RFC-750 — the onlooker of the random walk over the clarify answers (design §8.6). It knows what nobody in the walk
// does: every answer that was typed and what it was typed over, everything the server held, and what each page showed
// and was told. After every step it checks
//
//   P1          no answer of the user is gone, unless the user gave it up or was told that it is not kept,
//   P2          no stored answer is replaced by one that was not typed on it, unless somebody chose between the two,
//   P3          a page says "saved" only of what the server has confirmed, as far as the page was told,
//   form        what takes the place of the user's answer comes in a new form, so the next key does not go into it,
//   submitted   what is submitted is what stood in the forms when the user pressed the button,
//   discarded   an answer that was discarded does not turn up on the server later,
//   refused     an answer that was refused is not sent again unless the user says so.
//
// What the RFC accepts is let through and counted.
import type { ClarifyRowsChange, UnconfirmedRow } from '@/lib/clarify/draftStore'
import type { ClarifyRoundView } from '@/lib/clarify/roundQueue'
import {
  NOTHING,
  contentOf,
  isOver,
  valueOf,
  type Content,
  type Held,
  type QueueNotes,
  type Sender,
  type ServerHistory,
  type Shown,
} from './clarifyWalkModel'

/** What is let through: the check, and the number in the list at the end of proposal §3. */
export const EXEMPTIONS = [
  /** This browser could not write it, no save got through either, and the page said so. */
  'P1-1',
  /** Signed out, and everything this browser kept is gone. */
  'P1-3',
  /** The user had emptied a question that was submitted or closed before that was stored. */
  'P1-9',
  /** Stored and submitted, and gone since a repair opened the round again. */
  'P1-14',
  /** A submission replaced an answer that its page had not shown. */
  'P2-11',
  /** The other tab of the same user had stored just what was typed here before. */
  'P2-12',
  /** Discarded, but the round was over and opened again before the last request for it arrived. */
  'discarded-14',
  /** Discarded in a page that was gone before that was carried out. */
  'discarded-15',
] as const
export type Exemption = (typeof EXEMPTIONS)[number]

export interface WalkFailure {
  readonly check: 'P1' | 'P2' | 'P3' | 'form' | 'submitted' | 'discarded' | 'refused' | 'endless'
  readonly message: string
}

/** "Discard this answer", from the click to its end. */
interface Declined {
  readonly queue: QueueNotes
  readonly visit: object
  readonly rowId: string
  /** The number of the server's last change at that moment, or of the one that the page went by. */
  readonly clickedAt: number
  /** The step in which the notice went away. */
  doneAt: number | null
  /** The page was gone before that. */
  left: boolean
}

/** One content that one account typed, or found in this browser, for one question. */
interface TypedAnswer {
  readonly account: string
  readonly roundId: string
  readonly questionId: string
  readonly content: Content
  /**
   * 'wanted': the user has not said anything else since. 'replaced': something was typed over it. 'discarded': the
   * user gave it up. 'passed': it is gone in a way that the RFC accepts.
   */
  state: 'wanted' | 'replaced' | 'discarded' | 'passed'
  /** Where something was typed over it, since it was last typed or chosen. */
  readonly replacedIn: Set<QueueNotes>
  /** It was typed once, so whatever happens to this content happens to this answer. */
  unique: boolean
  /** The number of the change on the server that it, and whatever it was typed over, goes back to. */
  base: number
  /** The server has got it once it holds the content at this number or later. */
  since: number
  arrived: boolean
  /** Everything the form showed below it, down to the answer of the server. */
  readonly seen: Set<Content>
  /** Unconfirmed answers of the same user that it stands for: typed over, or discarded next to it. */
  readonly own: Set<Content>
  /** The change that stored the answer it was typed over. It takes the place of that one next. */
  onTopOf: number | null
  /** Those that were typed over since the user last chose. A refusal of one of them is one of this answer. */
  readonly typedOver: Set<Content>
  /** ... but only for the queue in whose form that was done. Another one knows a row, and not what was under it. */
  typedIn: QueueNotes | null
  everDiscarded: boolean
  everChosen: boolean
  /** The page said that this browser does not keep it. */
  saidUnsaved: boolean
  declined: Declined | null
}

/** What a page showed after a step. */
export interface OpenPage {
  /** Stands for one visit to the round; coming back is another one. */
  readonly visit: object
  readonly queue: QueueNotes
  readonly view: ClarifyRoundView
  /** What it showed one step earlier. null: it has just been opened. */
  readonly before: ClarifyRoundView | null
  /** The question with which the user did something in this step. */
  readonly touched: string | null
}

/** A question about to be submitted, and what its page had shown and learned by then. */
export interface SubmittedQuestion {
  readonly questionId: string
  readonly content: Content
  /** What stood in the form when the user pressed the button. */
  readonly clicked: Content
  readonly forms: ReadonlySet<Content>
  readonly notices: ReadonlySet<Content>
  /** The number of the change on the server that the page goes by. */
  readonly goesBy: number
  /** "Submit anyway" was pressed with this question on the list. */
  readonly anyway: boolean
  /** Typed so late that nothing asked for storing it first (design §5.5 step 2). */
  readonly fresh: boolean
  /** ... but by then the page had compared it with everything up to this change, and had to stop where they differ. */
  readonly compared: number
}

export interface WalkBrowser {
  rows(roundId: string): UnconfirmedRow[]
  /** What this account would be shown if it opened the round now: with the latest round, and with what a tab has. */
  reopen(
    account: string,
    roundId: string,
  ): Promise<readonly { readonly view: ClarifyRoundView; readonly shown: Shown }[]>
}

/** Which answers one account must not send again from one tab, without the user having said so. */
interface Refusals {
  /** By question. An older answer of another tab is one of them although nobody has asked the server about it. */
  contents: Map<string, Set<Content>>
  /** Those that the server has refused. What is typed over one of them is refused with it. */
  byServer: Map<string, Set<Content>>
  /** All rows that this tab has written or read. One that the other tab has written since holds the answer anew. */
  readonly rows: Set<string>
  /** The last write of these queues failed, so a mark on a row may be missing. */
  readonly marksLostBy: Set<QueueNotes>
}

/** Whose answers, and to which round. */
interface Place {
  readonly account: string
  readonly roundId: string
}

function shows(view: ClarifyRoundView, questionId: string, content: Content): boolean {
  const question = view.questions[questionId]
  if (question === undefined) return false
  return [question, ...question.notices].some(({ answer }) => contentOf(answer) === content)
}

export class ClarifyWalkWatcher {
  /** The step of the walk. */
  step = 0
  /** The first one; the walk ends with it. */
  failure: WalkFailure | null = null
  readonly passed: Record<Exemption, number>
  private readonly answers = new Map<string, TypedAnswer>()
  private readonly refusals = new Map<string, Refusals>()

  constructor(private readonly history: ServerHistory) {
    this.passed = Object.fromEntries(EXEMPTIONS.map((one) => [one, 0])) as Record<Exemption, number>
  }

  fail(check: WalkFailure['check'], message: string): void {
    this.failure ??= { check, message }
  }

  // --- what the user does ---

  /** `content` is typed where the form shows `over`. `isNew`: nobody has typed that before. */
  typed(
    queue: QueueNotes,
    questionId: string,
    over: Content,
    content: Content,
    isNew: boolean,
  ): void {
    const notes = queue.of(questionId)
    const isKnown = this.find(queue, questionId, content) !== undefined
    const answer = this.answerOf(queue, questionId, content)
    answer.unique = isNew && !isKnown
    const below = this.typedOverBy(queue, this.find(queue, questionId, over))
    answer.typedOver.clear()
    answer.typedIn = queue
    if (notes.own !== null) {
      for (const earlier of [over, ...below]) if (earlier !== content) answer.typedOver.add(earlier)
    }
    // Going back to what the server holds is done at once, unless something typed in between may still arrive there.
    const mayBeOvertaken = [...answer.typedOver].some(
      (earlier) =>
        notes.mayArrive(earlier) && this.find(queue, questionId, earlier)?.unique === true,
    )
    this.standOn(queue, questionId, answer, over)
    if (mayBeOvertaken) answer.since += 1
    this.allow(queue, questionId, content)
  }

  /** "Use this answer" is pressed. */
  choosing(queue: QueueNotes, questionId: string, content: Content): void {
    const answer = this.answerOf(queue, questionId, content)
    answer.everChosen = true
    answer.typedOver.clear()
    this.allow(queue, questionId, content)
  }

  /** ... and the form shows it, where it showed `over` before. */
  chose(queue: QueueNotes, questionId: string, over: Content, content: Content): void {
    const answer = this.answerOf(queue, questionId, content)
    const notes = queue.of(questionId)
    // Without a draft on the server, nothing that either of the two was typed on exists any more (design §5.4). A round
    // from before the first draft does not say that.
    const { state, version, serial } = notes.goesBy
    if (notes.own !== null && state === 'none' && version !== null) notes.base = serial
    this.standOn(queue, questionId, answer, over)
  }

  /** "Discard this answer" is pressed. */
  declining(
    queue: QueueNotes,
    visit: object,
    questionId: string,
    rowId: string,
    content: Content,
  ): void {
    const answer = this.giveUp(queue, questionId, content)
    const { said, own: form } = queue.of(questionId)
    answer.declined = {
      queue,
      visit,
      rowId,
      // Where a round has just denied the draft that the page shows, the page is still asking which of the two is right.
      clickedAt: said?.state === 'draft' ? said.serial : this.history.serial,
      doneAt: null,
      left: false,
    }
    if (form !== null) this.standFor(this.answerOf(queue, questionId, form), answer)
  }

  /** "Got it", and "Discard changes" for one question. */
  giveUp(queue: QueueNotes, questionId: string, content: Content): TypedAnswer {
    const answer = this.answerOf(queue, questionId, content)
    answer.state = 'discarded'
    answer.everDiscarded = true
    for (const earlier of answer.own) {
      this.answerOf(queue, questionId, earlier).everDiscarded = true
    }
    return answer
  }

  /** "Discard changes" brought `content` back into the form, where `over` was. `isHeld`: this browser had it by then. */
  restored(
    queue: QueueNotes,
    questionId: string,
    over: Content,
    content: Content,
    isHeld: boolean,
  ): void {
    const notes = queue.of(questionId)
    const answer = this.answerOf(queue, questionId, content)
    // What it takes the place of may have been sent, and be on the server. Then it goes out itself.
    if (over !== content) {
      this.standFor(answer, this.answerOf(queue, questionId, over))
      this.allow(queue, questionId, content)
    }
    notes.own = notes.knows(content) ? null : content
    if (notes.own === null) return
    // That takes back what was typed over it here, not in the other tab. After a sign-out there nothing is in this
    // browser any more, and it can only be written again (proposal §3, item 3).
    answer.replacedIn.delete(queue)
    const isBack = isHeld && answer.replacedIn.size === 0
    if (answer.state === 'replaced' && isBack) answer.state = 'wanted'
    this.allow(queue, questionId, content)
  }

  signedOut(): void {
    for (const answer of this.answers.values()) {
      if (answer.state === 'wanted' && !this.hasArrived(answer)) this.pass(answer, 'P1-3')
    }
  }

  /** The array of an older version has become rows. */
  found(roundId: string, rows: readonly UnconfirmedRow[]): void {
    for (const { questionId, answer, userId, editedAt } of rows) {
      if (editedAt !== 0 || userId === null) continue
      const place = { account: userId, roundId }
      const content = contentOf(answer)
      if (this.find(place, questionId, content) !== undefined) continue
      const known = this.answerOf(place, questionId, content)
      known.state = 'wanted'
      known.unique = true
      known.seen.add(NOTHING)
    }
  }

  // --- what the queues do, and hear ---

  /** A queue takes up what this browser holds, because its page is opened or because the user tries again. */
  read(queue: QueueNotes, rows: readonly UnconfirmedRow[]): void {
    const refusals = this.refusalsOf(queue)
    const { contents: before, byServer: beforeByServer, marksLostBy } = refusals
    refusals.contents = new Map()
    refusals.byServer = new Map()
    for (const { id, questionId, answer, sent, refused, editedAt } of rows) {
      const content = contentOf(answer)
      const notes = queue.of(questionId)
      // Of several rows with the same answer the latest one goes on (design §3.1), also if it could not be written.
      const isMerged = [...rows, ...queue.unwritten].some(
        (row) =>
          row.questionId === questionId &&
          row.editedAt > editedAt &&
          contentOf(row.answer) === content,
      )
      // What the user is typing just now goes out as usual, whatever the other tab has marked (design §5.2).
      const isBeingTyped = notes.own === content && notes.byUser && !notes.mayArrive(content)
      // The mark is what a later visit goes by. Without it the answer goes out once more, and that is right only if
      // the mark could not be written.
      const wasRefused = refusals.rows.has(id) && before.get(questionId)?.has(content) === true
      if (!isMerged && ((refused && !isBeingTyped) || (wasRefused && marksLostBy.size === 0))) {
        const byServer = beforeByServer.get(questionId)?.has(content) === true
        this.refuse(queue, questionId, content, byServer)
      }
      refusals.rows.add(id)
      if (refused) queue.marked.add(id)
      if (queue.rows.has(id)) continue
      queue.rows.add(id)
      for (const earlier of [...sent, answer]) notes.sent(contentOf(earlier))
    }
    for (const other of marksLostBy) if (other !== queue) marksLostBy.delete(other)
  }

  /** A queue has written: new rows, and marks. */
  wrote(queue: QueueNotes, { add = [], refuse = [] }: ClarifyRowsChange): void {
    const refusals = this.refusalsOf(queue)
    queue.unwritten = []
    for (const { id, refused } of add) {
      queue.rows.add(id)
      refusals.rows.add(id)
      if (refused) queue.marked.add(id)
    }
    for (const id of refuse) queue.marked.add(id)
    refusals.marksLostBy.delete(queue)
  }

  /** `rows`: what this browser goes on holding. */
  couldNotWrite(
    queue: QueueNotes,
    { add = [], remove = [], refuse = [], onlyWith }: ClarifyRowsChange,
    rows: readonly UnconfirmedRow[],
  ): void {
    this.refusalsOf(queue).marksLostBy.add(queue)
    for (const id of refuse) queue.marked.add(id)
    // "Use this answer" leaves everything as it was when it fails.
    if (onlyWith !== undefined) return
    queue.unwritten = add
    for (const { id, questionId, answer } of rows) {
      if (!remove.includes(id)) continue
      queue.leftOver.add(id)
      const known = this.find(queue, questionId, contentOf(answer))
      const isWanted = known?.state === 'wanted' && !this.hasArrived(known)
      if (known === undefined || !isWanted || this.isEmptiedTooLate(known)) queue.settled.add(id)
    }
  }

  sending(queue: QueueNotes, questionId: string, content: Content): void {
    const notes = queue.of(questionId)
    const isDiscarding = this.stillDeclined(queue, questionId).length > 0
    notes.isRewrite = isDiscarding && content !== notes.own && notes.lastHeld(content) > 0
    notes.sent(content)
    const answer = this.find(queue, questionId, content)
    if (answer?.unique !== true || notes.knows(content)) return
    if (isDiscarding || this.isOfUser(queue, answer, notes.goesBy)) return
    const refusals = this.refusalsOf(queue)
    const again = [content, ...this.typedOverBy(queue, answer)].find((earlier) => {
      const refused = earlier === content ? refusals.contents : refusals.byServer
      return (
        refused.get(questionId)?.has(earlier) === true &&
        this.find(queue, questionId, earlier)?.unique === true
      )
    })
    if (again === undefined) return
    this.fail(
      'refused',
      `tab ${queue.tab} sends ${content} for ${queue.roundId}/${questionId}, after ${again} was refused`,
    )
  }

  /** The reply to a save on that version: stored. `held`: what the server held then. */
  saved(
    queue: QueueNotes,
    questionId: string,
    content: Content,
    on: number | null,
    held: Held,
  ): void {
    const notes = queue.of(questionId)
    notes.answered(content)
    notes.hear(on, held)
    if (!this.isInForm(queue, questionId, content)) return
    notes.saveFirst = false
    // Nothing that was sent before can land any more. So what is typed on top does not go on from that (design §3.1).
    const onTop = notes.own === content ? undefined : this.find(queue, questionId, notes.own!)
    if (onTop === undefined || onTop.base >= held.serial) return
    onTop.own.clear()
    onTop.onTopOf = held.serial
  }

  /** The reply to a save on that version: refused, because the server holds something else. */
  refused(
    queue: QueueNotes,
    questionId: string,
    content: Content,
    on: number | null,
    held: Held,
  ): void {
    const notes = queue.of(questionId)
    // A closed round keeps its versions. So the page cannot tell which was first, and stays with "closed" (design §5.1).
    const { goesBy } = notes
    const staysClosed =
      goesBy.state === 'closed' && held.state === 'draft' && held.version === goesBy.version
    notes.answered(content)
    notes.hear(on, held)
    // That says nothing about an answer of the user.
    if (notes.isRewrite) return
    const form = this.isInForm(queue, questionId, content) ? notes.own : null
    // The user's own earlier answer. This one goes out again, on the version of that (design §4, row 7).
    if (this.isOfUser(queue, this.find(queue, questionId, form ?? content), held)) return
    if (form !== null) {
      notes.compared = notes.goesBy.serial
      if (held.content === form) return
      // The user has seen what the server holds, and typed or chosen this on top of it. The request is an earlier one.
      if (this.isSeen(queue, questionId, held, notes.base)) return
    }
    // A question that takes nothing any more is not marked: a repair may open the round again.
    if (staysClosed || isOver(notes.goesBy)) return
    // Where the server holds just this, it may be stored once more (design §4, row 5).
    if (held.content !== content) this.refuse(queue, questionId, content, true)
    if (form !== null) this.refuse(queue, questionId, form, true)
  }

  /**
   * `held` is not later than change `base`, or the same again: a round that was closed and opened again still holds
   * the same draft, and one that was answered holds none, as before the first.
   */
  private isSeen(queue: QueueNotes, questionId: string, held: Held, base: number): boolean {
    if (held.serial <= base) return true
    const before = this.history
      .heldOf(queue.roundId, questionId)
      .filter(({ serial }) => serial <= base)
      .at(-1)
    if (before === undefined || before.state !== held.state) return false
    return held.state === 'none' || (held.state === 'draft' && before.version === held.version)
  }

  /** The reply to a save: something else, or none. `awaiting`: the round took no answers, and the page asks for it. */
  failed(queue: QueueNotes, questionId: string, content: Content, awaiting: boolean): void {
    const notes = queue.of(questionId)
    if (!this.isInForm(queue, questionId, content)) return
    notes.saveFirst = awaiting ? notes.saveFirst || null : true
    if (content === notes.own) notes.compared = notes.goesBy.serial
  }

  // --- what the server does ---

  /** It stored `content` for this queue, where it held `before`. */
  stored(
    queue: QueueNotes,
    from: Sender,
    questionId: string,
    content: Content,
    before: Held,
  ): void {
    if (before.state !== 'draft' || before.content === content) return
    if (this.wasGivenUp(queue, questionId, before)) return
    const answer = this.find(queue, questionId, content)
    if (before.owner === queue.account && answer?.own.has(before.content) === true) {
      if (before.from !== null && before.from.tab !== from.tab) this.passed['P2-12'] += 1
      return
    }
    if (answer?.seen.has(before.content) === true) return
    this.fail(
      'P2',
      `tab ${from.tab} replaced ${before.content} of '${before.owner}' with ${content} in ` +
        `${queue.roundId}/${questionId}, and it was not typed on that`,
    )
  }

  /** It took a submission of this queue, where it held `before`. */
  submitted(queue: QueueNotes, question: SubmittedQuestion, before: Held): void {
    const { questionId, content, clicked, forms, notices, goesBy, anyway, compared } = question
    if (content !== clicked) {
      this.fail(
        'submitted',
        `tab ${queue.tab} submitted ${content} for ${queue.roundId}/${questionId}, and ${clicked} ` +
          `stood there when the user pressed the button`,
      )
    }
    if (before.state !== 'draft' || before.content === content) return
    const answer = this.find(queue, questionId, content)
    if (forms.has(before.content) || answer?.seen.has(before.content) === true) return
    if (this.isOfUser(queue, answer, before) || this.wasGivenUp(queue, questionId, before)) return
    const fresh = question.fresh && compared < before.serial
    if (notices.has(before.content) || goesBy < before.serial || anyway || fresh) {
      this.passed['P2-11'] += 1
      return
    }
    this.fail(
      'P2',
      `tab ${queue.tab} submitted ${content} over ${before.content} of '${before.owner}' in ` +
        `${queue.roundId}/${questionId}, which it knew and had not shown`,
    )
  }

  /** A repair is about to open the round again. */
  repairing(roundId: string): void {
    const { held } = this.history.latest(roundId)
    for (const answer of this.answers.values()) {
      if (answer.roundId !== roundId || answer.state !== 'wanted') continue
      const now = held[answer.questionId]
      if (now?.state === 'submitted' && now.content === answer.content && this.hasArrived(answer)) {
        this.passed['P1-14'] += 1
      }
    }
  }

  // --- the checks after a step ---

  /** One page. `rows`: what this browser holds of its round. */
  look(page: OpenPage, rows: readonly UnconfirmedRow[]): void {
    const { queue, view, before, touched } = page
    for (const [questionId, question] of Object.entries(view.questions)) {
      const notes = queue.of(questionId)
      const form = contentOf(question.answer)
      const was = before?.questions[questionId]
      if (
        was !== undefined &&
        notes.own !== null &&
        questionId !== touched &&
        question.formKey === was.formKey &&
        form !== contentOf(was.answer)
      ) {
        this.fail(
          'form',
          `the form of ${queue.roundId}/${questionId} in tab ${queue.tab} went from ` +
            `${contentOf(was.answer)} to ${form}, and it is still the same form`,
        )
      }
      if (view.status.kind === 'saved' && question.editable) this.checkSaved(page, questionId, rows)

      // Typed back to what the server is known to hold, it still goes out if something typed in between may arrive. Its
      // row tells, and so does a notice of an earlier answer: the other tab may have stored the same and deleted the row.
      const isKept = rows.some(
        (row) =>
          row.questionId === questionId &&
          queue.rows.has(row.id) &&
          !queue.leftOver.has(row.id) &&
          !queue.marked.has(row.id) &&
          contentOf(row.answer) === form,
      )
      // While a discarded answer is replaced on the server, the form shows what is being put back. The notice next to
      // it tells: it does not call itself an earlier answer then.
      const isOwn =
        question.editable &&
        (isKept || question.notices.length > 0 || !notes.knows(form)) &&
        question.notices.every(({ kind }) => kind === 'earlier')
      const own = isOwn ? form : null
      if (questionId === touched) notes.byUser = true
      else if (was === undefined || form !== contentOf(was.answer)) notes.byUser = false
      if (own === null) {
        notes.saveFirst = false
      } else if (questionId !== touched && (was === undefined || own !== notes.own)) {
        // It was there when the page was opened, or came without the user: it has to be stored before it is submitted.
        // Not so if it was typed while the server held the same, and now holds something else.
        notes.saveFirst = !notes.byUser
        // The user may have chosen the same answer in the other tab, on what the server holds since. Then this browser
        // keeps that one, unless it could not be read.
        if (own !== notes.own || !view.readFailed) {
          // Where the round shows the same content, it goes out on the version of that from then on (design §4, row 5).
          if (notes.knows(own)) notes.foundAt.set(own, notes.lastHeld(own))
          const found = notes.foundAt.get(own) ?? 0
          notes.base = Math.max(found, this.find(queue, questionId, own)?.base ?? 0)
        }
      }
      notes.own = own

      for (const { kind, busy, answer } of question.notices) {
        if (!busy && kind !== 'read-only') this.refuse(queue, questionId, contentOf(answer), false)
      }
    }
  }

  private checkSaved(
    { queue, view }: OpenPage,
    questionId: string,
    rows: readonly UnconfirmedRow[],
  ): void {
    const notes = queue.of(questionId)
    const where = `${queue.roundId}/${questionId} in tab ${queue.tab}`
    const form = contentOf(view.questions[questionId]!.answer)
    if (!notes.knows(form)) {
      this.fail(
        'P3',
        `"saved", but the form of ${where} shows ${form}, and the last the page was told is ` +
          notes.goesBy.content,
      )
    }
    for (const row of rows) {
      if (row.questionId !== questionId || row.userId !== queue.account) continue
      const content = contentOf(row.answer)
      const answer = this.find(queue, questionId, content)
      if (!queue.rows.has(row.id) || answer?.state !== 'wanted' || this.hasArrived(answer)) continue
      if (notes.knows(content) || shows(view, questionId, content)) continue
      // Dealt with already, only the row could not be deleted.
      if (queue.settled.has(row.id)) continue
      this.fail('P3', `"saved", but ${where} does not show ${content}, which this browser keeps`)
    }
  }

  /** The answers of the user, wherever they are by now. */
  async checkAnswers(pages: readonly OpenPage[], browser: WalkBrowser): Promise<void> {
    for (const answer of [...this.answers.values()]) {
      this.followDeclined(answer, pages)
      if (answer.state !== 'wanted' || this.hasArrived(answer)) continue
      const { account, roundId, questionId, content } = answer
      const isKept = this.rowsOf(answer, browser).some((row) => contentOf(row.answer) === content)
      const showing = pages.filter(
        ({ queue, view }) =>
          queue.account === account &&
          queue.roundId === roundId &&
          shows(view, questionId, content),
      )
      if (isKept) answer.saidUnsaved = false
      else if (showing.some(({ view }) => view.status.kind === 'error')) answer.saidUnsaved = true
      if (showing.length > 0) continue

      const hidden = isKept ? await this.hiddenAfterReopening(answer, browser) : null
      if (isKept && hidden === null) continue
      if (this.isEmptiedTooLate(answer)) this.pass(answer, 'P1-9')
      else if (!isKept && answer.saidUnsaved) this.pass(answer, 'P1-1')
      else {
        this.fail(
          'P1',
          `${content} of '${account}' for ${roundId}/${questionId} ` +
            (hidden === null
              ? 'is neither on the server nor in this browser'
              : `is in this browser, but opening the round as of change ${hidden.serial} does not show it`),
        )
      }
    }
  }

  /** Whoever opens the round now must see it. null: so it is; otherwise the round with which it is not shown. */
  private async hiddenAfterReopening(
    { account, roundId, questionId, content }: TypedAnswer,
    browser: WalkBrowser,
  ): Promise<Shown | null> {
    const visits = await browser.reopen(account, roundId)
    const blind = visits.find(
      ({ view, shown }) =>
        // With a round that has the same content, the page takes it for stored.
        !shows(view, questionId, content) && shown.held[questionId]?.content !== content,
    )
    return blind?.shown ?? null
  }

  private followDeclined(answer: TypedAnswer, pages: readonly OpenPage[]): void {
    const { declined, questionId } = answer
    if (declined === null || declined.doneAt !== null || declined.left) return
    const page = pages.find(({ visit }) => visit === declined.visit)
    if (page === undefined) {
      declined.left = true
      return
    }
    const notice = page.view.questions[questionId]?.notices.find(
      ({ rowId }) => rowId === declined.rowId,
    )
    if (notice === undefined) declined.doneAt = this.step
    // It did not go through, and the page says so.
    else if (!notice.busy) answer.declined = null
  }

  /** Once every request has its answer. */
  checkDiscarded(browser: WalkBrowser): void {
    for (const answer of this.answers.values()) {
      const { declined, account, roundId, questionId, content } = answer
      if (declined === null || !answer.unique || answer.everChosen) continue
      const all = this.history.heldOf(roundId, questionId)
      const now = all.at(-1)
      if (now?.state !== 'draft' || now.content !== content || now.owner !== account) continue
      const wasOver = all.some((held) => held.serial > declined.clickedAt && held.state !== 'draft')
      if (declined.left || wasOver) {
        this.passed[declined.left ? 'discarded-15' : 'discarded-14'] += 1
        answer.declined = null
        continue
      }
      if (declined.doneAt === null) continue
      // The answer that stood in the form knows it for the user's own, and takes its place as soon as it gets through.
      const inForm = declined.queue.of(questionId).own
      const isKnown =
        this.rowsOf(answer, browser).some(({ sent }) =>
          sent.some((earlier) => contentOf(earlier) === content),
        ) ||
        [...this.answers.values()].some(
          (other) =>
            other.account === account &&
            other.roundId === roundId &&
            other.questionId === questionId &&
            (other.own.has(content) || other.onTopOf === now.serial) &&
            (other.state === 'wanted' || other.state === 'passed' || other.content === inForm) &&
            !this.hasArrived(other),
        )
      // The other tab still had it in its form, and sent it again later.
      const { from } = now
      const isOfOtherTab =
        from !== null && from.tab !== declined.queue.tab && from.sentAt > declined.doneAt
      if (isKnown || isOfOtherTab) continue
      this.fail('discarded', `the server holds ${content} for ${roundId}/${questionId}`)
    }
  }

  // --- the answers ---

  private find(
    { account, roundId }: Place,
    questionId: string,
    content: Content,
  ): TypedAnswer | undefined {
    return this.answers.get(`${account} ${roundId} ${questionId} ${content}`)
  }

  private answerOf({ account, roundId }: Place, questionId: string, content: Content): TypedAnswer {
    return valueOf(this.answers, `${account} ${roundId} ${questionId} ${content}`, () => ({
      account,
      roundId,
      questionId,
      content,
      state: 'replaced',
      replacedIn: new Set(),
      unique: false,
      base: 0,
      since: 0,
      arrived: false,
      seen: new Set(),
      own: new Set(),
      onTopOf: null,
      typedOver: new Set(),
      typedIn: null,
      everDiscarded: false,
      everChosen: false,
      saidUnsaved: false,
      declined: null,
    }))
  }

  /** From now on this is the user's answer, in the form that showed `over`. */
  private standOn(queue: QueueNotes, questionId: string, answer: TypedAnswer, over: Content): void {
    const notes = queue.of(questionId)
    const below = this.find(queue, questionId, over)
    for (const content of [over, ...(below?.seen ?? [])]) answer.seen.add(content)
    for (const content of below?.own ?? []) answer.own.add(content)
    // One that is still being discarded is remembered by whatever is in the form by then (design §5.4).
    for (const other of this.stillDeclined(queue, questionId)) this.standFor(answer, other)
    if (notes.own !== null) answer.own.add(over)
    else notes.base = notes.lastHeld(over)
    if (below?.state === 'wanted') below.state = 'replaced'
    below?.replacedIn.add(queue)
    answer.replacedIn.clear()
    answer.state = 'wanted'
    answer.base = notes.base
    answer.since = notes.base
    answer.arrived = false
    answer.saidUnsaved = false
    // Discarded in the other tab, it is still carried out there.
    if (answer.declined?.queue === queue) answer.declined = null
  }

  private hasArrived(answer: TypedAnswer): boolean {
    const { roundId, questionId, content, since } = answer
    answer.arrived ||= this.history
      .heldOf(roundId, questionId)
      .some((held) => held.serial >= since && held.content === content)
    return answer.arrived
  }

  /** The user has emptied a question that was submitted or closed before that was stored (proposal §3, item 9). */
  private isEmptiedTooLate({ roundId, questionId, content }: TypedAnswer): boolean {
    return content === NOTHING && this.history.heldOf(roundId, questionId).some(isOver)
  }

  private pass(answer: TypedAnswer, exemption: Exemption): void {
    answer.state = 'passed'
    this.passed[exemption] += 1
  }

  /** What this browser holds of the same user for the same question. */
  private rowsOf(
    { account, roundId, questionId }: TypedAnswer,
    browser: WalkBrowser,
  ): UnconfirmedRow[] {
    return browser
      .rows(roundId)
      .filter((row) => row.userId === account && row.questionId === questionId)
  }

  private wasGivenUp(queue: QueueNotes, questionId: string, { owner, content }: Held): boolean {
    return owner === queue.account && this.find(queue, questionId, content)?.everDiscarded === true
  }

  /** The server holds something of the same user that `answer` was typed on, or stands for. */
  private isOfUser(
    { account }: QueueNotes,
    answer: TypedAnswer | undefined,
    { state, owner, content }: Held,
  ): boolean {
    if (state !== 'draft' || owner !== account || answer === undefined) return false
    return answer.own.has(content) || answer.seen.has(content)
  }

  /** The save under way is one of the answer in the form, or of one that it was typed over. */
  private isInForm(queue: QueueNotes, questionId: string, content: Content): boolean {
    const { own, isRewrite } = queue.of(questionId)
    if (own === null || isRewrite) return false
    return (
      own === content ||
      this.typedOverBy(queue, this.find(queue, questionId, own)).includes(content)
    )
  }

  private typedOverBy(queue: QueueNotes, answer: TypedAnswer | undefined): Content[] {
    return answer?.typedIn === queue ? [...answer.typedOver] : []
  }

  /** What the user has discarded there, and the page has not carried out yet. */
  private stillDeclined(queue: QueueNotes, questionId: string): TypedAnswer[] {
    return [...this.answers.values()].filter(
      ({ declined, questionId: id }) =>
        declined !== null &&
        declined.doneAt === null &&
        declined.queue === queue &&
        id === questionId,
    )
  }

  /** `answer` takes the place of the unconfirmed `other`, and of everything that one stood for. */
  private standFor(answer: TypedAnswer, other: TypedAnswer): void {
    for (const content of [other.content, ...other.own]) answer.own.add(content)
  }

  // --- the refused ones ---

  /** They stay when the tab is reloaded, like the marks in this browser. */
  private refusalsOf({ tab, account, roundId }: QueueNotes): Refusals {
    return valueOf(this.refusals, `${tab} ${account} ${roundId}`, () => ({
      contents: new Map(),
      byServer: new Map(),
      rows: new Set(),
      marksLostBy: new Set(),
    }))
  }

  private refuse(queue: QueueNotes, questionId: string, content: Content, byServer: boolean): void {
    const refusals = this.refusalsOf(queue)
    for (const refused of byServer ? [refusals.contents, refusals.byServer] : [refusals.contents]) {
      valueOf(refused, questionId, () => new Set()).add(content)
    }
  }

  /** The user has said it anew. */
  private allow(queue: QueueNotes, questionId: string, content: Content): void {
    const { contents, byServer } = this.refusalsOf(queue)
    for (const refused of [contents, byServer]) refused.get(questionId)?.delete(content)
  }
}
