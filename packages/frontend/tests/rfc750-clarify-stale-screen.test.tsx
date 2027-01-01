// RFC-750 T — what the user does on an answer that has just made way for another one (design §12, item 57).
//
// The page draws some milliseconds after its save queue has a newer answer of a colleague. A key pressed in between was
// typed on the older text and went out on the newer version, so it silently replaced what nobody had seen yet. "Use
// this answer" did the same. The implementation gate found it with real keys in a real browser. Now the page hands over
// what was on the screen, and what was done on an answer that is gone does not count.
//
// A submission in that moment took the newer answer along, and that cannot be taken back: the mutation starts a little
// later than the click, when the page has drawn what came meanwhile. It is told now what the page showed at the click.
//
// Here the moment is held open: the case acts from within the news to the pages, before React draws what they say.
import { act, fireEvent, screen, within } from '@testing-library/react'
import { clarifyAnswerBasis, type ClarifyAnswer } from '@agent-workflow/shared'
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest'
import { clarifyRoundQueues, type ClarifyRoundView } from '@/lib/clarify/roundQueue'
import { clarifyQuestion, clarifyRound } from './helpers/clarifyDraftServer'
import {
  COLLEAGUE,
  pageAnswer,
  startClarifyPages,
  stopClarifyPages,
  type ClarifyPages,
  type OpenedPage,
} from './helpers/clarifyPages'

const RUN = clarifyRound().intermediaryNodeRunId
let pages: ClarifyPages
let open: MockInstance<typeof clarifyRoundQueues.open>

beforeEach(() => {
  pages = startClarifyPages()
  open = vi.spyOn(clarifyRoundQueues, 'open')
  pages.server.addRound(clarifyRound())
  pages.server.seedDraft(RUN, 'q1', { customText: 'theirs' }, { by: COLLEAGUE })
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
})

afterEach(stopClarifyPages)

/** Time for a save to go out, and for all the replies. */
async function pass(): Promise<void> {
  for (let step = 0; step < 60; step += 1) {
    await act(async () => {
      await pages.db.settled()
      await vi.advanceTimersByTimeAsync(10)
    })
  }
}

const field = () =>
  within(screen.getByTestId('clarify-question-q1')).getByTestId<HTMLTextAreaElement>(
    'clarify-custom-textarea',
  )
const type = (text: string) => fireEvent.change(field(), { target: { value: text } })
const use = () => fireEvent.click(screen.getByRole('button', { name: 'Use this answer' }))
const kept = () =>
  screen
    .queryAllByTestId(/^clarify-kept-answer-/)
    .map((notice) => notice.querySelector('.clamped-text__body')?.textContent)
const stored = () => pages.server.stored(RUN).drafts.q1?.answer.customText

interface News {
  happens: () => void
  /** Whether the queue has it. */
  isIn: (view: ClarifyRoundView) => boolean
}
const changedTo = (text: string): News => ({
  happens: () => void pages.server.write(COLLEAGUE, RUN, 'q1', { customText: text }),
  isIn: ({ questions }) => questions.q1?.answer.customText === text,
})

/** The user acts when the queue has the news and the screen has not; returns the text of the first question there. */
async function actBeforeItIsDrawn(news: News, action: () => void): Promise<string | undefined> {
  const session = open.mock.results.at(-1)!.value
  let drawn: string | undefined
  const stop = session.subscribe(() => {
    if (drawn !== undefined || !news.isIn(session.getView())) return
    drawn = field().value
    action()
  })
  news.happens()
  // As the live channel does it, or the queue itself after a refusal.
  await act(async () => {
    void pages.client.invalidateQueries({ queryKey: ['clarify', 'detail', RUN] })
  })
  await pass()
  stop()
  return drawn
}

describe.each<{ where: string; openPage: () => OpenedPage; submitButton: string }>([
  {
    where: 'the detail page',
    openPage: () => pages.openDetail(RUN),
    submitButton: 'clarify-submit-continue',
  },
  {
    where: 'the answer dialog',
    openPage: () => pages.openDialog(),
    submitButton: 'centralized-answer-submit',
  },
])('RFC-750 T — $where, before a newer answer of a colleague is on the screen', (place) => {
  const { openPage, submitButton } = place
  beforeEach(async () => {
    openPage()
    await pass()
    expect(field().value).toBe('theirs')
  })

  test('a key does not write over it', async () => {
    const drawn = await actBeforeItIsDrawn(changedTo('theirs, newer'), () => type('theirs!'))
    expect(drawn).toBe('theirs')
    expect([field().value, stored()]).toEqual(['theirs, newer', 'theirs, newer'])
    expect(pages.saves()).toEqual([])

    type('theirs, newer!')
    await pass()
    expect(stored()).toBe('theirs, newer!')
  })

  test('nor does "use this answer", which has to be pressed again', async () => {
    pages.server.write(COLLEAGUE, RUN, 'q1', { customText: 'theirs, 2' })
    type('mine')
    await pass()
    expect([field().value, kept()]).toEqual(['theirs, 2', ['mine']])

    const drawn = await actBeforeItIsDrawn(changedTo('theirs, 3'), use)
    expect(drawn).toBe('theirs, 2')
    expect([field().value, kept(), stored()]).toEqual(['theirs, 3', ['mine'], 'theirs, 3'])

    use()
    await pass()
    expect([field().value, kept(), stored()]).toEqual(['mine', [], 'mine'])
  })

  test('nor does a submission take it along, which says why nothing was submitted', async () => {
    const submit = () => fireEvent.click(screen.getByTestId(submitButton))
    const drawn = await actBeforeItIsDrawn(changedTo('theirs, newer'), submit)
    expect(drawn).toBe('theirs')
    expect(pages.submissions()).toEqual([])
    expect(document.body.textContent).toContain(
      'Q1 "Question q1" has changed on the server; this round was not submitted. Look at it, then submit again.',
    )
    submit()
    await pass()
    expect(pages.submissions()).toHaveLength(1)
  })
})

// Found by the third reading, for "submit & stop": its question closes with the click, and the page draws the news
// before the mutation starts. The question that had just been submitted was left out, and the page went on to the task.
test.each(['continue', 'stop'])(
  'RFC-750 T — the detail page, before it shows that a question is submitted elsewhere: "%s" does not leave it out without a word',
  async (directive) => {
    pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
    const page = pages.openDetail(RUN)
    await pass()
    const press = (testId: string) => fireEvent.click(screen.getByTestId(testId))
    if (directive === 'stop') press('clarify-submit-stop')
    const isSubmitted: News = {
      happens: () => {
        pages.server.submitQuestions(COLLEAGUE, RUN, { q2: { customText: 'theirs too' } })
      },
      isIn: ({ questions }) => questions.q2?.editable === false,
    }
    await actBeforeItIsDrawn(isSubmitted, () =>
      press(directive === 'stop' ? 'clarify-stop-confirm' : 'clarify-submit-continue'),
    )
    expect([pages.submissions(), page.path()]).toEqual([[], `/clarify/${RUN}`])
    expect(document.body.textContent).toContain(
      '"Question q2" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
    )
  },
)

describe('RFC-750 T — a mind map, submitted before the news are on the screen', () => {
  const MAP_RUN = 'run-map'
  const questions = ['q1', 'q2'].map((id) =>
    clarifyQuestion(id, { mindmap: { categoryPath: ['Scope'] } }),
  )
  const confirmed = (id: string, customText: string): ClarifyAnswer => {
    const answer = pageAnswer(id, { customText })
    const one = questions.find((question) => question.id === id)!
    return { ...answer, confirmedBasis: clarifyAnswerBasis(one, answer) }
  }
  const submitReviewed = () => fireEvent.click(screen.getByTestId('mindmap-review-submit'))
  const failure = () => screen.getByTestId('mindmap-review').textContent

  beforeEach(async () => {
    pages.server.addRound(
      clarifyRound({ id: 'round-map', intermediaryNodeRunId: MAP_RUN, questions }),
    )
    for (const id of ['q1', 'q2']) {
      pages.server.seedDraft(MAP_RUN, id, confirmed(id, 'old'), { by: COLLEAGUE })
    }
    pages.openDetail(MAP_RUN)
    await pass()
    fireEvent.click(screen.getByTestId('mindmap-review-open'))
    expect(screen.getByTestId<HTMLButtonElement>('mindmap-review-submit').disabled).toBe(false)
  })

  test.each([
    { theirs: 'confirmed', answer: confirmed('q2', 'theirs') },
    // The reason is still that it has changed, not that something is left to be confirmed.
    { theirs: 'not confirmed yet', answer: { customText: 'theirs' } },
  ])(
    'an answer that a colleague has just replaced does not go out, and is named: $theirs',
    async ({ answer }) => {
      const session = open.mock.results.at(-1)!.value
      let isPressed = false
      const stop = session.subscribe(() => {
        if (isPressed || session.getView().questions.q2?.answer.customText !== 'theirs') return
        isPressed = true
        submitReviewed()
      })
      pages.server.write(COLLEAGUE, MAP_RUN, 'q2', answer)
      await act(async () => {
        void pages.client.invalidateQueries({ queryKey: ['clarify', 'detail', MAP_RUN] })
      })
      await pass()
      stop()
      expect([isPressed, pages.submissions()]).toEqual([true, []])
      expect(failure()).toContain(
        'Q2 "Question q2" has changed on the server; this round was not submitted. Look at it, then submit again.',
      )
    },
  )

  test('nor does one of mine that is still being saved, and is refused then', async () => {
    const session = open.mock.results.at(-1)!.value
    pages.server.write(COLLEAGUE, MAP_RUN, 'q1', confirmed('q1', 'theirs'))
    act(() => {
      session.edit('q1', confirmed('q1', 'mine'))
      submitReviewed()
    })
    await pass()
    expect(pages.submissions()).toEqual([])
    expect(failure()).toContain(
      'Q1 "Question q1" now has a different answer on the server; this round was not submitted.',
    )
  })
})
