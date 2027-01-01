// RFC-750 — the memory of the random walk over the clarify answers (design §8.6): answers as the checks compare them,
// everything the server has held so far, and what each save queue was told of it. The code under test sees none of it.
import {
  normalizeClarifyDecision,
  type ClarifyDraftValue,
  type ClarifyRound,
} from '@agent-workflow/shared'
import type { UnconfirmedRow } from '@/lib/clarify/draftStore'

/** An answer as the pages compare it (`answersEqual`): the same content is the same answer. */
export type Content = string

export function contentOf(answer: Partial<ClarifyDraftValue>): Content {
  const { selectedOptionIndices = [], customText = '', decision, confirmedBasis = null } = answer
  return JSON.stringify([
    [...selectedOptionIndices].sort((a, b) => a - b),
    customText,
    normalizeClarifyDecision(decision) ?? null,
    confirmedBasis,
  ])
}

/** No answer at all. */
export const NOTHING = contentOf({})

export function valueOf<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const known = map.get(key)
  if (known !== undefined) return known
  const created = create()
  map.set(key, created)
  return created
}

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

/** Where a request came from. */
export interface Sender {
  readonly tab: number
  /** The step of the walk in which it was sent. */
  readonly sentAt: number
}

/** What the server held of one question from some moment on. */
export interface Held {
  /** The number of that change; every change on the server has a higher one than those before it. */
  readonly serial: number
  /** 'closed': the round was closed, and this question had not been submitted. */
  readonly state: 'none' | 'draft' | 'submitted' | 'closed'
  /** `NOTHING` where there is no answer. */
  readonly content: Content
  readonly version: number | null
  readonly owner: string | null
  /** The request that brought it; null: it was none of the two tabs. */
  readonly from: Sender | null
}

export function isOver({ state }: Held): boolean {
  return state === 'submitted' || state === 'closed'
}

/**
 * One of the two has a draft and the other has none, and their times do not show which is later. The page goes by what
 * it knew before, and asks for the round once more (design §12, item 51).
 */
export function isUnclear(now: Held, before: Held): boolean {
  if (now.version === null || before.version === null) return false
  if (now.state === 'none') return before.state === 'draft' && now.version === before.version
  return before.state === 'none' && now.version <= before.version
}

/** A round as the server showed it from some moment on. */
export interface Shown {
  readonly serial: number
  readonly round: ClarifyRound
  readonly held: Readonly<Record<string, Held>>
}

function heldIn(round: ClarifyRound, questionId: string): Omit<Held, 'serial' | 'from'> {
  const attribution = round.answerAttributions?.[questionId]
  const known = { version: attribution?.updatedAt ?? null, owner: attribution?.userId ?? null }
  const submitted = round.answers?.find((answer) => answer.questionId === questionId)
  if (submitted !== undefined)
    return { ...known, state: 'submitted', content: contentOf(submitted) }
  const draft = round.draftAnswers?.[questionId]
  const content = contentOf(draft ?? {})
  if (round.status !== 'awaiting_human') return { ...known, state: 'closed', content }
  return { ...known, state: draft === undefined ? 'none' : 'draft', content }
}

function isSame(a: Omit<Held, 'serial' | 'from'>, b: Omit<Held, 'serial' | 'from'>): boolean {
  return (
    a.state === b.state && a.content === b.content && a.version === b.version && a.owner === b.owner
  )
}

/** Everything the server has held, one entry per change. */
export class ServerHistory {
  /** The number of its last change. */
  serial = 0
  highestVersion = 0
  private readonly rounds = new Map<string, Shown[]>()
  private readonly questions = new Map<string, Held[]>()

  /** The round after the server did something. `from`: the request that it did it for. */
  record(round: ClarifyRound, from: Sender | null): Shown {
    const all = this.shownOf(round.id)
    const last = all.at(-1)
    const serial = this.serial + 1
    const held: Record<string, Held> = {}
    for (const { id } of round.questions) {
      const now = { ...heldIn(round, id), serial, from }
      const before = last?.held[id]
      held[id] = before !== undefined && isSame(before, now) ? before : now
    }
    const news = Object.entries(held).filter(([, now]) => now.serial === serial)
    if (last !== undefined && last.round.status === round.status && news.length === 0) return last

    this.serial = serial
    for (const [id, now] of news) {
      this.heldOf(round.id, id).push(now)
      this.highestVersion = Math.max(this.highestVersion, now.version ?? 0)
    }
    const shown = { serial, round, held }
    all.push(shown)
    return shown
  }

  /**
   * The round as a request gets it that the server began to read at `begun` and has read to the end only now: the times
   * of the questions are what it reads last. A draft goes out with its own time.
   */
  readSince({ serial, round: before, held: then }: Shown): Shown {
    const times = Object.entries(this.latest(before.id).round.answerAttributions ?? {})
    const answerAttributions = Object.fromEntries(
      times.map(([id, now]) => {
        const own = before.draftAnswers?.[id] && before.answerAttributions?.[id]?.updatedAt
        return [id, { ...now, updatedAt: own ?? now.updatedAt }]
      }),
    )
    const round = { ...before, answerAttributions }
    const held = Object.fromEntries(
      Object.entries(then).map(([id, was]) => [id, { ...was, ...heldIn(round, id) }]),
    )
    return { serial, round, held }
  }

  /** The round at all times, the oldest first. */
  shownOf(roundId: string): Shown[] {
    return valueOf(this.rounds, roundId, () => [])
  }

  latest(roundId: string): Shown {
    const shown = this.shownOf(roundId).at(-1)
    if (shown === undefined) throw new Error(`the walk has no round '${roundId}'`)
    return shown
  }

  /** What it held of one question, the oldest first. */
  heldOf(roundId: string, questionId: string): Held[] {
    return valueOf(this.questions, `${roundId} ${questionId}`, () => [])
  }
}

// ---------------------------------------------------------------------------
// What a save queue was told
// ---------------------------------------------------------------------------

export class QuestionNotes {
  /** The latest of everything it was told, by whichever way. */
  latest: Held
  /**
   * What the server said to a save or a submission of this queue: that there is no draft, or that the question is
   * submitted. Or what the page knew before a round that contradicts it (`isUnclear`). Only a round asked for after
   * that may take its place, so until then the page may show this.
   */
  said: Held | null = null
  /** ... where a submission of this queue is how it knows. It does not ask for a round then, and goes by the next. */
  submission: Held | null = null
  /** The unconfirmed answer of the user in the form, when the page was last looked at. null: it is the server's. */
  own: Content | null = null
  /** The number of the change on the server that `own`, and whatever it was typed over, goes back to. */
  base = 0
  /** Unconfirmed answers that a round has shown as the server's, and the change with which it stored them. */
  readonly foundAt = new Map<Content, number>()
  /** When a save of `own` failed or was refused, the page compared it with everything up to this change. */
  compared = 0
  /** The user has typed or chosen what the form shows. false: it was there already, or came by itself. */
  byUser = false
  /** `own` has to be stored before it is submitted (design §5.1). null: the page is about to find out. */
  saveFirst: boolean | null = false
  /** The save under way stores the server's own answer once more, to get a discarded one out of the way (design §5.4). */
  isRewrite = false
  private readonly told = new Map<Content, number>()
  private readonly unanswered = new Map<Content, number>()

  constructor(held: Held) {
    this.latest = held
    this.tell(held, false)
  }

  /** `certain`: said to a save of this queue, or in a round that was asked for after the last thing it was told so. */
  tell(held: Held, certain: boolean): void {
    this.told.set(held.content, Math.max(held.serial, this.told.get(held.content) ?? 0))
    // "None" with an earlier time than the one it has already (`readSince`) is nothing new to the page.
    const isOldNone =
      held.state === 'none' &&
      this.latest.state === 'none' &&
      (held.version ?? 0) < (this.latest.version ?? 0)
    if (held.serial >= this.latest.serial && !isOldNone) this.latest = held
    if (certain && this.said !== null && held.serial >= this.said.serial) this.said = null
  }

  /** The reply to a save on that version. */
  hear(on: number | null, held: Held): void {
    const { goesBy, said } = this
    this.tell(held, true)
    if (held.state !== 'draft') this.said = held
    // The draft that the page goes by once more. Whether it is still there, only a later round tells.
    else if (goesBy.state === 'draft' && goesBy.version === held.version) this.said = said
    // It counts all the same if the page still goes by the draft that it was sent on, or by the lack of one. Where a
    // round has shown this very draft already, the page does not wait any longer.
    else if (isUnclear(held, goesBy) && said?.version !== held.version) {
      this.said = on === (goesBy.state === 'draft' ? goesBy.version : null) ? held : goesBy
    }
  }

  /** A round shows this. The page asks for another one where it is unclear which of the two is later. */
  show(held: Held, certain: boolean): void {
    // A later draft is news. Not so where the server has refused a save: that may have been after this draft.
    const isLater = held.state === 'draft' && (held.version ?? 0) > (this.goesBy.version ?? 0)
    if (isLater && (this.said === this.submission || this.said?.state === 'draft')) this.said = null
    const { said } = this
    if (said?.state === 'none' && held.state === 'none' && !certain) {
      // It says the same as the server did, and the page does not wait any longer.
      if (held.version === null || held.version < (said.version ?? 0)) return
      this.latest = said
      this.said = null
      return
    }
    const before = said === null && isUnclear(held, this.latest) ? this.latest : null
    this.tell(held, certain)
    this.said ??= before
  }

  /** What the page takes for the server's answer. */
  get goesBy(): Held {
    return this.said ?? this.latest
  }

  /** The server confirmed this content, and the page was told nothing later. */
  knows(content: Content): boolean {
    return this.latest.content === content || this.said?.content === content
  }

  /** The number of the last change with which the server held this content, as far as the queue was told. */
  lastHeld(content: Content): number {
    return this.told.get(content) ?? 0
  }

  /** It went out, or may have been sent by whoever left it in this browser. */
  sent(content: Content): void {
    this.unanswered.set(content, (this.unanswered.get(content) ?? 0) + 1)
  }

  answered(content: Content): void {
    this.unanswered.set(content, (this.unanswered.get(content) ?? 0) - 1)
  }

  /** Typed, and nothing asks for storing it before it is submitted. */
  get isFresh(): boolean {
    return this.own !== null && this.saveFirst !== true
  }

  mayArrive(content: Content): boolean {
    return (this.unanswered.get(content) ?? 0) > 0
  }
}

/** One save queue of one tab: a round, and the account it saves for. */
export class QueueNotes {
  readonly roundId: string
  /** Its tab was reloaded, or another account took over: nothing it still hears changes anything. */
  ended = false
  /** Its last request for the round failed, so the next one its page gets was asked for later than that. */
  nextIsFresh = false
  /** The rows of this browser that it wrote, or that it read when its page was opened. */
  readonly rows = new Set<string>()
  /** Those that it goes by as refused. A mark that the other tab sets later is not one: it does not look. */
  readonly marked = new Set<string>()
  /** Those that it was to delete and could not. It deletes them with its next write. */
  readonly leftOver = new Set<string>()
  /** Those of them that hold nothing the user still waits for. */
  readonly settled = new Set<string>()
  /** What it was to add and could not. */
  unwritten: readonly UnconfirmedRow[] = []
  private readonly questions: Map<string, QuestionNotes>

  constructor(
    readonly tab: number,
    readonly account: string,
    { round, held }: Shown,
  ) {
    this.roundId = round.id
    this.questions = new Map(
      Object.entries(held).map(([questionId, now]) => [questionId, new QuestionNotes(now)]),
    )
  }

  of(questionId: string): QuestionNotes {
    const notes = this.questions.get(questionId)
    if (notes === undefined) throw new Error(`round '${this.roundId}' has no '${questionId}'`)
    return notes
  }

  tell({ held }: Shown, certain: boolean): void {
    for (const [questionId, now] of Object.entries(held)) this.of(questionId).show(now, certain)
  }

  /** Its page is gone. What the next one finds was there before it. */
  left(): void {
    for (const notes of this.questions.values()) notes.byUser = false
  }

  /** Its page has got a round, and it did not ask for a later one: what it was told before that is settled. */
  goesByRounds(): void {
    for (const notes of this.questions.values()) notes.said = null
  }

  /** The server took a submission: the queue starts anew with these questions. */
  submitted(questionIds: readonly string[], { held }: Shown): void {
    this.nextIsFresh = false
    for (const questionId of questionIds) {
      const now = held[questionId]
      if (now === undefined) continue
      const notes = new QuestionNotes(now)
      notes.said = now
      notes.submission = now
      this.questions.set(questionId, notes)
    }
  }
}
