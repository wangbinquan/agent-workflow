// RFC-250 T15-T17, RFC-750 §5 — the unconfirmed answers of one clarify round, on their way to this
// browser and to the server.
//
// One queue serves a round and an account for as long as the tab lives (`roundQueue.ts` keeps
// them). The route and the centralized answer dialog attach to it and leave it again, so neither
// can infer "saved" from a debounce timer or from an older request settling. Rows of this browser
// are written one transaction after the other; saves go out one at a time per question, and each
// names the stored version it was typed on. What becomes of an answer once the server's is known is
// decided in `unconfirmed.ts`.
//
// The rule behind all of it: the page never sends a refused save again by itself, except over an
// echo of the user's own earlier answer and over identical content.

import {
  ClarifyDraftRefusalSchema,
  type ClarifyAnswer,
  type ClarifyDraftValue,
  type ClarifyRound,
} from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import { answersEqual, submittedAnswer } from './answers'
import type {
  ClarifyDraftKey,
  ClarifyRowsChange,
  ClarifyRowsChanged,
  ClarifyRowsRead,
  UnconfirmedRow,
} from './draftStore'
import {
  decideUnconfirmed,
  emptyClarifyAnswer,
  isEmptyClarifyAnswer,
  type ServerHolds,
  type UnconfirmedNext,
} from './unconfirmed'

export interface ClarifyDraftGenerationState {
  latestGeneration: number
  localAckGeneration: number
  latestQuestionGeneration: Readonly<Record<string, number>>
  serverAckGenerationByQuestion: Readonly<Record<string, number>>
  localPending: boolean
  serverPending: boolean
  localError: unknown | null
  serverError: unknown | null
  serverRetryable: boolean
  sealed: boolean
}

export type ClarifyDraftStatus =
  | { kind: 'sealed' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; error: unknown; canRetryLocal: true }
  | {
      kind: 'local-only'
      error: unknown | null
      canRetryServer: boolean
    }

export function projectClarifyDraftStatus(state: ClarifyDraftGenerationState): ClarifyDraftStatus {
  if (state.sealed) return { kind: 'sealed' }

  if (state.latestGeneration > state.localAckGeneration) {
    if (state.localError !== null) {
      return { kind: 'error', error: state.localError, canRetryLocal: true }
    }
    return { kind: 'saving' }
  }

  const serverBehind = Object.entries(state.latestQuestionGeneration).some(
    ([questionId, generation]) =>
      (state.serverAckGenerationByQuestion[questionId] ?? 0) < generation,
  )
  if (!serverBehind) return { kind: 'saved' }
  if (state.serverError !== null || !state.serverPending) {
    return {
      kind: 'local-only',
      error: state.serverError,
      canRetryServer: state.serverRetryable,
    }
  }
  return { kind: 'saving' }
}

/**
 * One conditional save: only if the stored draft still has the version `on`; null: only if none is
 * stored.
 */
export interface ClarifyDraftSave extends ClarifyDraftKey {
  questionId: string
  answer: ClarifyAnswer
  on: number | null
}

/** Another answer of the user to a question, shown next to its form (§5.3). */
export interface ClarifyKeptAnswer {
  rowId: string
  /**
   * Which sentence of §5.3 introduces it. `server-differs`: the form shows the server's answer.
   * `server-none`: the server holds none, the form is empty. `earlier`: the form shows a later
   * unconfirmed answer of the user. `read-only`: the question is submitted or its round closed, so
   * the notice can only be dismissed.
   */
  kind: 'server-differs' | 'server-none' | 'earlier' | 'read-only'
  answer: ClarifyAnswer
  /** One of its buttons was pressed and is still being carried out. */
  busy: boolean
  /** That did not go through: "try again". */
  failed: boolean
}

/** What the page shows of one question. */
export interface ClarifyQuestionDraft {
  answer: ClarifyAnswer
  /**
   * Belongs into the key of the question's form. It changes when the answer in the form makes way
   * for another one in front of the user, and when the form closes (§5.2). If the focus is in the
   * question, the page takes it out of the form in that same step; otherwise the next key goes into
   * somebody else's answer.
   */
  formKey: string
  /** false: submitted, or its round closed. */
  editable: boolean
  notices: ClarifyKeptAnswer[]
}

/**
 * How long a page waits for this browser and the signed-in user, a submission for the saves it
 * needs, and whoever says what has changed for the rest of it.
 */
export const CLARIFY_WAIT_LIMIT_MS = 5_000

/**
 * `flushServer` rejects with it instead of waiting for a choice of the user: the server holds another
 * answer than theirs, or the question takes none any more.
 */
export class ClarifyAnswerChangedError extends Error {
  constructor() {
    super('the server holds another answer to a clarify question')
    this.name = 'ClarifyAnswerChangedError'
  }
}

export interface ClarifyDraftDurabilityOptions {
  key: ClarifyDraftKey
  /** null: not known yet. */
  userId: string | null
  debounceMs?: number
  now: () => number
  /** Run once after `delayMs`; the result cancels it. */
  schedule: (run: () => void, delayMs: number) => () => void
  newId: () => string
  /** Resolves with the reply of the server, rejects with the `ApiError`. */
  send: (save: ClarifyDraftSave) => Promise<unknown>
  read: () => Promise<ClarifyRowsRead>
  change: (change: ClarifyRowsChange) => Promise<ClarifyRowsChanged>
  /**
   * Asks the server for the round now, whatever is on its way already; null while no page is
   * attached.
   */
  fetchRound: () => Promise<ClarifyRound> | null
  /**
   * false: the page shows this question as a re-answer, or not at all. Its rows are left alone
   * (§5.2).
   */
  isManaged?: (questionId: string) => boolean
  /** A save was told that its question is submitted. */
  onSubmittedElsewhere?: () => void
}

export interface ClarifyDraftDurabilityController {
  /**
   * A page opens the round (§5.2): the round it has, and what was read from this browser (null:
   * that failed). `storedWhenReadBegan` is `storedRowIds()` from just before the read.
   */
  attach: (
    round: ClarifyRound,
    read: ClarifyRowsRead | null,
    storedWhenReadBegan: ReadonlySet<string>,
  ) => void
  storedRowIds: () => ReadonlySet<string>
  /** Reading this browser succeeded after the page was opened (§3.2). */
  restore: (read: ClarifyRowsRead, storedWhenReadBegan: ReadonlySet<string>) => void
  /** Every later version of the round the page gets. */
  loadRound: (round: ClarifyRound) => void
  /**
   * Fetch the round again; what was fetched before does not count. false: it could not be fetched.
   */
  refresh: () => Promise<boolean>
  /** Told about every round that `refresh` brought. */
  onFreshRound: (listener: (round: ClarifyRound) => void) => () => void
  /** `isManaged` answers differently now. */
  scopeChanged: () => void
  /** The user is known now. Not for another user: that takes another queue. */
  setUser: (userId: string) => void

  /**
   * What the form shows now, after an edit of the user. `drawn`: what the page showed of the
   * question then. It draws a moment after it is told, and meanwhile the user edits, or presses a
   * button next to, an answer that may have made way for another one.
   */
  edit: (questionId: string, answer: ClarifyAnswer, drawn?: ClarifyQuestionDraft) => void
  /** "Use this answer", "Discard this answer" and "Got it" (§5.4). */
  take: (rowId: string, drawn?: ClarifyQuestionDraft) => void
  decline: (rowId: string) => void
  acknowledge: (rowId: string) => void
  /** Delete a row that cannot be read. */
  removeDamaged: (rowId: string, done: (deleted: boolean) => void) => void

  /** Until this browser holds every edit; writes again what failed. Rejects if that fails again. */
  flushLocal: () => Promise<void>
  /** Send what has failed or still waits for its delay, on the version it was typed on (§5.4). */
  retryServer: () => void
  /**
   * The same, and wait for it. Rejects with the error, or with `ClarifyAnswerChangedError` where the
   * user has to choose first: once `isCatchingUp` is over, five seconds later at most.
   */
  flushServer: () => Promise<void>
  /** "Discard changes" (§5.6): what this browser does not hold yet goes back to what it holds. */
  discardUnwritten: () => void

  /**
   * §5.5 step 2: those of these questions that must be saved before they are submitted. They are
   * sent now.
   */
  saveFirst: (questionIds: readonly string[]) => string[]
  /**
   * What has become of one of them. `exempt`: it cannot have a draft, so nobody else's is replaced.
   */
  saveResult: (questionId: string) => 'pending' | 'failed' | 'done' | 'exempt'
  /**
   * A refusal may have the page fetch the round once more. Only then is it known what else has
   * changed.
   */
  isFetchingRound: () => boolean
  /**
   * After a stop: other answers may turn out to have changed as well, because the round is being
   * fetched or a save has no reply yet. Those that go out together are refused one after the other.
   */
  isCatchingUp: (questionIds?: readonly string[]) => boolean
  /**
   * §5.5 step 5: these answers were submitted. Resolves when this browser is up to date, and never
   * rejects.
   */
  submitted: (answers: readonly ClarifyAnswer[]) => Promise<void>

  question: (questionId: string) => ClarifyQuestionDraft | null
  serverHolds: (questionId: string) => ServerHolds | null
  /** Everything unconfirmed this queue knows of for a question, shown or not. */
  unconfirmedAnswers: (questionId: string) => ClarifyAnswer[]
  getState: (questionIds?: readonly string[]) => ClarifyDraftGenerationState
  getStatus: (questionIds?: readonly string[]) => ClarifyDraftStatus
  subscribe: (listener: (state: ClarifyDraftGenerationState) => void) => () => void

  /**
   * Stop, and give what this browser does not hold yet to the queue that goes on with it (§5.1).
   */
  handOver: () => ClarifyRowsHandedOver
  /** Before `attach`. */
  takeOver: (rows: ClarifyRowsHandedOver) => void
  /**
   * Send nothing more, and ignore what still comes back. What was asked of this browser is still
   * done.
   */
  seal: () => Promise<void>
  /**
   * Signing out: ask nothing more of this browser either. Resolves when no transaction is under
   * way.
   */
  abandon: () => Promise<void>
}

export interface ClarifyRowsHandedOver {
  rows: UnconfirmedRow[]
  /** Not to be taken up again if a read still brings them. */
  deleted: string[]
  arrayTaken: boolean
}

function cloneAnswer(answer: ClarifyAnswer): ClarifyAnswer {
  return {
    ...answer,
    ...(answer.decision ? { decision: { ...answer.decision } } : {}),
    selectedOptionIndices: [...answer.selectedOptionIndices],
    selectedOptionLabels: [...answer.selectedOptionLabels],
  }
}

/**
 * A stored draft as the form takes it. The server fills in the labels when the answer is submitted.
 */
function draftAnswer(questionId: string, value: ClarifyDraftValue): ClarifyAnswer {
  return { ...value, questionId, selectedOptionLabels: [] }
}

/** The later of two stored versions; null, "there was none", comes before all of them. */
function laterVersion(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b
  return Math.max(a, b)
}

function isLater(a: number | null, b: number | null): boolean {
  return a !== null && (b === null || a > b)
}

/**
 * `sent` of a row: no duplicates, the latest eight. One that is dropped costs at most one question
 * too many.
 */
function mergeSent(...answers: readonly ClarifyAnswer[]): ClarifyAnswer[] {
  const merged: ClarifyAnswer[] = []
  for (const answer of answers) {
    const again = merged.findIndex((other) => answersEqual(other, answer))
    if (again !== -1) merged.splice(again, 1)
    merged.push(answer)
  }
  return merged.slice(-8)
}

// ---------------------------------------------------------------------------
// What the server holds (§5.1, "which answer of the server counts")
// ---------------------------------------------------------------------------

/** What this tab last learned about a question, wherever it came from. */
interface Known {
  holds: ServerHolds
  /**
   * The server's time for it: the version of a draft, the time in the attribution, or at least the
   * latest version that is known to be over. null: nothing it could be compared by. So "no draft"
   * with a time is certain, and "no draft" without one only means that some round did not have this
   * draft.
   */
  at: number | null
  /**
   * The round was canceled or abandoned. A repair that opens it again leaves drafts and versions as
   * they were.
   */
  ended: boolean
  /**
   * Only a round asked for from now on may replace this. The server has just said something that no
   * round loaded so far shows, and an older one would bring back an answer that is gone. Or a round
   * says something else, and the times do not tell which of the two is right.
   */
  awaitsRound: boolean
}

const NOTHING_KNOWN: Known = {
  holds: { state: 'none' },
  at: null,
  ended: false,
  awaitsRound: false,
}

function isOver({ state }: ServerHolds): boolean {
  return state === 'submitted' || state === 'closed'
}

function emptyHanded(holds: ServerHolds): boolean {
  return holds.state === 'none' || holds.answer === null
}

function knownFromRound(round: ClarifyRound, questionId: string): Known {
  const attribution = round.answerAttributions?.[questionId]
  const at = attribution?.updatedAt ?? null
  const open = round.status === 'awaiting_human'
  // Written with the last question of a submission. A repair that opens the round again keeps it.
  const reopened = open && (round.submittedByRole ?? null) !== null
  const known = { at, ended: !open && round.status !== 'answered', awaitsRound: false }
  const value = round.draftAnswers?.[questionId]
  const submitted = submittedAnswer(round, questionId)
  if (submitted !== undefined) {
    // Submitted once more since then, without a draft: the time is still that of the first
    // submission, like that of the round before it.
    const again = reopened && value === undefined && at !== null
    const holds: ServerHolds = { state: 'submitted', answer: submitted }
    return { ...known, at: again ? at + 1 : at, holds }
  }

  const draft = value === undefined ? null : draftAnswer(questionId, value)
  if (!open) return { ...known, holds: { state: 'closed', answer: draft } }
  if (draft !== null) {
    const editorId = attribution?.userId ?? null
    return { ...known, holds: { state: 'draft', answer: draft, updatedAt: at, editorId } }
  }
  // Opened again, and the time says until when there was a draft. Without a submission "no draft"
  // says nothing: the round may have been loaded before the draft was stored.
  return { ...known, at: reopened ? at : null, holds: { state: 'none' } }
}

/** What the server holds, if this is its refusal of a save; null: this is some other failure. */
function refusedWith(error: unknown, questionId: string): ServerHolds | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const refusal = ClarifyDraftRefusalSchema.safeParse(error.details)
  if (!refusal.success || refusal.data.questionId !== questionId) return null
  const { data } = refusal
  if (data.state === 'none') return { state: 'none' }
  const answer = draftAnswer(questionId, data.answer)
  if (data.state === 'submitted') return { state: 'submitted', answer }
  const editorId = data.editor?.userId ?? null
  return { state: 'draft', answer, updatedAt: data.updatedAt, editorId }
}

/**
 * Whether a loaded round knows better than this tab does. Of two that are equally old the round
 * counts.
 */
function supersedes(seen: Known, known: Known): boolean {
  const notOlder = known.at === null || seen.at === null || seen.at >= known.at
  const newer = known.at !== null && seen.at !== null && seen.at > known.at
  const none = known.holds.state === 'none'
  if (isOver(seen.holds)) {
    // Opened again after a submission: a round from before that shows the same time.
    const reopened = none && known.at !== null && !seen.ended
    if (reopened) return newer || seen.at === null
    // A canceled round keeps its drafts. One without any is from before there was one.
    const isBefore = seen.ended && seen.at === null && emptyHanded(seen.holds)
    return isBefore ? known.at === null : notOlder
  }
  if (known.ended) return notOlder
  const hasDraft = known.holds.state === 'draft' && known.at !== null
  // "No draft" in an open round counts only with the time that shows that the draft was taken away.
  if (seen.holds.state === 'none') return seen.at !== null && (hasDraft ? newer : notOlder)
  if (hasDraft) return seen.at !== null && notOlder
  return newer || known.at === null
}

/**
 * Whether a loaded round that does not supersede what is known may be right all the same. Then the
 * page asks for one more.
 */
function disagrees(seen: Known, known: Known): boolean {
  // Submitted, and this round says it is open: it is older, or a repair has opened it again.
  if (isOver(known.holds)) return !isOver(seen.holds)
  // The server reads whether a question has a draft before it reads the time. If the first draft
  // since a repair is stored in between, the round says "no draft", with the time of that draft.
  if (seen.holds.state === 'none') return known.holds.state === 'draft' && seen.at === known.at
  return known.holds.state === 'none' && seen.at !== null
}

/**
 * A round that was perhaps asked for too early, but says what the server has said and is not older.
 */
function confirms(seen: Known, known: Known): boolean {
  if (seen.at !== null && isLater(known.at, seen.at)) return false
  // This draft again says nothing new; the doubt is about whether it is still there.
  if (known.holds.state === 'draft') return seen.holds.state === 'draft' && seen.at !== known.at
  if (seen.holds.state !== 'none') return isOver(seen.holds) && isOver(known.holds)
  // After a submission a round of the same time may have been opened again before it as well.
  if (isOver(known.holds)) return known.at !== null && isLater(seen.at, known.at)
  return seen.at !== null
}

/**
 * Whether a round that came while a save was under way shows something later than the reply to it.
 */
function knowsLater({ holds, at, ended, awaitsRound }: Known, version: number | null): boolean {
  if (holds.state === 'draft') return isLater(at, version)
  // That there is no draft was the reply to an earlier save. The latest version known by then may
  // have been stored after that reply.
  if (holds.state === 'none' && awaitsRound) return isLater(at, version)
  if (at !== null && version !== null) return at >= version
  // A canceled round keeps its drafts. Where it lacks this one, it is from before the save, and has
  // been opened again since.
  return isOver(holds) && (version === null || !ended)
}

/**
 * The time of a submission the server has not told: after everything known, and after an earlier
 * submission.
 */
function submittedAfter({ holds, at }: Known, on: number | null): number | null {
  const last = laterVersion(at, on)
  return holds.state === 'none' && last !== null ? last + 1 : last
}

/** The version in the reply to a save. Without one the version stays the one the save named. */
function repliedVersion(reply: unknown): number | null {
  if (typeof reply !== 'object' || reply === null || !('updatedAt' in reply)) return null
  return typeof reply.updatedAt === 'number' ? reply.updatedAt : null
}

/**
 * The server will not take this draft, so it is not sent again before the round is opened anew.
 * Since RFC-285 B1 a revoked access answers 404, like a task or round that does not exist. A 409
 * with `details` is no failure and does not get here (`refusedWith`).
 */
function isFinal(error: unknown): boolean {
  return error instanceof ApiError && [403, 404, 409].includes(error.status)
}

function isConflict(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === code
}

// ---------------------------------------------------------------------------
// This browser (§3)
// ---------------------------------------------------------------------------

/** A series of edits typed one on top of the other. */
interface Chain {
  /** The last of them that this browser has written, as long as it holds that. */
  written: UnconfirmedRow | null
  /**
   * `editedAt` of the last one that the server has confirmed; -1: none. A slow write may come after
   * that.
   */
  confirmed: number
}

function newChain(): Chain {
  return { written: null, confirmed: -1 }
}

/** What this browser holds of these edits; null: nothing, or the server has confirmed a later one. */
function stillHeld({ written, confirmed }: Chain): ClarifyAnswer | null {
  return written !== null && written.editedAt > confirmed ? written.answer : null
}

interface RowEntry {
  readonly row: UnconfirmedRow
  /** null: nobody has typed on it here. */
  chain: Chain | null
  /** false: it is to be deleted. */
  keep: boolean
  stored: boolean
  /** The stored row says `refused`. */
  marked: boolean
  /** Its addition is part of the transaction under way. */
  writing: boolean
  /** The user's change that is not safe before this is done; null: nobody waits for it. */
  generation: number | null
  /** Told whether the deletion went through. If it did not, the row stays. */
  onDeleted: ((deleted: boolean) => void) | null
}

/** One transaction; what it changes is asked when its turn comes. */
interface RowJob {
  change: () => ClarifyRowsChange
  done: (changed: ClarifyRowsChanged) => void
  failed: () => void
}

/**
 * The rows of a round as they should be. Every step of the queue changes this picture, and one
 * transaction at a time stores whatever differs from it. So nothing asked for during another write
 * gets lost, and what is asked for in one step is stored as a whole (§3.1).
 */
class RowWriter {
  /** The old array has been turned into rows, or nobody needs it any more. */
  arrayTaken = false
  private readonly entries = new Map<string, RowEntry>()
  /** Rows deleted here. A read that began before that may still bring them. */
  private readonly deleted = new Set<string>()
  private readonly jobs: RowJob[] = []
  private dropsArray = false
  /**
   * Something was asked for that no transaction has tried yet, a reason to go on after a failure.
   */
  private touched = false
  private failure: { error: unknown } | null = null
  private running = false
  private run: Promise<void> = Promise.resolve()

  constructor(
    private readonly change: (change: ClarifyRowsChange) => Promise<ClarifyRowsChanged>,
    /** A row to be marked was not there any more: another tab has dealt with it. */
    private readonly onGone: (rowId: string) => void,
    /** After each transaction, successful or not. */
    private readonly onSettled: () => void,
  ) {}

  isStored(rowId: string): boolean {
    const entry = this.entries.get(rowId)
    return entry !== undefined && entry.stored && entry.keep
  }

  storedIds(): Set<string> {
    return new Set([...this.entries.keys()].filter((rowId) => this.isStored(rowId)))
  }

  /** This browser does not hold the last change of the user to this question yet. */
  isWaiting(questionId: string): boolean {
    return this.of(questionId).some((entry) => entry.generation !== null)
  }

  /** The user has given that change up (§5.6). */
  stopWaiting(questionId: string): void {
    for (const entry of this.of(questionId)) entry.generation = null
  }

  /** A row found in this browser. false: it is in the picture already, or was deleted here. */
  adopt(row: UnconfirmedRow): boolean {
    const known = this.entries.get(row.id)
    if (known !== undefined && row.refused) {
      // Another tab may have marked it.
      known.row.refused = true
      known.marked = true
      // The same edit may have got another row here, which this browser does not hold yet.
      for (const { keep, row: other } of this.entries.values()) {
        const isSame = other.questionId === row.questionId && other.editedAt === row.editedAt
        if (!known.keep && keep && isSame && other.base === row.base) this.mark(other)
      }
    }
    if (known !== undefined || this.deleted.has(row.id)) return false
    this.put(row, null, { stored: true, marked: row.refused, generation: null })
    return true
  }

  add(row: UnconfirmedRow, chain: Chain | null, generation: number | null): void {
    this.touched = true
    this.put(row, chain, { stored: false, marked: false, generation })
  }

  /** From now on edits are typed on top of this row, and discarding them comes back to it. */
  link(rowId: string, chain: Chain): void {
    const entry = this.entries.get(rowId)
    if (entry === undefined) return
    entry.chain = chain
    if (entry.stored) chain.written = entry.row
  }

  remove(
    rowId: string,
    generation: number | null = null,
    onDeleted: ((deleted: boolean) => void) | null = null,
  ): void {
    const entry = this.entries.get(rowId)
    if (entry === undefined || (!entry.stored && !entry.writing)) {
      this.entries.delete(rowId)
      onDeleted?.(true)
      return
    }
    this.deleted.add(rowId)
    this.touched = true
    entry.keep = false
    entry.generation = generation
    entry.onDeleted = onDeleted ?? entry.onDeleted
  }

  /** The same answer under a new row. That makes it neither safer nor less safe in this browser. */
  replace(rowIds: readonly string[], row: UnconfirmedRow, chain: Chain): void {
    const waiting = rowIds
      .map((rowId) => this.entries.get(rowId)?.generation ?? null)
      .filter((generation) => generation !== null)
    for (const rowId of rowIds) this.remove(rowId)
    this.add(row, chain, waiting.length === 0 ? null : Math.min(...waiting))
  }

  /**
   * Once refused, always refused. Nobody waits for it: a mark that fails goes with the next write
   * (§7).
   */
  mark(row: UnconfirmedRow): void {
    if (row.refused) return
    row.refused = true
    this.touched = true
  }

  /** The row is not in this browser any more. */
  forget(rowId: string): void {
    this.entries.delete(rowId)
    this.deleted.add(rowId)
  }

  dropArray(): void {
    this.arrayTaken = true
    this.dropsArray = true
    this.touched = true
  }

  /**
   * "Use this answer" (§3.1): in a transaction of its own, and only if the row is still there.
   * `over` names the row of the edit that makes way for it. `done` gets false if the row was gone,
   * null if nothing could be written.
   */
  exchange(
    rowId: string,
    over: () => string | null,
    row: UnconfirmedRow,
    done: (applied: boolean | null) => void,
  ): void {
    let replaced: string | null = null
    this.jobs.push({
      change: () => {
        replaced = over()
        const stored = replaced !== null && this.entries.get(replaced)?.stored === true
        const remove = replaced !== null && stored ? [rowId, replaced] : [rowId]
        return { onlyWith: rowId, add: [{ ...row }], remove }
      },
      done: ({ applied }) => {
        this.forget(rowId)
        if (applied) {
          if (replaced !== null) this.forget(replaced)
          this.adopt(row)
        }
        done(applied)
      },
      failed: () => done(null),
    })
  }

  /** A row that cannot be read: nothing is known of it but its id. */
  removeUnread(rowId: string, done: (deleted: boolean) => void): void {
    this.jobs.push({
      change: () => ({ remove: [rowId] }),
      done: () => done(true),
      failed: () => done(false),
    })
  }

  /** Called at the end of every step of the queue. */
  commit(): void {
    if (this.running) return
    const job = this.next()
    if (job === null) return
    this.running = true
    this.run = this.work(job)
  }

  /** The oldest change of the user that this browser does not hold yet. */
  waitingSince(): number | null {
    let oldest: number | null = null
    for (const { generation } of this.entries.values()) {
      if (generation !== null && (oldest === null || generation < oldest)) oldest = generation
    }
    return oldest
  }

  /**
   * Why it does not hold it. A failure nobody waits for is not reported; the next write tries
   * again.
   */
  error(): unknown | null {
    return this.waitingSince() === null ? null : (this.failure?.error ?? null)
  }

  /** Until this browser holds every change of the user. */
  async flush(): Promise<void> {
    this.failure = null
    while (this.waitingSince() !== null) {
      this.commit()
      if (!this.running) return
      await this.run
      const error = this.error()
      if (error !== null) throw error
    }
  }

  /** Until nothing is being written. Never rejects. */
  async settled(): Promise<void> {
    while (this.running) await this.run
  }

  /**
   * What is not in the transaction under way is left to the other writer, or it could come after a
   * deletion there.
   */
  handOver(): ClarifyRowsHandedOver {
    const unstored = [...this.entries.values()].filter((entry) => entry.keep && !entry.stored)
    for (const { row, writing } of unstored) if (!writing) this.entries.delete(row.id)
    this.dropsArray = false
    return {
      rows: unstored.map(({ row }) => ({ ...row })),
      deleted: [...this.deleted],
      arrayTaken: this.arrayTaken,
    }
  }

  takeOver({ rows, deleted, arrayTaken }: ClarifyRowsHandedOver, generation: number): void {
    for (const rowId of deleted) this.deleted.add(rowId)
    for (const row of rows) this.add(row, null, generation)
    if (arrayTaken) this.dropArray()
  }

  abandon(): void {
    this.entries.clear()
    this.jobs.length = 0
    this.dropsArray = false
  }

  private put(
    row: UnconfirmedRow,
    chain: Chain | null,
    state: Pick<RowEntry, 'stored' | 'marked' | 'generation'>,
  ): void {
    this.entries.set(row.id, {
      row,
      chain,
      keep: true,
      writing: false,
      onDeleted: null,
      ...state,
    })
  }

  private of(questionId: string): RowEntry[] {
    return [...this.entries.values()].filter(({ row }) => row.questionId === questionId)
  }

  private async work(first: RowJob): Promise<void> {
    for (let job: RowJob | null = first; job !== null; job = this.next()) {
      let changed: ClarifyRowsChanged | null = null
      try {
        changed = await this.change(job.change())
        this.failure = null
      } catch (error) {
        this.failure = { error: error ?? new Error('clarify draft write failed') }
      }
      if (changed === null) job.failed()
      else job.done(changed)
      this.onSettled()
    }
    this.running = false
  }

  private next(): RowJob | null {
    const job = this.jobs.shift()
    if (job !== undefined) return job
    // What has failed is tried again with the next change, or when the user asks for it.
    if (this.failure !== null && !this.touched) return null
    this.touched = false
    this.failure = null
    return this.differences()
  }

  private differences(): RowJob | null {
    const entries = [...this.entries.values()]
    const added = entries
      .filter((entry) => entry.keep && !entry.stored)
      .map((entry) => ({ entry, row: { ...entry.row } }))
    const removed = entries.filter((entry) => !entry.keep)
    const marked = entries.filter(
      (entry) => entry.keep && entry.stored && entry.row.refused && !entry.marked,
    )
    const dropsArray = this.dropsArray
    if (added.length + removed.length + marked.length === 0 && !dropsArray) return null

    for (const { entry } of added) entry.writing = true
    return {
      change: () => ({
        add: added.map(({ row }) => row),
        remove: removed.map(({ row }) => row.id),
        refuse: marked.map(({ row }) => row.id),
        removeDraftArray: dropsArray,
      }),
      done: ({ gone }) => {
        for (const { entry, row } of added) {
          entry.writing = false
          entry.stored = true
          entry.marked = row.refused
          if (entry.keep) entry.generation = null
          if (entry.chain !== null) entry.chain.written = row
        }
        for (const { row, chain, onDeleted } of removed) {
          this.entries.delete(row.id)
          if (chain?.written?.id === row.id) chain.written = null
          onDeleted?.(true)
        }
        if (dropsArray) this.dropsArray = false
        for (const entry of marked) {
          entry.marked = true
          if (gone.includes(entry.row.id)) this.onGone(entry.row.id)
        }
      },
      failed: () => {
        for (const { entry } of added) {
          entry.writing = false
          if (entry.keep) continue
          // Not wanted any more, and it never got there.
          this.entries.delete(entry.row.id)
          entry.onDeleted?.(true)
        }
        for (const entry of removed) {
          const { onDeleted } = entry
          if (onDeleted === null) continue
          entry.onDeleted = null
          entry.keep = true
          this.deleted.delete(entry.row.id)
          onDeleted(false)
        }
      },
    }
  }
}

// ---------------------------------------------------------------------------
// The questions
// ---------------------------------------------------------------------------

/** An unconfirmed answer. */
interface Edit {
  /** The same answer may get another row; a request on its way knows its edit by this object. */
  row: UnconfirmedRow
  /**
   * The version a save of it names: that of its row, or a later one this tab has had confirmed
   * (§5.1).
   */
  on: number | null
  /**
   * What the form showed before the chain, or what the server confirmed of it since. null: found in
   * this browser.
   */
  from: ClarifyAnswer | null
  /** It went out, and nobody knows whether it arrived. */
  maybeSent: boolean
  readonly chain: Chain
}

/** An unconfirmed answer that is not in the form: a notice. */
interface Kept {
  readonly edit: Edit
  busy: boolean
  failed: boolean
  /**
   * The server holds the same content, so there is nothing to choose. The row stays for the next
   * opening (§5.2).
   */
  hidden: boolean
  /** Declined, but another request of the question goes first. */
  waitsTurn: boolean
  /**
   * What the server held, and in which version, when the user declined this answer in its favour
   * (§5.4).
   */
  favoured: { answer: ClarifyAnswer; version: number | null } | null
}

interface SaveFlight {
  kind: 'save'
  edit: Edit
  answer: ClarifyAnswer
  on: number | null
  maybeSentBefore: boolean
}

/**
 * Stores once more what the server holds, so that nothing sent on that version can land any more
 * (§5.4).
 */
interface RewriteFlight {
  kind: 'rewrite'
  kept: Kept
  answer: ClarifyAnswer
  on: number | null
  editorId: string | null
}

/** The round is being fetched, because it did not take a save. */
interface CheckFlight {
  kind: 'check'
}

interface Question {
  readonly id: string
  readonly empty: ClarifyAnswer
  known: Known
  /** What an older request brought while `known` waited for a round asked for later. */
  passedOver: Known | null
  /** The user's unconfirmed answer that the form shows. null: the form shows the server's. */
  edit: Edit | null
  /** Typed back to what the server confirmed; this browser may still hold it. */
  undone: Edit | null
  kept: Kept[]
  /** One request per question at a time. */
  flight: SaveFlight | RewriteFlight | CheckFlight | null
  cancelDelay: (() => void) | null
  /** `edit` goes out as soon as nothing of this question is under way. */
  due: boolean
  /** "Use this answer" is being written, and `edit` is about to make way for it. */
  taking: boolean
  error: unknown | null
  /** The server will not take this answer: no retry before the round is opened again. */
  stopped: boolean
  /**
   * The round did not take the last save, and could not be fetched: fetch it before the next one
   * (§7).
   */
  checkFirst: { error: unknown } | null
  /** Must be saved before it is submitted (§5.1). */
  saveFirst: boolean
  generation: number
  /** Which form of the question this is; see `formKey`. */
  form: number
  /** Look at the earlier answers again once the one in the form has its result (§5.2 step 6). */
  recheck: boolean
}

function newQuestion(id: string): Question {
  return {
    id,
    empty: emptyClarifyAnswer(id),
    known: NOTHING_KNOWN,
    passedOver: null,
    edit: null,
    undone: null,
    kept: [],
    flight: null,
    cancelDelay: null,
    due: false,
    taking: false,
    error: null,
    stopped: false,
    checkFirst: null,
    saveFirst: false,
    generation: 0,
    form: 0,
    recheck: false,
  }
}

function byAge(a: Edit, b: Edit): number {
  return a.row.editedAt - b.row.editedAt || (a.row.id < b.row.id ? -1 : 1)
}

/** What the server holds, as the form shows it. */
function heldAnswer({ known, empty }: Pick<Question, 'known' | 'empty'>): ClarifyAnswer {
  return known.holds.state === 'none' ? empty : (known.holds.answer ?? empty)
}

/**
 * A question of a round that takes no answers any more, for a page that has no queue yet. A new
 * queue begins with the same form.
 */
export function closedQuestion(round: ClarifyRound, questionId: string): ClarifyQuestionDraft {
  const { empty, form } = newQuestion(questionId)
  const answer = heldAnswer({ known: knownFromRound(round, questionId), empty })
  return { answer, formKey: String(form), editable: false, notices: [] }
}

function heldVersion({ known }: Question): number | null {
  return known.holds.state === 'draft' ? known.holds.updatedAt : null
}

class ClarifyDraftDurabilityControllerImpl implements ClarifyDraftDurabilityController {
  private readonly rows: RowWriter
  private readonly questions = new Map<string, Question>()
  /**
   * Rows of questions that the round does not have yet, or that the page does not manage (§5.2 step
   * 7).
   */
  private waiting: UnconfirmedRow[] = []
  private readonly listeners = new Set<(state: ClarifyDraftGenerationState) => void>()
  /** Told when the server holds another answer than the user's, or a question takes none any more. */
  private readonly stopListeners = new Set<() => void>()
  private readonly freshListeners = new Set<(round: ClarifyRound) => void>()
  private userId: string | null
  private generation = 0
  private lastEditedAt = 0
  private lastRound: ClarifyRound | null = null
  /** The latest request for the round; only its answer counts. */
  private refreshing: Promise<boolean> | null = null
  private wantsRound = false
  /**
   * The last request for the round failed: the next one the page gets is later than whatever asked
   * for it.
   */
  private nextRoundIsFresh = false
  private sealed = false

  constructor(private readonly options: ClarifyDraftDurabilityOptions) {
    this.userId = options.userId
    this.rows = new RowWriter(
      (change) => options.change(change),
      (rowId) => this.withdraw(rowId),
      () => this.finish(),
    )
  }

  // --- a page opens the round, and what it learns later ---

  attach(
    round: ClarifyRound,
    read: ClarifyRowsRead | null,
    storedWhenReadBegan: ReadonlySet<string>,
  ): void {
    if (this.sealed) return
    this.nextRoundIsFresh = false
    this.learnFrom(round, false)
    if (read !== null) this.takeRows(read, storedWhenReadBegan)
    for (const q of this.managed()) this.open(q, true)
    this.finish()
  }

  storedRowIds(): ReadonlySet<string> {
    return this.rows.storedIds()
  }

  restore(read: ClarifyRowsRead, storedWhenReadBegan: ReadonlySet<string>): void {
    if (this.sealed) return
    this.takeRows(read, storedWhenReadBegan)
    this.review()
    this.finish()
  }

  loadRound(round: ClarifyRound): void {
    // After a fetch that failed the same round again tells that nothing has changed.
    if (this.sealed || (round === this.lastRound && !this.nextRoundIsFresh)) return
    const fresh = this.nextRoundIsFresh
    this.nextRoundIsFresh = false
    this.loaded(round, fresh)
  }

  refresh(): Promise<boolean> {
    const fetching = this.sealed ? null : this.options.fetchRound()
    if (fetching === null) {
      this.refreshing = null
      return Promise.resolve(false)
    }
    const run: Promise<boolean> = fetching.then(
      (round) => this.refreshed(run, round),
      () => this.refreshed(run, null),
    )
    this.refreshing = run
    return run
  }

  onFreshRound(listener: (round: ClarifyRound) => void): () => void {
    this.freshListeners.add(listener)
    return () => this.freshListeners.delete(listener)
  }

  scopeChanged(): void {
    if (this.sealed) return
    this.review()
    this.finish()
  }

  setUser(userId: string): void {
    this.userId = userId
  }

  // --- what the user does ---

  edit(questionId: string, answer: ClarifyAnswer, drawn?: ClarifyQuestionDraft): void {
    const q = this.questions.get(questionId)
    if (this.sealed || q === undefined || isOver(q.known.holds)) return
    if (this.isOutdated(q, drawn) || answersEqual(this.shown(q).answer, answer)) return
    this.type(q, answer, true)
    this.finish()
  }

  take(rowId: string, drawn?: ClarifyQuestionDraft): void {
    const found = this.notice(rowId)
    if (found === null || isOver(found.q.known.holds) || this.isOutdated(found.q, drawn)) return
    const { q, kept } = found
    const over = q.edit
    const chosen = this.chosen(q, kept.edit)
    const typing = q.cancelDelay !== null
    this.stopDelay(q)
    this.countChange(q)
    q.taking = true
    kept.busy = true
    kept.failed = false
    kept.favoured = null
    const done = (applied: boolean | null): void => {
      q.taking = false
      kept.busy = false
      kept.failed = applied === null
      const now = this.questions.get(q.id) ?? q
      if (applied === true) {
        now.kept = now.kept.filter((other) => other.edit !== over)
        // It may have moved to another row meanwhile.
        if (over !== null) this.rows.remove(over.row.id)
      }
      if (now !== q) {
        // Submitted while this was being written: what is left of it can only be dismissed.
        if (applied !== false) this.keep(now, applied === true ? chosen : kept.edit)
        this.judgeKept(now)
        return
      }
      if (applied !== null) q.kept = q.kept.filter((other) => other !== kept)
      if (applied !== true) {
        if (typing && q.edit === over) this.sendLater(q)
        return
      }
      if (q.edit !== null && q.edit !== over) {
        // Typed while this was being written: that stays in the form, and the chosen one is a
        // notice again.
        this.keep(q, chosen)
        this.judgeKept(q)
        return
      }
      this.rows.link(chosen.row.id, chosen.chain)
      this.replacing(q, () => {
        q.edit = chosen
      })
      q.due = true
    }
    if (this.rows.isStored(rowId)) {
      this.rows.exchange(rowId, () => over?.row.id ?? null, chosen.row, done)
    } else {
      this.rows.remove(rowId)
      if (over !== null) this.rows.remove(over.row.id)
      this.rows.add(chosen.row, chosen.chain, q.generation)
      done(true)
    }
    this.finish()
  }

  decline(rowId: string): void {
    const found = this.notice(rowId)
    if (found === null) return
    const { q, kept } = found
    this.replacing(q, () => {
      kept.busy = true
      kept.failed = false
      this.favour(q, kept)
    })
    this.resolveDecline(q, kept)
    this.finish()
  }

  acknowledge(rowId: string): void {
    const found = this.notice(rowId)
    if (found === null) return
    this.deleteNotice(found.q, found.kept)
    this.finish()
  }

  removeDamaged(rowId: string, done: (deleted: boolean) => void): void {
    this.rows.removeUnread(rowId, done)
    this.finish()
  }

  flushLocal(): Promise<void> {
    const flushed = this.rows.flush()
    this.emit()
    return flushed
  }

  retryServer(): void {
    if (this.sealed) return
    for (const q of this.managed()) {
      if (q.edit !== null && !q.stopped) this.sendEdit(q)
    }
    this.finish()
  }

  flushServer(): Promise<void> {
    this.retryServer()
    return new Promise((resolve, reject) => {
      let isStopped = false
      let isExpired = false
      let cancelLimit = (): void => undefined
      const stop = (): void => {
        if (isStopped) return
        isStopped = true
        cancelLimit = this.options.schedule(() => {
          isExpired = true
          check()
        }, CLARIFY_WAIT_LIMIT_MS)
      }
      this.stopListeners.add(stop)
      const check = (): void => {
        const state = this.getState()
        const isWaiting = isStopped ? this.isCatchingUp() && !isExpired : state.serverPending
        if (isWaiting && !state.sealed) return
        cancelLimit()
        this.stopListeners.delete(stop)
        this.listeners.delete(check)
        if (isStopped) reject(new ClarifyAnswerChangedError())
        else if (state.serverError !== null) reject(state.serverError)
        else if (state.sealed) reject(new Error('clarify draft queue stopped'))
        else resolve()
      }
      this.listeners.add(check)
      check()
    })
  }

  discardUnwritten(): void {
    if (this.sealed) return
    for (const q of this.managed()) {
      if (!this.rows.isWaiting(q.id)) continue
      if (!isOver(q.known.holds)) this.goBack(q)
      this.rows.stopWaiting(q.id)
    }
    this.finish()
  }

  // --- submitting ---

  saveFirst(questionIds: readonly string[]): string[] {
    const first = this.managed(questionIds).filter((q) => q.edit !== null && q.saveFirst)
    if (first.length === 0 || this.sealed) return first.map((q) => q.id)
    for (const q of first) if (!q.stopped) this.sendEdit(q)
    this.finish()
    return first.map((q) => q.id)
  }

  saveResult(questionId: string): 'pending' | 'failed' | 'done' | 'exempt' {
    const q = this.questions.get(questionId)
    if (q === undefined || q.edit === null || !q.saveFirst) return 'done'
    if (q.error === null) return this.sealed ? 'failed' : 'pending'
    return isConflict(q.error, 'clarify-question-ambiguous') ? 'exempt' : 'failed'
  }

  isFetchingRound(): boolean {
    return this.refreshing !== null
  }

  isCatchingUp(questionIds?: readonly string[]): boolean {
    // Of a round that is over everything is known.
    const isOpen = this.managed(questionIds).some((q) => !isOver(q.known.holds))
    return this.isFetchingRound() || (isOpen && this.getState(questionIds).serverPending)
  }

  submitted(answers: readonly ClarifyAnswer[]): Promise<void> {
    for (const answer of answers) {
      const old = this.questions.get(answer.questionId) ?? newQuestion(answer.questionId)
      this.stopDelay(old)
      // A new object: a reply that comes too late for the submission finds nobody, and a repair
      // that opens the round again finds a queue that works.
      const q = newQuestion(old.id)
      q.form = old.form
      q.generation = old.generation
      q.known = {
        holds: { state: 'submitted', answer: cloneAnswer(answer) },
        at: submittedAfter(old.known, null),
        ended: false,
        awaitsRound: true,
      }
      this.questions.set(q.id, q)
      // Declined, and not carried out yet: a submitted question takes nothing any more, so the row
      // can go.
      for (const { edit, busy, favoured } of old.kept) {
        if (busy && favoured !== null) this.rows.remove(edit.row.id)
      }
      const left = old.kept.filter(({ busy }) => !busy).map(({ edit }) => edit)
      if (old.edit !== null) left.push(old.edit)
      for (const edit of [...left, ...this.takeWaiting(q.id)]) this.keep(q, edit)
      this.judgeKept(q)
    }
    this.rows.dropArray()
    // What the page gets next may have been asked for before the submission.
    this.nextRoundIsFresh = false
    if (this.refreshing !== null) {
      this.refreshing = null
      this.wantsRound = true
    }
    this.finish()
    return this.rows.settled()
  }

  // --- what the pages show ---

  question(questionId: string): ClarifyQuestionDraft | null {
    const q = this.questions.get(questionId)
    if (q === undefined) return null
    const { holds } = q.known
    const kind = isOver(holds)
      ? 'read-only'
      : q.edit !== null
        ? 'earlier'
        : holds.state === 'none'
          ? 'server-none'
          : 'server-differs'
    return {
      answer: this.shown(q).answer,
      formKey: String(q.form),
      editable: !isOver(holds),
      notices: q.kept
        .filter((kept) => !kept.hidden)
        .map(({ edit, busy, failed }) => ({
          rowId: edit.row.id,
          kind,
          answer: edit.row.answer,
          busy,
          failed,
        })),
    }
  }

  serverHolds(questionId: string): ServerHolds | null {
    return this.questions.get(questionId)?.known.holds ?? null
  }

  unconfirmedAnswers(questionId: string): ClarifyAnswer[] {
    return this.rowsOf(questionId).map((row) => row.answer)
  }

  getState(questionIds?: readonly string[]): ClarifyDraftGenerationState {
    const latestQuestionGeneration: Record<string, number> = {}
    const serverAckGenerationByQuestion: Record<string, number> = {}
    let serverPending = false
    let serverError: unknown | null = null
    let serverRetryable = false
    for (const q of this.managed(questionIds)) {
      const busy = q.kept.some((kept) => kept.busy)
      const failed = q.edit !== null && q.error !== null
      const behind = busy || q.edit !== null
      latestQuestionGeneration[q.id] = q.generation
      serverAckGenerationByQuestion[q.id] = behind ? q.generation - 1 : q.generation
      if (busy || (q.edit !== null && !failed)) serverPending = true
      if (failed) {
        serverError ??= q.error
        if (!q.stopped) serverRetryable = true
      }
    }
    const waitingSince = this.rows.waitingSince()
    const localError = this.rows.error()
    return {
      latestGeneration: this.generation,
      localAckGeneration: waitingSince === null ? this.generation : waitingSince - 1,
      latestQuestionGeneration,
      serverAckGenerationByQuestion,
      localPending: waitingSince !== null && localError === null,
      serverPending,
      localError,
      serverError,
      serverRetryable,
      sealed: this.sealed,
    }
  }

  getStatus(questionIds?: readonly string[]): ClarifyDraftStatus {
    return projectClarifyDraftStatus(this.getState(questionIds))
  }

  subscribe(listener: (state: ClarifyDraftGenerationState) => void): () => void {
    this.listeners.add(listener)
    listener(this.getState())
    return () => this.listeners.delete(listener)
  }

  // --- the end of the queue ---

  handOver(): ClarifyRowsHandedOver {
    void this.seal()
    return this.rows.handOver()
  }

  takeOver(handedOver: ClarifyRowsHandedOver): void {
    this.generation += 1
    this.rows.takeOver(handedOver, this.generation)
    for (const row of handedOver.rows) this.putOff(row)
    this.finish()
  }

  async seal(): Promise<void> {
    if (!this.sealed) {
      this.sealed = true
      for (const q of this.questions.values()) this.stopDelay(q)
      this.emit()
    }
    await this.rows.settled()
  }

  abandon(): Promise<void> {
    this.rows.abandon()
    return this.seal()
  }

  // --- what the server said ---

  private learnFrom(round: ClarifyRound, fresh: boolean): void {
    this.lastRound = round
    for (const { id } of round.questions) {
      const q = this.questions.get(id) ?? newQuestion(id)
      this.learnRound(q, knownFromRound(round, id), fresh)
      this.questions.set(id, q)
    }
  }

  private loaded(round: ClarifyRound, fresh: boolean): void {
    this.learnFrom(round, fresh)
    this.review()
    if (fresh) for (const listener of [...this.freshListeners]) listener(round)
    this.finish()
  }

  private refreshed(run: Promise<boolean>, round: ClarifyRound | null): boolean | Promise<boolean> {
    // Asked for again meanwhile: whoever waits for this one waits for that.
    if (this.refreshing !== run) return this.refreshing ?? false
    this.refreshing = null
    if (this.sealed) return false
    if (round === null) {
      this.nextRoundIsFresh = true
      this.emit()
      return false
    }
    this.loaded(round, true)
    return true
  }

  private learnRound(q: Question, seen: Known, fresh: boolean): void {
    const { known, passedOver } = q
    if (known.awaitsRound && !fresh && !confirms(seen, known)) {
      q.passedOver = seen
      if (this.refreshing === null) this.wantsRound = true
      return
    }
    if (!known.awaitsRound && !supersedes(seen, known)) {
      if (disagrees(seen, known)) {
        q.known = { ...known, awaitsRound: true }
        this.wantsRound = true
      }
      return
    }
    q.passedOver = null
    if (passedOver !== null && seen.at !== null && isLater(passedOver.at, seen.at)) {
      this.learned(q, passedOver)
    } else if (seen.holds.state === 'none' && known.holds.state === 'none') {
      // That the server itself said so stays true when a round without the draft follows.
      this.learned(q, { ...seen, at: laterVersion(known.at, seen.at) })
    } else {
      this.learned(q, seen)
    }
  }

  private learnRefused(q: Question, holds: ServerHolds, on: number | null): void {
    if (holds.state === 'draft') {
      this.learnDraft(q, holds.answer, holds.updatedAt, holds.editorId, on)
      return
    }
    // Without a draft every version there ever was is over, also those that only the rows of this
    // browser name.
    const submitted = holds.state === 'submitted'
    const at = submitted
      ? submittedAfter(q.known, on)
      : this.rowsOf(q.id)
          .map((row) => row.base)
          .reduce(laterVersion, laterVersion(q.known.at, on))
    q.passedOver = null
    this.wantsRound = true
    this.learned(q, { holds, at, ended: false, awaitsRound: true })
    if (submitted) this.options.onSubmittedElsewhere?.()
  }

  /**
   * The reply to a save says which draft there is; the save was made `on` the draft of that version.
   * If that is still what is known, the reply is later, whatever the times say. They mislead when a
   * round was read while a draft was being stored (`disagrees`), and when the clock of the server
   * was set back.
   */
  private learnDraft(
    q: Question,
    answer: ClarifyAnswer,
    version: number | null,
    editorId: string | null,
    on: number | null,
  ): void {
    const { known } = q
    const doubtful = knowsLater(known, version)
    if (doubtful && (isOver(known.holds) || heldVersion(q) !== on)) {
      // "No draft" with the time of this very draft: only another round tells which of the two is
      // right.
      if (known.holds.state !== 'none') return
      q.known = { ...known, awaitsRound: true }
      this.wantsRound = true
      return
    }
    if (doubtful) this.wantsRound = true
    // The draft that is known once more does not say whether it is still there.
    const awaitsRound = doubtful || (known.awaitsRound && heldVersion(q) === version)
    const holds: ServerHolds = { state: 'draft', answer, updatedAt: version, editorId }
    this.learned(q, { holds, at: version, ended: false, awaitsRound })
  }

  private learned(q: Question, known: Known): void {
    const closes = isOver(known.holds) && !isOver(q.known.holds)
    q.known = known
    if (known.holds.state === 'none' && known.at !== null && q.edit?.from) {
      // The draft it was typed on is gone, and with it what "back to the start" means (§5.1).
      q.edit.from = q.empty
    }
    // Of a question that is new here no page shows a form yet.
    if (!closes || !this.questions.has(q.id)) return
    // A form that is closed while it has the focus drops it, and in the dialog the focus then lands
    // on another question.
    q.form += 1
    this.announceStop()
  }

  /** Everything unconfirmed of a question, whether the page shows it or not. */
  private rowsOf(questionId: string): UnconfirmedRow[] {
    const q = this.questions.get(questionId)
    return [
      ...(q?.edit ? [q.edit.row] : []),
      ...(q?.kept ?? []).map((kept) => kept.edit.row),
      ...this.waiting.filter((row) => row.questionId === questionId),
    ]
  }

  /** The server holds an answer of this row, and the user who is signed in wrote it. */
  private holdsOwn(q: Question, row: UnconfirmedRow): boolean {
    const { holds } = q.known
    return (
      holds.state === 'draft' &&
      this.userId !== null &&
      holds.editorId === this.userId &&
      [row.answer, ...row.sent].some((answer) => answersEqual(answer, holds.answer))
    )
  }

  // --- the answer in the form ---

  /** What stands in the form, and the stored version that an edit of it is typed on. */
  private shown(q: Question): { answer: ClarifyAnswer; version: number | null } {
    const held = { answer: heldAnswer(q), version: heldVersion(q) }
    // Also while a save is still under way: what the user typed last is not what was submitted.
    if (isOver(q.known.holds)) return held
    if (q.edit !== null) return { answer: q.edit.row.answer, version: q.edit.on }
    // A declined answer arrived after all, and what the user chose instead is being put back
    // (§5.4).
    const restoring = q.kept.find(
      (kept) => kept.busy && kept.favoured !== null && this.holdsOwn(q, kept.edit.row),
    )
    return restoring?.favoured ?? held
  }

  /**
   * Whether the answer the user still saw has made way for another one. That one must not be
   * replaced before anybody has seen it: the edit is not taken, and the button asks once more.
   */
  private isOutdated(q: Question, drawn: ClarifyQuestionDraft | undefined): boolean {
    if (drawn === undefined) return false
    if (drawn.formKey !== String(q.form)) return true
    // An answer that the user has just typed is not on the screen either.
    return q.edit === null && !answersEqual(drawn.answer, this.shown(q).answer)
  }

  /** A step that may take the user's answer out of the form. true: another one stands there now. */
  private replacing(q: Question, step: () => void): boolean {
    const before = this.shown(q).answer
    step()
    const replaced = !answersEqual(before, this.shown(q).answer)
    if (replaced) q.form += 1
    return replaced
  }

  private countChange(q: Question): void {
    this.generation += 1
    q.generation = this.generation
  }

  /**
   * An edit, or going back to an earlier one. `waitedFor`: leaving the page waits until this
   * browser has it.
   */
  private type(q: Question, answer: ClarifyAnswer, waitedFor: boolean): void {
    const before = q.edit
    const shown = this.shown(q)
    this.countChange(q)
    const generation = waitedFor ? q.generation : null
    const sent = before === null ? [] : mergeSent(...this.givenAway(before))
    const from = before === null ? shown.answer : before.from
    const isBack = before !== null && from !== null && answersEqual(from, answer)
    // An answer that another tab has sent may still take the place of this one, and then the page
    // has to ask. It also has to be there still, which is what the page may be asking about.
    const { holds, awaitsRound } = q.known
    const isSafe =
      sent.length === 0 &&
      !(awaitsRound && holds.state === 'draft') &&
      q.kept.every(({ edit }) => this.cannotLand(q, edit))
    if (isBack && isSafe) {
      // Back to what the server confirmed, and nothing else went out: there is nothing to save. The
      // form follows the server again, which may hold something newer by now.
      this.rows.remove(before.row.id, generation)
      this.leaveForm(q)
      q.undone = before
      if (!answersEqual(answer, this.shown(q).answer)) q.form += 1
      return
    }
    // Part of the same change: should this edit be undone before it is written, the deletion still
    // has to be.
    if (before !== null) this.rows.remove(before.row.id, generation)
    // Not older than the version its save names: another tab goes by the row alone when it decides
    // whether the answer can still land (§3.1).
    const base = laterVersion(before?.row.base ?? null, shown.version)
    const edit: Edit = {
      row: this.newRow(q, answer, base, sent),
      on: shown.version,
      from,
      maybeSent: false,
      chain: before?.chain ?? newChain(),
    }
    q.edit = edit
    this.rows.add(edit.row, edit.chain, generation)
    if (q.stopped) return
    q.error = null
    if (!this.isOnTop(q, edit)) this.sendLater(q)
  }

  /** To the last answer that this browser holds, else to what the server confirmed. */
  private goBack(q: Question): void {
    const { edit, undone } = q
    // Typed back to what the server confirmed, and maybe on from there, but nothing of that was
    // written: this browser still holds the answer from before.
    const isBefore = edit === null || stillHeld(edit.chain) === null
    const before = isBefore && undone !== null && stillHeld(undone.chain) !== null ? undone : edit
    if (before === null) return
    if (edit !== null && edit !== before) {
      before.row = { ...before.row, sent: mergeSent(...before.row.sent, ...this.givenAway(edit)) }
      this.rows.remove(edit.row.id)
    }
    q.edit = before
    this.type(q, stillHeld(before.chain) ?? before.from ?? heldAnswer(q), false)
  }

  /**
   * What another edit has to remember when it takes the place of this one: whatever may still
   * arrive.
   */
  private givenAway(edit: Edit): ClarifyAnswer[] {
    return edit.maybeSent ? [...edit.row.sent, edit.row.answer] : edit.row.sent
  }

  private newRow(
    q: Question,
    answer: ClarifyAnswer,
    base: number | null,
    sent: ClarifyAnswer[],
  ): UnconfirmedRow {
    // It orders the rows of this browser, also while the clock stands still or after it was set
    // back.
    this.lastEditedAt = Math.max(this.options.now(), this.lastEditedAt + 1)
    return {
      id: this.options.newId(),
      questionId: q.id,
      answer: cloneAnswer(answer),
      base,
      sent,
      userId: this.userId,
      editedAt: this.lastEditedAt,
      refused: false,
    }
  }

  private leaveForm(q: Question): void {
    this.stopDelay(q)
    q.edit = null
    q.undone = null
    q.due = false
    q.error = null
    q.stopped = false
    q.checkFirst = null
    q.saveFirst = false
  }

  // --- sending it ---

  /**
   * Typed on top of the answer that is being saved: goes out when that one is stored, and not if
   * that fails.
   */
  private isOnTop({ flight }: Question, edit: Edit): boolean {
    return flight?.kind === 'save' && flight.edit.chain === edit.chain
  }

  /** When the user pauses, or right after the request under way. */
  private sendLater(q: Question): void {
    if (this.sealed) return
    if (q.flight !== null) {
      q.due = true
      return
    }
    this.stopDelay(q)
    q.cancelDelay = this.options.schedule(() => {
      q.cancelDelay = null
      this.sendEdit(q)
      this.finish()
    }, this.options.debounceMs ?? 500)
  }

  private stopDelay(q: Question): void {
    q.cancelDelay?.()
    q.cancelDelay = null
  }

  /** Now, or right after what is under way for the question. */
  private sendEdit(q: Question): void {
    const { edit, checkFirst } = q
    if (this.sealed || edit === null) return
    if (q.flight !== null || q.taking) {
      if (this.isOnTop(q, edit)) return
      q.due = true
      q.error = null
      return
    }
    this.stopDelay(q)
    q.due = false
    q.error = null
    q.stopped = false
    q.checkFirst = null
    if (checkFirst !== null) {
      this.notAwaiting(q, checkFirst.error, true)
      return
    }
    q.flight = {
      kind: 'save',
      edit,
      answer: edit.row.answer,
      on: edit.on,
      maybeSentBefore: edit.maybeSent,
    }
    edit.maybeSent = true
    void this.transmit(q, q.flight)
  }

  private async transmit(q: Question, flight: SaveFlight | RewriteFlight): Promise<void> {
    const { on } = flight
    let version: number | null = null
    let failure: { error: unknown } | null = null
    try {
      const answer = cloneAnswer(flight.answer)
      const reply = await this.options.send({ ...this.options.key, questionId: q.id, answer, on })
      version = repliedVersion(reply) ?? on
    } catch (error) {
      failure = { error }
    }
    // Stopped or signed out, or the question was submitted: this answer comes too late to change
    // anything.
    if (this.sealed || this.questions.get(q.id) !== q) return
    q.flight = null
    const holds = failure === null ? null : refusedWith(failure.error, q.id)
    if (flight.kind === 'save') {
      if (failure === null) this.saved(q, flight, version)
      else if (holds !== null) this.saveRefused(q, flight, holds)
      else this.saveFailed(q, flight, failure.error)
    } else {
      if (failure === null) this.rewritten(q, flight, version)
      else if (holds !== null) this.rewriteRefused(q, flight, holds)
      else this.rewriteFailed(q, flight, failure.error)
    }
    this.finish()
  }

  private saved(q: Question, { edit, on }: SaveFlight, version: number | null): void {
    const { chain, row } = edit
    // Meanwhile the user has given the same answer in another tab, on something later than what this
    // save was typed on and has become (`merge`). The server has not been asked about that yet.
    const isGivenAgain = q.edit === edit && edit.on !== on && isLater(edit.on, version)
    this.replacing(q, () => {
      this.learnDraft(q, row.answer, version, this.userId, on)
      if (isGivenAgain) {
        q.due = true
      } else if (q.edit === edit) {
        this.leaveForm(q)
      } else if (q.edit?.chain === chain) {
        // Typed on top while it was under way: goes out now, on the version just stored. Its row has
        // to say so (§3.1). If no request can have named that version yet, none of them can land any
        // more.
        const named = laterVersion(q.edit.row.base, q.edit.on)
        const sent = isLater(version, named) ? [] : q.edit.row.sent
        q.edit.on = laterVersion(q.edit.on, version)
        this.rekey(q.edit, { base: q.edit.on, sent })
        q.edit.from = row.answer
        q.undone = null
        q.saveFirst = false
        q.due = true
      }
    })
    if (isGivenAgain) return
    // Declined while it was under way: what the user chose instead has to be put back before the
    // notice can go.
    if (!q.kept.some((kept) => kept.edit === edit && kept.waitsTurn)) {
      this.rows.remove(row.id)
      q.kept = q.kept.filter((kept) => kept.edit !== edit)
    }
    chain.confirmed = row.editedAt
    this.judgeKept(q)
  }

  /** Not a failure: the server says what it holds, and that it did not write this one. */
  private saveRefused(q: Question, flight: SaveFlight, holds: ServerHolds): void {
    flight.edit.maybeSent = flight.maybeSentBefore
    const { edit } = q
    this.replacing(q, () => {
      this.learnRefused(q, holds, flight.on)
      if (edit === null) return
      // Only the latest edit counts; what it was typed over is given up. If the user typed or chose
      // it on another version, the server has not been asked about it yet. Not so if it only took
      // that version from an earlier answer of the user (§4, row 7). Without a draft the server
      // takes no version.
      const asked =
        edit.on === flight.on ||
        (holds.state === 'none' ? edit.on !== null : isLater(edit.on, edit.row.base))
      const next = this.decide(q, edit, asked ? 'refusal' : 'round')
      if (next.do !== 'send') {
        this.settle(q, edit, next.do)
        return
      }
      // The server holds an answer of this chain after all. That is as good as its confirmation
      // (§5.1).
      if (asked) edit.from = heldAnswer(q)
      edit.on = next.on
      q.due = true
    })
    this.judgeKept(q)
  }

  private saveFailed(q: Question, flight: SaveFlight, error: unknown): void {
    if (isConflict(error, 'clarify-round-not-awaiting')) {
      // Not saved, whatever the round will say: a submission until then has to wait for it.
      if (q.edit !== null) q.saveFirst = true
      this.notAwaiting(q, error, false)
      return
    }
    if (q.edit === null) return
    // The mark is one of the question, whichever of its answers has failed.
    q.saveFirst = true
    // An answer from before the one in the form, and not part of it: that one still has its own
    // turn.
    if (q.edit.chain !== flight.edit.chain) return
    q.error = error
    q.stopped = isFinal(error)
    // A round may have come while the save was under way, and nobody would look at it again (§5.1).
    if (!q.due && this.isManaged(q)) this.judge(q)
  }

  /**
   * The round takes no answers just now, and only the round itself says what has become of it (§7).
   * `resend`: the user asked for it, so the answer goes out if the round turns out to be open.
   */
  private notAwaiting(q: Question, error: unknown, resend: boolean): void {
    void this.askRound(q, (loaded) => {
      if (loaded && q.known.holds.state === 'submitted') this.options.onSubmittedElsewhere?.()
      const { edit } = q
      if (edit === null) return
      const next = loaded ? this.decide(q, edit, 'round') : null
      if (next !== null && next.do !== 'send') {
        this.replacing(q, () => this.settle(q, edit, next.do))
        this.judgeKept(q)
      } else if (loaded && resend) {
        q.due = true
      } else {
        q.error = error
        q.saveFirst = true
        q.checkFirst = loaded ? null : { error }
      }
    })
  }

  private async askRound(q: Question, then: (loaded: boolean) => void): Promise<void> {
    const flight: CheckFlight = { kind: 'check' }
    q.flight = flight
    const loaded = await this.refresh()
    if (this.sealed || q.flight !== flight || this.questions.get(q.id) !== q) return
    q.flight = null
    then(loaded)
    this.finish()
  }

  // --- the decision (§4), and what follows from it ---

  private decide(q: Question, edit: Edit, from: 'refusal' | 'round'): UnconfirmedNext {
    const { answer, sent, refused } = edit.row
    return decideUnconfirmed({
      edit: { answer, base: edit.on, sent, refused },
      from,
      server: q.known.holds,
      currentUserId: this.userId,
    })
  }

  /** Anything but "send": the edit leaves the form, and its row goes or becomes a notice. */
  private settle(q: Question, edit: Edit, next: Exclude<UnconfirmedNext['do'], 'send'>): void {
    const wasShown = q.edit === edit
    this.leaveForm(q)
    if (next === 'settled' || next === 'forget') this.rows.remove(edit.row.id)
    else this.keep(q, edit)
    if (next === 'ask' && wasShown) this.announceStop()
  }

  private announceStop(): void {
    for (const listener of [...this.stopListeners]) listener()
  }

  private keep(q: Question, edit: Edit): void {
    if (!isOver(q.known.holds)) this.rows.mark(edit.row)
    q.kept.push({
      edit,
      busy: false,
      failed: false,
      hidden: false,
      waitsTurn: false,
      favoured: null,
    })
    q.kept.sort((a, b) => byAge(a.edit, b.edit))
  }

  /**
   * Ask again with what is known now, and act on every answer but "send" (§5.2, "every later
   * round").
   */
  private judge(q: Question): void {
    const { edit } = q
    if (edit !== null && q.flight === null) {
      const next = this.decide(q, edit, 'round')
      // Typed within the last 500 ms: the form does not change in the middle of a word. The save is
      // about to ask.
      const typing = q.cancelDelay !== null
      if (next.do !== 'send' && !(next.do === 'ask' && typing)) {
        this.replacing(q, () => this.settle(q, edit, next.do))
      }
    }
    this.judgeKept(q)
  }

  /** The notices, against what the server holds now. Whatever comes of it, none of them is sent. */
  private judgeKept(q: Question): void {
    const { holds, at } = q.known
    const over = isOver(holds)
    for (const kept of [...q.kept]) {
      const { row } = kept.edit
      // Being carried out, or still to be pressed again because the declined answer stands on the
      // server.
      if (kept.busy || (kept.favoured !== null && this.holdsOwn(q, row))) continue
      kept.favoured = null
      const next = decideUnconfirmed({
        edit: { ...row, refused: true },
        from: holds.state === 'none' && at !== null ? 'refusal' : 'round',
        server: holds,
        currentUserId: this.userId,
      })
      if (next.do === 'settled' || next.do === 'forget') {
        this.rows.remove(row.id)
        q.kept = q.kept.filter((other) => other !== kept)
        continue
      }
      // A read-only one of a round that is open again can be chosen like the others.
      if (!over) this.rows.mark(row)
      kept.hidden = !over && answersEqual(row.answer, heldAnswer(q))
    }
  }

  // --- what this browser held (§5.2 steps 5 to 7) ---

  private takeRows(read: ClarifyRowsRead, storedWhenReadBegan: ReadonlySet<string>): void {
    for (const rowId of this.missing(read, storedWhenReadBegan)) this.withdraw(rowId)
    for (const found of read.rows) {
      const row = { ...found }
      const own = row.userId === null || row.userId === this.userId
      if (own && this.rows.adopt(row)) this.putOff(row)
    }
    this.takeDraftArray(read.draftArray)
  }

  /** Until its question is there, and the page shows it for a first answer. */
  private putOff(row: UnconfirmedRow): void {
    this.lastEditedAt = Math.max(this.lastEditedAt, row.editedAt)
    this.waiting.push(row)
  }

  /**
   * §3.3: what an older version left, if the server has nothing of this round. Rows like any other,
   * but the oldest.
   */
  private takeDraftArray(answers: readonly ClarifyAnswer[] | null): void {
    const untouched = [...this.questions.values()].every((q) => q.known.holds.state === 'none')
    if (answers === null || this.rows.arrayTaken || !untouched) return
    for (const answer of answers) {
      if (isEmptyClarifyAnswer(answer)) continue
      const row: UnconfirmedRow = {
        id: this.options.newId(),
        questionId: answer.questionId,
        answer: cloneAnswer(answer),
        base: null,
        sent: [],
        userId: this.userId,
        editedAt: 0,
        refused: false,
      }
      this.rows.add(row, null, null)
      this.putOff(row)
    }
    this.rows.dropArray()
  }

  /**
   * Rows that were stored when the read began and are gone: another tab confirmed, replaced or
   * discarded them.
   */
  private missing(read: ClarifyRowsRead, storedWhenReadBegan: ReadonlySet<string>): string[] {
    const found = new Set([...read.rows.map((row) => row.id), ...read.damaged])
    return [...storedWhenReadBegan].filter(
      (rowId) => !found.has(rowId) && this.rows.isStored(rowId),
    )
  }

  private withdraw(rowId: string): void {
    this.rows.forget(rowId)
    this.waiting = this.waiting.filter((row) => row.id !== rowId)
    for (const q of this.questions.values()) {
      this.replacing(q, () => {
        if (q.edit?.row.id === rowId) this.leaveForm(q)
        q.kept = q.kept.filter((kept) => kept.edit.row.id !== rowId)
      })
    }
  }

  private takeWaiting(questionId: string): Edit[] {
    const rows = this.waiting.filter((row) => row.questionId === questionId)
    this.waiting = this.waiting.filter((row) => row.questionId !== questionId)
    return rows.map((row) => {
      const edit: Edit = {
        row,
        on: row.base,
        from: null,
        // Whoever left it here may have sent it.
        maybeSent: true,
        chain: newChain(),
      }
      this.rows.link(row.id, edit.chain)
      return edit
    })
  }

  /** Something is known that was not known before. */
  private review(): void {
    for (const q of this.managed()) {
      if (this.waiting.some((row) => row.questionId === q.id)) this.open(q, false)
      this.judge(q)
    }
  }

  /** Of all that is unconfirmed for a question, only the latest edit takes part in the form. */
  private open(q: Question, opening: boolean): void {
    const current = q.edit
    const held = [
      ...(current === null ? [] : [current]),
      ...q.kept.filter((kept) => !kept.busy).map((kept) => kept.edit),
      ...this.takeWaiting(q.id),
    ].sort(byAge)
    const newest = held.pop()
    if (newest === undefined) return
    const same = held.filter((edit) => answersEqual(edit.row.answer, newest.row.answer))
    const earlier = held.filter((edit) => !same.includes(edit))
    const edit = same.length === 0 ? newest : this.merge(q, [...same, newest], newest)
    this.replacing(q, () => {
      q.kept = q.kept.filter((kept) => kept.busy)
      // Typed while this browser could not be read, it goes on as it was.
      if (opening || edit !== current) this.enter(q, edit)
      for (const older of earlier) this.keep(q, older)
      this.judgeKept(q)
    })
    q.recheck = earlier.length > 0 && q.edit !== null
  }

  /**
   * Opening is the one moment at which a stopped or failed save goes out again without the user.
   */
  private enter(q: Question, edit: Edit): void {
    const next = this.decide(q, edit, 'round')
    if (next.do !== 'send') {
      this.settle(q, edit, next.do)
      return
    }
    this.leaveForm(q)
    edit.on = next.on
    q.edit = edit
    q.saveFirst = true
    q.due = !(q.flight?.kind === 'save' && q.flight.edit === edit)
  }

  /**
   * The same answer more than once: one row for all of them, which knows what any of them may have
   * sent (§3.1). Rows of the same time come from one act of the user: refused in one tab, it is
   * refused.
   */
  private merge(q: Question, all: readonly Edit[], newest: Edit): Edit {
    const sending = q.flight?.kind === 'save' ? q.flight.edit : null
    const edit = [sending, q.edit].find((one) => one !== null && all.includes(one)) ?? newest
    const base = all.map((one) => one.row.base).reduce(laterVersion)
    const sent = mergeSent(...all.flatMap((one) => one.row.sent))
    const { editedAt } = newest.row
    const refused = all.some((one) => one.row.refused && one.row.editedAt === editedAt)
    const row = this.sameAnswer({ ...newest.row, refused }, { base, sent })
    const replaced = all.map((one) => one.row.id)
    this.rows.replace(replaced, row, edit.chain)
    edit.on = all.map((one) => one.on).reduce(laterVersion)
    edit.maybeSent = all.some((one) => one.maybeSent)
    edit.row = row
    return edit
  }

  /**
   * The latest edit has its result: see which of the earlier ones another tab has dealt with
   * meanwhile.
   */
  private async readAgain(q: Question): Promise<void> {
    const stored = this.rows.storedIds()
    let read: ClarifyRowsRead
    try {
      read = await this.options.read()
    } catch {
      return
    }
    if (this.sealed || this.questions.get(q.id) !== q) return
    for (const rowId of this.missing(read, stored)) {
      if (q.kept.some((kept) => !kept.busy && kept.edit.row.id === rowId)) this.withdraw(rowId)
    }
    this.judgeKept(q)
    this.finish()
  }

  // --- the notices (§5.4) ---

  /** "Use this answer": one conditional save, which takes the place of the edit in the form. */
  private chosen(q: Question, edit: Edit): Edit {
    const { row, maybeSent } = edit
    const over = q.edit
    const shown = this.shown(q)
    // The later of the version it was typed on and the one in the form: the user has seen both. If
    // the server said that it holds no draft, neither of them exists any more.
    const none = q.known.holds.state === 'none' && q.known.at !== null
    const on = none ? null : laterVersion(row.base, shown.version)
    const given = over === null ? [] : this.givenAway(over)
    return {
      row: this.newRow(q, row.answer, on, mergeSent(...row.sent, ...given)),
      on,
      from: over === null ? shown.answer : over.from,
      maybeSent,
      chain: over?.chain ?? newChain(),
    }
  }

  private notice(rowId: string): { q: Question; kept: Kept } | null {
    if (this.sealed) return null
    for (const q of this.questions.values()) {
      const kept = q.kept.find((one) => one.edit.row.id === rowId)
      if (kept !== undefined && !kept.busy && !q.taking) return { q, kept }
    }
    return null
  }

  /**
   * What is to stand on the server instead of a declined answer: what it holds, unless that is the
   * declined one.
   */
  private favour(q: Question, kept: Kept): { answer: ClarifyAnswer; version: number | null } {
    if (kept.favoured === null || !this.holdsOwn(q, kept.edit.row)) {
      kept.favoured = { answer: heldAnswer(q), version: heldVersion(q) }
    }
    return kept.favoured
  }

  /**
   * "Discard this answer". It may still be on its way, and must not turn up on the server later.
   */
  private resolveDecline(q: Question, kept: Kept): void {
    const { edit } = q
    const { row, on } = kept.edit
    if (edit !== null && !isLater(on, edit.on)) {
      // The answer in the form is about to go out anyway, on a version that is not older. Should
      // the declined one get there first, it is recognised as the user's own.
      const sent = mergeSent(...edit.row.sent, ...row.sent, row.answer)
      this.rekey(edit, { base: laterVersion(edit.row.base, edit.on), sent })
      this.deleteNotice(q, kept)
      return
    }
    if (this.cannotLand(q, kept.edit)) {
      this.deleteNotice(q, kept)
      return
    }
    if (q.flight !== null || q.cancelDelay !== null) {
      kept.waitsTurn = true
      return
    }
    // Store once more what the server holds: the content stays, the version moves on. If it holds
    // the declined answer by now, store what stood there when the user declined it.
    const { answer } = this.favour(q, kept)
    const { holds } = q.known
    const unchanged = holds.state === 'draft' && answersEqual(answer, holds.answer)
    q.flight = {
      kind: 'rewrite',
      kept,
      answer,
      on: heldVersion(q),
      editorId: unchanged ? holds.editorId : this.userId,
    }
    void this.transmit(q, q.flight)
  }

  /** Every version that a request of this edit can have named, up to `on`, is over. */
  private cannotLand(q: Question, { row, on }: Edit): boolean {
    const { holds, at } = q.known
    if (isOver(holds)) return true
    if (holds.state === 'none') return row.base !== null && !isLater(on, at)
    return isLater(at, on) && !this.holdsOwn(q, row)
  }

  /** The same edit under a new row: a row never changes (§3.1). */
  private rekey(edit: Edit, change: Partial<Pick<UnconfirmedRow, 'base' | 'sent'>>): void {
    const row = this.sameAnswer(edit.row, change)
    this.rows.replace([edit.row.id], row, edit.chain)
    edit.row = row
  }

  private sameAnswer(
    row: UnconfirmedRow,
    change: Partial<Pick<UnconfirmedRow, 'base' | 'sent'>>,
  ): UnconfirmedRow {
    return { ...row, ...change, id: this.options.newId(), userId: this.userId }
  }

  private rewritten(q: Question, flight: RewriteFlight, version: number | null): void {
    const { kept } = flight
    this.learnDraft(q, flight.answer, version, flight.editorId, flight.on)
    if (q.edit !== null && q.edit.on === kept.favoured?.version && q.edit.on !== version) {
      // Typed on what has just been stored once more. Nobody has changed it, so the edit moves on
      // with it (§5.1).
      this.rekey(q.edit, { base: version })
      q.edit.on = version
    }
    kept.favoured = null
    this.deleteNotice(q, kept)
  }

  private rewriteRefused(q: Question, flight: RewriteFlight, holds: ServerHolds): void {
    const replaced = this.replacing(q, () => this.learnRefused(q, holds, flight.on))
    if (replaced && !isOver(q.known.holds)) this.announceStop()
    this.resolveDecline(q, flight.kept)
    this.judgeKept(q)
  }

  private rewriteFailed(q: Question, { kept }: RewriteFlight, error: unknown): void {
    const fail = (): void => {
      this.replacing(q, () => {
        kept.busy = false
        kept.failed = true
      })
    }
    if (!isConflict(error, 'clarify-round-not-awaiting')) {
      fail()
      return
    }
    void this.askRound(q, (loaded) => {
      if (loaded && isOver(q.known.holds)) this.resolveDecline(q, kept)
      else fail()
    })
  }

  private deleteNotice(q: Question, kept: Kept): void {
    kept.busy = true
    kept.failed = false
    this.rows.remove(kept.edit.row.id, null, (deleted) => {
      kept.busy = false
      kept.failed = !deleted
      if (deleted) q.kept = q.kept.filter((other) => other !== kept)
    })
  }

  // --- the end of a step ---

  private isManaged(q: Question): boolean {
    return this.options.isManaged?.(q.id) ?? true
  }

  private managed(questionIds?: readonly string[]): Question[] {
    return [...this.questions.values()].filter((q) =>
      questionIds === undefined ? this.isManaged(q) : questionIds.includes(q.id),
    )
  }

  /**
   * What had to wait for the last request of a question: first its latest edit, then the declined
   * answers.
   */
  private proceed(q: Question): void {
    while (q.flight === null && !q.taking) {
      if (q.due && q.edit !== null) {
        this.sendEdit(q)
        continue
      }
      const next = q.kept.find((kept) => kept.waitsTurn)
      if (next === undefined || q.cancelDelay !== null) break
      next.waitsTurn = false
      this.resolveDecline(q, next)
    }
    if (q.recheck && q.edit === null) {
      q.recheck = false
      void this.readAgain(q)
    }
  }

  private finish(): void {
    if (this.wantsRound) {
      this.wantsRound = false
      void this.refresh()
    }
    this.rows.commit()
    if (!this.sealed) for (const q of this.questions.values()) this.proceed(q)
    this.rows.commit()
    this.emit()
  }

  private emit(): void {
    if (this.listeners.size === 0) return
    const state = this.getState()
    for (const listener of [...this.listeners]) listener(state)
  }
}

export function createClarifyDraftDurabilityController(
  options: ClarifyDraftDurabilityOptions,
): ClarifyDraftDurabilityController {
  return new ClarifyDraftDurabilityControllerImpl(options)
}
