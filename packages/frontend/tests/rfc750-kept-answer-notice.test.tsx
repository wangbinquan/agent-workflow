// RFC-750 §5.2, §5.3, §5.5 — slips that only showed on the real pages.
//
// In a question that was submitted through the answer dialog the notice about my own answer was
// dimmed together with the question, so that "Got it" looked disabled although it works. "Confirmed"
// behind the kept answer stood in larger type than the rest of the notice, and the answer itself in
// a fixed-width font. A kept note was introduced by "Unmarked", and nothing said what is unmarked.
// And the first blank typed after the focus had been moved to the notice scrolled it out of sight.
// A submission that was held back because a colleague had submitted one question alone said nothing at
// all: the button seemed to be broken. Other sentences were untrue in some states, "yours is next to
// the question" for one, where there was nothing to choose. The implementation gate added what no case
// noticed when it was taken out: a button that can be pressed twice, a failure nobody hears of, and
// words that are not true of the answer they stand next to. Its second reading: of two answers that had
// changed only one was named, and the next click submitted the other one unseen; a round that had been
// withdrawn was said to be submitted elsewhere; and "Got it" became "Use this answer" under the finger.
import { createRef } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  clarifyAnswerBasis,
  type ClarifyAnswer,
  type ClarifyDecision,
  type ClarifyQuestion,
} from '@agent-workflow/shared'
import {
  ClarifyQuestionFrame,
  DamagedAnswerNotice,
  StoppedByQuestionsError,
  type ClarifyQuestionFrameProps,
  type StoppedByQuestions,
} from '../src/components/clarify/KeptAnswerNotice'
import { DecisionReadback } from '../src/components/clarify/mindmap/DecisionDetails'
import {
  UnsyncedSubmitConfirm,
  type UnsyncedSubmitConfirmHandle,
} from '../src/components/clarify/UnsyncedSubmitConfirm'
import { ApiError } from '../src/api/client'
import i18n from '../src/i18n'
import type { ClarifyKeptAnswer } from '../src/lib/clarify/durability'
import type { ClarifyRoundView, ClarifyStopReason } from '../src/lib/clarify/roundQueue'

afterEach(async () => {
  cleanup()
  await i18n.changeLanguage('en-US')
})

const question = {
  id: 'q1',
  title: 'Which database?',
  kind: 'single',
  recommended: false,
  options: ['SQLite', 'PostgreSQL'].map((label) => ({
    label,
    description: '',
    recommended: false,
    recommendationReason: '',
  })),
} satisfies ClarifyQuestion

const choice = (index: number): ClarifyAnswer => ({
  questionId: 'q1',
  selectedOptionIndices: [index],
  selectedOptionLabels: [question.options[index]!.label],
  customText: '',
})

const keptAnswer = (over: Partial<ClarifyKeptAnswer> = {}): ClarifyKeptAnswer => ({
  rowId: 'row',
  kind: 'read-only',
  answer: choice(0),
  busy: false,
  failed: false,
  ...over,
})

const framed = (notices: ClarifyKeptAnswer[], over: Partial<ClarifyQuestionFrameProps> = {}) => {
  const draft = { answer: choice(1), formKey: '0', editable: false, notices, ...over.draft }
  return (
    <ClarifyQuestionFrame
      question={question}
      number={1}
      session={{ takeAnswer: vi.fn(), declineAnswer: vi.fn(), acknowledge: vi.fn() }}
      disabled={false}
      {...over}
      draft={draft}
    >
      <p key={draft.formKey} className="clarify-question" tabIndex={-1}>
        the form
      </p>
    </ClarifyQuestionFrame>
  )
}

function frame(notices: ClarifyKeptAnswer[], over?: Partial<ClarifyQuestionFrameProps>) {
  render(framed(notices, over))
  return document.querySelector<HTMLElement>('[data-question-wrapper-id="q1"]')!
}

const DIMMED = 'clarify-question-wrapper--locked'

describe('a kept answer in the frame of its question', () => {
  test('a question submitted elsewhere is dimmed only while it has no notice', () => {
    const dealtWith = frame([], { locked: true })
    expect(dealtWith.dataset.locked).toBe('true')
    expect(dealtWith.classList.contains(DIMMED)).toBe(true)
    cleanup()

    const withNotice = frame([keptAnswer()], { locked: true })
    expect(withNotice.dataset.locked).toBe('true')
    expect(withNotice.classList.contains(DIMMED)).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Got it' }).disabled).toBe(false)
  })

  test('"Confirmed" is set like the rest of the notice, and said where the answer in the form is not', () => {
    const confirmed = (answer: ClarifyAnswer): ClarifyAnswer => ({
      ...answer,
      confirmedBasis: clarifyAnswerBasis(question, answer),
    })
    const notices = [keptAnswer({ kind: 'server-differs', answer: confirmed(choice(0)) })]
    frame(notices)
    expect(screen.getByText('Confirmed').className).toBe('')
    cleanup()

    const answer = confirmed(choice(1))
    frame(notices, { draft: { answer, formKey: '0', editable: true, notices } })
    expect(screen.queryByText('Confirmed')).toBeNull()
  })

  test('while the choice is being carried out it cannot be made again', () => {
    const buttons = () =>
      screen.getAllByRole<HTMLButtonElement>('button').map(({ disabled }) => disabled)
    frame([keptAnswer({ kind: 'server-differs', busy: true })])
    expect(buttons()).toEqual([true, true])
    cleanup()
    render(
      <DamagedAnswerNotice row={{ rowId: 'row', busy: true, failed: false }} onGotIt={vi.fn()} />,
    )
    expect(buttons()).toEqual([true])
  })

  test('an answer that cannot be read, and not be deleted either, says so', () => {
    const failed = 'That did not go through. Try again.'
    const row = { rowId: 'row', busy: false, failed: false }
    const { rerender } = render(<DamagedAnswerNotice row={row} onGotIt={vi.fn()} />)
    expect(document.body.textContent).not.toContain(failed)
    rerender(<DamagedAnswerNotice row={{ ...row, failed: true }} onGotIt={vi.fn()} />)
    expect(document.body.textContent).toContain(failed)
  })

  test('of an answer that is only a note, it is not said that it was emptied', () => {
    const empty = { ...choice(0), selectedOptionIndices: [], selectedOptionLabels: [] }
    const shown = (answer: ClarifyAnswer) => {
      cleanup()
      return frame([keptAnswer({ answer })]).querySelector('.clamped-text__body')?.textContent
    }
    expect(shown(empty)).toBe('(empty)')
    expect(shown({ ...empty, decision: { rationale: 'It is small.' } })).toBeUndefined()
  })

  test('the answer is set like the rest of the notice, and keeps its line breaks', () => {
    const answer = { ...choice(0), selectedOptionIndices: [], customText: 'one\n  two' }
    const notice = frame([keptAnswer({ answer })])
    const shown = notice.querySelector('.clamped-text__body')!
    expect(shown.textContent).toBe('one\n  two')
    // `pre` would bring the fixed-width font of the browser with it.
    expect([shown.tagName, shown.closest('pre')]).toEqual(['DIV', null])
  })

  test.each<{ kept: string; decision?: ClarifyDecision; says: string[] }>([
    { kept: 'only a note', decision: { rationale: 'It is small.' }, says: ['It is small.'] },
    {
      kept: 'a note and a mark',
      decision: { status: 'provisional', rationale: 'It is small.' },
      says: ['Provisional', 'It is small.'],
    },
    { kept: 'neither, though the form has a note', says: [] },
  ])('of what was noted, $kept: a mark that is not set is not mentioned', ({ decision, says }) => {
    const notices = [keptAnswer({ kind: 'server-differs', answer: { ...choice(0), decision } })]
    const shown = { ...choice(0), decision: { rationale: 'It is fast.' } }
    const notice = frame(notices, {
      draft: { answer: shown, formKey: '0', editable: true, notices },
    })
    for (const text of says) expect(notice.textContent).toContain(text)
    expect(notice.textContent).not.toContain('Unmarked')
    cleanup()

    // The review of a mind map says it next to every answer.
    render(<DecisionReadback decision={decision} />)
    expect(screen.queryByText('Unmarked') !== null).toBe(decision?.status === undefined)
  })

  test('a question that somebody emptied has no answer on the server, as the form shows', () => {
    const empty = { ...choice(0), selectedOptionIndices: [], selectedOptionLabels: [] }
    const said = (answer: ClarifyAnswer, kind: ClarifyKeptAnswer['kind']) => {
      cleanup()
      const notices = [keptAnswer({ kind })]
      const editable = kind !== 'read-only'
      return frame(notices, { draft: { answer, formKey: '0', editable, notices } }).textContent
    }
    const none = 'the server holds no answer now (the form is empty)'
    expect(said(empty, 'server-differs')).toContain(none)
    expect(said(choice(1), 'server-differs')).toContain('the server now holds a different answer')
    // A note alone is an answer. And whether one is there does not matter to the other sentences.
    const noted = { ...empty, decision: { rationale: 'It is small.' } }
    expect(said(noted, 'server-differs')).toContain('the server now holds a different answer')
    expect(said(empty, 'earlier')).toContain('you wrote another answer in this browser earlier')
    expect(said(empty, 'read-only')).toBe(said(choice(1), 'read-only'))
  })

  test('a blank does not scroll away what the focus was moved to, and still presses a button in it', () => {
    /** Whether the browser goes on to do what it does with a blank. */
    const typed = (target: Element) => fireEvent.keyDown(target, { key: ' ' })
    const wrapper = frame([keptAnswer({ kind: 'server-differs' })])
    const button = screen.getByRole('button', { name: 'Use this answer' })
    expect([typed(screen.getByTestId('clarify-kept-answers-q1')), typed(wrapper)]).toEqual([
      false,
      false,
    ])
    expect([typed(button), typed(screen.getByText('the form'))]).toEqual([true, true])
  })

  // "Got it" deletes my answer, "Use this answer" takes it into the form. One must not become the other while the
  // finger is on it, and the next key must not press it.
  test.each<[from: ClarifyKeptAnswer['kind'], to: ClarifyKeptAnswer['kind'], pressed: string]>([
    ['read-only', 'server-differs', 'Got it'],
    ['server-differs', 'read-only', 'Use this answer'],
  ])(
    'the round is opened or closed while the focus is on a button (%s, then %s)',
    (from, to, name) => {
      const shownAs = (kind: ClarifyKeptAnswer['kind'], formKey: string) =>
        framed([keptAnswer({ kind })], {
          draft: {
            answer: choice(1),
            formKey,
            editable: kind !== 'read-only',
            notices: [keptAnswer({ kind })],
          },
        })
      const { rerender } = render(shownAs(from, '0'))
      const button = screen.getByRole('button', { name })
      button.focus()
      rerender(shownAs(to, '1'))
      expect(button.isConnected).toBe(false)
      expect(document.activeElement).toBe(screen.getByTestId('clarify-kept-answers-q1'))
    },
  )

  test('a form that opens without a notice takes the focus, unless that is on something that stays', () => {
    const shownAs = (editable: boolean) =>
      framed([], {
        draft: { answer: choice(1), formKey: String(editable), editable, notices: [] },
        intro: <button type="button">who handles it</button>,
      })
    const { rerender } = render(shownAs(false))
    screen.getByText('the form').focus()
    rerender(shownAs(true))
    expect(document.activeElement).toBe(screen.getByText('the form'))

    rerender(shownAs(false))
    screen.getByText('who handles it').focus()
    rerender(shownAs(true))
    expect(document.activeElement).not.toBe(screen.getByText('the form'))
  })

  test('a closed form shows another answer now: the focus goes to what explains it, not into the form', () => {
    const explanationRef = createRef<HTMLParagraphElement>()
    const shownAs = (index: number) => (
      <>
        <p ref={explanationRef} tabIndex={-1}>
          submitted
        </p>
        {framed([], {
          draft: { answer: choice(index), formKey: String(index), editable: false, notices: [] },
          explanationRef,
        })}
      </>
    )
    const { rerender } = render(shownAs(0))
    screen.getByText('the form').focus()
    rerender(shownAs(1))
    expect(document.activeElement).toBe(screen.getByText('submitted'))
  })

  // The round was closed and opened again while the page was open. What the closed form showed was theirs.
  test('an answer that a closed form showed does not count as typed', () => {
    const shownAs = (kind: ClarifyKeptAnswer['kind'], index: number, editable = true) =>
      framed([], {
        draft: {
          answer: choice(index),
          formKey: '0',
          editable,
          notices: [keptAnswer({ kind })],
        },
      })
    const { rerender } = render(shownAs('earlier', 0))
    // For one drawing the page already has the closed round, and still the notice from before.
    rerender(shownAs('earlier', 1))
    rerender(shownAs('read-only', 1, false))
    rerender(shownAs('server-differs', 1))
    expect(document.body.textContent).toContain('the server now holds a different answer')
  })
})

describe('what was stopped because the server holds another answer (§5.5)', () => {
  /** The first question; the second one has no notice. */
  const view = (notices: ClarifyKeptAnswer[], answer = choice(1)): ClarifyRoundView => ({
    phase: 'ready',
    questions: {
      q1: { answer, formKey: '1', editable: true, notices },
      q2: { answer: choice(1), formKey: '0', editable: true, notices: [] },
    },
    status: { kind: 'saved' },
    localDirty: false,
    readFailed: false,
    damaged: [],
    noticeQuestionIds: notices.length > 0 ? ['q1'] : [],
    unusedAnswers: false,
  })
  /** `by`: why each of the questions stands in the way; of the second one alone: `[undefined, …]`. */
  const stopped = ({
    by = ['changed'],
    ...over
  }: Partial<StoppedByQuestions> & { by?: (ClarifyStopReason | 'unsaved' | undefined)[] } = {}) =>
    new StoppedByQuestionsError(i18n.t, {
      what: 'submit',
      questions: [
        { id: 'q1', number: 2, title: question.title },
        { id: 'q2', number: 5, title: 'Which port?' },
        { id: 'q3', number: 6, title: 'Which host?' },
      ],
      stops: by.flatMap((reason, i) =>
        reason === undefined ? [] : [{ questionId: `q${i + 1}`, reason }],
      ),
      view: view([]),
      ...over,
    })
  type Case = Parameters<typeof stopped>[0]
  /** What a page says of it while these questions have a notice, and `taken` have been submitted since. */
  const now = (error: unknown, noticeQuestionIds: string[], { isOver = false, taken = '' } = {}) =>
    StoppedByQuestionsError.now(error, {
      noticeQuestionIds,
      isOver,
      isTaken: (id) => taken.includes(id),
    })
  const waiting = keptAnswer({ kind: 'server-differs' })
  // Its button was pressed before, so it goes without the user.
  const pressed = keptAnswer({ kind: 'server-differs', busy: true })
  const empty = { ...choice(1), selectedOptionIndices: [], selectedOptionLabels: [] }
  /** Both questions have a choice to make; `answer`: what the form of the second one shows. */
  const bothWaiting = (answer = choice(1)): ClarifyRoundView => {
    const { questions, ...rest } = view([waiting])
    return { ...rest, questions: { ...questions, q2: { ...questions.q1!, answer } } }
  }
  const othersAre = (editable: boolean): ClarifyRoundView => {
    const { questions, ...rest } = view([])
    const other = { ...questions.q1!, editable }
    return { ...rest, questions: { ...questions, q2: other, q3: other } }
  }

  test.each<{ when: string; over: Case; submit: string; followup: string }>([
    {
      when: 'there is a choice to make',
      over: { view: view([waiting]) },
      submit:
        'Q2 "Which database?" now has a different answer on the server; this round was not submitted. The form shows the server\'s answer and yours is next to the question. Choose one, then submit again.',
      followup:
        'Q2 "Which database?" now has a different answer on the server; no follow-up was generated. Choose which answer to use, then try again.',
    },
    ...[
      { when: 'the server has no answer', over: { view: view([waiting], empty) } },
      { when: 'nothing is left to choose', over: {} },
      { when: 'the choice has been made', over: { view: view([pressed]) } },
    ].map((one) => ({
      ...one,
      submit:
        'Q2 "Which database?" has changed on the server; this round was not submitted. Look at it, then submit again.',
      followup:
        'Q2 "Which database?" has changed on the server; no follow-up was generated. Look at it, then try again.',
    })),
    {
      // Without its number: in the answer dialog the question is gone by now, and the next one has that.
      when: 'it is submitted, whatever stands next to it',
      over: { by: ['submitted'], view: view([waiting]) },
      submit:
        '"Which database?" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
      followup:
        '"Which database?" has already been submitted elsewhere; no follow-up was generated.',
    },
    {
      // Found by the second reading: only the first one was named. Of the others the user saw no word.
      when: 'two are submitted',
      over: { by: ['submitted', 'submitted'] },
      submit:
        '"Which database?", "Which port?" have already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
      followup:
        '"Which database?", "Which port?" have already been submitted elsewhere; no follow-up was generated.',
    },
    {
      // In the dialog they stay there if they can be answered again, so the button can still be pressed.
      when: 'all of them are submitted',
      over: { by: ['submitted', 'submitted', 'submitted'] },
      submit:
        '"Which database?", "Which port?", "Which host?" have already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
      followup: 'This clarify round is sealed; no follow-up was generated.',
    },
    ...[
      { when: 'one is submitted, and the others were before', isOpen: false },
      { when: 'one is submitted, and the others can still be answered', isOpen: true },
    ].map(({ when, isOpen }) => ({
      when,
      over: { by: ['submitted'], view: othersAre(isOpen) } as Case,
      submit:
        '"Which database?" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
      followup: isOpen
        ? '"Which database?" has already been submitted elsewhere; no follow-up was generated.'
        : 'This clarify round is sealed; no follow-up was generated.',
    })),
    ...[
      // Whatever is not named is submitted with the next click, and nobody has looked at it.
      { when: 'two have changed', over: { by: ['changed', 'changed'] } },
      {
        when: 'two have changed, and one of them offers a choice',
        over: { by: ['changed', 'changed'], view: view([waiting]) },
      },
      {
        when: 'two have changed, and the server has no answer to one of them',
        over: { by: ['changed', 'changed'], view: bothWaiting(empty) },
      },
      {
        when: 'two have changed, and a third one is submitted',
        over: { by: ['changed', 'changed', 'submitted'] },
      },
    ].map(({ when, over }) => ({
      when,
      over: over as Case,
      submit:
        'Q2 "Which database?", Q5 "Which port?" have changed on the server; this round was not submitted. Look at them, then submit again.',
      followup:
        'Q2 "Which database?", Q5 "Which port?" have changed on the server; no follow-up was generated. Look at them, then try again.',
    })),
    {
      when: 'one is submitted, and another one has changed',
      over: { by: ['submitted', 'changed'], view: view([waiting]) },
      submit:
        'Q5 "Which port?" has changed on the server; this round was not submitted. Look at it, then submit again.',
      followup:
        'Q5 "Which port?" has changed on the server; no follow-up was generated. Look at it, then try again.',
    },
    {
      // Nobody has submitted anything, and there is nothing to look at.
      when: 'the round has ended',
      over: { by: ['closed', 'changed'], view: view([waiting]) },
      submit:
        'This clarify round is sealed (its task ended or the round was withdrawn); the answer was not saved.',
      followup: 'This clarify round is sealed; no follow-up was generated.',
    },
  ])('$when: what is said is true then', ({ over, submit, followup }) => {
    expect(stopped(over).message).toBe(submit)
    expect(stopped({ ...over, what: 'followup' }).message).toBe(followup)
  })

  test('Chinese says the same', async () => {
    await i18n.changeLanguage('zh-CN')
    const said = (over: Case) =>
      (['submit', 'followup'] as const).map((what) => stopped({ ...over, what }).message)
    expect(said({ view: view([waiting]) })).toEqual([
      'Q2「Which database?」在服务端已是另一份答案，没有提交。现在表单里是服务端那份，你的在题旁边；选好后再点提交。',
      'Q2「Which database?」在服务端已是另一份答案，没有生成追问。选好用哪一份后再试。',
    ])
    expect(said({})).toEqual([
      'Q2「Which database?」在服务端已经变了，没有提交。看过之后，再点提交。',
      'Q2「Which database?」在服务端已经变了，没有生成追问。看过之后再试。',
    ])
    expect(said({ by: ['changed', 'changed'] })).toEqual([
      'Q2「Which database?」、Q5「Which port?」在服务端已经变了，没有提交。看过之后，再点提交。',
      'Q2「Which database?」、Q5「Which port?」在服务端已经变了，没有生成追问。看过之后再试。',
    ])
    expect(said({ by: ['submitted'] })).toEqual([
      '「Which database?」已经在别处提交了，这次没有提交。要交其余的题，请再点提交。',
      '「Which database?」已经在别处提交了，没有生成追问。',
    ])
    expect(said({ by: ['submitted', 'submitted'] })).toEqual([
      '「Which database?」、「Which port?」已经在别处提交了，这次没有提交。要交其余的题，请再点提交。',
      '「Which database?」、「Which port?」已经在别处提交了，没有生成追问。',
    ])
    expect(said({ by: ['closed'] })).toEqual([
      '本轮反问已封存（所属任务已结束或反问已撤销），答案未保存。',
      '本轮反问已封存，没有生成追问。',
    ])
  })

  test('is said as long as the question waits for a choice', () => {
    for (const shown of [choice(1), empty]) {
      const error = stopped({ view: view([waiting], shown) })
      expect(now(error, ['q0', 'q1'])).toBe(error)
      expect(now(error, ['q0'])).toBeNull()
    }
  })

  test('two questions wait for a choice: said until both have one', () => {
    const both = stopped({ by: ['changed', 'changed'], view: bothWaiting() })
    expect(both.message).toBe(
      'Q2 "Which database?", Q5 "Which port?" now have different answers on the server; this round was not submitted. The forms show the server\'s answers and yours are next to the questions. Choose for each, then submit again.',
    )
    expect([now(both, ['q1', 'q2']), now(both, ['q2']), now(both, [])]).toEqual([both, both, null])
  })

  // Found by walks on the real pages: "choose one, then submit again" about a question that a colleague had
  // submitted since. There was nothing left to choose.
  test.each<{ when: string; over: Case; notices: string[]; taken: string; said: string | null }>([
    {
      when: 'it asked for a choice',
      over: { view: view([waiting]) },
      notices: ['q1'],
      taken: 'q1',
      said: '"Which database?" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
    },
    {
      when: 'it asked for a choice, before a follow-up',
      over: { what: 'followup', view: view([waiting]) },
      notices: ['q1'],
      taken: 'q1',
      said: '"Which database?" has already been submitted elsewhere; no follow-up was generated.',
    },
    {
      // Another one has come since, or this would not be said at all.
      when: 'the same, and the others were submitted before',
      over: { what: 'followup', view: othersAre(false) },
      notices: [],
      taken: 'q1',
      said: '"Which database?" has already been submitted elsewhere; no follow-up was generated.',
    },
    {
      when: 'it asked to look at two, and both are submitted',
      over: { by: ['changed', 'changed'] },
      notices: [],
      taken: 'q1 q2',
      said: '"Which database?", "Which port?" have already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
    },
    {
      when: 'two could not be saved first, and both are submitted',
      over: { by: ['unsaved', 'unsaved'] },
      notices: ['q1'],
      taken: 'q1 q2',
      said: '"Which database?", "Which port?" have already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
    },
    {
      when: 'one of two that could not be saved first is submitted',
      over: { by: ['unsaved', 'unsaved'] },
      notices: [],
      taken: 'q1',
      said: 'Q2 "Which database?", Q5 "Which port?" could not be saved to the server first; this round was not submitted. Submit again.',
    },
    {
      when: 'the choice has been made in one of two, and the other one is submitted',
      over: { by: ['changed', 'changed'], view: bothWaiting() },
      notices: ['q2'],
      taken: 'q2',
      said: '"Which port?" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
    },
    {
      when: 'the choice has been made in both, and they are submitted',
      over: { by: ['changed', 'changed'], view: bothWaiting() },
      notices: [],
      taken: 'q1 q2',
      said: null,
    },
    {
      when: 'it is another one that is submitted',
      over: { view: view([waiting]) },
      notices: ['q1', 'q2'],
      taken: 'q2',
      said: 'Q2 "Which database?" now has a different answer on the server; this round was not submitted. The form shows the server\'s answer and yours is next to the question. Choose one, then submit again.',
    },
  ])('somebody submits what it is about ($when)', ({ over, notices, taken, said }) => {
    const shown = now(stopped(over), notices, { taken }) as Error | null
    expect(shown?.message ?? null).toBe(said)
    expect(now(stopped(over), notices, { taken, isOver: true })).toBeNull()
  })

  test('is said until the next attempt where there was no choice left to wait for', () => {
    const submitted = stopped({ by: ['submitted'], view: view([waiting]) })
    // The choice in the first one says nothing about the second.
    const mixed = stopped({ by: ['changed', 'changed'], view: view([waiting]) })
    for (const error of [stopped(), stopped({ view: view([pressed]) }), submitted, mixed]) {
      expect(now(error, [])).toBe(error)
    }
    const offline = new Error('offline')
    expect(now(offline, [])).toBe(offline)
  })

  test('asks for nothing once the round is over', () => {
    const stands = (error: Error) => now(error, ['q1'], { isOver: true }) !== null
    const submitted = stopped({ by: ['submitted'] })
    for (const error of [stopped(), stopped({ view: view([waiting]) }), submitted]) {
      expect(stands(error)).toBe(false)
    }
    expect(stands(stopped({ what: 'followup', view: view([waiting]) }))).toBe(false)
    // These only say what has become of the round, or why there is no follow-up.
    expect(stands(stopped({ by: ['closed'] }))).toBe(true)
    for (const reason of ['submitted', 'closed'] as const) {
      expect(stands(stopped({ what: 'followup', by: [reason] }))).toBe(true)
    }
  })

  test('a request that failed cannot be tried again then, but a refusal says what has become of it', () => {
    const errors = [
      new Error('offline'),
      new ApiError(503, 'unavailable', 'no'),
      new ApiError(409, 'clarify-already-answered', 'no'),
    ]
    const stand = (isOver: boolean) => errors.map((error) => now(error, [], { isOver }) !== null)
    expect(stand(false)).toEqual([true, true, true])
    expect(stand(true)).toEqual([false, false, true])
  })
})

describe('the question before a submission whose answers could not be saved (§5.5)', () => {
  test('Chinese has no blank between the questions and the sentence', async () => {
    await i18n.changeLanguage('zh-CN')
    const confirm = createRef<UnsyncedSubmitConfirmHandle>()
    render(<UnsyncedSubmitConfirm ref={confirm} restoreFocusFallbackRef={createRef()} />)
    const check = { unsaved: [], onStopped: () => () => undefined }
    const questions = [
      { number: 2, title: '标题' },
      { number: 5, title: '另一题' },
    ]
    let pressed: Promise<unknown> | undefined
    act(() => {
      pressed = confirm.current!.ask(check, [{ questions }])
    })
    const dialog = await screen.findByRole('dialog')
    // The wording that was approved (proposal §8.2).
    expect(dialog.textContent).toContain(
      'Q2「标题」、Q5「另一题」没能先存到服务端。仍然提交的话，交上去的是表单里的内容；如果别人改过这几题，会被换掉。',
    )
    fireEvent.click(within(dialog).getByRole('button', { name: '回去看看' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await pressed).toBe('back')
  })

  test('a single round is not named, although it has a title', async () => {
    const confirm = createRef<UnsyncedSubmitConfirmHandle>()
    render(<UnsyncedSubmitConfirm ref={confirm} restoreFocusFallbackRef={createRef()} />)
    const check = { unsaved: [], onStopped: () => () => undefined }
    const round = (title: string) => ({ title, questions: [{ number: 1, title: 'Which one?' }] })
    const saidOf = async (...titles: string[]) => {
      act(() => void confirm.current!.ask(check, titles.map(round)))
      return (await screen.findByRole('dialog')).textContent
    }
    expect(await saidOf('designer')).not.toContain('designer')
    const ofTwo = await saidOf('designer', 'tester')
    for (const title of ['designer', 'tester']) expect(ofTwo).toContain(title)
  })
})
