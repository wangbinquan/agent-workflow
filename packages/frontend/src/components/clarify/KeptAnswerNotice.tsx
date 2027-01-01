// RFC-750 §5.3 — an answer of the user that this browser still keeps and the server does not have,
// said where the question is answered; and the frame of a question, which holds those notices and
// keeps the keyboard out of an answer that has just taken the user's place (§5.2). The clarify page
// and the centralized answer dialog use both.

import {
  Component,
  createRef,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  isClarifyAnswerConfirmed,
  normalizeClarifyDecision,
  type ClarifyAnswer,
  type ClarifyQuestion,
} from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import { ClampedText } from '@/components/ClampedText'
import { FeedbackStack } from '@/components/FeedbackStack'
import { NoticeBanner } from '@/components/NoticeBanner'
import { DecisionReadback } from '@/components/clarify/mindmap/DecisionDetails'
import { nameQuestions } from '@/components/clarify/UnsyncedSubmitConfirm'
import { answersEqual } from '@/lib/clarify/answers'
import type { ClarifyKeptAnswer, ClarifyQuestionDraft } from '@/lib/clarify/durability'
import { clarifyAnswerPreview } from '@/lib/clarify/mindmap/projection'
import type {
  ClarifyDamagedRow,
  ClarifyRoundSession,
  ClarifyRoundView,
  ClarifyStopReason,
} from '@/lib/clarify/roundQueue'
import { isEmptyClarifyAnswer } from '@/lib/clarify/unconfirmed'

const SENTENCES = {
  'server-differs': 'clarify.kept.serverDiffers',
  'server-none': 'clarify.kept.serverNone',
  earlier: 'clarify.kept.earlier',
  'read-only': 'clarify.kept.readOnly',
} as const satisfies Record<ClarifyKeptAnswer['kind'], string>

export interface KeptAnswerNoticeProps {
  question: ClarifyQuestion
  /** What the page numbers the question with. */
  number: number
  kept: ClarifyKeptAnswer
  /** The answer in the form. */
  shown: ClarifyAnswer
  /** The user has typed that next to this notice. */
  isTyped: boolean
  disabled: boolean
  onUse: () => void
  onDiscard: () => void
  onGotIt: () => void
}

export function KeptAnswerNotice(props: KeptAnswerNoticeProps): ReactElement {
  const { t } = useTranslation()
  const { question, kept, shown } = props
  const { answer } = kept
  const preview = clarifyAnswerPreview(question, answer)
  const isBlank = preview.trim() === ''
  // The preview has neither the notes nor the mark.
  const hasNotes = normalizeClarifyDecision(answer.decision) !== undefined
  const onlyThisIsConfirmed =
    isClarifyAnswerConfirmed(question, answer) && !isClarifyAnswerConfirmed(question, shown)
  const disabled = props.disabled || kept.busy
  // Somebody may have emptied the question: the reader sees no answer then, as where there is none.
  const byServer =
    kept.kind === 'server-differs' && isEmptyClarifyAnswer(shown) ? 'server-none' : kept.kind
  const kind = props.isTyped && kept.kind !== 'read-only' ? 'earlier' : byServer

  return (
    <NoticeBanner tone="warning" size="compact" testid={`clarify-kept-answer-${kept.rowId}`}>
      <div className="stack--sm">
        <div>{t(SENTENCES[kind], { n: props.number, title: question.title })}</div>
        {(!isBlank || !hasNotes) && (
          <div>
            <ClampedText text={isBlank ? t('clarify.kept.empty') : preview} />
          </div>
        )}
        {hasNotes && <DecisionReadback decision={answer.decision} hideUnmarked />}
        {onlyThisIsConfirmed && <div>{t('mindmap.confirmed')}</div>}
        {kept.failed && <div>{t('clarify.kept.failed')}</div>}
        {/* With the keys no button turns into another one while it is being pressed. */}
        <div className="page__actions">
          {kept.kind === 'read-only' ? (
            <button
              key="got-it"
              type="button"
              className="btn btn--sm"
              disabled={disabled}
              onClick={props.onGotIt}
            >
              {t('clarify.kept.gotIt')}
            </button>
          ) : (
            <>
              <button
                key="use"
                type="button"
                className="btn btn--sm"
                disabled={disabled}
                onClick={props.onUse}
              >
                {t('clarify.kept.use')}
              </button>
              <button
                key="discard"
                type="button"
                className="btn btn--sm"
                disabled={disabled}
                onClick={props.onDiscard}
              >
                {t('clarify.kept.discard')}
              </button>
            </>
          )}
        </div>
      </div>
    </NoticeBanner>
  )
}

/** A row of this browser that cannot be read. Nobody can tell which question it belongs to. */
export function DamagedAnswerNotice({
  row,
  onGotIt,
}: {
  row: ClarifyDamagedRow
  onGotIt: () => void
}): ReactElement {
  const { t } = useTranslation()
  return (
    <NoticeBanner
      tone="warning"
      size="compact"
      testid={`clarify-kept-damaged-${row.rowId}`}
      action={
        <button type="button" className="btn btn--sm" disabled={row.busy} onClick={onGotIt}>
          {t('clarify.kept.gotIt')}
        </button>
      }
    >
      <div>{t('clarify.kept.damaged')}</div>
      {row.failed && <div>{t('clarify.kept.failed')}</div>}
    </NoticeBanner>
  )
}

/** How many questions have a notice, and the way to the first, where that may be out of sight. */
export function KeptAnswersLine({
  count,
  testid,
  disabled,
  onShow,
}: {
  count: number
  testid: string
  disabled?: boolean
  onShow: () => void
}): ReactElement {
  const { t } = useTranslation()
  return (
    <NoticeBanner
      tone="warning"
      size="compact"
      testid={testid}
      action={
        <button type="button" className="btn btn--sm" disabled={disabled} onClick={onShow}>
          {t('clarify.kept.show')}
        </button>
      }
    >
      {t('clarify.kept.summary', { count })}
    </NoticeBanner>
  )
}

const STOPPED = {
  submit: {
    choose: 'clarify.unsynced.submitStopped',
    changed: 'clarify.unsynced.submitChanged',
    submitted: 'clarify.unsynced.submitTaken',
    // The server's own sentence for such a round.
    closed: 'errors.clarify-round-terminal',
  },
  followup: {
    choose: 'clarify.unsynced.followupStopped',
    changed: 'clarify.unsynced.followupChanged',
    submitted: 'clarify.unsynced.followupTaken',
    closed: 'clarify.unsynced.followupClosed',
  },
} as const

/** 'unsaved': it could not be saved first, and nobody was there to be asked about that. */
type StopReason = ClarifyStopReason | 'unsaved'

/** Only what matters most is said. A round that has ended leaves nothing to look at. */
const REASONS: readonly StopReason[] = ['closed', 'changed', 'submitted', 'unsaved']

export interface StoppedByQuestions {
  what: keyof typeof STOPPED
  /** At least one. */
  stops: readonly { questionId: string; reason: StopReason }[]
  /** The questions of the round, as the page numbers them. */
  questions: readonly { id: string; number: number; title: string }[]
  /** What the page shows of the round then. */
  view: ClarifyRoundView
}

/** What a page knows of the round whenever it is drawn. */
export interface StoppedRoundNow {
  noticeQuestionIds: readonly string[]
  /** Nothing of the round is left to answer. */
  isOver: boolean
  /** Whether somebody has submitted this question. */
  isTaken: (questionId: string) => boolean
}

const TASK_FIRST: ReadonlySet<string> = new Set([
  'task-stopped',
  'illegal-task-transition',
  'task-execution-outcome-unknown',
])

/**
 * The round still waits for its answers, but the server takes none as its task stands now. What the
 * user is to do about that is done on other pages.
 */
export function sendsToTask(error: unknown): boolean {
  return error instanceof ApiError && TASK_FIRST.has(error.code)
}

/** Says that something was stopped, by which questions, and what to do now (§5.5). */
export class StoppedByQuestionsError extends Error {
  /** The questions that it says somebody has submitted. */
  readonly takenIds: readonly string[]
  private readonly t: TFunction
  private readonly stopped: StoppedByQuestions
  /** The questions in which something is to be done first. */
  private readonly asksAbout: readonly string[]
  /** That is a choice in a notice; otherwise the next attempt takes the sentence away. */
  private readonly isChoice: boolean
  /** The sentence ends with something to do in this round. */
  private readonly asks: boolean

  /** `isRoundOpen`: another question can still be answered, perhaps one that has come since. */
  constructor(t: TFunction, stopped: StoppedByQuestions, isRoundOpen = false) {
    const { what, stops, questions, view } = stopped
    const reason = REASONS.find((one) => stops.some((stop) => stop.reason === one)) ?? 'changed'
    const ids = stops.filter((stop) => stop.reason === reason).map(({ questionId }) => questionId)
    // All of them: the next attempt submits what their forms show by then.
    const named = questions.filter(({ id }) => ids.includes(id))
    const shown = ids.map((id) => view.questions[id])
    // A notice whose button was pressed before goes by itself. With it would go the only sentence
    // which says that nothing was submitted.
    const isChoice =
      reason === 'changed' &&
      shown.every((question) => question?.notices.some(({ busy }) => !busy) === true)
    const showsAnswers = shown.every(
      (question) => question !== undefined && !isEmptyClarifyAnswer(question.answer),
    )
    // Then there is no question left to ask about, and the page says who has submitted them.
    const isRoundSubmitted =
      reason === 'submitted' &&
      !isRoundOpen &&
      questions.every(({ id }) => ids.includes(id) || view.questions[id]?.editable === false)
    const because = what === 'followup' && isRoundSubmitted ? 'closed' : reason
    const sentence =
      because === 'unsaved'
        ? 'clarify.unsynced.submitUnsaved'
        : STOPPED[what][isChoice && showsAnswers ? 'choose' : because]
    super(
      t(sentence, {
        count: named.length,
        questions: nameQuestions(t, named),
        // In the answer dialog they are gone by now, and the next ones have their numbers.
        titles: named
          .map(({ title }) => t('clarify.unsynced.titleOnly', { title }))
          .join(t('clarify.unsynced.questionSeparator')),
      }),
    )
    this.takenIds = reason === 'submitted' ? ids : []
    this.t = t
    this.stopped = stopped
    this.asksAbout = reason === 'changed' || reason === 'unsaved' ? ids : []
    this.isChoice = isChoice
    this.asks = this.asksAbout.length > 0 || (what === 'submit' && reason === 'submitted')
  }

  /**
   * What a page still says of why something was not submitted or generated; null: nothing any more.
   * Once the round is over nothing can be tried again either, but what the server refused says what
   * has become of it, unless it was about the task.
   */
  static now(error: unknown, { noticeQuestionIds, isOver, isTaken }: StoppedRoundNow): unknown {
    if (!(error instanceof StoppedByQuestionsError)) {
      const isRefusal = error instanceof ApiError && error.status === 409
      return !isOver || (isRefusal && !sendsToTask(error)) ? error : null
    }
    const { t, stopped, asks, asksAbout, isChoice } = error
    if (isOver && asks) return null
    const left = isChoice ? asksAbout.filter((id) => noticeQuestionIds.includes(id)) : asksAbout
    if (isChoice && left.length === 0) return null
    if (left.length === 0 || !left.every(isTaken)) return error
    // Nothing can be done in them any more.
    const stops = left.map((questionId) => ({ questionId, reason: 'submitted' as const }))
    return new StoppedByQuestionsError(t, { ...stopped, stops }, true)
  }
}

export interface ClarifyQuestionFrameProps {
  question: ClarifyQuestion
  /** What the page numbers it with. */
  number: number
  draft: ClarifyQuestionDraft
  /** Carries out what the buttons of the notices say. null: not there yet, and neither are they. */
  session: Pick<ClarifyRoundSession, 'takeAnswer' | 'declineAnswer' | 'acknowledge'> | null
  /** Dims the question, but not while it has a notice: that stays in use (§5.2). */
  locked?: boolean
  /** While the page submits: the notices must not change the form either. */
  disabled: boolean
  /** Goes before the notices. */
  intro?: ReactNode
  /** Says instead of a notice why the answer in the form is another one now. */
  explanationRef?: RefObject<HTMLElement | null>
  /** The question leaves the page while it has the focus; its elements are still there. */
  onGoneWithFocus?: () => void
  /** The form, with `draft.formKey` in its key. */
  children: ReactNode
}

/**
 * For what explains why the focus was taken out of a form: the rest of the sentence that was being
 * typed arrives there, and its blanks would scroll the explanation out of sight.
 */
export function keepBlanks(event: KeyboardEvent): void {
  if (event.key === ' ' && event.target === event.currentTarget) event.preventDefault()
}

/** The mindmap handles Enter for the whole answer area around the question (§5.2). */
function keepKeys(event: KeyboardEvent): void {
  if (event.key !== 'Escape') event.stopPropagation()
  keepBlanks(event)
}

interface ClarifyQuestionFrameState {
  /** The last answer that was typed next to a notice; null: none. */
  typed: ClarifyAnswer | null
}

/**
 * One question: its notices, then its form. When another answer takes the place of the one in the
 * form and the focus is in this question, the focus goes to the notices in the same step: the next
 * key would otherwise change somebody else's answer.
 *
 * A class, because only `getSnapshotBeforeUpdate` sees where the focus is before React takes the old
 * form out of the document.
 */
export class ClarifyQuestionFrame extends Component<
  ClarifyQuestionFrameProps,
  ClarifyQuestionFrameState,
  boolean
> {
  private readonly frame = createRef<HTMLDivElement>()
  private readonly notices = createRef<HTMLDivElement>()
  override state: ClarifyQuestionFrameState = { typed: null }

  /**
   * What was typed next to a notice stays the user's own when it is saved. With the next pause the
   * notice would otherwise go back to its first sentence, with the next key to the second again, and
   * where one of them takes a line more the form moves each time (§5.3).
   */
  static getDerivedStateFromProps({
    draft: { answer, editable, notices },
  }: Readonly<ClarifyQuestionFrameProps>): ClarifyQuestionFrameState | null {
    if (!editable) return { typed: null }
    return notices.some(({ kind }) => kind === 'earlier') ? { typed: answer } : null
  }

  getSnapshotBeforeUpdate(): boolean {
    return this.holdsFocus()
  }

  componentDidUpdate(
    before: Readonly<ClarifyQuestionFrameProps>,
    _state: Readonly<ClarifyQuestionFrameState>,
    heldFocus?: boolean,
  ): void {
    if (heldFocus !== true) return
    const { draft, explanationRef } = this.props
    const isReplaced = before.draft.formKey !== draft.formKey
    const keepsFocus = this.holdsFocus()
    // Otherwise a notice may have gone, together with the button that was pressed in it.
    if (!isReplaced && keepsFocus) return
    const opens = !before.draft.editable && draft.editable
    if (opens && !keepsFocus && this.notices.current === null) {
      // Nobody was typing in the closed form. The next key is for the one that takes its place.
      this.frame.current
        ?.querySelector<HTMLElement>('.clarify-question')
        ?.focus({ preventScroll: true })
      return
    }
    const target = this.notices.current ?? explanationRef?.current ?? this.frame.current
    target?.focus()
  }

  componentWillUnmount(): void {
    if (this.holdsFocus()) this.props.onGoneWithFocus?.()
  }

  private holdsFocus(): boolean {
    const frame = this.frame.current
    const active = document.activeElement
    if (frame === null || active === null) return false
    if (frame.contains(active)) return true
    // The mindmap has more controls of the question outside, the one that confirms it among them.
    const pane = frame.closest('.mindmap-workspace__detail')
    return (
      pane?.contains(active) === true &&
      active.closest('.mindmap-question__answer, .mindmap-question__actions') !== null
    )
  }

  /** The button is about to be disabled, and its notice to go. Neither may drop the focus. */
  private press(act: () => void): void {
    this.notices.current?.focus({ preventScroll: true })
    act()
  }

  render(): ReactElement {
    const { question, number, draft, session, locked = false, disabled, intro } = this.props
    const { typed } = this.state
    // Dimmed says "dealt with, skip it", and its buttons would look disabled.
    const dimmed = locked && draft.notices.length === 0
    return (
      <div
        ref={this.frame}
        tabIndex={-1}
        className={'clarify-question-wrapper' + (dimmed ? ' clarify-question-wrapper--locked' : '')}
        data-question-wrapper-id={question.id}
        data-locked={locked ? 'true' : undefined}
        onKeyDown={(event) => {
          if (event.target === event.currentTarget) keepKeys(event)
        }}
      >
        {intro}
        {draft.notices.length > 0 && (
          <div
            ref={this.notices}
            tabIndex={-1}
            onKeyDown={keepKeys}
            data-testid={`clarify-kept-answers-${question.id}`}
          >
            <FeedbackStack>
              {draft.notices.map((kept) => (
                <KeptAnswerNotice
                  key={kept.rowId}
                  question={question}
                  number={number}
                  kept={kept}
                  shown={draft.answer}
                  isTyped={typed !== null && answersEqual(typed, draft.answer)}
                  disabled={disabled}
                  onUse={() => this.press(() => session?.takeAnswer(kept.rowId, draft))}
                  onDiscard={() => this.press(() => session?.declineAnswer(kept.rowId))}
                  onGotIt={() => this.press(() => session?.acknowledge(kept.rowId))}
                />
              ))}
            </FeedbackStack>
          </div>
        )}
        {this.props.children}
      </div>
    )
  }
}
