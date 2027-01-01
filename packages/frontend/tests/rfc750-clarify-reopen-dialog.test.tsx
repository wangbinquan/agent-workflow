// RFC-750 — an answer typed in the centralized answer dialog that the server has not confirmed (design §8.4).
//
// Such an answer used to be lost for good. When the dialog was opened again, it showed the older draft of the server
// as "saved" and sent nothing. And a save that came late, or was typed on an older version, silently replaced what a
// colleague had stored meanwhile. Now the answer comes back and is sent once more, on the version it was typed on.
// Where the server holds something else by then, the form shows that, the user's own stands next to it, and nothing is
// replaced before the user has chosen.
//
// The cases carry the numbers of the design. They run against a server that checks versions and a browser that keeps
// its drafts (`helpers/clarifyPages.tsx`). They import nothing that came with the RFC, so that they can be run on the
// code before it as well. Most then fail at their first assertion about the new behaviour; the ones that pass there
// guard what must stay as it was, and say so.
//
// The clock stands still, and only the case moves it. So the delay of a save and the five seconds of waiting pass at
// once, and "not sent yet" does not depend on how fast the machine is.
import type { ClarifyDraftSaveBody } from '@agent-workflow/shared'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { clarifyQuestion, clarifyRound, type ClarifyRequest } from './helpers/clarifyDraftServer'
import {
  COLLEAGUE,
  ME,
  SOMEBODY_ELSE,
  pageAnswer,
  startClarifyPages,
  stopClarifyPages,
  type ClarifyPages,
  type OpenedPage,
  type PageFailure,
} from './helpers/clarifyPages'

const round = clarifyRound()
const RUN = round.intermediaryNodeRunId
/** For the cases with two rounds in the dialog; it stands below the first. */
const secondRound = clarifyRound({ id: 'round-2', intermediaryNodeRunId: 'run-2' })
const SECOND_RUN = secondRound.intermediaryNodeRunId

let pages: ClarifyPages

beforeEach(async () => {
  // React keeps the timer it finds when an `act` is awaited for the first time. That must not be a frozen one.
  await act(async () => {})
  pages = startClarifyPages()
  vi.useFakeTimers()
  pages.server.addRound(round)
})

afterEach(() => {
  stopClarifyPages()
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// The clock
// ---------------------------------------------------------------------------

const pass = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

/** Waits in steps of 1 ms, so that the 500 ms before a save never pass by waiting for something else. */
async function until<T>(check: () => T): Promise<T> {
  for (let left = 200; ; left -= 1) {
    try {
      return check()
    } catch (error) {
      if (left === 0) throw error
    }
    await pass(1)
  }
}

/** Everything that needs no waiting has happened, also the first question's focus one frame after opening. */
async function settle(): Promise<void> {
  for (let step = 0; step < 20; step += 1) await pass(1)
}

/** One second, with time for replies in between: whatever would go out by itself has gone out. */
async function quiet(): Promise<void> {
  for (let step = 0; step < 10; step += 1) await pass(100)
}

// ---------------------------------------------------------------------------
// What the dialog shows
// ---------------------------------------------------------------------------

interface Where {
  /** The round, by its node run. */
  run?: string
  /** The dialog of which tab, where two have one open. */
  tab?: number
}

function dialog(tab = 0) {
  const found = screen.queryAllByTestId('centralized-answer-dialog')[tab]
  if (found === undefined) throw new Error('the answer dialog is not open')
  return within(found)
}

const card = ({ run = RUN, tab }: Where = {}) =>
  within(dialog(tab).getByTestId(`centralized-round-${run}`))

/** A part of the card that is named after its round: the status, an error, the line about unused answers. */
const part = (name: string, where: Where = {}): HTMLElement | null =>
  card(where).queryByTestId(`centralized-${name}-${where.run ?? RUN}`)

const draftStatus = (where?: Where) => part('draft-indicator', where)?.dataset.draftStatus

const form = (id: string, where?: Where): HTMLElement =>
  card(where).getByTestId(`clarify-question-${id}`)

const isShown = (id: string, where?: Where): boolean =>
  card(where).queryByTestId(`clarify-question-${id}`) !== null

const field = (id: string, where?: Where): HTMLTextAreaElement =>
  within(form(id, where)).getByTestId<HTMLTextAreaElement>('clarify-custom-textarea')

const text = (id: string, where?: Where): string => field(id, where).value

/** What takes the focus when another answer has taken the place of the one in the form. */
const noticesOf = (id: string, where?: Where): HTMLElement | null =>
  card(where).queryByTestId(`clarify-kept-answers-${id}`)

function notices(id = 'q1', where?: Where): HTMLElement[] {
  const all = noticesOf(id, where)
  return all === null ? [] : within(all).getAllByTestId(/^clarify-kept-answer-/)
}

const answerIn = (notice: HTMLElement) => notice.querySelector('.clamped-text__body')?.textContent

/** The answers of the user that stand next to a question, waiting for a choice. */
const kept = (id?: string, where?: Where) => notices(id, where).map(answerIn)

const UNSYNCED = { name: 'Some answers are not synced to the server yet' }

// ---------------------------------------------------------------------------
// What the user does
// ---------------------------------------------------------------------------

/** Returns with the first form, because what it shows at that moment is part of many cases. */
async function openDialog(
  options?: Parameters<ClarifyPages['openDialog']>[0],
  first = 'q1',
): Promise<OpenedPage> {
  const page = pages.openDialog(options)
  await until(() => form(first))
  return page
}

const isClosed = () => expect(screen.queryByTestId('centralized-answer-dialog')).toBeNull()

async function leave(): Promise<void> {
  fireEvent.click(dialog().getByRole('button', { name: 'Cancel' }))
  await until(isClosed)
}

/** Open the dialog again in the same tab. Like `openDialog`, it returns with the first form. */
async function comeBack(page: OpenedPage, first = 'q1'): Promise<void> {
  await act(() => page.navigate('/clarify'))
  await act(() => page.navigate('/'))
  await until(() => form(first))
}

/** One edit: this stands in the text field now. */
function fill(id: string, value: string, where?: Where): void {
  if (field(id, where).disabled) {
    fireEvent.click(within(form(id, where)).getByTestId('clarify-custom-radio'))
  }
  expect(field(id, where).disabled).toBe(false)
  fireEvent.change(field(id, where), { target: { value } })
}

/** What a keyboard does: a key goes to whatever has the focus, and writes only in a text field. */
function press(...keys: string[]): void {
  for (const key of keys) {
    const target = document.activeElement ?? document.body
    const goesOn = fireEvent.keyDown(target, { key })
    if (!goesOn || !(target instanceof HTMLTextAreaElement) || target.disabled) continue
    const value = target.value + (key === 'Enter' ? '\n' : key)
    fireEvent.change(target, { target: { value } })
  }
}

function choose(button: string, answer: string): void {
  const notice = notices().find((one) => answerIn(one) === answer)
  if (notice === undefined) throw new Error(`no notice shows '${answer}'`)
  fireEvent.click(within(notice).getByRole('button', { name: button }))
}
const use = (answer: string) => choose('Use this answer', answer)
const discard = (answer: string) => choose('Discard this answer', answer)

const retrySaving = () => fireEvent.click(part('draft-server-retry')!)

const submitButton = () => dialog().getByTestId<HTMLButtonElement>('centralized-answer-submit')

function submit(): void {
  expect(submitButton().disabled).toBe(false)
  fireEvent.click(submitButton())
}

/** Type an answer whose save fails. Afterwards the server can be reached again. */
async function failToSave(id: string, value: string, how: PageFailure = 503): Promise<void> {
  const works = pages.fail('save', how)
  fill(id, value)
  await pass(500)
  await until(() => expect(draftStatus()).toBe('local-only'))
  works()
}

const isSaved = (where?: Where) => until(() => expect(draftStatus(where)).toBe('saved'))

/** The page fetches again what it shows, as it does when the live channel has news. */
const fetchAgain = (...queryKey: string[]) =>
  act(async () => {
    void pages.client.invalidateQueries({ queryKey })
  })
const fetchRoundAgain = () => fetchAgain('clarify', 'detail', RUN)
const fetchListAgain = () => fetchAgain('task-questions', round.taskId)

// ---------------------------------------------------------------------------
// What the server and this browser hold, and what goes out
// ---------------------------------------------------------------------------

/** A draft that is there when the case begins; returns its version. */
const seed = (customText: string, by = ME, id = 'q1', run = RUN): number =>
  pages.server.seedDraft(run, id, { customText }, { by })

/** A colleague who has just looked at the question stores another answer; returns its version. */
const colleagueWrites = (customText: string, id = 'q1'): number =>
  pages.server.write(COLLEAGUE, RUN, id, { customText })

const stored = (id: string) => pages.server.stored(RUN).drafts[id]?.answer.customText

const rows = () => pages.rows(round)
const rowTexts = () => rows().map(({ answer }) => answer.customText)

const asSent = ({ customText, ifUpdatedAt }: ClarifyDraftSaveBody) => [customText, ifUpdatedAt]
/** Every save: the text, and the version it was typed on. */
const sent = () => pages.saves().map(asSent)
const sentSinceReload = () => pages.savesSinceReload().map(asSent)
const sentTexts = () => pages.saves().map(({ customText }) => customText)

const submittedRuns = () =>
  pages.requests.filter(({ kind }) => kind === 'submit').map(({ nodeRunId }) => nodeRunId)

const countOf = (kind: string) => pages.requests.filter((request) => request.kind === kind).length

function underWay(id = 'q1'): ClarifyRequest {
  const found = pages
    .waiting('save')
    .find(({ body }) => (body as ClarifyDraftSaveBody).questionId === id)
  if (found === undefined) throw new Error(`no save of ${id} is under way`)
  return found
}

/** The request gets to the server, which stores it as this version. The page hears nothing yet. */
const arrive = (request: ClarifyRequest): number =>
  (request.arrive().body as { updatedAt: number }).updatedAt

/** A save of mine that was sent long ago gets to the server only now; returns the status of the reply. */
const arrivesLate = (customText: string, ifUpdatedAt: number): number =>
  pages.server.save(ME, RUN, {
    roundId: round.id,
    questionId: 'q1',
    selectedOptionIndices: [],
    customText,
    ifUpdatedAt,
  }).status

// ---------------------------------------------------------------------------

describe('RFC-750 P-1 to P-7 — an answer the server did not get is there again, and sent again', () => {
  /** Just opened again: the answer stands in the form and is on its way once more, and then it is saved. */
  async function expectResent(value: string, on: number | null, answer: () => void) {
    expect(text('q1')).toBe(value)
    expect(draftStatus()).toBe('saving')
    await until(() => expect(sent().slice(1)).toEqual([[value, on]]))
    expect(rowTexts()).toEqual([value])
    answer()
    await isSaved()
    expect(stored('q1')).toBe(value)
    await until(() => expect(rows()).toEqual([]))
    await quiet()
    expect(pages.saves()).toHaveLength(2)
  }

  describe.each([
    { name: 'P-1 typed over an older draft', draftOf: 'q1' },
    { name: 'P-2 only another question of the round has a draft', draftOf: 'q2' },
  ])('$name', ({ draftOf }) => {
    test.each(['before the save failed', 'when the dialog said that it is not synced'])(
      'closed %s',
      async (moment) => {
        const version = seed('old', ME, draftOf)
        const page = await openDialog()
        const works = pages.fail('save', 503)
        fill('q1', 'mine')
        if (moment === 'before the save failed') {
          await leave()
          await quiet()
        } else {
          await pass(500)
          await until(() => expect(draftStatus()).toBe('local-only'))
          await leave()
        }
        expect(sentTexts()).toEqual(['mine'])
        works()

        const answer = pages.hold('save')
        await comeBack(page)
        await expectResent('mine', draftOf === 'q1' ? version : null, answer)
      },
    )
  })

  test('P-3 the page is loaded again less than 500 ms after the last key', async () => {
    const version = seed('old')
    await openDialog()
    fill('q1', 'mine')
    await pages.reloadPage()
    await quiet()
    expect(pages.saves()).toEqual([])

    await openDialog()
    expect(text('q1')).toBe('mine')
    await until(() => expect(sentSinceReload()).toEqual([['mine', version]]))
    await isSaved()
    expect(stored('q1')).toBe('mine')
    expect(pages.saves()).toHaveLength(1)
  })

  test('P-4 of two edits, the first of which failed on its way, the second one comes back', async () => {
    const version = seed('old')
    const page = await openDialog()
    const online = pages.hold('save')
    fill('q1', 'first')
    await pass(500)
    fill('q1', 'second')
    underWay().refuse(503)
    await until(() => expect(draftStatus()).toBe('local-only'))
    await leave()

    online()
    const answer = pages.hold('save')
    await comeBack(page)
    await expectResent('second', version, answer)
  })

  test('P-5 an emptied answer comes back empty, and is sent as an empty one', async () => {
    const version = seed('old')
    const page = await openDialog()
    await failToSave('q1', '')
    await leave()

    const answer = pages.hold('save')
    await comeBack(page)
    await expectResent('', version, answer)
    expect(pages.saves()[1]!.selectedOptionIndices).toEqual([])
  })

  test('P-6 the save was turned away with 401, and the same account signs in again', async () => {
    const version = seed('old')
    const page = await openDialog()
    await failToSave('q1', 'mine', 401)
    await act(() => page.navigate('/auth'))
    pages.signIn(ME)

    const answer = pages.hold('save')
    await comeBack(page)
    await expectResent('mine', version, answer)
  })

  test('P-7 typed in the dialog, found again on the clarify page', async () => {
    const version = seed('old')
    const page = await openDialog()
    await failToSave('q1', 'mine')
    await leave()

    const answer = pages.hold('save')
    await act(() => page.navigate(`/clarify/${RUN}`))
    const question = within(await until(() => screen.getByTestId('clarify-question-q1')))
    const { value } = question.getByTestId<HTMLTextAreaElement>('clarify-custom-textarea')
    expect(value).toBe('mine')
    await until(() => expect(sent().slice(1)).toEqual([['mine', version]]))
    expect(rowTexts()).toEqual(['mine'])
    answer()
    await until(() => expect(rows()).toEqual([]))
    expect(stored('q1')).toBe('mine')
  })

  test('P-7 typed on the clarify page, found again in the dialog', async () => {
    const version = seed('old')
    const page = pages.openDetail(RUN)
    const question = within(await until(() => screen.getByTestId('clarify-question-q1')))
    pages.failNext('save', 503)
    fireEvent.change(question.getByTestId('clarify-custom-textarea'), { target: { value: 'mine' } })
    await pass(500)
    await until(() => screen.getByTestId('clarify-draft-local-only'))

    const answer = pages.hold('save')
    await comeBack(page)
    await expectResent('mine', version, answer)
  })
})

describe('RFC-750 P-8 to P-11 — a colleague has stored another answer: the user chooses', () => {
  test('P-8 the dialog still has the older round: mine first, then theirs with mine next to it', async () => {
    const version = seed('old')
    const before = pages.server.shown(RUN)
    pages.addRow(round, 'q1', { customText: 'mine' }, { base: version })
    colleagueWrites('theirs')
    const roundArrives = pages.hold('round')
    const answer = pages.hold('save')
    await openDialog({ cached: [before] })
    const first = text('q1')
    await settle()
    answer()
    await until(() => expect(kept()).toEqual(['mine']))
    expect(first).toBe('mine')
    expect(text('q1')).toBe('theirs')
    expect(notices()[0]!.textContent).toContain(
      'Q1 "Question q1": the server now holds a different answer (now shown in the form).',
    )

    roundArrives()
    await quiet()
    expect(sent()).toEqual([['mine', version]])
    expect(stored('q1')).toBe('theirs')
    expect(rows()).toMatchObject([{ answer: { customText: 'mine' }, refused: true }])
  })

  test('P-9 the round that is loaded is newer: theirs from the first moment on, and nothing is sent', async () => {
    const version = seed('old')
    pages.addRow(round, 'q1', { customText: 'mine' }, { base: version })
    colleagueWrites('theirs')
    await openDialog()
    expect(kept()).toEqual(['mine'])
    expect(text('q1')).toBe('theirs')

    await quiet()
    expect(pages.saves()).toEqual([])
    expect(kept()).toEqual(['mine'])
    expect(rows()).toMatchObject([{ answer: { customText: 'mine' }, refused: true }])
  })

  /** The form shows a colleague's answer, and mine, typed on the version before, stands next to it. */
  async function openWithNotice() {
    const base = seed('old')
    pages.addRow(round, 'q1', { customText: 'mine' }, { base })
    const version = colleagueWrites('theirs')
    const page = await openDialog()
    await until(() => expect(kept()).toEqual(['mine']))
    expect(rowTexts()).toEqual(['mine'])
    return { page, version }
  }

  test('P-10 "Use this answer" is one save, on the version in the form', async () => {
    const { version } = await openWithNotice()
    const answer = pages.hold('save')
    use('mine')
    await until(() => expect(sent()).toEqual([['mine', version]]))
    expect(text('q1')).toBe('mine')
    expect(rows()).toMatchObject([
      { answer: { customText: 'mine' }, base: version, refused: false },
    ])

    answer()
    await isSaved()
    expect(kept()).toEqual([])
    await until(() => expect(rows()).toEqual([]))
    await quiet()
    expect(pages.saves()).toHaveLength(1)
    expect(stored('q1')).toBe('mine')
  })

  test('P-11 changed once more before "Use this answer": refused, and the user is asked again', async () => {
    const { version } = await openWithNotice()
    colleagueWrites('newest')
    use('mine')
    await until(() => expect(text('q1')).toBe('newest'))
    expect(kept()).toEqual(['mine'])
    await quiet()
    expect(sent()).toEqual([['mine', version]])
    expect(stored('q1')).toBe('newest')
    expect(rows()).toMatchObject([{ answer: { customText: 'mine' }, refused: true }])
  })

  test('P-13 a notice nobody answers stays, and its answer is not sent again', async () => {
    const { page, version } = await openWithNotice()
    fill('q1', 'theirs, and more')
    await pass(500)
    await isSaved()
    await leave()
    await comeBack(page)
    expect(kept()).toEqual(['mine'])
    expect(text('q1')).toBe('theirs, and more')
    await quiet()
    expect(sent()).toEqual([['theirs, and more', version]])
  })

  test('P-13 the notice goes once the server holds the same answer', async () => {
    await openWithNotice()
    colleagueWrites('mine')
    await fetchRoundAgain()
    await until(() => expect(kept()).toEqual([]))
    await until(() => expect(rows()).toEqual([]))
    expect(text('q1')).toBe('mine')
    expect(pages.saves()).toEqual([])
  })
})

describe('RFC-750 P-12 — "Discard this answer" is final, also for a request that is still out', () => {
  describe('the server has refused the answer', () => {
    /** My first save has no reply and is still out. The next one was refused: a colleague was faster. */
    async function refusedWithOneOut() {
      seed('old')
      const page = await openDialog()
      const online = pages.hold('save')
      fill('q1', 'mine')
      await pass(500)
      const late = underWay()
      late.lose()
      await until(() => expect(draftStatus()).toBe('local-only'))
      const version = colleagueWrites('theirs')
      online()
      retrySaving()
      await until(() => expect(kept()).toEqual(['mine']))
      expect(rowTexts()).toEqual(['mine'])
      return { page, late, version }
    }

    test('it goes without a save, also offline, and the late request changes nothing', async () => {
      const { page, late } = await refusedWithOneOut()
      pages.fail('save', 'lost')
      discard('mine')
      await until(() => expect(kept()).toEqual([]))
      await until(() => expect(rows()).toEqual([]))
      await leave()
      await comeBack(page)
      expect(kept()).toEqual([])
      expect(text('q1')).toBe('theirs')
      await quiet()
      expect(sentTexts()).toEqual(['mine', 'mine'])

      expect(late.arrive().status).toBe(409)
      expect(stored('q1')).toBe('theirs')
    })

    test('discarded in the middle of an edit that is taken back: what the form shows is stored', async () => {
      const { late, version } = await refusedWithOneOut()
      fill('q1', 'theirs and')
      discard('mine')
      await until(() => expect(kept()).toEqual([]))
      fill('q1', 'theirs')
      await pass(500)
      await isSaved()
      expect(sent().slice(2)).toEqual([['theirs', version]])

      expect(late.arrive().status).toBe(409)
      expect(stored('q1')).toBe('theirs')
      expect(text('q1')).toBe('theirs')
    })
  })

  describe('typed in another tab on the version that is still stored, and never refused', () => {
    /** The save of the other tab may still be out. The user was asked about its answer before. */
    async function openWithUnrefused() {
      const version = seed('theirs', COLLEAGUE)
      pages.addRow(round, 'q1', { customText: 'mine' }, { base: version, refused: true })
      await openDialog()
      await until(() => expect(kept()).toEqual(['mine']))
      expect(rowTexts()).toEqual(['mine'])
      return version
    }

    test('what the server holds is stored once more, so that the late request is refused', async () => {
      const version = await openWithUnrefused()
      discard('mine')
      await until(() => expect(kept()).toEqual([]))
      expect(rows()).toEqual([])
      expect(sent()).toEqual([['theirs', version]])

      expect(arrivesLate('mine', version)).toBe(409)
      expect(stored('q1')).toBe('theirs')
      expect(pages.server.stored(RUN).attributions.q1!.userId).toBe(COLLEAGUE)
      expect(pages.server.announced).toEqual([])
    })

    test('it got there first: what the form shows is stored over it', async () => {
      const version = await openWithUnrefused()
      const shown = field('q1')
      const arrived = pages.server.write(ME, RUN, 'q1', { customText: 'mine' })
      discard('mine')
      await until(() => expect(kept()).toEqual([]))
      expect(rows()).toEqual([])
      expect(sent()).toEqual([
        ['theirs', version],
        ['theirs', arrived],
      ])
      expect(stored('q1')).toBe('theirs')
      expect(field('q1')).toBe(shown)
      expect(text('q1')).toBe('theirs')
    })

    test('the save fails: the answer stays, and can be discarded again', async () => {
      const version = await openWithUnrefused()
      pages.failNext('save', 503)
      discard('mine')
      await until(() =>
        expect(notices()[0]?.textContent).toContain('That did not go through. Try again.'),
      )
      expect(rowTexts()).toEqual(['mine'])
      expect(part('draft-local-only')).toBeNull()

      discard('mine')
      await until(() => expect(kept()).toEqual([]))
      expect(rows()).toEqual([])
      expect(sent()).toEqual([
        ['theirs', version],
        ['theirs', version],
      ])
    })

    test('a colleague has just chosen the same option: that stays', async () => {
      const chooses = (index: number) => ({ selectedOptionIndices: [index] })
      const version = pages.server.seedDraft(RUN, 'q1', chooses(0), { by: COLLEAGUE })
      pages.addRow(round, 'q1', chooses(1), { base: version, refused: true })
      await openDialog()
      await until(() => expect(kept()).toEqual(['Second']))
      expect(rows()).toHaveLength(1)
      pages.server.write(COLLEAGUE, RUN, 'q1', chooses(1))
      discard('Second')
      await until(() => expect(kept()).toEqual([]))
      expect(rows()).toEqual([])

      await quiet()
      expect(pages.saves()).toHaveLength(1)
      const { drafts, attributions } = pages.server.stored(RUN)
      expect(drafts.q1!.answer.selectedOptionIndices).toEqual([1])
      expect(attributions.q1!.userId).toBe(COLLEAGUE)
    })

    test('typed on before it is done: saved once, and nothing is asked', async () => {
      const version = await openWithUnrefused()
      const shown = field('q1')
      const answer = pages.hold('save')
      discard('mine')
      await until(() => expect(sent()).toEqual([['theirs', version]]))
      fill('q1', 'theirs and more')
      const renewed = arrive(underWay())
      answer()
      await until(() => expect(sent().slice(1)).toEqual([['theirs and more', renewed]]))
      await isSaved()
      expect(kept()).toEqual([])
      expect(field('q1')).toBe(shown)
      await quiet()
      expect(pages.saves()).toHaveLength(2)
      expect(stored('q1')).toBe('theirs and more')
    })
  })

  describe('typed in another tab on a version this one does not know', () => {
    /**
     * This tab knows the first version and could not save 'here', typed on it. A colleague stored the second one. The
     * other tab knows that, and its save of 'there' is slow.
     */
    async function leftWithBoth() {
      const known = seed('old')
      const page = await openDialog()
      await failToSave('q1', 'here')
      await leave()
      const version = colleagueWrites('theirs')
      pages.addRow(round, 'q1', { customText: 'there' }, { base: version })
      pages.hold('round')
      return { page, known, version }
    }

    test('mine in the form is refused next: the answer of the colleague stays in the end', async () => {
      const { page, known, version } = await leftWithBoth()
      const answer = pages.hold('save')
      await comeBack(page)
      expect(kept()).toEqual(['there'])
      expect(text('q1')).toBe('here')
      discard('there')
      await settle()
      expect(kept()).toEqual(['there'])

      answer()
      await until(() => expect(kept()).toEqual(['here']))
      expect(text('q1')).toBe('theirs')
      expect(sent().slice(1)).toEqual([
        ['here', known],
        ['theirs', version],
      ])
      expect(arrivesLate('there', version)).toBe(409)
      expect(stored('q1')).toBe('theirs')
      expect(pages.server.stored(RUN).attributions.q1!.userId).toBe(COLLEAGUE)
    })

    test('mine in the form cannot be saved: the second version is learned from the discarding', async () => {
      const { page, known, version } = await leftWithBoth()
      const works = pages.fail('save', 503)
      await comeBack(page)
      expect(kept()).toEqual(['there'])
      await until(() => expect(draftStatus()).toBe('local-only'))
      works()
      discard('there')
      await until(() => expect(kept()).toEqual([]))
      expect(sent().slice(2)).toEqual([
        ['old', known],
        ['theirs', version],
      ])
      expect(arrivesLate('there', version)).toBe(409)
      expect(stored('q1')).toBe('theirs')
      expect(text('q1')).toBe('here')
      expect(draftStatus()).toBe('local-only')
    })
  })
})

describe('RFC-750 P-14 to P-17 — another answer takes the place of the one in the form', () => {
  /** The keys of somebody who has not noticed yet: they write nothing, choose nothing and move nothing. */
  async function expectKeysGoNowhere() {
    expect(document.activeElement).toBe(noticesOf('q1'))
    const saves = pages.saves().length
    press('a', 'b', '1', 'Enter')
    await quiet()
    expect(document.activeElement).toBe(noticesOf('q1'))
    expect(text('q1')).toBe('theirs')
    expect(pages.saves()).toHaveLength(saves)
    expect(stored('q1')).toBe('theirs')
  }

  test('P-14 typed on top of the answer that is being sent again, which is refused then', async () => {
    const version = seed('old')
    const before = pages.server.shown(RUN)
    pages.addRow(round, 'q1', { customText: 'mine' }, { base: version })
    colleagueWrites('theirs')
    pages.hold('round')
    const answer = pages.hold('save')
    await openDialog({ cached: [before] })
    await settle()
    act(() => field('q1').focus())
    press('!')
    await until(() => expect(sent()).toEqual([['mine', version]]))

    answer()
    await until(() => expect(kept()).toEqual(['mine!']))
    expect(text('q1')).toBe('theirs')
    await expectKeysGoNowhere()
    expect(kept()).toEqual(['mine!'])
  })

  test('P-14 not saved, and a round with the answer of a colleague is fetched', async () => {
    seed('old')
    await openDialog()
    await settle()
    act(() => field('q1').focus())
    await failToSave('q1', 'mine')
    colleagueWrites('theirs')
    await fetchRoundAgain()
    await until(() => expect(kept()).toEqual(['mine']))
    expect(text('q1')).toBe('theirs')
    await expectKeysGoNowhere()
  })

  test('P-14 Escape closes the dialog also from there', async () => {
    seed('old')
    await openDialog()
    await settle()
    act(() => field('q1').focus())
    fill('q1', 'mine')
    colleagueWrites('theirs')
    await pass(500)
    await settle()
    expect(kept()).toEqual(['mine'])
    expect(document.activeElement).toBe(noticesOf('q1'))
    press('Escape')
    await until(isClosed)
  })

  test('P-15 "Retry" does not write over what a colleague has stored meanwhile', async () => {
    const version = seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    colleagueWrites('theirs')
    retrySaving()
    await until(() => expect(pages.saves()).toHaveLength(2))
    await settle()
    expect(stored('q1')).toBe('theirs')
    expect(kept()).toEqual(['mine'])
    expect(text('q1')).toBe('theirs')
    await quiet()
    expect(sent().slice(1)).toEqual([['mine', version]])
  })

  // Passes before the RFC, too.
  test('P-15 "Retry" writes where nobody has changed the answer', async () => {
    seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    retrySaving()
    await isSaved()
    expect(sentTexts()).toEqual(['mine', 'mine'])
    expect(stored('q1')).toBe('mine')
  })

  test('P-17 a draft the open dialog never showed is not written over, and asked about once', async () => {
    const version = seed('old')
    await openDialog()
    const shown = field('q1')
    const theirs = colleagueWrites('theirs')
    fill('q1', 'mine')
    await pass(500)
    await settle()
    expect(stored('q1')).toBe('theirs')
    expect(kept()).toEqual(['mine'])
    expect(text('q1')).toBe('theirs')
    const replaced = field('q1')
    expect(replaced).not.toBe(shown)

    fill('q1', 'theirs, and mine')
    await pass(500)
    await isSaved()
    await quiet()
    expect(sent()).toEqual([
      ['mine', version],
      ['theirs, and mine', theirs],
    ])
    expect(stored('q1')).toBe('theirs, and mine')
    expect(kept()).toEqual(['mine'])
    expect(field('q1')).toBe(replaced)
  })
})

describe('RFC-750 P-19 to P-22 — replies that come late, or never', () => {
  test('P-19 refused after the dialog was closed: not sent again, and asked about when it is opened', async () => {
    const version = seed('old')
    const page = await openDialog()
    const answer = pages.hold('save')
    fill('q1', 'mine')
    await pass(500)
    await leave()
    colleagueWrites('theirs')
    answer()
    await quiet()
    await comeBack(page)
    expect(kept()).toEqual(['mine'])
    expect(text('q1')).toBe('theirs')
    await quiet()
    expect(sent()).toEqual([['mine', version]])
  })

  test('P-19 the browser could not note the refusal: sent once more, refused, and asked about', async () => {
    const version = seed('old')
    const before = pages.server.shown(RUN)
    await openDialog()
    const online = pages.hold('save')
    fill('q1', 'mine')
    await pass(500)
    await leave()
    colleagueWrites('theirs')
    const writable = pages.db.failWrites()
    online()
    await settle()
    const note = pages.db.finished.at(-1)
    await pages.reloadPage()
    writable()

    pages.hold('round')
    const answer = pages.hold('save')
    await openDialog({ cached: [before] })
    const first = text('q1')
    await settle()
    answer()
    await until(() => expect(kept()).toEqual(['mine']))
    expect(first).toBe('mine')
    expect(text('q1')).toBe('theirs')
    expect(note).toEqual({ mode: 'readwrite', outcome: 'abort' })
    await quiet()
    expect(sentSinceReload()).toEqual([['mine', version]])
  })

  test('P-20 my first answer had arrived without a reply: the second one takes its place unasked', async () => {
    const version = seed('old')
    const before = pages.server.shown(RUN)
    await openDialog()
    const online = pages.hold('save')
    fill('q1', 'first')
    await pass(500)
    const request = underWay()
    const arrived = arrive(request)
    request.lose()
    await until(() => expect(draftStatus()).toBe('local-only'))
    fill('q1', 'second')
    await pages.reloadPage()
    online()
    const left = rowTexts()

    const roundArrives = pages.hold('round')
    await openDialog({ cached: [before] })
    const first = text('q1')
    roundArrives()
    await settle()
    expect(text('q1')).toBe('second')
    expect(first).toBe('second')
    await isSaved()
    expect(sentSinceReload()).toEqual([
      ['second', version],
      ['second', arrived],
    ])
    expect(kept()).toEqual([])
    expect(stored('q1')).toBe('second')
    expect(left).toEqual(['second'])
    await until(() => expect(rows()).toEqual([]))
  })

  test('P-21 the only save had arrived without a reply: it counts as saved, and nothing is asked', async () => {
    seed('old')
    const page = await openDialog()
    const online = pages.hold('save')
    fill('q1', 'mine')
    await pass(500)
    const request = underWay()
    request.arrive()
    request.lose()
    await until(() => expect(draftStatus()).toBe('local-only'))
    await leave()
    expect(rowTexts()).toEqual(['mine'])

    online()
    await comeBack(page)
    await isSaved()
    expect(kept()).toEqual([])
    expect(text('q1')).toBe('mine')
    await until(() => expect(rows()).toEqual([]))
    expect(stored('q1')).toBe('mine')
  })

  test('P-21 another answer of mine may still be out: the same one is stored once more', async () => {
    const version = seed('old')
    const arrived = pages.server.write(ME, RUN, 'q1', { customText: 'mine' })
    const earlier = pageAnswer('q1', { customText: 'tried before' })
    pages.addRow(round, 'q1', { customText: 'mine' }, { base: version, sent: [earlier] })
    expect(rows()).toHaveLength(1)
    await openDialog()
    await until(() => expect(sent()).toEqual([['mine', arrived]]))
    await isSaved()
    expect(kept()).toEqual([])
    await until(() => expect(rows()).toEqual([]))
    expect(arrivesLate('tried before', arrived)).toBe(409)
    expect(stored('q1')).toBe('mine')
  })

  // Passes before the RFC, too.
  test('P-22 typed back while the first edit is being saved: that goes out after it, and stays', async () => {
    seed('old')
    const page = await openDialog()
    const answer = pages.hold('save')
    fill('q1', 'first')
    await pass(500)
    fill('q1', 'old')
    await leave()
    await comeBack(page)
    await quiet()
    expect(sentTexts()).toEqual(['first'])
    answer()
    await until(() => expect(sentTexts()).toEqual(['first', 'old']))
    await quiet()
    expect(draftStatus()).toBe('saved')
    expect(stored('q1')).toBe('old')
    expect(text('q1')).toBe('old')
  })

  test('P-22 the page is loaded again before that: the first edit arrives last, and is refused', async () => {
    const version = seed('old')
    await openDialog()
    pages.hold('save')
    fill('q1', 'first')
    await pass(500)
    fill('q1', 'old')
    await pages.reloadPage()
    const left = rows()

    await openDialog()
    await quiet()
    for (const request of pages.waiting('save').reverse()) request.answer()
    await settle()
    expect(stored('q1')).toBe('old')
    expect(left).toMatchObject([{ answer: { customText: 'old' }, sent: [{ customText: 'first' }] }])
    expect(sentSinceReload()).toEqual([['old', version]])
    expect(draftStatus()).toBe('saved')
    expect(text('q1')).toBe('old')
    await until(() => expect(rows()).toEqual([]))
  })
})

describe('RFC-750 P-23 to P-26 — what the dialog shows and sends when it is opened again', () => {
  test('P-23 right after a save: the new answer, also when an older round arrives later', async () => {
    seed('old')
    const before = pages.server.shown(RUN)
    const page = await openDialog()
    fill('q1', 'mine')
    await pass(500)
    await isSaved()
    await leave()
    const roundArrives = pages.hold('round')
    await comeBack(page)
    expect(text('q1')).toBe('mine')

    for (const request of pages.waiting('round')) request.reply = { status: 200, body: before }
    roundArrives()
    await quiet()
    expect(text('q1')).toBe('mine')
    expect(draftStatus()).toBe('saved')
    expect(sentTexts()).toEqual(['mine'])
  })

  // Passes before the RFC, too: that this tab has saved an answer does not make it the right one for ever.
  test('P-24 a colleague changed the answer after my save, and the tab has the new round', async () => {
    seed('old')
    const page = await openDialog()
    fill('q1', 'mine')
    await pass(500)
    await isSaved()
    await leave()
    colleagueWrites('theirs')
    pages.client.setQueryData(['clarify', 'detail', RUN], pages.server.shown(RUN))
    await comeBack(page)
    expect(text('q1')).toBe('theirs')
    await quiet()
    expect(text('q1')).toBe('theirs')
    expect(sentTexts()).toEqual(['mine'])
    expect(kept()).toEqual([])
  })

  test('P-25 a save from before is still under way: the next one of the question waits for it', async () => {
    const version = seed('old')
    const page = await openDialog()
    const answer = pages.hold('save')
    fill('q1', 'first')
    await pass(500)
    await leave()
    await comeBack(page)
    fill('q1', 'second')
    await quiet()
    expect(sentTexts()).toEqual(['first'])

    const next = arrive(underWay())
    answer()
    await until(() => expect(sent()).toHaveLength(2))
    expect(sent()).toEqual([
      ['first', version],
      ['second', next],
    ])
    await isSaved()
    expect(stored('q1')).toBe('second')
  })

  // Passes before the RFC, too. The round has no draft at all, because only then the code of that time waited for the
  // browser as well before it showed a form.
  test('P-25 opened and closed again before a form is there: the save goes out all the same', async () => {
    const page = await openDialog()
    fill('q1', 'mine')
    await leave()
    const reading = pages.db.holdNextRead()
    await act(() => page.navigate('/clarify'))
    await act(() => page.navigate('/'))
    await until(() => card())
    expect(isShown('q1')).toBe(false)
    await act(() => page.navigate('/clarify'))
    await quiet()
    expect(sentTexts()).toEqual(['mine'])
    expect(stored('q1')).toBe('mine')
    reading.release()
  })

  test.each([
    { how: 503, canRetry: true },
    { how: 403, canRetry: false },
    { how: 404, canRetry: false },
  ])('P-26 sent again and turned away with $how: said so, now and next time', async (outcome) => {
    seed('old')
    const page = await openDialog()
    await failToSave('q1', 'mine')
    await leave()
    pages.fail('save', outcome.how)
    await comeBack(page)
    await until(() => expect(pages.saves()).toHaveLength(2))
    await until(() => expect(draftStatus()).toBe('local-only'))
    expect(text('q1')).toBe('mine')
    expect(part('draft-server-retry') !== null).toBe(outcome.canRetry)

    await leave()
    await comeBack(page)
    expect(text('q1')).toBe('mine')
    await until(() => expect(draftStatus()).toBe('local-only'))
    expect(rowTexts()).toEqual(['mine'])
  })
})

describe('RFC-750 P-30, P-47 — questions somebody has submitted', () => {
  const hasLine = () => expect(part('unused-answers')).not.toBeNull()
  const theirs = { customText: 'theirs' }
  /** The question list offers a submitted question to be answered again. */
  const offerAgain = (id: string) =>
    pages.listQuestion(RUN, id, { phase: 'pending', staged: false })

  test('P-30 mine was another answer: the card says so and leads to the clarify page', async () => {
    const base = seed('old')
    pages.addRow(round, 'q1', { customText: 'mine' }, { base })
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs })
    const page = await openDialog({}, 'q2')
    await until(hasLine)
    const line = part('unused-answers')!
    expect(line.textContent).toContain('This round has answers of yours that were not used.')
    fireEvent.click(within(line).getByRole('button', { name: 'View on the clarify page' }))
    await until(() => expect(page.path()).toBe(`/clarify/${RUN}`))
    expect(pages.saves()).toEqual([])
  })

  // Passes before the RFC, too.
  test.each([
    { name: 'the same answer', customText: 'theirs', userId: ME },
    { name: 'an empty answer', customText: '', userId: ME },
    { name: 'an answer of another account', customText: 'mine', userId: SOMEBODY_ELSE },
  ])('P-30 $name is not worth a line', async ({ customText, userId }) => {
    const base = seed('old')
    pages.addRow(round, 'q1', { customText }, { base, userId })
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs })
    await openDialog({}, 'q2')
    await quiet()
    expect(part('unused-answers')).toBeNull()
    expect(pages.saves()).toEqual([])
  })

  test('P-30 a save is told that the question is submitted: the question list is fetched again', async () => {
    seed('old')
    await openDialog()
    await settle()
    const lists = countOf('questions')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs })
    fill('q1', 'mine')
    await pass(500)
    await until(() => expect(countOf('questions')).toBeGreaterThan(lists))
    await until(() => expect(isShown('q1')).toBe(false))
    await until(hasLine)
  })

  test('P-30 submitted while I am typing: the question leaves, and mine is never submitted in its place', async () => {
    seed('old')
    await openDialog()
    fill('q1', 'mine')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs })
    await fetchListAgain()
    await until(() => expect(isShown('q1')).toBe(false))
    await until(hasLine)
    expect(rowTexts()).toEqual(['mine'])

    fill('q2', 'the other answer')
    await pass(500)
    await isSaved()
    // The dialog closes after a submission that succeeds.
    pages.fail('submit', 503)
    submit()
    await until(() => expect(pages.submissions()).toHaveLength(1))
    const other = { questionId: 'q2', customText: 'the other answer' }
    expect(pages.submissions()[0]).toMatchObject({ questionIds: ['q2'], answers: [other] })

    offerAgain('q1')
    await fetchListAgain()
    await until(() => form('q1'))
    expect(text('q1')).toBe('theirs')
    submit()
    await until(() => expect(pages.submissions()).toHaveLength(2))
    expect(pages.submissions()[1]).toMatchObject({
      resubmitQuestionIds: ['q1'],
      answers: [{ questionId: 'q1', customText: 'theirs' }, other],
    })
  })

  test('P-30 the whole round is submitted: its card leaves without a line, and the browser keeps mine', async () => {
    seed('old')
    await openDialog()
    fill('q1', 'mine')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs, q2: theirs })
    await fetchListAgain()
    await until(() => dialog().getByText('No pending questions to answer.'))
    expect(dialog().queryByTestId(`centralized-round-${RUN}`)).toBeNull()
    expect(dialog().queryByTestId(`centralized-unused-answers-${RUN}`)).toBeNull()
    await quiet()
    expect(rowTexts()).toEqual(['mine'])
  })

  describe('P-30 the first question of the lower round is submitted while I am editing it', () => {
    /** The answers in all forms of the dialog: which options are chosen, and the text. */
    const shownAnswers = () =>
      dialog()
        .getAllByTestId(/^clarify-question-/)
        .map((one) => [
          within(one)
            .getAllByRole<HTMLInputElement>('radio')
            .map(({ checked }) => checked),
          within(one).getByTestId<HTMLTextAreaElement>('clarify-custom-textarea').value,
        ])

    /** Returns the text field that had the focus. */
    async function leavesWithFocusIn(run: string): Promise<HTMLTextAreaElement> {
      pages.server.addRound(secondRound)
      seed('old')
      seed('old too', ME, 'q1', SECOND_RUN)
      await openDialog()
      await until(() => form('q1', { run: SECOND_RUN }))
      await settle()
      const focused = field('q1', { run })
      act(() => focused.focus())
      fill('q1', 'mine', { run: SECOND_RUN })
      pages.server.submitQuestions(COLLEAGUE, SECOND_RUN, { q1: theirs })
      await fetchListAgain()
      await until(() => expect(isShown('q1', { run: SECOND_RUN })).toBe(false))
      return focused
    }

    test('the focus was in it: it goes to the title, and the next keys change nothing', async () => {
      await leavesWithFocusIn(SECOND_RUN)
      const title = dialog().getByRole('heading', { name: 'Answer pending questions' })
      expect(document.activeElement).toBe(title)

      const before = shownAnswers()
      press('a', '1', '2', 'Enter')
      await quiet()
      expect(shownAnswers()).toEqual(before)
      // What I typed before may still go out, and is refused.
      const others = pages
        .saves()
        .filter(({ roundId, questionId }) => roundId !== secondRound.id || questionId !== 'q1')
      expect(others).toEqual([])
    })

    // Passes before the RFC, too.
    test('the focus was in another question: it stays there', async () => {
      const focused = await leavesWithFocusIn(RUN)
      await settle()
      expect(document.activeElement).toBe(focused)
    })
  })

  test('P-30 a card leaves with the focus on one of its buttons: it goes to the title as well', async () => {
    const where = { run: SECOND_RUN }
    pages.server.addRound(secondRound)
    seed('old')
    seed('old too', ME, 'q1', SECOND_RUN)
    await openDialog()
    await until(() => form('q1', where))
    await settle()
    pages.fail('save', 503)
    fill('q1', 'mine', where)
    await pass(500)
    await until(() => expect(draftStatus(where)).toBe('local-only'))
    const retry = part('draft-server-retry', where)!
    act(() => retry.focus())
    expect(document.activeElement).toBe(retry)

    pages.server.submitQuestions(COLLEAGUE, SECOND_RUN, { q1: theirs, q2: theirs })
    await fetchListAgain()
    await until(() => expect(dialog().queryByTestId(`centralized-round-${SECOND_RUN}`)).toBeNull())
    const title = dialog().getByRole('heading', { name: 'Answer pending questions' })
    expect(document.activeElement).toBe(title)
  })

  // The dialog shows none of its questions, only the way to the clarify page.
  test('P-30 a mind map: its card has the line, too, and what is kept for the open question is not sent from here', async () => {
    const map = clarifyRound({
      id: 'round-map',
      intermediaryNodeRunId: 'run-map',
      questions: ['q1', 'q2'].map((id) =>
        clarifyQuestion(id, { mindmap: { categoryPath: ['Scope'] } }),
      ),
    })
    pages.server.addRound(map)
    pages.addRow(map, 'q1', { customText: 'mine' }, { base: null })
    pages.addRow(map, 'q2', { customText: 'mine, too' }, { base: null })
    pages.server.submitQuestions(COLLEAGUE, 'run-map', { q1: theirs })
    await openDialog()
    await until(() => expect(part('unused-answers', { run: 'run-map' })).not.toBeNull())
    await quiet()
    expect(dialog().queryByTestId('centralized-open-mindmap-run-map')).not.toBeNull()
    expect(pages.saves()).toEqual([])
    expect(dialog().queryByTestId('centralized-kept-summary')).toBeNull()
  })

  test('P-30 offered to be answered again at once: closed until the submitted answer is known', async () => {
    seed('old')
    await openDialog()
    fill('q2', 'the other answer')
    await pass(500)
    await isSaved()
    fill('q1', 'mine')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs })
    offerAgain('q1')
    const roundArrives = pages.hold('round')
    await fetchListAgain()
    await until(() => card().getByTestId('centralized-resubmit-hint-q1'))
    pages.fail('submit', 503)
    submit()
    await until(() => expect(pages.submissions()).toHaveLength(1))
    const other = { questionId: 'q2', customText: 'the other answer' }
    expect(pages.submissions()[0]).toMatchObject({ questionIds: ['q2'], answers: [other] })
    await settle()
    const custom = within(form('q1')).getByTestId<HTMLInputElement>('clarify-custom-radio')
    expect(custom.disabled).toBe(true)

    roundArrives()
    await until(() => expect(text('q1')).toBe('theirs'))
    submit()
    await until(() => expect(pages.submissions()).toHaveLength(2))
    expect(pages.submissions()[1]).toMatchObject({
      resubmitQuestionIds: ['q1'],
      answers: [{ questionId: 'q1', customText: 'theirs' }, other],
    })
  })

  test('P-30 the same while I am typing in it: the next blank does not scroll the line out of sight', async () => {
    seed('old')
    await openDialog()
    await settle()
    act(() => field('q1').focus())
    fill('q1', 'mine')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs })
    offerAgain('q1')
    await fetchListAgain()
    await until(() => expect(text('q1')).toBe('theirs'))
    const line = part('unused-answers')!
    expect(document.activeElement).toBe(line)
    // Whether the browser goes on to do what it does with a blank.
    expect(fireEvent.keyDown(line, { key: ' ' })).toBe(false)
    expect(fireEvent.keyDown(within(line).getByRole('button'), { key: ' ' })).toBe(true)
  })

  test('P-30 the round was submitted and opened again by a repair: an empty form, and the line', async () => {
    seed('old')
    await openDialog()
    fill('q1', 'mine')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs, q2: theirs })
    pages.server.reopen(RUN)
    offerAgain('q1')
    offerAgain('q2')
    await fetchListAgain()
    await until(hasLine)
    expect(text('q1')).toBe('')

    fill('q1', 'typed anew')
    submit()
    await until(() => expect(pages.submissions()).toHaveLength(1))
    expect(pages.submissions()[0]).toMatchObject({
      resubmitQuestionIds: ['q1'],
      answers: [{ questionId: 'q1', customText: 'typed anew' }],
    })
  })

  test('P-47 answered again right after it was submitted: the keys work once that answer is in the form', async () => {
    const page = await openDialog()
    await leave()
    pages.server.submitQuestions(ME, RUN, { q1: { customText: 'submitted' } })
    offerAgain('q1')
    // The board, where that is asked for, has the new list already. The round is from before the submission.
    pages.client.removeQueries({ queryKey: ['task-questions', round.taskId] })
    const roundArrives = pages.hold('round')
    await comeBack(page)
    card().getByTestId('centralized-resubmit-hint-q1')
    await settle()
    expect(document.activeElement).toBe(form('q1'))

    roundArrives()
    await until(() => expect(text('q1')).toBe('submitted'))
    expect(document.activeElement).toBe(form('q1'))
    press('2')
    expect(within(form('q1')).getAllByRole<HTMLInputElement>('radio')[1]!.checked).toBe(true)
  })

  // This tab has the round from before the submission. From the second time on that one has an answer already, but the
  // one before the last: whoever changes a word there would hand that one in again. The form is closed until then.
  test.each([
    { time: 'first', arrives: 'before' },
    { time: 'second', arrives: 'before' },
    { time: 'second', arrives: 'after' },
  ])(
    'P-47 answered again for the $time time, and the round arrives $arrives the form has the focus: the keys work',
    async ({ time, arrives }) => {
      const page = await openDialog()
      const submitAndComeBack = async (customText: string): Promise<() => void> => {
        const roundArrives = pages.hold('round')
        fill('q1', customText)
        submit()
        await until(isClosed)
        offerAgain('q1')
        // The board, where that is asked for, has the new list already.
        pages.client.removeQueries({ queryKey: ['task-questions', round.taskId] })
        await comeBack(page)
        return roundArrives
      }
      if (time === 'second') {
        const roundArrives = await submitAndComeBack('the first')
        roundArrives()
        await until(() => expect(text('q1')).toBe('the first'))
      }
      const roundArrives = await submitAndComeBack('the last')
      expect(text('q1')).toBe(time === 'second' ? 'the first' : '')
      const custom = within(form('q1')).getByTestId<HTMLInputElement>('clarify-custom-radio')
      expect(custom.disabled).toBe(true)
      if (arrives === 'after') await settle()
      expect(document.activeElement === form('q1')).toBe(arrives === 'after')

      roundArrives()
      await settle()
      expect(text('q1')).toBe('the last')
      expect(document.activeElement).toBe(form('q1'))
      press('2')
      expect(within(form('q1')).getAllByRole<HTMLInputElement>('radio')[1]!.checked).toBe(true)
      // ... and so does everything after the first key.
      fill('q1', 'a word')
      fill('q1', 'a word or two')
      expect(text('q1')).toBe('a word or two')
    },
  )

  // Closed for good would mean to leave the dialog and open it again. The round that comes in the end is the same as the
  // one that this tab has already, in all of these.
  describe('P-47 answered again, and the round is not there at once', () => {
    /** The dialog is open for it the second time; the last submission is in the form, and in the cached round. */
    async function submittedAndSeen(): Promise<OpenedPage> {
      const page = await openDialog()
      fill('q1', 'submitted')
      submit()
      await until(isClosed)
      offerAgain('q1')
      pages.client.removeQueries({ queryKey: ['task-questions', round.taskId] })
      await comeBack(page)
      await until(() => expect(isOpen()).toBe(true))
      expect(text('q1')).toBe('submitted')
      await leave()
      return page
    }
    const isOpen = () =>
      !within(form('q1')).getByTestId<HTMLInputElement>('clarify-custom-radio').disabled
    const expectOpen = async () => {
      await until(() => expect(isOpen()).toBe(true))
      expect(text('q1')).toBe('submitted')
      expect(part('round-error')).toBeNull()
      fill('q1', 'better')
      expect(text('q1')).toBe('better')
    }

    test.each(['"Retry" is pressed', 'the live channel has news'])(
      'it cannot be read: closed, and the card says so, until %s',
      async (what) => {
        const page = await submittedAndSeen()
        const works = pages.fail('round', 503)
        await comeBack(page)
        await quiet()
        expect(isOpen()).toBe(false)
        const retry = within(part('round-error')!).getByRole('button', { name: 'Retry' })
        // Once more in vain.
        fireEvent.click(retry)
        await quiet()
        expect(isOpen()).toBe(false)

        works()
        if (what === '"Retry" is pressed') fireEvent.click(retry)
        else await fetchRoundAgain()
        await expectOpen()
      },
    )

    test('it cannot be read, and another question of the round is new: that one can be answered meanwhile', async () => {
      const page = await submittedAndSeen()
      const works = pages.fail('round', 503)
      await comeBack(page)
      await quiet()
      fill('q2', 'typed')
      await pass(500)
      expect([isOpen(), text('q2'), stored('q2')]).toEqual([false, 'typed', 'typed'])
      // The one that waits is not among those to submit.
      expect(submitButton().textContent).toContain('(1)')

      works()
      fireEvent.click(within(part('round-error')!).getByRole('button', { name: 'Retry' }))
      await expectOpen()
      expect(text('q2')).toBe('typed')
      expect(submitButton().textContent).toContain('(2)')
    })

    test('the live channel has news while it is being fetched: the later request will do', async () => {
      const page = await submittedAndSeen()
      const roundArrives = pages.hold('round')
      await comeBack(page)
      await settle()
      expect(isOpen()).toBe(false)
      await fetchRoundAgain()
      await settle()
      roundArrives()
      await expectOpen()
    })
  })

  // Passes before the RFC, except for the button.
  test('P-47 a round that this tab has never seen cannot be read: "Retry" brings its questions', async () => {
    const works = pages.fail('round', 503)
    pages.openDialog()
    await until(() => expect(part('round-error')).not.toBeNull())
    expect(isShown('q1')).toBe(false)
    works()
    fireEvent.click(within(part('round-error')!).getByRole('button', { name: 'Retry' }))
    await until(() => form('q1'))
    fill('q1', 'mine')
    await pass(500)
    await isSaved()
  })

  // The dialog is not told what a question was submitted with, only that it is back; and that only because the list of
  // questions is read in between. No frame tells of either step.
  test('P-47 a colleague answers it again and takes it back, all while my dialog is open: it starts with their answer', async () => {
    await openDialog()
    pages.server.submitQuestions(ME, RUN, { q1: { customText: 'mine' } })
    offerAgain('q1')
    await fetchListAgain()
    await until(() => expect(text('q1')).toBe('mine'))

    pages.server.submit(COLLEAGUE, RUN, {
      defer: true,
      resubmitQuestionIds: ['q1'],
      answers: [{ ...pageAnswer('q1', theirs), selectedOptionLabels: [] }],
    })
    pages.listQuestion(RUN, 'q1', { phase: 'staged', staged: true })
    await fetchListAgain()
    await until(() => expect(card().queryByTestId('clarify-question-q1')).toBeNull())
    offerAgain('q1')
    await fetchListAgain()
    await until(() => expect(text('q1')).toBe('theirs'))
    await quiet()
    expect(text('q1')).toBe('theirs')
  })

  // Whether the field of one's own is ticked, a form takes from the answer that it starts with. So the one that opens
  // with the submitted answer has to be a new one.
  test('P-47 a multiple choice answered again: the field of my own stays open while I empty it', async () => {
    pages.server.addRound({ ...round, questions: [clarifyQuestion('q1', { kind: 'multi' })] })
    const page = await openDialog()
    const roundArrives = pages.hold('round')
    fireEvent.click(within(form('q1')).getByTestId('clarify-custom-checkbox'))
    fill('q1', 'submitted')
    submit()
    await until(isClosed)
    offerAgain('q1')
    pages.client.removeQueries({ queryKey: ['task-questions', round.taskId] })
    await comeBack(page)
    roundArrives()
    await until(() => expect(text('q1')).toBe('submitted'))
    fill('q1', '')
    expect(field('q1').disabled).toBe(false)
    // Nothing of it is stored before it is submitted.
    expect(part('draft-indicator')).toBeNull()
    expect(countOf('save')).toBe(0)
  })

  // Passes before the RFC, too. The round is over and stays so; the rule for one that is called off must not count here.
  test('P-47 answered again in a round that is answered, and the submission fails: the card says so', async () => {
    pages.server.submitQuestions(ME, RUN, {
      q1: { customText: 'submitted' },
      q2: { customText: 'submitted too' },
    })
    offerAgain('q1')
    await openDialog()
    await until(() => expect(text('q1')).toBe('submitted'))
    fill('q1', 'better')
    pages.failNext('submit', 503)
    submit()
    await until(() => expect(part('submit-error')).not.toBeNull())
    await quiet()
    expect(part('submit-error')!.textContent).toContain('Service temporarily unavailable.')

    submit()
    await until(isClosed)
    expect(pages.submissions()[1]).toMatchObject({
      resubmitQuestionIds: ['q1'],
      answers: [{ questionId: 'q1', customText: 'better' }],
    })
  })

  // Passes before the RFC, too.
  test('P-47 answered again: the form starts with what was submitted, and the kept answer stays where it is', async () => {
    const base = seed('old')
    pages.addRow(round, 'q1', { customText: 'mine' }, { base })
    pages.server.submitQuestions(ME, RUN, { q1: { customText: 'submitted' } })
    offerAgain('q1')
    const before = rows()
    await openDialog()
    expect(text('q1')).toBe('submitted')
    await quiet()
    expect(text('q1')).toBe('submitted')
    expect(pages.saves()).toEqual([])
    expect(rows()).toEqual(before)
    // Just fetched: what it says is the last submission.
    expect(countOf('round')).toBe(1)
  })
})

describe('RFC-750 P-33 to P-40 — submitting', () => {
  const submitError = () => part('submit-error')?.textContent
  const asked = () => screen.queryByRole('dialog', UNSYNCED)
  const answers = (customText: string, questionId = 'q1') => ({
    answers: [{ questionId, customText }],
  })

  test('P-33 what could not be saved before is saved first', async () => {
    const version = seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    const answer = pages.hold('save')
    submit()
    await settle()
    expect(pages.submissions()).toEqual([])
    expect(sent().slice(1)).toEqual([['mine', version]])

    answer()
    await until(isClosed)
    expect(pages.submissions()).toMatchObject([answers('mine')])
    const kinds = pages.requests.map(({ kind }) => kind)
    expect(kinds.filter((kind) => kind === 'save' || kind === 'submit')).toEqual([
      'save',
      'save',
      'submit',
    ])
  })

  test('P-34 that save is refused: nothing is submitted, and the question is named', async () => {
    seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    colleagueWrites('theirs')
    submit()
    await quiet()
    expect(pages.submissions()).toEqual([])
    expect(text('q1')).toBe('theirs')
    expect(kept()).toEqual(['mine'])
    expect(submitError()).toContain(
      'Q1 "Question q1" now has a different answer on the server; this round was not submitted.',
    )

    submit()
    await until(() => expect(pages.submissions()).toHaveLength(1))
    expect(pages.submissions()).toMatchObject([answers('theirs')])
  })

  test.each(['Use this answer', 'Discard this answer'])(
    'P-34 the reason asks for a choice: after "%s" it is gone',
    async (name) => {
      seed('old')
      await openDialog()
      await failToSave('q1', 'mine')
      colleagueWrites('theirs')
      submit()
      await quiet()
      expect(submitError()).toContain('this round was not submitted')

      choose(name, 'mine')
      await until(() => expect(kept()).toEqual([]))
      expect(submitError()).toBeUndefined()
      expect(pages.submissions()).toEqual([])
    },
  )

  test('P-34 a choice was asked for, and then somebody submits that question: both leave the card, which says what is left', async () => {
    seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    colleagueWrites('theirs')
    submit()
    await quiet()
    expect(submitError()).toContain('Choose one, then submit again.')

    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    await fetchListAgain()
    await until(() => expect(isShown('q1')).toBe(false))
    expect(submitError()).toBeUndefined()
    expect(part('unused-answers')).not.toBeNull()
  })

  // On the clarify page such a sentence went on about a question that somebody had submitted since.
  test('P-34 the user was to look at a question, and then somebody submits it: that is said instead', async () => {
    seed('old')
    seed('old too', COLLEAGUE, 'q2')
    await openDialog()
    await settle()
    await failToSave('q1', 'mine')
    const answer = pages.hold('save')
    submit()
    await settle()
    colleagueWrites('theirs too', 'q2')
    await fetchRoundAgain()
    await settle()
    answer()
    await settle()
    expect(submitError()).toContain('Look at it, then submit again.')

    pages.server.submitQuestions(COLLEAGUE, RUN, { q2: { customText: 'theirs too' } })
    await fetchListAgain()
    await until(() => expect(isShown('q2')).toBe(false))
    expect(submitError()).toBe(
      '"Question q2" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
    )
  })

  // Found by the fifth reading: the card went on "Look at it, then submit again" next to "no answer is needed".
  test('P-34 the user was to look at a question, and then the round is called off: nothing is asked for any more', async () => {
    seed('old')
    seed('old too', COLLEAGUE, 'q2')
    await openDialog()
    await settle()
    await failToSave('q1', 'mine')
    const answer = pages.hold('save')
    submit()
    await settle()
    colleagueWrites('theirs too', 'q2')
    await fetchRoundAgain()
    await settle()
    answer()
    await settle()
    expect(submitError()).toContain('Look at it, then submit again.')

    pages.server.cancel(RUN)
    await fetchRoundAgain()
    await settle()
    expect(isShown('q2')).toBe(true)
    expect(submitError()).toBeUndefined()
  })

  test('P-34 the saves of two questions are refused: both are named', async () => {
    seed('old')
    seed('old too', ME, 'q2')
    await openDialog()
    await settle()
    const works = pages.fail('save', 503)
    fill('q1', 'mine')
    fill('q2', 'mine too')
    await pass(500)
    works()
    colleagueWrites('theirs')
    colleagueWrites('theirs too', 'q2')
    submit()
    await settle()
    expect(pages.submissions()).toEqual([])
    expect(submitError()).toContain(
      'Q1 "Question q1", Q2 "Question q2" now have different answers on the server; this round was not submitted. The forms show the server\'s answers and yours are next to the questions. Choose for each, then submit again.',
    )
  })

  // Found by the second reading in a real browser, where one refusal comes some milliseconds after the other.
  test('P-34 the same, one after the other: nothing is said before both are known', async () => {
    seed('old')
    seed('old too', ME, 'q2')
    await openDialog()
    await settle()
    const works = pages.fail('save', 503)
    fill('q1', 'mine')
    fill('q2', 'mine too')
    await pass(500)
    works()
    colleagueWrites('theirs')
    colleagueWrites('theirs too', 'q2')
    pages.hold('save')
    submit()
    await settle()
    for (const id of ['q1', 'q2']) {
      expect(submitError()).toBeUndefined()
      underWay(id).answer()
      await settle()
    }
    expect(submitError()).toContain(
      'Q1 "Question q1", Q2 "Question q2" now have different answers on the server; this round was not submitted.',
    )
    expect(pages.submissions()).toEqual([])
  })

  // Design §12, item 61. A form without an edit of its own shows whatever is stored, also while the dialog is submitting.
  test('P-34 the answer of another question is replaced while that save is awaited: nobody has seen that, so it is not submitted', async () => {
    seed('old')
    seed('old too', COLLEAGUE, 'q2')
    await openDialog()
    await settle()
    await failToSave('q1', 'mine')
    const answer = pages.hold('save')
    submit()
    await settle()
    colleagueWrites('theirs too', 'q2')
    await fetchRoundAgain()
    await settle()
    expect(text('q2')).toBe('theirs too')
    answer()
    await settle()
    expect(pages.submissions()).toEqual([])
    expect(submitError()).toContain(
      'Q2 "Question q2" has changed on the server; this round was not submitted. Look at it, then submit again.',
    )

    submit()
    await until(() => expect(pages.submissions()).toHaveLength(1))
    expect(pages.submissions()).toMatchObject([
      {
        answers: [
          { questionId: 'q1', customText: 'mine' },
          { questionId: 'q2', customText: 'theirs too' },
        ],
      },
    ])
  })

  test('P-34 one question follows the server while the save of another one is awaited, and that one is refused: both are named', async () => {
    seed('old too', COLLEAGUE)
    seed('old', ME, 'q2')
    await openDialog()
    await settle()
    await failToSave('q2', 'mine')
    const answer = pages.hold('save')
    submit()
    await settle()
    colleagueWrites('theirs too')
    await fetchRoundAgain()
    await settle()
    expect(text('q1')).toBe('theirs too')
    expect(submitError()).toBeUndefined()
    colleagueWrites('theirs', 'q2')
    answer()
    await settle()
    expect(pages.submissions()).toEqual([])
    expect([text('q2'), kept('q2')]).toEqual(['theirs', ['mine']])
    expect(submitError()).toContain(
      'Q1 "Question q1", Q2 "Question q2" have changed on the server; this round was not submitted.',
    )
  })

  test('P-34 another question, typed just now, is refused while that save is awaited', async () => {
    seed('old')
    seed('old too', ME, 'q2')
    await openDialog()
    await failToSave('q1', 'mine')
    colleagueWrites('theirs', 'q2')
    const answer = pages.hold('save')
    fill('q2', 'mine too')
    submit()
    await pass(500)
    expect(pages.submissions()).toEqual([])
    underWay('q2').answer()
    await settle()
    expect([text('q2'), submitError()]).toEqual(['theirs', undefined])

    answer()
    await settle()
    expect(submitError()).toContain('Q2 "Question q2" now has a different answer on the server')
    await quiet()
    expect(pages.submissions()).toEqual([])
    expect(stored('q1')).toBe('mine')
    expect(stored('q2')).toBe('theirs')
  })

  test.each(['fails', 'has no result after 5 seconds'])(
    'P-35 that save %s: the user is asked before anything is submitted',
    async (outcome) => {
      seed('old')
      await openDialog()
      await failToSave('q1', 'mine')
      const fails = outcome === 'fails'
      if (fails) pages.fail('save', 503)
      else pages.hold('save')
      submit()
      await pass(4900)
      expect(pages.submissions()).toEqual([])
      expect(asked() !== null).toBe(fails)
      await pass(100)
      const question = await until(() => screen.getByRole('dialog', UNSYNCED))
      expect(question.textContent).toContain(
        'Q1 "Question q1" could not be saved to the server first.',
      )
      const goBack = within(question).getByRole('button', { name: 'Go back' })
      await until(() => expect(document.activeElement).toBe(goBack))

      fireEvent.click(goBack)
      await until(() => expect(asked()).toBeNull())
      await quiet()
      expect(pages.submissions()).toEqual([])
      expect(text('q1')).toBe('mine')

      submit()
      await pass(5000)
      const again = within(await until(() => screen.getByRole('dialog', UNSYNCED)))
      expect(pages.submissions()).toEqual([])
      expect(rowTexts()).toEqual(['mine'])
      fireEvent.click(again.getByRole('button', { name: 'Submit anyway' }))
      await until(() => expect(pages.submissions()).toHaveLength(1))
      expect(pages.submissions()).toMatchObject([answers('mine')])
      await until(isClosed)
      await until(() => expect(rows()).toEqual([]))
    },
  )

  // Passes before the RFC, too.
  test('P-35 the id of the question is there twice, so it cannot have a draft: nobody is asked', async () => {
    seed('old')
    await openDialog()
    await failToSave('q1', 'mine', { status: 409, code: 'clarify-question-ambiguous' })
    submit()
    await until(() => expect(pages.submissions()).toHaveLength(1))
    expect(pages.submissions()).toMatchObject([answers('mine')])
    expect(asked()).toBeNull()
  })

  test('P-35 the save is refused while the user is being asked: the question closes, nothing is submitted', async () => {
    seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    colleagueWrites('theirs')
    const answer = pages.hold('save')
    submit()
    await pass(5000)
    expect(pages.submissions()).toEqual([])
    await until(() => expect(asked()).not.toBeNull())
    answer()
    await until(() => expect(asked()).toBeNull())
    await quiet()
    expect(pages.submissions()).toEqual([])
    expect(submitError()).toContain('Q1 "Question q1" now has a different answer on the server')
    expect(text('q1')).toBe('theirs')
    expect(kept()).toEqual(['mine'])
  })

  test('P-35 the dialog is closed from outside while the user is being asked: nothing is submitted', async () => {
    seed('old')
    const page = await openDialog()
    pages.fail('save', 503)
    fill('q1', 'mine')
    await pass(500)
    submit()
    await until(() => expect(asked()).not.toBeNull())
    page.setDialogOpen(false)
    await settle()
    expect([asked(), pages.submissions()]).toEqual([null, []])

    // Opened again, it can be submitted.
    page.setDialogOpen(true)
    await until(() => form('q1'))
    await settle()
    expect(text('q1')).toBe('mine')
    submit()
    await until(() => expect(asked()).not.toBeNull())
  })

  // The question leaves the dialog. Without a word the button seems to be broken, and the rest of the round to be
  // submitted.
  test.each(['another answer', 'the same answer'])(
    'P-35 the save is told that the question is submitted, with %s: mine does not replace that, and the card says that the rest still waits',
    async (whose) => {
      seed('old')
      seed('the rest', ME, 'q2')
      await openDialog()
      await failToSave('q1', 'mine')
      const customText = whose === 'the same answer' ? 'mine' : 'theirs'
      pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText } })
      submit()
      await quiet()
      expect(pages.submissions()).toEqual([])
      expect(isShown('q1')).toBe(false)
      expect(submitError()).toContain(
        '"Question q1" has already been submitted elsewhere; this round was not submitted.',
      )

      submit()
      await until(() => expect(pages.submissions()).toHaveLength(1))
      expect(pages.submissions()).toMatchObject([
        { answers: [{ questionId: 'q2', customText: 'the rest' }] },
      ])
      await until(isClosed)
    },
  )

  test('P-35 the same, and the question stays to be answered again: theirs is in the form', async () => {
    seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    pages.listQuestion(RUN, 'q1', { phase: 'pending', staged: false })
    submit()
    await quiet()
    expect(pages.submissions()).toEqual([])
    expect(text('q1')).toBe('theirs')
    expect(submitError()).toContain('"Question q1" has already been submitted elsewhere')
  })

  // Found by the second reading: only the question that had left was named, and the next click submitted the other one,
  // which nobody had seen.
  test('P-35 the same, and another question has changed: that one is named', async () => {
    seed('old')
    seed('old too', COLLEAGUE, 'q2')
    await openDialog()
    await failToSave('q1', 'mine')
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    colleagueWrites('theirs too', 'q2')
    submit()
    await quiet()
    expect([pages.submissions(), text('q2')]).toEqual([[], 'theirs too'])
    expect(submitError()).toContain(
      '"Question q2" has changed on the server; this round was not submitted. Look at it, then submit again.',
    )
  })

  // Found by the second reading, too: the card said that somebody had submitted the question, and nothing about the
  // answer that this browser still keeps.
  test('P-35 the round turns out to be canceled: the card says so, and that an answer of mine was not used', async () => {
    seed('old')
    await openDialog()
    await failToSave('q1', 'mine')
    pages.server.cancel(RUN)
    submit()
    await quiet()
    expect(pages.submissions()).toEqual([])
    expect(submitError()).toContain(
      'This clarify round is sealed (its task ended or the round was withdrawn); the answer was not saved.',
    )
    expect([text('q1'), field('q1').disabled, draftStatus()]).toEqual(['old', true, 'sealed'])
    expect(part('unused-answers')!.textContent).toContain(
      'This round has answers of yours that were not used.',
    )
    expect(rowTexts()).toEqual(['mine'])
  })

  // Passes before the RFC, too.
  test('P-36 nothing has failed: submitted at once, and saved no second time', async () => {
    seed('old')
    await openDialog()
    fill('q1', 'mine')
    await pass(500)
    await isSaved()
    submit()
    await until(() => expect(pages.submissions()).toMatchObject([answers('mine')]))
    await quiet()
    expect(sentTexts()).toEqual(['mine'])
  })

  // Passes before the RFC, too.
  test('P-36 pressed twice before the button is switched off: submitted once', async () => {
    seed('old')
    await openDialog()
    submit()
    submit()
    await quiet()
    expect(pages.submissions()).toMatchObject([answers('old')])
  })

  // Passes before the RFC, too, and is meant that way: a submission does not wait for a save that has not failed.
  test('P-36 typed just now: mine is submitted, although a colleague has stored another answer', async () => {
    seed('old')
    await openDialog()
    pages.hold('save')
    fill('q1', 'mine')
    await pass(500)
    colleagueWrites('theirs')
    submit()
    await until(() => expect(pages.submissions()).toMatchObject([answers('mine')]))
    expect(pages.waiting('save')).toHaveLength(1)
  })

  describe('P-37 two rounds are submitted together', () => {
    beforeEach(async () => {
      pages.server.addRound(secondRound)
      seed('old')
      seed('of the second round', ME, 'q1', SECOND_RUN)
      await openDialog()
      await until(() => form('q1', { run: SECOND_RUN }))
      await failToSave('q1', 'mine')
    })

    test('the save of one is refused: it is held back, and the other is submitted', async () => {
      colleagueWrites('theirs')
      submit()
      await until(() => expect(submittedRuns()).toContain(SECOND_RUN))
      await quiet()
      expect(submittedRuns()).toEqual([SECOND_RUN])
      expect(submitError()).toContain('Q1 "Question q1" now has a different answer on the server')
      expect(text('q1')).toBe('theirs')
      expect(dialog().queryByTestId(`centralized-round-${SECOND_RUN}`)).toBeNull()
    })

    test('the save of one fails: the user is asked once, for both', async () => {
      pages.fail('save', 503)
      submit()
      await settle()
      expect(submittedRuns()).toEqual([])
      const question = within(screen.getByRole('dialog', UNSYNCED))
      fireEvent.click(question.getByRole('button', { name: 'Go back' }))
      await quiet()
      expect(submittedRuns()).toEqual([])

      submit()
      const again = within(await until(() => screen.getByRole('dialog', UNSYNCED)))
      fireEvent.click(again.getByRole('button', { name: 'Submit anyway' }))
      await until(() => expect(submittedRuns()).toHaveLength(2))
      expect(submittedRuns()).toEqual([RUN, SECOND_RUN])
    })

    test('the card of one leaves while the save of the other is awaited: nobody sees that round any more, so it is not submitted', async () => {
      const answer = pages.hold('save')
      submit()
      await settle()
      expect(submittedRuns()).toEqual([])
      // Somebody has handed its questions on.
      for (const id of ['q1', 'q2']) {
        pages.listQuestion(SECOND_RUN, id, { phase: 'processing', sealed: true })
      }
      await fetchListAgain()
      const second = `centralized-round-${SECOND_RUN}`
      await until(() => expect(dialog().queryByTestId(second)).toBeNull())
      answer()
      await settle()
      expect(submittedRuns()).toEqual([RUN])
      expect(screen.queryByTestId('centralized-answer-dialog')).not.toBeNull()
    })
  })

  // Found by the second reading, in a real browser: the dialog goes back to its top when the button that was pressed is
  // switched off. The reason stood 2,000 pixels further down, and nothing in sight said that nothing was submitted.
  describe('P-37 why a round was not submitted is brought into sight', () => {
    const SECOND = { run: SECOND_RUN }
    function expectInSight(run: string): void {
      const title = dialog().getByTestId(`centralized-round-${run}`).querySelector('.card__title')
      expect(document.activeElement).toBe(title)
      expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts.at(-1)).toBe(title)
    }

    test('only the lower one has an answer: each attempt that is stopped or fails ends at its card', async () => {
      pages.server.addRound(secondRound)
      seed('old', ME, 'q1', SECOND_RUN)
      await openDialog()
      await until(() => form('q1', SECOND))
      const works = pages.fail('save', 503)
      fill('q1', 'mine', SECOND)
      await pass(500)
      await until(() => expect(draftStatus(SECOND)).toBe('local-only'))
      works()
      pages.server.write(COLLEAGUE, SECOND_RUN, 'q1', { customText: 'theirs' })
      const answer = pages.hold('save')
      submit()
      await settle()
      expect(document.activeElement?.className).not.toBe('card__title')
      answer()
      await settle()
      expect(pages.submissions()).toEqual([])
      expect(part('submit-error', SECOND)!.textContent).toContain(
        'Q1 "Question q1" now has a different answer on the server; this round was not submitted.',
      )
      expectInSight(SECOND_RUN)

      act(() => form('q1').focus())
      vi.mocked(Element.prototype.scrollIntoView).mockClear()
      pages.fail('submit', 503)
      submit()
      await settle()
      expect(part('submit-error', SECOND)).not.toBeNull()
      expectInSight(SECOND_RUN)
    })

    test('both could not be submitted: the upper one', async () => {
      pages.server.addRound(secondRound)
      seed('old')
      seed('old', ME, 'q1', SECOND_RUN)
      await openDialog()
      await until(() => form('q1', SECOND))
      await isSaved(SECOND)
      await settle()
      pages.fail('submit', 503)
      submit()
      await settle()
      expect([part('submit-error'), part('submit-error', SECOND)]).not.toContain(null)
      expectInSight(RUN)
    })

    test('the upper one was stopped before, and has no answer now: the lower one', async () => {
      pages.server.addRound(secondRound)
      seed('old')
      await openDialog()
      await until(() => form('q1', SECOND))
      await failToSave('q1', 'mine')
      colleagueWrites('')
      submit()
      await settle()
      expect([text('q1'), kept()]).toEqual(['', ['mine']])
      expectInSight(RUN)

      pages.fail('submit', 503)
      fill('q1', 'mine', SECOND)
      submit()
      await settle()
      expect(submittedRuns()).toEqual([SECOND_RUN])
      expect(part('submit-error', SECOND)).not.toBeNull()
      expectInSight(SECOND_RUN)
    })
  })

  test('P-38 an emptied question is not submitted, and is still empty when the dialog is opened again', async () => {
    seed('an answer')
    const version = seed('old', ME, 'q2')
    const page = await openDialog()
    await failToSave('q2', '')
    submit()
    await until(isClosed)
    expect(pages.submissions()).toMatchObject([answers('an answer')])

    const answer = pages.hold('save')
    await comeBack(page, 'q2')
    expect(text('q2')).toBe('')
    await until(() => expect(sent().slice(1)).toEqual([['', version]]))
    expect(pages.saves()[1]!.questionId).toBe('q2')
    answer()
    await isSaved()
    expect(stored('q2')).toBe('')
  })

  test('P-40 what was submitted is not kept any longer, what differs from it is', async () => {
    const base = seed('old')
    pages.addRow(round, 'q1', { customText: 'mine' }, { base, refused: true })
    pages.addRow(round, 'q1', { customText: 'different' }, { base, refused: true })
    pages.setDraftArray(round, { q1: { customText: 'of an older version' } })
    await openDialog()
    fill('q1', 'mine')
    await settle()
    const before = rowTexts().sort()
    expect(pages.draftArray(round)).not.toBeNull()
    submit()
    await until(isClosed)
    expect(pages.submissions()).toMatchObject([answers('mine')])
    await until(() => expect(rowTexts()).toEqual(['different']))
    expect(before).toEqual(['different', 'mine', 'mine'])
    expect(pages.draftArray(round)).toBeNull()
    await quiet()
    expect(pages.saves()).toEqual([])
  })
})

describe('RFC-750 P-41 to P-44, P-49 — what this browser keeps', () => {
  const readError = () => part('kept-read-error')
  const RETRY = { name: 'Retry' }

  test('P-41 an answer of the account before me is left alone, and there when that one comes back', async () => {
    const base = seed('old')
    const other = { customText: 'of somebody else' }
    pages.addRow(round, 'q1', other, { base, userId: SOMEBODY_ELSE })
    await openDialog()
    await quiet()
    expect(text('q1')).toBe('old')
    expect(kept()).toEqual([])
    expect(pages.saves()).toEqual([])
    fill('q1', 'mine')
    await pass(500)
    await isSaved()
    await until(() => expect(rowTexts()).toEqual(['of somebody else']))

    await pages.reloadPage()
    pages.signIn(SOMEBODY_ELSE)
    await openDialog()
    expect(kept()).toEqual(['of somebody else'])
    expect(text('q1')).toBe('mine')
    await quiet()
    expect(pages.savesSinceReload()).toEqual([])
  })

  test('P-41 nobody can say who is signed in: only what names no account is sent', async () => {
    const mine = { customText: 'mine' }
    const base = seed('old')
    pages.addRow(round, 'q1', mine, { base })
    const other = seed('old too', ME, 'q2')
    pages.addRow(round, 'q2', { customText: 'of nobody' }, { base: other, userId: null })
    const works = pages.fail('me', 503)
    pages.openDialog()
    await settle()
    await pass(4000)
    const tooEarly = isShown('q1')
    await pass(1000)
    await until(() => expect(sent()).toEqual([['of nobody', other]]))
    expect(tooEarly).toBe(false)
    expect(text('q1')).toBe('old')
    expect(readError()!.textContent).toContain(
      'Could not check whether this browser still holds unsynced answers. Try again.',
    )
    await until(() => expect(rowTexts()).toEqual(['mine']))

    works()
    fireEvent.click(within(readError()!).getByRole('button', RETRY))
    await until(() => expect(text('q1')).toBe('mine'))
    await until(() => expect(sent().slice(1)).toEqual([['mine', base]]))
    await isSaved()
    expect(readError()).toBeNull()
    await until(() => expect(rows()).toEqual([]))
  })

  describe.each(['fails', 'has no result after 5 seconds'])(
    'P-42 reading what the browser keeps %s',
    (outcome) => {
      /** From now on the browser cannot be read; returns what ends that. */
      function breakReading(): () => void {
        if (outcome === 'fails') return pages.db.failReads(() => true)
        const reading = pages.db.holdNextRead()
        return () => reading.release()
      }

      async function untilReadError(): Promise<void> {
        if (outcome !== 'fails') {
          await settle()
          await pass(5000)
        }
        await until(() => expect(readError()).not.toBeNull())
      }

      test('the dialog says so, and can be used all the same', async () => {
        seed('old')
        breakReading()
        const page = pages.openDialog()
        await untilReadError()
        // "Saved" would also speak for what could not be read.
        expect(part('draft-indicator')).toBeNull()
        fill('q1', 'typed anew')
        expect(draftStatus()).toBe('saving')
        await pass(500)
        await until(() => expect(stored('q1')).toBe('typed anew'))
        await until(() => expect(part('draft-indicator')).toBeNull())
        await leave()

        breakReading()
        await act(() => page.navigate('/clarify'))
        await act(() => page.navigate('/'))
        await untilReadError()
        submit()
        await until(isClosed)
        expect(pages.submissions()).toMatchObject([
          { answers: [{ questionId: 'q1', customText: 'typed anew' }] },
        ])
      })

      test('it works later: what was kept of a question answered meanwhile is a notice', async () => {
        const base = seed('old')
        pages.addRow(round, 'q1', { customText: 'mine' }, { base })
        const readable = breakReading()
        pages.openDialog()
        await untilReadError()
        expect(text('q1')).toBe('old')
        fill('q1', 'typed anew')
        readable()
        fireEvent.click(within(readError()!).getByRole('button', RETRY))
        await until(() => expect(kept()).toEqual(['mine']))
        expect(text('q1')).toBe('typed anew')
        expect(readError()).toBeNull()
        await quiet()
        expect(sentTexts()).toEqual(['typed anew'])
      })
    },
  )

  test('P-42 a kept answer that cannot be read is named, is in nobody’s way, and can be dismissed', async () => {
    seed('old')
    const key = pages.rowKey(round, 'broken')
    pages.db.put(key, '{')
    const page = await openDialog()
    const damaged = () => card().queryByTestId('clarify-kept-damaged-broken')
    expect(damaged()?.textContent).toContain(
      'An answer this browser kept for this round is damaged and cannot be sent.',
    )
    fill('q1', 'typed anew')
    await pass(500)
    await isSaved()
    await leave()
    await comeBack(page)
    expect(text('q1')).toBe('typed anew')
    expect(pages.db.get(key)).toBe('{')
    fireEvent.click(within(damaged()!).getByRole('button', { name: 'Got it' }))
    await until(() => expect(damaged()).toBeNull())
    expect(pages.db.get(key)).toBeUndefined()
    submit()
    await until(isClosed)
    expect(pages.submissions()).toHaveLength(1)
  })

  test('P-43 while the browser is being read: loading, nothing "saved", and nothing to submit', async () => {
    const base = seed('old')
    pages.addRow(round, 'q1', { customText: 'mine' }, { base })
    // The round is there before the account is. Once that is known, the browser is read again.
    const reads = [pages.db.holdNextRead(), pages.db.holdNextRead()]
    pages.openDialog({ cached: [pages.server.shown(RUN)] })
    await until(() => card())
    await settle()
    expect(card().queryByTestId('loading-state')).not.toBeNull()
    expect(isShown('q1')).toBe(false)
    expect(part('draft-indicator')).toBeNull()
    expect(submitButton().disabled).toBe(true)

    for (const read of reads) read.release()
    await until(() => form('q1'))
    expect(text('q1')).toBe('mine')
    await until(() => expect(submitButton().disabled).toBe(false))
  })

  test('P-44 what an older version kept is sent, and what fails of it is there again', async () => {
    pages.setDraftArray(round, { q1: { customText: 'a' }, q2: { customText: 'b' } })
    pages.failNext('save', 503)
    await openDialog()
    expect(text('q1')).toBe('a')
    expect(text('q2')).toBe('b')
    await quiet()
    expect(sentTexts()).toEqual(['a', 'b'])
    expect(stored('q1')).toBeUndefined()
    expect(stored('q2')).toBe('b')

    await pages.reloadPage()
    const left = rowTexts()
    await openDialog()
    expect(text('q1')).toBe('a')
    expect(text('q2')).toBe('b')
    expect(left).toEqual(['a'])
    expect(pages.draftArray(round)).toBeNull()
    await isSaved()
    expect(sentSinceReload()).toEqual([['a', null]])
    expect(stored('q1')).toBe('a')
    await until(() => expect(rows()).toEqual([]))
  })

  test('P-44 a colleague has stored an answer meanwhile: that stays, and the old one is asked about', async () => {
    const before = pages.server.shown(RUN)
    pages.setDraftArray(round, { q1: { customText: 'a' } })
    colleagueWrites('theirs')
    pages.hold('round')
    await openDialog({ cached: [before] })
    await quiet()
    expect(sentTexts()).toEqual(['a'])
    expect(stored('q1')).toBe('theirs')
    expect(kept()).toEqual(['a'])
    expect(text('q1')).toBe('theirs')
    expect(sent()).toEqual([['a', null]])
  })

  test('P-49 nothing is kept: the round the tab has is shown, and nothing is fetched twice, sent or written', async () => {
    seed('old')
    const roundArrives = pages.hold('round')
    await openDialog({ cached: [pages.server.shown(RUN)] })
    expect(text('q1')).toBe('old')
    roundArrives()
    await quiet()
    expect(countOf('round')).toBe(1)
    expect(pages.saves()).toEqual([])
    expect(pages.db.finished.filter(({ mode }) => mode === 'readwrite')).toEqual([])
  })
})

describe('RFC-750 P-48 — what the dialog says may be out of sight', () => {
  const line = () => dialog().queryByTestId('centralized-kept-summary')
  const show = () => fireEvent.click(within(line()!).getByRole('button', { name: 'Show' }))
  const count = (questions: number) =>
    `This browser still keeps another answer for ${questions} question(s).`

  /** Leave an answer there that the server has refused, for a question with a draft. */
  function addRefused(id: string, of: typeof round): void {
    const base = seed('old', ME, id, of.intermediaryNodeRunId)
    pages.addRow(of, id, { customText: 'mine' }, { base, refused: true })
  }

  test('P-48 it opens at its top: what a card says above its first question is in sight', async () => {
    const base = seed('old')
    pages.addRow(round, 'q1', { customText: 'mine' }, { base })
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    const scroll = vi.mocked(Element.prototype.scrollIntoView)
    scroll.mockClear()
    await openDialog({}, 'q2')
    await settle()
    expect(part('unused-answers')).not.toBeNull()
    expect(document.activeElement).toBe(form('q2'))
    expect(scroll).not.toHaveBeenCalled()
    // That answer is not one of the questions here.
    expect(line()).toBeNull()
  })

  // The dialog opens at its first question, which may take longer than the others. The next keys would answer that one.
  describe('P-48 the first card comes late, and the second one is there', () => {
    const SECOND = { run: SECOND_RUN }
    const retry = () =>
      within(part('round-error')!).getByRole<HTMLButtonElement>('button', { name: 'Retry' })
    /** From outside the dialog, as it does that itself when it opens. */
    const openAtTheSecond = (): void => {
      act(() => {
        ;(document.activeElement as HTMLElement).blur()
        form('q1', SECOND).focus()
      })
    }
    test.each<{ what: string; begin: () => void; stays: boolean }>([
      {
        // Not a digit, which would also move the focus on to the next question.
        what: 'a key is pressed in it',
        begin: () => {
          openAtTheSecond()
          press('a')
        },
        stays: true,
      },
      {
        what: 'the mouse is pressed in it',
        begin: () => void fireEvent.pointerDown(form('q1', SECOND)),
        stays: true,
      },
      {
        what: 'the Tab key has led there',
        begin: () => {
          act(() => dialog().getByRole('button', { name: 'Close' }).focus())
          act(() => form('q1', SECOND).focus())
        },
        stays: true,
      },
      {
        what: 'the mouse is pressed in it, and then above the cards',
        begin: () => {
          fireEvent.pointerDown(form('q1', SECOND))
          fireEvent.pointerDown(screen.getByTestId('centralized-answer-hint'))
        },
        stays: true,
      },
      // These three pass before the RFC, too.
      { what: 'the user has not done anything there yet', begin: openAtTheSecond, stays: false },
      { what: 'nothing has the focus yet', begin: () => {}, stays: false },
      {
        what: 'the mouse is pressed above the cards',
        begin: () => void fireEvent.pointerDown(screen.getByTestId('centralized-answer-hint')),
        stays: false,
      },
    ])('$what: whether the focus stays where it is: $stays', async ({ begin, stays }) => {
      pages.server.addRound(secondRound)
      const arrive = pages.hold('round')
      pages.openDialog()
      await settle()
      const [second] = pages.waiting('round').filter(({ nodeRunId }) => nodeRunId === SECOND_RUN)
      second!.answer()
      await until(() => form('q1', SECOND))
      await settle()
      begin()
      const focused = document.activeElement
      arrive()
      await until(() => form('q1'))
      await settle()
      expect(document.activeElement).toBe(stays ? focused : form('q1'))
    })

    test.each<{ what: string; begin: () => void }>([
      { what: 'nothing was done in the second', begin: () => {} },
      {
        what: 'with the keyboard, which was in the second by then',
        begin: () => {
          openAtTheSecond()
          press('a')
          act(() => retry().focus())
        },
      },
      {
        what: 'with the mouse, after a press in the second',
        begin: () => {
          fireEvent.pointerDown(form('q1', SECOND))
          fireEvent.pointerDown(retry())
        },
      },
    ])(
      'the first could not be read, and its "Retry" is used, $what: it gets the focus',
      async ({ begin }) => {
        pages.server.addRound(secondRound)
        pages.failNext('round', 503)
        pages.openDialog()
        await until(() => form('q1', SECOND))
        await until(() => retry())
        await settle()
        begin()
        fireEvent.click(retry())
        await until(() => form('q1'))
        await settle()
        expect(document.activeElement).toBe(form('q1'))
        // And it keeps it no longer than anything else does.
        act(() => form('q2').focus())
        press('a')
        await fetchListAgain()
        await settle()
        expect(document.activeElement).toBe(form('q2'))
      },
    )
  })

  test('P-48 the second card has them: said next to the submit button, with the way to the first', async () => {
    pages.server.addRound(secondRound)
    addRefused('q1', secondRound)
    addRefused('q2', secondRound)
    await openDialog()
    await until(() => form('q1', { run: SECOND_RUN }))
    await settle()
    expect(document.activeElement).toBe(form('q1'))
    expect(line()!.textContent).toContain(count(2))
    // The buttons follow it, and stay together.
    const buttons = line()!.nextElementSibling as HTMLElement
    expect(within(buttons).getAllByRole('button')).toEqual([
      dialog().getByRole('button', { name: 'Cancel' }),
      submitButton(),
    ])
    show()
    expect(document.activeElement).toBe(form('q1', { run: SECOND_RUN }))

    pages.server.submitQuestions(COLLEAGUE, SECOND_RUN, { q1: {}, q2: {} })
    await fetchListAgain()
    await until(() => expect(dialog().queryByTestId(`centralized-round-${SECOND_RUN}`)).toBeNull())
    expect(line()).toBeNull()
  })

  test('P-48 both cards have one, the upper one since just now: all are counted, the upper is the first', async () => {
    pages.server.addRound(secondRound)
    seed('old')
    addRefused('q2', secondRound)
    await openDialog()
    await until(() => form('q2', { run: SECOND_RUN }))
    await settle()
    expect(line()!.textContent).toContain(count(1))
    colleagueWrites('theirs')
    fill('q1', 'mine')
    await pass(500)
    await until(() => expect(kept()).toEqual(['mine']))
    expect(line()!.textContent).toContain(count(2))
    show()
    expect(document.activeElement).toBe(form('q1'))

    discard('mine')
    await until(() => expect(line()!.textContent).toContain(count(1)))
    show()
    expect(document.activeElement).toBe(form('q2', { run: SECOND_RUN }))
  })
})

describe('RFC-750 P-50, P-52 — the same question in two tabs', () => {
  const ONE = { tab: 0 }
  const TWO = { tab: 1 }

  /** Both tabs show the draft; returns its version. */
  async function openTwice(): Promise<number> {
    const version = seed('old')
    await openDialog()
    pages.startAnotherTab()
    pages.openDialog()
    await until(() => form('q1', TWO))
    return version
  }

  test('P-50 the later answer stays, and the one that did not get there is asked about', async () => {
    await openTwice()
    pages.hold('save')
    fill('q1', 'first', ONE)
    await pass(250)
    fill('q1', 'second', TWO)
    await pass(500)
    const [first, second] = pages.waiting('save')
    second!.answer()
    await isSaved(TWO)
    first!.answer()
    await until(() => expect(kept('q1', ONE)).toEqual(['first']))
    expect(text('q1', ONE)).toBe('second')
    await quiet()
    expect(sentTexts()).toEqual(['first', 'second'])
    expect(stored('q1')).toBe('second')
    expect(rows()).toMatchObject([{ answer: { customText: 'first' }, refused: true }])
  })

  test('P-50 what the other tab has saved is not taken for an earlier answer of this one', async () => {
    const version = await openTwice()
    fill('q1', 'first', ONE)
    await pass(500)
    await isSaved(ONE)
    fill('q1', 'second', TWO)
    await pass(500)
    await until(() => expect(kept('q1', TWO)).toEqual(['second']))
    expect(text('q1', TWO)).toBe('first')
    await quiet()
    expect(sent()).toEqual([
      ['first', version],
      ['second', version],
    ])
    expect(stored('q1')).toBe('first')
  })

  test('P-50 discarded in the other tab: this one neither shows nor sends it any more', async () => {
    seed('old')
    const page = await openDialog()
    await failToSave('q1', 'mine')
    await leave()
    expect(rowTexts()).toEqual(['mine'])
    // The other tab stores once more what the server holds, and deletes the row.
    pages.server.write(ME, RUN, 'q1', { customText: 'old' })
    pages.db.delete(pages.rowKey(round, rows()[0]!.id))
    await comeBack(page)
    expect(text('q1')).toBe('old')
    await quiet()
    expect(text('q1')).toBe('old')
    expect(kept()).toEqual([])
    expect(sentTexts()).toEqual(['mine'])
    expect(rows()).toEqual([])
  })

  test('P-52 neither answer was saved: the later one in the form, the earlier one next to it at once', async () => {
    const version = seed('old')
    const page = await openDialog()
    await failToSave('q1', 'first')
    await leave()
    const later = { base: version, editedAt: Date.now() + 1000 }
    pages.addRow(round, 'q1', { customText: 'second' }, later)
    pages.hold('save')
    await comeBack(page)
    const expectBoth = () => {
      expect(kept()).toEqual(['first'])
      expect(text('q1')).toBe('second')
      expect(notices()[0]!.textContent).toContain(
        'Q1 "Question q1": you wrote another answer in this browser earlier; it did not reach the server:',
      )
    }
    expectBoth()
    await until(() => expect(sent().slice(1)).toEqual([['second', version]]))
    underWay().refuse(503)
    await until(() => expect(draftStatus()).toBe('local-only'))
    expectBoth()
  })

  test('P-52 the same answer twice becomes one, which knows all that either of them knew', async () => {
    const older = seed('old')
    const newer = colleagueWrites('theirs')
    const mine = { customText: 'mine' }
    const earlier = pageAnswer('q1', { customText: 'tried before' })
    pages.addRow(round, 'q1', mine, { base: newer, sent: [earlier] })
    pages.addRow(round, 'q1', mine, { base: older })
    expect(rowTexts()).toEqual(['mine', 'mine'])
    pages.fail('save', 503)
    await openDialog()
    await settle()
    expect(rows()).toMatchObject([
      { answer: mine, base: newer, sent: [{ customText: 'tried before' }] },
    ])
    expect(kept()).toEqual([])
    expect(text('q1')).toBe('mine')
    expect(sent()).toEqual([['mine', newer]])
  })
})

describe('RFC-750 P-51, P-53, P-54 — the round or the account becomes known while the dialog is open', () => {
  /** The round is fetched twice, and nobody has changed anything in it. */
  async function fetchTwice(): Promise<void> {
    for (let time = 0; time < 2; time += 1) {
      await fetchRoundAgain()
      await quiet()
    }
  }

  // Passes before the RFC, too.
  test.each([503, 403])(
    'P-51 a save that failed with %i does not go out again because the round is fetched',
    async (how) => {
      seed('old')
      await openDialog()
      await failToSave('q1', 'mine', how)
      await fetchTwice()
      expect(pages.saves()).toHaveLength(1)
      expect(draftStatus()).toBe('local-only')
      expect(text('q1')).toBe('mine')
    },
  )

  test.each([503, 403])(
    'P-51 nor does an answer that was sent again after opening, and failed with %i',
    async (how) => {
      seed('old')
      const page = await openDialog()
      await failToSave('q1', 'mine')
      await leave()
      pages.fail('save', how)
      await comeBack(page)
      await until(() => expect(pages.saves()).toHaveLength(2))
      await fetchTwice()
      expect(pages.saves()).toHaveLength(2)
      expect(draftStatus()).toBe('local-only')
      expect(text('q1')).toBe('mine')
    },
  )

  // Passes before the RFC, too.
  test('P-51 what was typed just now does not go out early because the round is fetched', async () => {
    seed('old')
    await openDialog()
    fill('q1', 'mine')
    await pass(200)
    await fetchRoundAgain()
    await pass(299)
    expect(pages.saves()).toEqual([])
    await pass(1)
    expect(sentTexts()).toEqual(['mine'])
  })

  test('P-51 a newer round came during a save that fails then: asked at once, not at the next round', async () => {
    seed('old')
    await openDialog()
    pages.hold('save')
    fill('q1', 'mine')
    await pass(500)
    colleagueWrites('theirs')
    await fetchRoundAgain()
    await settle()
    const during = text('q1')
    const rounds = countOf('round')
    underWay().refuse(503)
    await until(() => expect(kept()).toEqual(['mine']))
    expect(during).toBe('mine')
    expect(text('q1')).toBe('theirs')
    expect(countOf('round')).toBe(rounds)
  })

  test('P-53 typed back to what was there: the form follows the server, which has a newer answer', async () => {
    seed('old')
    await openDialog()
    fill('q1', 'old and')
    colleagueWrites('theirs')
    await fetchRoundAgain()
    await settle()
    const during = text('q1')
    const before = rowTexts()
    fill('q1', 'old')
    await until(() => expect(text('q1')).toBe('theirs'))
    expect(during).toBe('old and')
    await quiet()
    expect(pages.saves()).toEqual([])
    expect(kept()).toEqual([])
    expect(before).toEqual(['old and'])
    expect(rows()).toEqual([])
  })

  // Passes before the RFC, too.
  test('P-54 who is signed in becomes known while I am typing: saved once, without an error', async () => {
    seed('old')
    const known = pages.hold('me')
    await openDialog()
    fill('q1', 'mine')
    await pass(200)
    known()
    await pass(300)
    await isSaved()
    await quiet()
    expect(sentTexts()).toEqual(['mine'])
    expect(stored('q1')).toBe('mine')
    expect(dialog().queryByRole('alert')).toBeNull()
  })
})
