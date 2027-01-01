// RFC-750 T — an answer typed on the clarify page that the server has not confirmed (design §8.4).
//
// Such an answer used to be lost. When the page was opened again, it showed the older draft of the server as "saved",
// and neither showed nor sent what this browser still kept. And a save that was typed on an older version silently
// replaced what a colleague had stored meanwhile. Now the answer comes back and is sent once more, on the version it
// was typed on. Where the server holds something else by then, the form shows that, the user's own stands next to the
// question, and nothing is replaced before the user has chosen.
//
// The cases carry the numbers of the design. They run against a server that checks versions and a browser that keeps
// its drafts (`helpers/clarifyPages.tsx`). They import nothing that came with the RFC, so that they can be run on the
// code before it as well: there the first assertion that fails has to be the one the design names, which is why some
// values are taken early and compared late. The cases that pass there guard what must stay as it was, and say so.
//
// The clock stands still, and only the case moves it. So the delay of a save and the five seconds of waiting pass at
// once, and "not sent yet" does not depend on how fast the machine is.
import {
  clarifyAnswerBasis,
  type ClarifyDraftSaveBody,
  type ClarifyDraftValue,
  type ClarifyRound,
} from '@agent-workflow/shared'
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
  type RoundRef,
} from './helpers/clarifyPages'

const ROUND = clarifyRound()
const RUN = ROUND.intermediaryNodeRunId
const HERE = `/clarify/${RUN}`
/** A page of the same tab that has nothing to do with the round. */
const AWAY = '/clarify'

let pages: ClarifyPages

beforeEach(() => {
  pages = startClarifyPages()
  // `setImmediate` stays real: React's `act` ends with it.
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'Date',
    ],
  })
})

afterEach(stopClarifyPages)

// ---------------------------------------------------------------------------
// The clock
// ---------------------------------------------------------------------------

/** What can happen without waiting goes one step further. */
async function step(): Promise<void> {
  await act(async () => {
    await pages.db.settled()
    // Not 0: a timer set while the clock moves is due one millisecond later.
    await vi.advanceTimersByTimeAsync(1)
  })
}

/** Everything that needs no waiting has happened. It takes a few milliseconds, far less than the delay of a save. */
async function settle(): Promise<void> {
  let before = ''
  for (let steps = 0, unchanged = 0; unchanged < 4; steps += 1) {
    if (steps === 60) throw new Error('the page does not come to rest')
    await step()
    const now = [
      pages.requests.length,
      pages.requests.filter(({ over }) => over).length,
      pages.db.finished.length,
      document.body.innerHTML,
    ].join()
    unchanged = now === before ? unchanged + 1 : 0
    before = now
  }
}

async function pass(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
  await settle()
}

/** A save waits this long after the last key. */
const DELAY = 500
/** Nothing waits longer than this for an answer. */
const LIMIT = 5000

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const scope = (page?: OpenedPage) => within(page?.container ?? document.body)

/** The round, with a draft of the colleague for the first question; returns the version of it. */
function startRound(over?: Partial<ClarifyRound>): number {
  pages.server.addRound(clarifyRound(over))
  return pages.server.seedDraft(RUN, 'q1', { customText: 'old' }, { by: COLLEAGUE })
}

/** Two rounds of the task instead, in the shards `a` and `b`, without any draft. */
function startTwoRounds(
  overOfA?: Partial<ClarifyRound>,
  overOfB?: Partial<ClarifyRound>,
): [a: ClarifyRound, b: ClarifyRound] {
  const inShard = (shard: string, over?: Partial<ClarifyRound>): ClarifyRound =>
    clarifyRound({
      id: `round-${shard}`,
      intermediaryNodeRunId: `run-${shard}`,
      askingShardKey: shard,
      ...over,
    })
  const rounds: [ClarifyRound, ClarifyRound] = [inShard('a', overOfA), inShard('b', overOfB)]
  for (const round of rounds) pages.server.addRound(round)
  return rounds
}

/** The submission under way is stored, and goes on only when another round is answered, too. */
async function storeAndWait(): Promise<void> {
  const [post] = pages.waiting('submit')
  const outcome = { kind: 'designer-waiting', pendingCrossClarifyNodeIds: ['other'] }
  const body = { ...(post!.arrive().body as object), kind: 'cross', outcome }
  post!.reply = { status: 200, body }
  post!.answer()
  await settle()
}

async function openPage(
  options?: Parameters<ClarifyPages['openDetail']>[1],
  run = RUN,
): Promise<OpenedPage> {
  const page = pages.openDetail(run, options)
  await settle()
  // The page gives the first open question the focus, one frame later.
  await pass(20)
  return page
}

/** Not awaited: the guard of the page may keep the user there. */
function start(page: OpenedPage, path: string): void {
  act(() => void page.navigate(path))
}

async function go(page: OpenedPage, path: string): Promise<void> {
  start(page, path)
  await settle()
}

const question = (id = 'q1', page?: OpenedPage): HTMLElement =>
  scope(page).getByTestId(`clarify-question-${id}`)

const field = (id = 'q1', page?: OpenedPage): HTMLTextAreaElement | null =>
  within(question(id, page)).queryByTestId<HTMLTextAreaElement>('clarify-custom-textarea')

/** The answer in the form. */
const shown = (id = 'q1', page?: OpenedPage): string => field(id, page)?.value ?? ''

/** Waits for the form and no longer; returns what it shows at that moment. */
async function firstShown(id = 'q1', page?: OpenedPage): Promise<string> {
  for (let steps = 0; steps < 60; steps += 1) {
    if (scope(page).queryByTestId(`clarify-question-${id}`) !== null) return shown(id, page)
    await step()
  }
  throw new Error('the page shows no form')
}

/** The same tab opens the round again; returns what the form shows first. */
async function comeBack(page: OpenedPage, id = 'q1'): Promise<string> {
  start(page, HERE)
  return firstShown(id, page)
}

/** One edit: this is the text of the answer now. */
function write(text: string, id = 'q1', page?: OpenedPage): void {
  if (field(id, page)?.disabled !== false) {
    fireEvent.click(within(question(id, page)).getByTestId('clarify-custom-radio'))
  }
  const input = field(id, page)!
  expect(input.disabled).toBe(false)
  fireEvent.change(input, { target: { value: text } })
}

/** What a keyboard does: a key goes to whatever has the focus, and writes only in a text field. */
async function press(...keys: string[]): Promise<void> {
  for (const key of keys) {
    const target = document.activeElement ?? document.body
    const isTaken = !fireEvent.keyDown(target, { key })
    if (isTaken || !(target instanceof HTMLTextAreaElement) || target.disabled) continue
    const value = target.value + (key === 'Enter' ? '\n' : key)
    fireEvent.change(target, { target: { value } })
  }
  await settle()
}

const click = (testid: string, page?: OpenedPage): void =>
  void fireEvent.click(scope(page).getByTestId(testid))

/** What the page says about the drafts: saving, saved, local-only, error or sealed; null while it says nothing. */
const status = (page?: OpenedPage): string | null =>
  scope(page).queryByTestId('clarify-draft-indicator')?.dataset.draftStatus ?? null

const button = (testid: string): HTMLButtonElement => screen.getByTestId(testid)
const SUBMIT_BUTTONS = ['clarify-submit-continue', 'clarify-submit-stop']
const submitIsOff = (): boolean[] => SUBMIT_BUTTONS.map((testid) => button(testid).disabled)

/** What stands around the submit buttons of an ordinary round, from the top. */
const footer = (): (string | undefined)[] =>
  [...screen.getByTestId('clarify-submit-group').parentElement!.children].map(
    (part) => (part as HTMLElement).dataset.testid,
  )

const isLoading = (): boolean => screen.queryByTestId('loading-state') !== null

const says = (text: string): void => expect(document.body.textContent).toContain(text)

/** The questions of the round as a mind map, both in one category. */
const MINDMAP: Partial<ClarifyRound> = {
  questions: ['q1', 'q2'].map((id) =>
    clarifyQuestion(id, { mindmap: { categoryPath: ['Scope'] } }),
  ),
}

/** Open a question of the mind map. */
const select = (id: string): void =>
  void fireEvent.click(document.querySelector(`[data-node-id="q:${id}"]`)!)

/** Where the opened question of the mind map is answered. */
const pane = () => within(screen.getByRole('region', { name: 'Answer and confirm' }))

// ---------------------------------------------------------------------------
// The answers next to a question
// ---------------------------------------------------------------------------

const SENTENCES = {
  differs: 'the server now holds a different answer',
  none: 'the server holds no answer now',
  earlier: 'you wrote another answer in this browser earlier',
  'read-only': 'has been submitted or closed',
}

const USE = 'Use this answer'
const DISCARD = 'Discard this answer'
const GOT_IT = 'Got it'

/** They are next to each other, and get the focus together when they take the place of the answer in the form. */
const noticesOf = (id = 'q1', page?: OpenedPage): HTMLElement | null =>
  scope(page).queryByTestId(`clarify-kept-answers-${id}`)

function noticeElements(id?: string, page?: OpenedPage): HTMLElement[] {
  const all = noticesOf(id, page)
  return all === null ? [] : within(all).getAllByTestId(/^clarify-kept-answer-/)
}

const answerIn = (notice: HTMLElement): string =>
  notice.querySelector('.clamped-text__body')?.textContent ?? ''

/** What each of them says, and the answer it shows. */
const notices = (id?: string, page?: OpenedPage): string[][] =>
  noticeElements(id, page).map((notice) => {
    const said = notice.textContent ?? ''
    const known = Object.entries(SENTENCES).find(([, sentence]) => said.includes(sentence))
    return [known?.[0] ?? said, answerIn(notice)]
  })

function choose(name: string, { answer, id }: { answer?: string; id?: string } = {}): void {
  const [notice, ...others] = noticeElements(id).filter(
    (one) => answer === undefined || answerIn(one) === answer,
  )
  if (notice === undefined || others.length > 0) throw new Error('not exactly one notice')
  fireEvent.click(within(notice).getByRole('button', { name }))
}

const focusIsOnTheNotices = (id = 'q1'): boolean =>
  document.activeElement !== null && document.activeElement === noticesOf(id)

/** The page could not find out what this browser keeps. */
const readError = (page?: OpenedPage): HTMLElement | null =>
  scope(page).queryByTestId('clarify-kept-read-error')
const readAgain = (page?: OpenedPage): void =>
  void fireEvent.click(within(readError(page)!).getByRole('button', { name: 'Retry' }))

// ---------------------------------------------------------------------------
// What goes out, and what the server and this browser hold
// ---------------------------------------------------------------------------

const asSent = ({ questionId, customText, ifUpdatedAt }: ClarifyDraftSaveBody) => [
  questionId,
  customText,
  ifUpdatedAt,
]
/** Every save: the question, the text, and the version it was typed on. */
const sent = () => pages.saves().map(asSent)
const sentSinceReload = () => pages.savesSinceReload().map(asSent)
const sentTexts = () => pages.saves().map(({ customText }) => customText)

const submittedTexts = () =>
  pages.submissions().map(({ answers }) => answers.map(({ customText }) => customText))

const countOf = (kind: string): number =>
  pages.requests.filter((request) => request.kind === kind).length

/** The save of this question that a page waits for. */
function underWay(id = 'q1'): ClarifyRequest {
  const found = pages
    .waiting('save')
    .find(({ body }) => (body as ClarifyDraftSaveBody).questionId === id)
  if (found === undefined) throw new Error(`no save of ${id} is under way`)
  return found
}

const draftOf = (id = 'q1', run = RUN) => pages.server.stored(run).drafts[id]
const stored = (id?: string, run?: string): string | undefined =>
  draftOf(id, run)?.answer.customText
const version = (id?: string, run?: string): number | undefined => draftOf(id, run)?.updatedAt
const owner = (id = 'q1'): string | undefined => pages.server.stored(RUN).attributions[id]?.userId

/** A colleague who has just looked at the question stores another answer; returns its version. */
const colleagueWrites = (customText: string, id = 'q1'): number =>
  pages.server.write(COLLEAGUE, RUN, id, { customText })

/** The colleague submits the whole round. */
function colleagueSubmits(): void {
  const answers = [
    pageAnswer('q1', { customText: 'theirs' }),
    pageAnswer('q2', { customText: 'theirs too' }),
  ]
  const { status: code } = pages.server.submit(COLLEAGUE, RUN, { answers, directive: 'continue' })
  expect(code).toBe(200)
}

/** A save of mine that was sent long ago gets to the server only now; returns the status of the reply. */
const arrivesLate = (customText: string, ifUpdatedAt: number | null): number =>
  pages.server.save(ME, RUN, {
    roundId: ROUND.id,
    questionId: 'q1',
    selectedOptionIndices: [],
    customText,
    ifUpdatedAt,
  }).status

/** The answers this browser keeps for the round. */
const kept = (round: RoundRef = ROUND): string[] =>
  pages
    .rows(round)
    .map(({ answer }) => answer.customText)
    .sort()

/** For the cases that also pass on the code before the RFC, which keeps the answers in another form. */
const browserHolds = (text: string): boolean => JSON.stringify(pages.db.entries()).includes(text)

const tellPages = (): void => act(() => pages.tellPages())
/** The live channel is there again. It may have missed something, so the page fetches the round. */
const channelOpens = (): void => act(() => pages.sockets.emitOpen())
/** The page fetches the round for some other reason. */
const fetchAgain = ({ client }: OpenedPage): void =>
  act(() => void client.invalidateQueries({ queryKey: ['clarify', 'detail', RUN] }))
/** ... and only the list of the task's questions. */
const fetchListAgain = ({ client }: OpenedPage): void =>
  act(() => void client.invalidateQueries({ queryKey: ['task-questions', ROUND.taskId] }))

// ---------------------------------------------------------------------------
// How most cases begin
// ---------------------------------------------------------------------------

/** I typed `mine` on the first version, it could not be saved, and I went to another page. */
async function leaveUnsaved(text = 'mine'): Promise<{ page: OpenedPage; v1: number }> {
  const v1 = startRound()
  const page = await openPage()
  const works = pages.fail('save', 503)
  write(text)
  await pass(DELAY)
  await go(page, AWAY)
  works()
  return { page, v1 }
}

/** The colleague was faster: my save was refused, the form shows theirs, and `mine` stands next to it. */
async function refusedAnswer(): Promise<{ page: OpenedPage; v1: number; v2: number }> {
  const v1 = startRound()
  const page = await openPage()
  const v2 = colleagueWrites('theirs')
  write('mine')
  await pass(DELAY)
  expect(notices()).toEqual([['differs', 'mine']])
  return { page, v1, v2 }
}

/** An answer another tab typed on the version that is still stored. The server has never refused it. */
async function answerOfAnotherTab(
  value: Partial<ClarifyDraftValue> = { customText: 'other tab' },
): Promise<{ page: OpenedPage; v1: number }> {
  const v1 = startRound()
  pages.addRow(ROUND, 'q1', value, { base: v1, refused: true })
  const page = await openPage()
  expect(notices()).toHaveLength(1)
  return { page, v1 }
}

// ---------------------------------------------------------------------------

describe('RFC-750 P-1 to P-7 — an answer the server did not get is there again, and sent again', () => {
  test('P-1 left before the save failed: there at once, and sent on the version it was typed on', async () => {
    const v1 = startRound()
    const page = await openPage()
    write('new')
    await settle()
    await go(page, AWAY)
    const works = pages.fail('save', 503)
    await pass(DELAY)
    expect(pages.saves()).toHaveLength(1)
    works()

    const roundArrives = pages.hold('round')
    const answer = pages.hold('save')
    expect(await comeBack(page)).toBe('new')
    await settle()
    expect(sent()).toEqual([
      ['q1', 'new', v1],
      ['q1', 'new', v1],
    ])
    expect(kept()).toEqual(['new'])
    expect(status()).toBe('saving')

    answer()
    await settle()
    expect([status(), stored(), kept()]).toEqual(['saved', 'new', []])
    roundArrives()
    await settle()
    expect([shown(), status(), pages.saves().length]).toEqual(['new', 'saved', 2])
  })

  test('P-1 left after the page had said that it is not on the server', async () => {
    const v1 = startRound()
    const works = pages.fail('save', 503)
    const page = await openPage()
    write('new')
    await pass(DELAY)
    expect(status()).toBe('local-only')
    await go(page, AWAY)
    works()

    expect(await comeBack(page)).toBe('new')
    await settle()
    expect(sent()).toEqual([
      ['q1', 'new', v1],
      ['q1', 'new', v1],
    ])
    expect([status(), stored(), kept()]).toEqual(['saved', 'new', []])
  })

  test.each(['before the save failed', 'after the page had said so'])(
    'P-2 the server has no answer to the question, only to another one; left %s',
    async (moment) => {
      startRound()
      const page = await openPage()
      const works = pages.fail('save', 503)
      write('new', 'q2')
      if (moment === 'before the save failed') await settle()
      else await pass(DELAY)
      await go(page, AWAY)
      await pass(DELAY)
      expect(pages.saves()).toHaveLength(1)
      works()

      expect(await comeBack(page, 'q2')).toBe('new')
      await settle()
      expect(sent()).toEqual([
        ['q2', 'new', null],
        ['q2', 'new', null],
      ])
      expect([status(), stored('q2'), kept()]).toEqual(['saved', 'new', []])
      expect([shown('q1'), stored('q1')]).toEqual(['old', 'old'])
    },
  )

  test('P-3 the whole page is loaded again less than 500 ms after the last key', async () => {
    const v1 = startRound()
    await openPage()
    write('new')
    await settle()
    await pages.reloadPage()
    expect(pages.saves()).toEqual([])

    pages.openDetail(RUN)
    expect(await firstShown()).toBe('new')
    await settle()
    expect(sentSinceReload()).toEqual([['q1', 'new', v1]])
    await pass(1000)
    expect([status(), stored(), kept()]).toEqual(['saved', 'new', []])
    expect(pages.saves()).toHaveLength(1)
  })

  test('P-4 of two edits, the first of which failed on its way, the second one comes back', async () => {
    const v1 = startRound()
    const page = await openPage()
    const answer = pages.hold('save')
    write('first')
    await pass(DELAY)
    write('second')
    await settle()
    underWay().refuse(503)
    await settle()
    await go(page, AWAY)

    expect(await comeBack(page)).toBe('second')
    await settle()
    expect(sent()).toEqual([
      ['q1', 'first', v1],
      ['q1', 'second', v1],
    ])
    answer()
    await settle()
    expect([status(), stored(), kept()]).toEqual(['saved', 'second', []])
  })

  test('P-5 an emptied answer comes back empty, and is sent as an empty one', async () => {
    const { page, v1 } = await leaveUnsaved('')
    expect(await comeBack(page)).toBe('')
    await settle()
    expect(sent()).toEqual([
      ['q1', '', v1],
      ['q1', '', v1],
    ])
    expect(pages.saves()[1]!.selectedOptionIndices).toEqual([])
    expect([shown(), status(), stored(), kept()]).toEqual(['', 'saved', '', []])
  })

  test('P-6 the save was turned away with 401, and the same account signs in again', async () => {
    const v1 = startRound()
    const page = await openPage()
    const works = pages.fail('save', 401)
    write('new')
    await pass(DELAY)
    await go(page, AWAY)
    works()
    act(() => pages.signIn(ME))
    await settle()

    expect(await comeBack(page)).toBe('new')
    await settle()
    expect(sent()).toEqual([
      ['q1', 'new', v1],
      ['q1', 'new', v1],
    ])
    expect([status(), stored(), kept()]).toEqual(['saved', 'new', []])
  })

  test('P-7 typed in the answer dialog, found again on this page', async () => {
    const v1 = startRound()
    const page = pages.openDialog()
    await settle()
    await pass(20)
    const works = pages.fail('save', 503)
    write('new')
    await pass(DELAY)
    const dialog = within(screen.getByTestId('centralized-answer-dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    await settle()
    expect(screen.queryByTestId('centralized-answer-dialog')).toBeNull()
    works()

    expect(await comeBack(page)).toBe('new')
    await settle()
    expect(sent()).toEqual([
      ['q1', 'new', v1],
      ['q1', 'new', v1],
    ])
    expect([status(), stored(), kept()]).toEqual(['saved', 'new', []])
  })

  test('P-7 typed in one shard, found again after a look at another one', async () => {
    const [a] = startTwoRounds()
    const v1 = pages.server.seedDraft('run-a', 'q1', { customText: 'old' }, { by: COLLEAGUE })
    pages.server.seedDraft('run-b', 'q1', { customText: 'old in b' }, { by: COLLEAGUE })
    await openPage({}, 'run-a')
    const works = pages.fail('save', 503)
    write('new')
    await pass(DELAY)
    click('clarify-shard-b')
    await settle()
    expect(shown()).toBe('old in b')
    works()

    const answer = pages.hold('save')
    click('clarify-shard-a')
    await settle()
    expect(shown()).toBe('new')
    expect(sent()).toEqual([
      ['q1', 'new', v1],
      ['q1', 'new', v1],
    ])
    answer()
    await settle()
    expect([status(), stored('q1', 'run-a'), kept(a)]).toEqual(['saved', 'new', []])
    expect(stored('q1', 'run-b')).toBe('old in b')
  })
})

describe('RFC-750 P-8 to P-11 — a colleague has stored another answer: the user chooses', () => {
  test('P-8 the tab still has the older round: mine first, then theirs with mine next to it', async () => {
    const { page, v1 } = await leaveUnsaved()
    const v2 = colleagueWrites('theirs')
    const roundArrives = pages.hold('round')
    const answer = pages.hold('save')
    const first = await comeBack(page)
    await settle()
    answer()
    await settle()

    expect(notices()).toEqual([['differs', 'mine']])
    expect([first, shown()]).toEqual(['mine', 'theirs'])
    expect(sent()).toEqual([
      ['q1', 'mine', v1],
      ['q1', 'mine', v1],
    ])
    expect(pages.rows(ROUND).map(({ refused }) => refused)).toEqual([true])

    await pass(1000)
    roundArrives()
    await settle()
    expect(pages.saves()).toHaveLength(2)
    expect([shown(), notices(), version()]).toEqual(['theirs', [['differs', 'mine']], v2])
  })

  test('P-9 the round that is loaded is newer: theirs from the first moment on, and nothing is sent', async () => {
    startRound()
    await openPage()
    write('mine')
    await settle()
    await pages.reloadPage()
    colleagueWrites('theirs')

    pages.openDetail(RUN)
    const first = await firstShown()
    expect(notices()).toEqual([['differs', 'mine']])
    expect(first).toBe('theirs')
    await pass(1000)
    expect(pages.saves()).toEqual([])
    expect([shown(), notices(), kept()]).toEqual(['theirs', [['differs', 'mine']], ['mine']])
    expect(stored()).toBe('theirs')
  })

  test('P-10 "Use this answer" is one save, on the version in the form', async () => {
    const { v2 } = await refusedAnswer()
    const answer = pages.hold('save')
    choose(USE)
    await settle()
    expect(sent().slice(1)).toEqual([['q1', 'mine', v2]])
    expect(shown()).toBe('mine')
    // Until the server has it, this browser keeps it.
    expect(pages.rows(ROUND)).toMatchObject([
      { answer: { customText: 'mine' }, base: v2, refused: false },
    ])

    answer()
    await pass(1000)
    expect([notices(), kept(), status()]).toEqual([[], [], 'saved'])
    expect([shown(), stored()]).toEqual(['mine', 'mine'])
    expect(pages.saves()).toHaveLength(2)
  })

  test.each([USE, DISCARD])(
    'P-10 "%s": the focus stays with the question, while it is carried out and afterwards',
    async (name) => {
      await refusedAnswer()
      const written = pages.db.holdNextWrite()
      const pressed = within(noticeElements()[0]!).getByRole('button', { name })
      act(() => pressed.focus())
      fireEvent.click(pressed)
      expect(focusIsOnTheNotices()).toBe(true)

      written.release()
      await pass(DELAY)
      expect(notices()).toEqual([])
      const frame = document.querySelector('[data-question-wrapper-id="q1"]')
      expect(document.activeElement).toBe(frame)
    },
  )

  test('P-11 changed once more before "Use this answer": refused, and the user is asked again', async () => {
    const { v2 } = await refusedAnswer()
    const v3 = colleagueWrites('theirs again')
    choose(USE)
    await pass(1000)
    expect(sent().slice(1)).toEqual([['q1', 'mine', v2]])
    expect([shown(), notices(), kept()]).toEqual(['theirs again', [['differs', 'mine']], ['mine']])
    expect([stored(), version()]).toEqual(['theirs again', v3])
  })
})

describe('RFC-750 P-12 — "Discard this answer" is final, also for a request that is still out', () => {
  describe('the server has refused the answer', () => {
    test.each(['with a connection', 'without one'])(
      'P-12 (1) it goes at once, %s, and its late request is refused',
      async (connection) => {
        startRound()
        const page = await openPage()
        const online = pages.hold('save')
        write('mine')
        await pass(DELAY)
        const late = underWay()
        late.lose()
        online()
        await settle()
        colleagueWrites('theirs')
        click('clarify-draft-server-retry')
        await settle()
        expect(notices()).toEqual([['differs', 'mine']])
        expect(kept()).toEqual(['mine'])
        expect(pages.saves()).toHaveLength(2)

        const connected = connection === 'without one' ? pages.fail('save', 'lost') : () => {}
        choose(DISCARD)
        await pass(1000)
        expect([notices(), kept()]).toEqual([[], []])
        expect(pages.saves()).toHaveLength(2)
        connected()

        await go(page, AWAY)
        expect(await comeBack(page)).toBe('theirs')
        await settle()
        expect(notices()).toEqual([])
        expect(late.arrive().status).toBe(409)
        expect(stored()).toBe('theirs')
      },
    )

    test('P-12 (2) discarded in the middle of an edit that is taken back afterwards', async () => {
      const { v1, v2 } = await refusedAnswer()
      write('theirs and more')
      await settle()
      choose(DISCARD)
      await settle()
      write('theirs')
      await pass(DELAY)
      expect(sent().slice(1)).toEqual([['q1', 'theirs', v2]])
      expect(arrivesLate('mine', v1)).toBe(409)
      expect([shown(), stored(), notices(), kept()]).toEqual(['theirs', 'theirs', [], []])
    })
  })

  describe('typed in another tab on the version that is still stored, and never refused', () => {
    test('P-12 (2) discarded in the middle of an edit that is taken back afterwards', async () => {
      const { v1 } = await answerOfAnotherTab()
      write('old and more')
      await settle()
      choose(DISCARD)
      await settle()
      write('old')
      await pass(DELAY)
      // The same answer once more, only for its version: the late request is typed on an older one now.
      expect(sent()).toEqual([['q1', 'old', v1]])
      expect(arrivesLate('other tab', v1)).toBe(409)
      expect([shown(), stored(), notices(), kept()]).toEqual(['old', 'old', [], []])
    })

    test('P-12 (3) the answer of the server is stored once more, and stays the one of its author', async () => {
      const { v1 } = await answerOfAnotherTab()
      expect(kept()).toEqual(['other tab'])
      choose(DISCARD)
      await pass(1000)
      expect(sent()).toEqual([['q1', 'old', v1]])
      expect([notices(), kept()]).toEqual([[], []])
      expect(owner()).toBe(COLLEAGUE)
      expect(version()).toBeGreaterThan(v1)
      expect(arrivesLate('other tab', v1)).toBe(409)
      expect([shown(), stored()]).toEqual(['old', 'old'])
    })

    test('P-12 (4) the discarded one got there first: what the form shows is stored again', async () => {
      const { v1 } = await answerOfAnotherTab()
      expect(arrivesLate('other tab', v1)).toBe(200)
      const v2 = version()
      choose(DISCARD)
      await pass(1000)
      expect(sent()).toEqual([
        ['q1', 'old', v1],
        ['q1', 'old', v2],
      ])
      expect([shown(), stored(), notices(), kept()]).toEqual(['old', 'old', [], []])
    })

    test('P-12 (5) that fails: the answer is still there, and can be discarded again', async () => {
      const { v1 } = await answerOfAnotherTab()
      const works = pages.fail('save', 503)
      choose(DISCARD)
      await pass(1000)
      expect(sent()).toEqual([['q1', 'old', v1]])
      expect([notices(), kept()]).toEqual([[['differs', 'other tab']], ['other tab']])
      says('That did not go through. Try again.')

      works()
      choose(DISCARD)
      await pass(1000)
      expect([notices(), kept(), stored()]).toEqual([[], [], 'old'])
      expect(arrivesLate('other tab', v1)).toBe(409)
    })

    test('P-12 (6) a colleague has just chosen the same: that is not undone', async () => {
      const { v1 } = await answerOfAnotherTab({ selectedOptionIndices: [0] })
      expect(notices()).toEqual([['differs', 'First']])
      const v2 = pages.server.write(COLLEAGUE, RUN, 'q1', { selectedOptionIndices: [0] })
      choose(DISCARD)
      await pass(1000)
      expect(sent()).toEqual([['q1', 'old', v1]])
      expect(draftOf()).toMatchObject({ answer: { selectedOptionIndices: [0] }, updatedAt: v2 })
      expect(owner()).toBe(COLLEAGUE)
      const first = question().querySelector<HTMLInputElement>('input[data-option-idx="0"]')
      expect(first!.checked).toBe(true)
      expect([notices(), kept()]).toEqual([[], []])
    })

    test('P-12 (7) the user goes on typing until that is stored: one save, and the form stays', async () => {
      const { v1 } = await answerOfAnotherTab()
      const online = pages.hold('save')
      const form = field()
      choose(DISCARD)
      await settle()
      write('old and more')
      await pass(DELAY)
      expect(sent()).toEqual([['q1', 'old', v1]])
      underWay().answer()
      const v2 = version()
      await settle()
      expect(sent().slice(1)).toEqual([['q1', 'old and more', v2]])
      online()
      await pass(1000)
      expect(pages.saves()).toHaveLength(2)
      expect([shown(), stored(), status()]).toEqual(['old and more', 'old and more', 'saved'])
      expect([notices(), kept()]).toEqual([[], []])
      expect(field()).toBe(form)
    })
  })

  describe('typed in another tab on a version this one does not know', () => {
    /**
     * This tab is at the first version, the colleague has stored a second one, and the other tab typed `first` on
     * that. `second` was typed here on the first version, failed, and is being sent again.
     */
    async function twoVersions() {
      const v1 = startRound()
      const page = await openPage()
      const works = pages.fail('save', 503)
      write('second')
      await pass(DELAY)
      const v2 = colleagueWrites('theirs')
      pages.addRow(ROUND, 'q1', { customText: 'first' }, { base: v2 })
      works()
      pages.hold('round')
      const answer = pages.hold('save')
      await go(page, AWAY)
      await go(page, HERE)
      expect(notices()).toEqual([['earlier', 'first']])
      expect(shown()).toBe('second')
      return { v1, v2, answer }
    }

    test('P-12 (8) my own save is refused meanwhile: the answer of the colleague stays', async () => {
      const { v1, v2, answer } = await twoVersions()
      choose(DISCARD, { answer: 'first' })
      await settle()
      underWay().answer()
      await settle()
      expect(sent().slice(1)).toEqual([
        ['q1', 'second', v1],
        ['q1', 'theirs', v2],
      ])
      answer()
      await settle()
      expect(arrivesLate('first', v2)).toBe(409)
      expect([stored(), owner()]).toEqual(['theirs', COLLEAGUE])
      expect([shown(), notices(), kept()]).toEqual(['theirs', [['differs', 'second']], ['second']])
    })

    test('P-12 (9) my own save goes on failing: the newer version comes to light all the same', async () => {
      const { v1, v2, answer } = await twoVersions()
      choose(DISCARD, { answer: 'first' })
      await settle()
      underWay().refuse(503)
      await settle()
      expect(sent().slice(2)).toEqual([['q1', 'old', v1]])
      underWay().answer()
      await settle()
      expect(sent().slice(3)).toEqual([['q1', 'theirs', v2]])
      answer()
      await settle()
      expect(arrivesLate('first', v2)).toBe(409)
      expect([stored(), owner()]).toEqual(['theirs', COLLEAGUE])
      expect([shown(), notices(), kept()]).toEqual(['second', [], ['second']])
    })
  })
})

describe('RFC-750 P-13, P-14 — another answer takes the place of the one in the form', () => {
  test('P-13 a notice nobody answers stays, and its answer is not sent again', async () => {
    const { page, v1, v2 } = await refusedAnswer()
    write('theirs, with a word of mine')
    await pass(DELAY)
    await go(page, AWAY)
    expect(await comeBack(page)).toBe('theirs, with a word of mine')
    await pass(1000)
    expect(notices()).toEqual([['differs', 'mine']])
    expect(sent()).toEqual([
      ['q1', 'mine', v1],
      ['q1', 'theirs, with a word of mine', v2],
    ])
    expect([stored(), kept()]).toEqual(['theirs, with a word of mine', ['mine']])
  })

  // With every pause the notice used to say again that the form shows the answer of the server. That sentence takes a
  // line more, and moved the form.
  test('P-13 what is typed next to a notice is my own, also once it is saved', async () => {
    await refusedAnswer()
    for (const text of ['on top', 'on top of theirs']) {
      write(text)
      expect(notices()).toEqual([['earlier', 'mine']])
      await pass(DELAY)
      expect([stored(), status(), notices()]).toEqual([text, 'saved', [['earlier', 'mine']]])
    }

    colleagueWrites('theirs again')
    tellPages()
    await settle()
    expect([shown(), notices()]).toEqual(['theirs again', [['differs', 'mine']]])

    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'on top of theirs' } })
    channelOpens()
    await settle()
    expect([shown(), notices()]).toEqual(['on top of theirs', [['read-only', 'mine']]])
  })

  test('P-13 the notice goes once the server holds the same answer', async () => {
    await refusedAnswer()
    expect(kept()).toEqual(['mine'])
    colleagueWrites('mine')
    tellPages()
    await settle()
    expect([shown(), notices(), kept()]).toEqual(['mine', [], []])
    expect(pages.saves()).toHaveLength(1)
  })

  test('P-14 typed on top of the answer that is being sent again, which is refused then', async () => {
    const { page } = await leaveUnsaved()
    const v2 = colleagueWrites('theirs')
    pages.hold('round')
    const answer = pages.hold('save')
    await go(page, HERE)
    await pass(20)
    expect(pages.waiting('save')).toHaveLength(1)
    act(() => field()!.focus())
    await press('!')
    expect(shown()).toBe('mine!')

    answer()
    await settle()
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine!']]])
    expect(focusIsOnTheNotices()).toBe(true)
    await press('a', '1', 'Enter')
    await pass(1000)
    expect(pages.saves()).toHaveLength(2)
    expect([shown(), stored(), version()]).toEqual(['theirs', 'theirs', v2])
  })

  test('P-14 the same in a mind map: Enter neither confirms their answer nor goes to the next question', async () => {
    startRound(MINDMAP)
    const page = await openPage()
    const works = pages.fail('save', 503)
    select('q1')
    write('mine')
    await pass(DELAY)
    await go(page, AWAY)
    works()
    const v2 = colleagueWrites('theirs')
    pages.hold('round')
    const answer = pages.hold('save')
    await go(page, HERE)
    select('q1')
    await settle()
    expect(pages.waiting('save')).toHaveLength(1)
    act(() => field()!.focus())
    await press('!')
    expect(shown()).toBe('mine!')

    answer()
    await settle()
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine!']]])
    expect(focusIsOnTheNotices()).toBe(true)
    await press('a', '1', 'Enter')
    await pass(1000)
    expect(pane().getByRole('heading', { name: 'Question q1' })).toBeTruthy()
    expect(pages.saves()).toHaveLength(2)
    expect([shown(), stored(), version()]).toEqual(['theirs', 'theirs', v2])
    expect(draftOf()!.answer.confirmedBasis).toBeUndefined()
  })

  test('P-14 in a mind map, with the focus on a button below the question: the notice gets it as well', async () => {
    startRound(MINDMAP)
    await openPage()
    select('q1')
    await settle()
    const answer = pages.hold('save')
    fireEvent.change(pane().getByTestId('clarify-custom-textarea'), { target: { value: 'mine' } })
    await pass(DELAY)
    colleagueWrites('theirs')
    const below = document.querySelector<HTMLButtonElement>('.mindmap-question__actions button')!
    act(() => below.focus())
    expect(document.activeElement).toBe(below)

    answer()
    await settle()
    expect(notices()).toEqual([['differs', 'mine']])
    expect(focusIsOnTheNotices()).toBe(true)
  })

  test('P-14 not saved, and a round with the answer of a colleague is fetched', async () => {
    startRound()
    await openPage()
    act(() => field()!.focus())
    pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    const v2 = colleagueWrites('theirs')
    channelOpens()
    await settle()
    expect(notices()).toEqual([['differs', 'mine']])
    expect(shown()).toBe('theirs')
    expect(focusIsOnTheNotices()).toBe(true)
    await press('a', '1', 'Enter')
    await pass(1000)
    expect(pages.saves()).toHaveLength(1)
    expect([shown(), stored(), version()]).toEqual(['theirs', 'theirs', v2])
  })
})

describe('RFC-750 P-15 to P-19 — a colleague works on the same question', () => {
  test('P-15 "Retry" does not write over what a colleague has stored meanwhile', async () => {
    const v1 = startRound()
    await openPage()
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    colleagueWrites('theirs')
    click('clarify-draft-server-retry')
    await settle()
    expect(stored()).toBe('theirs')
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
    await pass(1000)
    expect(sent()).toEqual([
      ['q1', 'mine', v1],
      ['q1', 'mine', v1],
    ])
  })

  // Passes before the RFC, too.
  test('P-15 "Retry" writes where nobody has changed the answer', async () => {
    startRound()
    await openPage()
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    click('clarify-draft-server-retry')
    await settle()
    expect([stored(), shown(), status()]).toEqual(['mine', 'mine', 'saved'])
    expect(pages.saves()).toHaveLength(2)
    expect(notices()).toEqual([])
  })

  test('P-16 both type at once, and theirs is stored first: it stays, and mine waits for a choice', async () => {
    const v1 = startRound()
    await openPage()
    act(() => field()!.focus())
    write('mine')
    await settle()
    const v2 = colleagueWrites('theirs')
    await pass(DELAY)
    expect(stored()).toBe('theirs')
    expect(sent()).toEqual([['q1', 'mine', v1]])
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
    expect(focusIsOnTheNotices()).toBe(true)
    await press('a', '1', 'Enter')
    await pass(1000)
    expect(pages.saves()).toHaveLength(1)
    expect([shown(), stored()]).toEqual(['theirs', 'theirs'])

    choose(USE)
    await settle()
    expect(sent().slice(1)).toEqual([['q1', 'mine', v2]])
    expect([shown(), stored(), notices()]).toEqual(['mine', 'mine', []])
  })

  // Passes before the RFC, too: nobody is asked where nothing was replaced.
  test('P-16 one after the other: theirs came into my form first, and I go on from there', async () => {
    startRound()
    await openPage()
    colleagueWrites('theirs')
    tellPages()
    await settle()
    expect(shown()).toBe('theirs')
    write('theirs and mine')
    await pass(1000)
    expect([shown(), stored(), status()]).toEqual(['theirs and mine', 'theirs and mine', 'saved'])
    expect(pages.saves()).toHaveLength(1)
    expect(notices()).toEqual([])
  })

  test('P-18 theirs arrives while I am typing: the form stays until my save is refused', async () => {
    const v1 = startRound()
    await openPage()
    write('mine')
    await settle()
    colleagueWrites('theirs')
    tellPages()
    await settle()
    expect(countOf('round')).toBe(2)
    expect([shown(), notices(), pages.saves()]).toEqual(['mine', [], []])

    await pass(DELAY)
    expect(stored()).toBe('theirs')
    expect(sent()).toEqual([['q1', 'mine', v1]])
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
  })

  test('P-18 the round is submitted while I am typing: read-only at once', async () => {
    startRound()
    await openPage()
    write('mine')
    await settle()
    colleagueSubmits()
    tellPages()
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    expect([shown(), field()!.disabled]).toEqual(['theirs', true])
    await pass(1000)
    expect(pages.saves()).toEqual([])
    expect(kept()).toEqual(['mine'])
  })

  test('P-19 refused after I had left: not sent again, and asked about when I return', async () => {
    startRound()
    const page = await openPage()
    const answer = pages.hold('save')
    write('mine')
    await pass(DELAY)
    await go(page, AWAY)
    colleagueWrites('theirs')
    answer()
    await pass(1000)

    pages.hold('round')
    const first = await comeBack(page)
    const atOnce = notices()
    await pass(1000)
    expect(atOnce).toEqual([['differs', 'mine']])
    expect(first).toBe('theirs')
    expect([shown(), notices(), stored()]).toEqual(['theirs', [['differs', 'mine']], 'theirs'])
    expect(pages.saves()).toHaveLength(1)
  })

  test('P-19 the browser could not note the refusal: sent once more, refused, and asked about', async () => {
    const v1 = startRound()
    const before = pages.server.shown(RUN)
    const page = await openPage()
    const answer = pages.hold('save')
    write('mine')
    await pass(DELAY)
    await go(page, AWAY)
    colleagueWrites('theirs')
    const writable = pages.db.failWrites()
    answer()
    await settle()
    writable()
    const refused = () => pages.rows(ROUND).map((row) => row.refused)
    const noted = refused()
    await pages.reloadPage()

    pages.hold('round')
    await openPage({ cached: before })
    expect(notices()).toEqual([['differs', 'mine']])
    expect(shown()).toBe('theirs')
    expect([noted, refused()]).toEqual([[false], [true]])
    await pass(1000)
    expect(sentSinceReload()).toEqual([['q1', 'mine', v1]])
    expect(stored()).toBe('theirs')
  })
})

describe('RFC-750 P-20 to P-26 — replies that come late, or never', () => {
  test('P-20 my first answer had arrived without a reply: the second one takes its place unasked', async () => {
    const v1 = startRound()
    const before = pages.server.shown(RUN)
    await openPage()
    const online = pages.hold('save')
    write('first')
    await pass(DELAY)
    const first = underWay()
    first.arrive()
    const v2 = version()
    first.lose()
    await settle()
    write('second')
    await settle()
    online()
    await pages.reloadPage()

    const roundArrives = pages.hold('round')
    await openPage({ cached: before })
    roundArrives()
    await settle()
    expect(shown()).toBe('second')
    expect(notices()).toEqual([])
    expect(sentSinceReload()).toEqual([
      ['q1', 'second', v1],
      ['q1', 'second', v2],
    ])
    expect([stored(), status(), kept()]).toEqual(['second', 'saved', []])
  })

  test('P-21 the only save had arrived without a reply: it counts as saved, and nothing is asked', async () => {
    startRound()
    const page = await openPage()
    const online = pages.hold('save')
    write('mine')
    await pass(DELAY)
    const only = underWay()
    only.arrive()
    only.lose()
    online()
    await settle()
    await go(page, AWAY)
    expect(kept()).toEqual(['mine'])

    await comeBack(page)
    await settle()
    expect([shown(), notices(), status()]).toEqual(['mine', [], 'saved'])
    expect([stored(), kept()]).toEqual(['mine', []])
  })

  test('P-21 another answer of mine may still be out: the same one is stored once more', async () => {
    startRound()
    await openPage()
    const online = pages.hold('save')
    write('first')
    await pass(DELAY)
    underWay().lose()
    await settle()
    write('second')
    await pass(DELAY)
    const second = underWay()
    second.arrive()
    const v2 = version()!
    second.lose()
    online()
    await settle()
    await pages.reloadPage()
    expect(kept()).toEqual(['second'])

    await openPage()
    expect([shown(), notices(), status()]).toEqual(['second', [], 'saved'])
    // Only for its version: `first` was typed on an older one, and can no longer get in.
    expect(sentSinceReload()).toEqual([['q1', 'second', v2]])
    expect(version()).toBeGreaterThan(v2)
    expect([stored(), kept()]).toEqual(['second', []])
  })

  // Passes before the RFC, too.
  test('P-22 typed back while the first edit is being saved: that goes out after it, and stays', async () => {
    startRound()
    const page = await openPage()
    const answer = pages.hold('save')
    write('first')
    await pass(DELAY)
    write('old')
    await settle()
    await go(page, AWAY)
    expect(await comeBack(page)).toBe('old')
    await settle()
    expect(sentTexts()).toEqual(['first'])

    answer()
    await settle()
    await pass(DELAY)
    expect(sentTexts()).toEqual(['first', 'old'])
    expect([shown(), stored()]).toEqual(['old', 'old'])
  })

  test('P-22 the page is loaded again before that: the first edit arrives last, and is refused', async () => {
    const v1 = startRound()
    await openPage()
    const online = pages.hold('save')
    write('first')
    await pass(DELAY)
    const late = underWay()
    write('old')
    await settle()
    await pages.reloadPage()
    expect(sentTexts()).toEqual(['first'])
    const keptBefore = kept()
    late.lose()
    online()

    await openPage()
    await pass(1000)
    const { status: code } = late.arrive()
    expect(stored()).toBe('old')
    expect(code).toBe(409)
    expect(keptBefore).toEqual(['old'])
    expect(sentSinceReload()).toEqual([['q1', 'old', v1]])
    expect([shown(), notices(), kept()]).toEqual(['old', [], []])
  })

  test('P-23 right after a save: the new answer, also when an older round arrives later', async () => {
    startRound()
    const before = pages.server.shown(RUN)
    const page = await openPage()
    write('new')
    await pass(DELAY)
    expect(stored()).toBe('new')
    await go(page, AWAY)

    pages.hold('round')
    expect(await comeBack(page)).toBe('new')
    await settle()
    const [late] = pages.waiting('round')
    late!.reply = { status: 200, body: before }
    late!.answer()
    await pass(1000)
    expect([shown(), notices(), status()]).toEqual(['new', [], 'saved'])
    expect(pages.saves()).toHaveLength(1)
  })

  // Passes before the RFC, too: what was confirmed here is not always the last word.
  test('P-24 a colleague changed the answer after my save, and the tab has the new round: theirs', async () => {
    startRound()
    const page = await openPage()
    write('mine')
    await pass(DELAY)
    colleagueWrites('theirs')
    tellPages()
    await settle()
    await go(page, AWAY)

    const roundArrives = pages.hold('round')
    expect(await comeBack(page)).toBe('theirs')
    await settle()
    expect([shown(), notices()]).toEqual(['theirs', []])
    roundArrives()
    await settle()
    expect([shown(), notices(), stored()]).toEqual(['theirs', [], 'theirs'])
    expect(pages.saves()).toHaveLength(1)
  })

  test('P-25 a save from before is still under way: the next one of the question waits for it', async () => {
    startRound()
    const page = await openPage()
    const answer = pages.hold('save')
    write('first')
    await pass(DELAY)
    await go(page, AWAY)
    await comeBack(page)
    await settle()
    write('second')
    await pass(1000)
    expect(sentTexts()).toEqual(['first'])

    underWay().answer()
    await settle()
    expect(sentTexts()).toEqual(['first', 'second'])
    answer()
    await settle()
    expect([shown(), stored(), status()]).toEqual(['second', 'second', 'saved'])
    expect([notices(), kept()]).toEqual([[], []])
  })

  // Passes before the RFC, too.
  test('P-25 opened and left again before a form is there: the save goes out all the same', async () => {
    startRound()
    const page = await openPage()
    const answer = pages.hold('save')
    write('first')
    await pass(DELAY)
    write('second')
    await settle()
    await go(page, AWAY)
    const read = pages.db.holdNextRead()
    await go(page, HERE)
    await go(page, AWAY)
    answer()
    await settle()
    await pass(DELAY)
    expect([sentTexts(), stored()]).toEqual([['first', 'second'], 'second'])
    read.release()
    await settle()
  })

  test.each([
    { how: 503, canBeRetried: true },
    { how: 403, canBeRetried: false },
    { how: 404, canBeRetried: false },
  ])(
    'P-26 the second try fails with $how as well: not synced, and there again each time',
    async ({ how, canBeRetried }) => {
      startRound()
      const page = await openPage()
      pages.fail('save', how)
      write('mine')
      await pass(DELAY)
      for (const tries of [2, 3]) {
        await go(page, AWAY)
        await comeBack(page)
        await settle()
        expect(pages.saves()).toHaveLength(tries)
        expect([shown(), status(), kept()]).toEqual(['mine', 'local-only', ['mine']])
        const retry = screen.queryByTestId('clarify-draft-server-retry')
        expect(retry !== null).toBe(canBeRetried)
      }
    },
  )
})

describe('RFC-750 P-27 to P-29 — the question has been submitted, or its round closed', () => {
  test('P-27 the round takes no answers any more: it is fetched again, and mine is read-only', async () => {
    const { page } = await leaveUnsaved()
    colleagueSubmits()
    const roundArrives = pages.hold('round')
    await comeBack(page)
    await settle()
    const rounds = countOf('round')
    roundArrives()
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    expect([shown(), field()!.disabled, kept()]).toEqual(['theirs', true, ['mine']])
    expect(pages.saves()).toHaveLength(2)
    // The first visit, the return, and once more after the refusal: the one before it may be older than that.
    expect(rounds).toBe(3)
  })

  test('P-27 the round cannot be fetched: not synced, and "Retry" asks for the round first', async () => {
    const { page } = await leaveUnsaved()
    colleagueSubmits()
    const works = pages.fail('round', 503)
    await comeBack(page)
    await settle()
    expect([status(), notices(), kept()]).toEqual(['local-only', [], ['mine']])

    works()
    click('clarify-draft-server-retry')
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    expect(shown()).toBe('theirs')
    expect(pages.saves()).toHaveLength(2)
  })

  test('P-27 the round turns out to be open: "Retry" sends the answer', async () => {
    const { page, v1 } = await leaveUnsaved()
    pages.failNext('save', { status: 409, code: 'clarify-round-not-awaiting' })
    await comeBack(page)
    await settle()
    expect(pages.saves()).toHaveLength(2)
    expect([status(), notices(), kept()]).toEqual(['local-only', [], ['mine']])

    click('clarify-draft-server-retry')
    await settle()
    expect(sent().slice(2)).toEqual([['q1', 'mine', v1]])
    expect([stored(), status(), kept()]).toEqual(['mine', 'saved', []])
  })

  const ENDS = [
    {
      end: 'the question is submitted',
      shows: 'theirs',
      close: () => pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } }),
    },
    { end: 'the whole round is submitted', shows: 'theirs', close: colleagueSubmits },
    { end: 'the round is canceled', shows: 'old', close: () => pages.server.cancel(RUN) },
  ]

  test.each(ENDS)('P-28 $end: mine stands next to it until "Got it"', async ({ shows, close }) => {
    const v1 = startRound()
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v1 })
    close()
    const page = await openPage()
    expect(notices()).toEqual([['read-only', 'mine']])
    expect(shown()).toBe(shows)

    await go(page, AWAY)
    await comeBack(page)
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    choose(GOT_IT)
    await settle()
    expect([notices(), kept()]).toEqual([[], []])

    await go(page, AWAY)
    await comeBack(page)
    await pass(1000)
    expect([shown(), notices(), pages.saves()]).toEqual([shows, [], []])
  })

  // While the RFC was being written, "back" to such a round lost the place one was reading at: the router scrolls
  // there with the first commit of the page, and by then there was nothing but the loading state. Before the RFC that
  // was so for a canceled round only, so two of these pass there: they guard what must stay.
  describe('P-28 the round is over, and this browser has not been read yet', () => {
    test.each(ENDS.slice(1))(
      'P-28 $end: its answers are there at once, mine once the browser is read, and no form is built anew',
      async ({ shows, close }) => {
        const v1 = startRound()
        pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v1 })
        close()
        const read = pages.db.holdNextRead()
        await openPage()
        expect(isLoading()).toBe(false)
        const form = question()
        expect([shown(), field()!.disabled, notices()]).toEqual([shows, true, []])
        expect([status(), submitIsOff()]).toEqual(['sealed', [true, true]])

        read.release()
        await settle()
        expect(notices()).toEqual([['read-only', 'mine']])
        expect(shown()).toBe(shows)
        expect(question()).toBe(form)
      },
    )

    // Passes before the RFC, too.
    test('P-28 a mind map: the question and the way to the review are open at once', async () => {
      startRound(MINDMAP)
      colleagueSubmits()
      pages.db.holdNextRead()
      await openPage()
      select('q1')
      expect([isLoading(), shown()]).toEqual([false, 'theirs'])
      expect(button('mindmap-review-open').disabled).toBe(false)
    })

    // Passes before the RFC, too.
    test('P-28 a mind map: its answers count from the first moment on', async () => {
      startRound(MINDMAP)
      colleagueSubmits()
      const read = pages.db.holdNextRead()
      await openPage()
      const progress = (): string =>
        document.querySelector('.mindmap-workspace__progress')!.textContent!
      const atOnce = progress()
      read.release()
      await settle()
      expect(progress()).toContain('2')
      expect(atOnce).toBe(progress())
    })

    // Passes before the RFC, too.
    test('P-28 back in the same tab: the forms are there with the first commit', async () => {
      startRound()
      colleagueSubmits()
      const page = await openPage()
      await go(page, AWAY)
      const changed: Node[] = []
      const observer = new MutationObserver((records) => {
        for (const { addedNodes, removedNodes } of records)
          changed.push(...addedNodes, ...removedNodes)
      })
      observer.observe(page.container, { childList: true, subtree: true })
      await go(page, HERE)
      observer.disconnect()
      const has = (testid: string): boolean =>
        changed.some(
          (node) =>
            node instanceof Element &&
            (node.matches(`[data-testid="${testid}"]`) ||
              node.querySelector(`[data-testid="${testid}"]`) !== null),
        )
      expect([has('clarify-question-q1'), has('loading-state')]).toEqual([true, false])
    })

    test('P-28 a repair opens the round again before that: the forms wait like those of an open round', async () => {
      startRound()
      colleagueSubmits()
      const read = pages.db.holdNextRead()
      await openPage()
      expect(shown()).toBe('theirs')

      pages.server.reopen(RUN)
      channelOpens()
      await settle()
      expect([isLoading(), status(), submitIsOff()]).toEqual([true, null, [true, true]])
      read.release()
      await settle()
      expect([isLoading(), shown()]).toEqual([false, ''])
    })
  })

  test.each(
    ENDS.flatMap((end) => [
      { ...end, mine: 'the same', customText: end.shows },
      { ...end, mine: 'empty', customText: '' },
    ]),
  )(
    'P-28 $end, and mine was $mine: nothing is said, and it is not kept any longer',
    async ({ close, customText }) => {
      const v1 = startRound()
      pages.addRow(ROUND, 'q1', { customText }, { base: v1 })
      close()
      expect(kept()).toEqual([customText])
      await openPage()
      expect([notices(), kept()]).toEqual([[], []])
      expect(pages.saves()).toEqual([])
    },
  )

  test('P-28 a repair opens the round again: now there is a choice, though the form stays locked', async () => {
    const v1 = startRound()
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v1 })
    colleagueSubmits()
    await openPage()
    expect(notices()).toEqual([['read-only', 'mine']])

    pages.server.reopen(RUN)
    channelOpens()
    await settle()
    expect(notices()).toEqual([['none', 'mine']])
    const buttons = within(noticeElements()[0]!).getAllByRole('button')
    expect(buttons.map(({ textContent }) => textContent)).toEqual([USE, DISCARD])
    // The question list of a task that still waits goes on calling the question submitted.
    expect(screen.queryByTestId('clarify-locked-note-q1')).not.toBeNull()
    expect([shown(), field()!.disabled]).toEqual(['', true])
    await pass(1000)
    expect(pages.saves()).toEqual([])
  })

  // Found by the second reading. "Got it" deletes my answer, the other one stores it for everybody.
  test('P-28 a repair opens the round again while the focus is on "Got it": that does not become "Use this answer"', async () => {
    startRound()
    const page = await openPage()
    pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    colleagueSubmits()
    fetchAgain(page)
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    act(() => within(noticesOf()!).getByRole('button', { name: GOT_IT }).focus())
    pages.server.reopen(RUN)
    fetchAgain(page)
    await settle()
    expect(focusIsOnTheNotices()).toBe(true)
    fireEvent.click(document.activeElement!)
    await pass(1000)
    expect([notices(), pages.saves().length]).toEqual([[['none', 'mine']], 1])
  })

  // Found by the second reading, too: what the closed form had shown counted as typed, so theirs was said to be mine.
  test('P-28 canceled and opened again: the draft in the form is that of the server', async () => {
    const v1 = startRound()
    for (const customText of ['first', 'second']) {
      pages.addRow(ROUND, 'q1', { customText }, { base: v1 })
    }
    pages.fail('save', 503)
    const page = await openPage()
    expect([shown(), notices()]).toEqual(['second', [['earlier', 'first']]])
    pages.server.cancel(RUN)
    fetchAgain(page)
    await settle()
    const both = (kind: string) => ['first', 'second'].map((text) => [kind, text])
    expect([shown(), notices()]).toEqual(['old', both('read-only')])

    pages.server.reopen(RUN)
    fetchAgain(page)
    await settle()
    expect([shown(), notices()]).toEqual(['old', both('differs')])
  })

  test('P-29 the round is submitted while an answer of mine is not saved: said at once', async () => {
    startRound()
    await openPage()
    pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    colleagueSubmits()
    tellPages()
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    expect([shown(), status(), kept()]).toEqual(['theirs', 'sealed', ['mine']])
    expect(pages.saves()).toHaveLength(1)
  })

  test("P-29 submitted in the answer dialog, which only the status of the round's run tells: said at once", async () => {
    startRound()
    await openPage()
    pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    colleagueSubmits()
    const frame = { id: 1, type: 'node.status', nodeRunId: RUN, nodeId: 'clarify', status: 'done' }
    for (const socket of pages.sockets.instances) socket.emitMessage(frame)
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    expect([shown(), status(), kept()]).toEqual(['theirs', 'sealed', ['mine']])
  })

  test('P-29 the same while my save is under way: the form shows at once what was submitted', async () => {
    startRound()
    await openPage()
    const answer = pages.hold('save')
    write('mine')
    await pass(DELAY)
    colleagueSubmits()
    tellPages()
    await settle()
    expect([shown(), status(), field()!.disabled]).toEqual(['theirs', 'sealed', true])

    answer()
    await settle()
    expect([shown(), notices(), kept()]).toEqual(['theirs', [['read-only', 'mine']], ['mine']])
  })

  // Found by the second reading: the locked form went on showing mine, as if that had been submitted.
  test('P-29 one question is submitted while my save is under way: its form shows at once what was submitted', async () => {
    startRound()
    const page = await openPage()
    const answer = pages.hold('save')
    write('mine')
    await pass(DELAY)
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    fetchAgain(page)
    await settle()
    expect([shown(), field()!.disabled, submitIsOff()]).toEqual(['theirs', true, [false, false]])

    answer()
    await settle()
    expect([shown(), notices(), kept()]).toEqual(['theirs', [['read-only', 'mine']], ['mine']])
  })

  test('P-29 a save is told that the question is submitted, before the list says so: marked, and left out', async () => {
    startRound()
    await openPage()
    pages.listQuestion(RUN, 'q1', { sealed: false, phase: 'pending' })
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    write('mine')
    await pass(DELAY)
    expect([shown(), notices()]).toEqual(['theirs', [['read-only', 'mine']]])
    expect(screen.queryByTestId('clarify-locked-note-q1')).not.toBeNull()

    write('the other', 'q2')
    click('clarify-submit-continue')
    await settle()
    expect(submittedTexts()).toEqual([['the other']])
  })
})

describe('RFC-750 P-31, P-32 — "Discard changes" when the page is left', () => {
  /** The page asks only when this browser could not write what was typed last. */
  async function discardAndLeave(page: OpenedPage): Promise<void> {
    await go(page, AWAY)
    fireEvent.click(screen.getByTestId('unsaved-discard'))
    await settle()
    expect(page.path()).toBe(AWAY)
  }

  test('P-31 only what this browser had not written is gone', async () => {
    startRound()
    pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
    const page = await openPage()
    pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    const writable = pages.db.failWrites()
    write('mine too', 'q2')
    await settle()
    await discardAndLeave(page)
    writable()

    expect(await comeBack(page)).toBe('mine')
    await settle()
    expect([shown('q1'), shown('q2'), kept()]).toEqual(['mine', 'old too', ['mine']])
  })

  test('P-31 the second edit of a question was not written: the first one is back', async () => {
    startRound()
    const page = await openPage()
    pages.fail('save', 503)
    write('first')
    await pass(DELAY)
    const writable = pages.db.failWrites()
    write('second')
    await settle()
    await discardAndLeave(page)
    writable()

    expect(await comeBack(page)).toBe('first')
    await settle()
    expect([shown(), kept()]).toEqual(['first', ['first']])
  })

  // Passes before the RFC, too.
  test('P-31 "Save locally and leave", and this browser still cannot write: the page stays', async () => {
    startRound()
    const page = await openPage()
    pages.fail('save', 503)
    pages.db.failWrites()
    write('mine')
    await settle()
    await go(page, AWAY)
    click('unsaved-save-and-proceed')
    await settle()
    expect(page.path()).toBe(HERE)
    expect(screen.queryByTestId('unsaved-guard-dialog')).not.toBeNull()
    expect(shown()).toBe('mine')
  })

  test.each(['comes later', 'never comes'])(
    'P-32 its save had reached the server, and the reply %s: the answer from before is back',
    async (reply) => {
      startRound()
      const page = await openPage()
      const writable = pages.db.failWrites()
      const online = pages.hold('save')
      write('mine')
      await pass(DELAY)
      const request = underWay()
      request.arrive()
      await discardAndLeave(page)
      writable()
      if (reply === 'never comes') request.lose()
      else request.answer()
      online()
      await pass(1000)

      await comeBack(page)
      await settle()
      expect(shown()).toBe('old')
      expect([notices(), stored(), kept()]).toEqual([[], 'old', []])
    },
  )
})

describe('RFC-750 P-33 to P-40 — submitting', () => {
  test('P-34 while the page submits, the notices wait as well', async () => {
    await refusedAnswer()
    const buttons = () =>
      within(noticesOf()!)
        .getAllByRole<HTMLButtonElement>('button')
        .map(({ disabled }) => disabled)
    pages.hold('submit')
    click('clarify-submit-continue')
    await settle()
    expect(buttons()).toEqual([true, true])
    pages.waiting('submit')[0]!.refuse(503)
    await settle()
    expect(buttons()).toEqual([false, false])
  })

  const submit = async (): Promise<void> => {
    click('clarify-submit-continue')
    await settle()
  }
  const isSubmitted = (page: OpenedPage): boolean => page.path() === '/tasks/task-1'

  const stoppedAt = (number: number): string =>
    `Q${number} "Question q${number}" now has a different answer on the server; this round was not submitted.`

  /** The save of `mine` failed, and the server can be reached again. */
  async function failedSave(): Promise<{ page: OpenedPage; v1: number }> {
    const v1 = startRound()
    const page = await openPage()
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    return { page, v1 }
  }

  test('P-33 what could not be saved before is saved first', async () => {
    const { page, v1 } = await failedSave()
    const answer = pages.hold('save')
    await submit()
    expect(pages.submissions()).toEqual([])
    expect(sent().slice(1)).toEqual([['q1', 'mine', v1]])

    answer()
    await settle()
    expect(submittedTexts()).toEqual([['mine', '']])
    expect(isSubmitted(page)).toBe(true)
    expect(pages.saves()).toHaveLength(2)
  })

  test('P-34 that save is refused: nothing is submitted, and the page names the question', async () => {
    const { page } = await failedSave()
    colleagueWrites('theirs')
    await submit()
    expect(pages.submissions()).toEqual([])
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
    says(stoppedAt(1))
    says("The form shows the server's answer and yours is next to the question.")

    await submit()
    expect(submittedTexts()).toEqual([['theirs', '']])
    expect(isSubmitted(page)).toBe(true)
  })

  test('P-34 the reason stands above the buttons, as that of a submission that failed', async () => {
    await failedSave()
    colleagueWrites('theirs')
    await submit()
    const reason = 'clarify-submit-error-footer'
    expect([footer()[0], footer().at(-1)]).toEqual([reason, 'clarify-submit-group'])
    expect(screen.getByTestId(reason).textContent).toContain(stoppedAt(1))

    pages.failNext('submit', 503)
    await submit()
    expect(pages.submissions()).toHaveLength(1)
    expect([footer()[0], footer().at(-1)]).toEqual([reason, 'clarify-submit-group'])
    expect(screen.getByTestId(reason).textContent).not.toContain(stoppedAt(1))
  })

  // The notice of the last question pushes the reason and the buttons out of sight, and what one sees then does not
  // say that nothing was submitted.
  test.each([
    {
      focus: 'was on the button',
      place: () => button('clarify-submit-continue').focus(),
      moves: true,
    },
    { focus: 'was lost', place: () => (document.activeElement as HTMLElement).blur(), moves: true },
    { focus: 'is in a question', place: () => question('q2').focus(), moves: false },
  ])('P-34 the focus $focus: the reason comes into sight', async ({ place, moves }) => {
    await failedSave()
    colleagueWrites('theirs')
    act(place)
    await submit()
    says(stoppedAt(1))
    const buttons = screen.getByTestId('clarify-submit-group')
    const { contexts } = vi.mocked(Element.prototype.scrollIntoView).mock
    expect(document.activeElement === buttons).toBe(moves)
    expect(contexts.includes(buttons)).toBe(moves)
  })

  test.each(['lost', 503] as const)(
    'P-34 the submission itself fails (%s): the reason comes into sight as well',
    async (how) => {
      startRound()
      await openPage()
      act(() => button('clarify-submit-continue').focus())
      pages.failNext('submit', how)
      await submit()
      expect(footer()[0]).toBe('clarify-submit-error-footer')
      const buttons = screen.getByTestId('clarify-submit-group')
      const { contexts } = vi.mocked(Element.prototype.scrollIntoView).mock
      expect([document.activeElement === buttons, contexts.at(-1)]).toEqual([true, buttons])
    },
  )

  test.each([USE, DISCARD])(
    'P-34 the reason asks for a choice: after "%s" it is gone, also while another question waits for one',
    async (name) => {
      const { v1 } = await failedSave()
      pages.addRow(ROUND, 'q2', { customText: 'other tab' }, { base: v1, refused: true })
      colleagueWrites('theirs')
      await submit()
      says(stoppedAt(1))

      choose(name)
      await settle()
      expect(document.body.textContent).not.toContain('was not submitted')
      expect(pages.submissions()).toEqual([])
    },
  )

  test('P-34 the question has no choice to offer: the reason stays until the next attempt', async () => {
    startRound()
    const v2 = pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
    pages.addRow(ROUND, 'q2', { customText: 'other tab' }, { base: v2, refused: true })
    await openPage()
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    // Discarding stores once more what the form shows, and a colleague is faster than that.
    const answer = pages.hold('save')
    choose(DISCARD, { id: 'q2' })
    await submit()
    colleagueWrites('theirs', 'q2')
    underWay('q2').answer()
    await settle()
    expect([shown('q2'), notices('q2')]).toEqual(['theirs', []])
    answer()
    await settle()
    const reason = 'Q2 "Question q2" has changed on the server; this round was not submitted.'
    says(reason)

    tellPages()
    await settle()
    says(reason)
    expect(pages.submissions()).toEqual([])
    await submit()
    expect(submittedTexts()).toEqual([['mine', 'theirs']])
  })

  // The round was submitted and opened again by a repair, which this page has not heard of yet.
  test('P-34 the server has no answer any more: the reason does not speak of another one', async () => {
    await failedSave()
    colleagueSubmits()
    pages.server.reopen(RUN)
    await submit()
    expect(pages.submissions()).toEqual([])
    expect([shown(), notices()]).toEqual(['', [['none', 'mine']]])
    says('Q1 "Question q1" has changed on the server; this round was not submitted.')
  })

  test('P-34 another question, typed just now, is refused while that save is awaited', async () => {
    startRound()
    pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
    const page = await openPage()
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    colleagueWrites('theirs too', 'q2')
    const answer = pages.hold('save')
    write('mine too', 'q2')
    await pass(DELAY)
    await submit()
    expect(pages.submissions()).toEqual([])

    underWay('q2').answer()
    await settle()
    expect([shown('q2'), notices('q2')]).toEqual(['theirs too', [['differs', 'mine too']]])
    // Whether q1 has changed as well, nobody knows yet.
    expect(footer()).not.toContain('clarify-submit-error-footer')
    answer()
    await settle()
    says(stoppedAt(2))
    await pass(1000)
    expect([stored('q1'), stored('q2')]).toEqual(['mine', 'theirs too'])
    expect(pages.submissions()).toEqual([])
    expect(page.path()).toBe(HERE)
  })

  // Found by the second reading in a real browser: the second refusal came some milliseconds after the first. Only the
  // first question was named, and the notice of the second pushed the reason and the buttons out of the window.
  test('P-34 the saves of two questions are refused one after the other: both are named, and that comes into sight once both notices are there', async () => {
    startRound()
    pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
    await openPage()
    const works = pages.fail('save', 503)
    write('mine')
    write('mine too', 'q2')
    await pass(DELAY)
    works()
    colleagueWrites('theirs')
    colleagueWrites('theirs too', 'q2')
    pages.hold('save')
    act(() => button('clarify-submit-continue').focus())
    const noticesInPlace: number[] = []
    const buttons = screen.getByTestId('clarify-submit-group')
    vi.mocked(Element.prototype.scrollIntoView).mockImplementation(function (this: Element) {
      if (this === buttons) noticesInPlace.push(notices('q1').length + notices('q2').length)
    })
    await submit()
    for (const id of ['q1', 'q2']) {
      expect(footer()).not.toContain('clarify-submit-error-footer')
      underWay(id).answer()
      await settle()
    }
    says(
      'Q1 "Question q1", Q2 "Question q2" now have different answers on the server; this round was not submitted.',
    )
    expect([noticesInPlace, document.activeElement]).toEqual([[2], buttons])
    expect(pages.submissions()).toEqual([])
  })

  test('P-34 one question is submitted meanwhile, another one changed: the changed one is named', async () => {
    startRound()
    pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
    await openPage()
    const works = pages.fail('save', 503)
    write('mine')
    write('mine too', 'q2')
    await pass(DELAY)
    works()
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    colleagueWrites('theirs too', 'q2')
    await submit()
    expect(pages.submissions()).toEqual([])
    expect(notices('q1')).toEqual([['read-only', 'mine']])
    expect(notices('q2')).toEqual([['differs', 'mine too']])
    says(stoppedAt(2))
  })

  // Found by walks on the real pages: the sentence went on asking for a choice, and nothing was left to choose.
  test('P-34 a choice was asked for, and then somebody submits that question: that is said instead', async () => {
    const { page } = await failedSave()
    colleagueWrites('theirs')
    await submit()
    says(
      `${stoppedAt(1)} The form shows the server's answer and yours is next to the question. Choose one`,
    )

    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    fetchAgain(page)
    await settle()
    expect(notices()).toEqual([['read-only', 'mine']])
    expect(screen.getByTestId('clarify-submit-error-footer').textContent).toBe(
      '"Question q1" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
    )
    choose(GOT_IT)
    await settle()
    expect(footer()).not.toContain('clarify-submit-error-footer')
  })

  // Found by the fourth reading: a submission that stops the questions was judged by what was on the screen when the page
  // had asked about it. An answer of a colleague that came in between went out, and nobody had seen it.
  describe('P-34 "Submit & stop" is pressed, and the page asks first', () => {
    const ask = (): void => click('clarify-submit-stop')
    const isAsked = (): boolean => screen.queryByTestId('clarify-stop-modal') !== null
    const confirm = async (): Promise<void> => {
      click('clarify-stop-confirm')
      await settle()
    }
    const submitted = () =>
      pages
        .submissions()
        .map(({ directive, answers }) => [
          directive,
          ...answers.map(({ customText }) => customText),
        ])

    test('the last edit is refused meanwhile: nothing is submitted until the other answer has been seen', async () => {
      startRound()
      const page = await openPage()
      write('mine')
      colleagueWrites('theirs')
      ask()
      await pass(DELAY)
      expect([shown(), notices(), isAsked()]).toEqual(['theirs', [['differs', 'mine']], true])
      await confirm()
      expect([submitted(), isAsked()]).toEqual([[], false])
      says(stoppedAt(1))

      ask()
      await confirm()
      expect(submitted()).toEqual([['stop', 'theirs', '']])
      expect(isSubmitted(page)).toBe(true)
    })

    test('another question is changed meanwhile: nothing is submitted either', async () => {
      startRound()
      const page = await openPage()
      ask()
      colleagueWrites('theirs too', 'q2')
      fetchAgain(page)
      await settle()
      expect(shown('q2')).toBe('theirs too')
      await confirm()
      expect(submitted()).toEqual([])
      says(
        'Q2 "Question q2" has changed on the server; this round was not submitted. Look at it, then submit again.',
      )
    })

    // Found by the sixth reading: it went out without a word, and the server left that question out.
    test('another question is submitted elsewhere meanwhile, and only the list of questions tells', async () => {
      startRound()
      const page = await openPage()
      ask()
      pages.listQuestion(RUN, 'q2', { sealed: true, phase: 'staged' })
      fetchListAgain(page)
      await settle()
      await confirm()
      expect([submitted(), isAsked()]).toEqual([[], false])
      says('"Question q2" has already been submitted elsewhere; this round was not submitted.')

      ask()
      await confirm()
      expect(submitted()).toEqual([['stop', 'old']])
    })

    // Passes before the RFC, too.
    test('the last edit is stored meanwhile: it is submitted', async () => {
      startRound()
      await openPage()
      write('mine')
      ask()
      await pass(DELAY)
      expect(stored()).toBe('mine')
      await confirm()
      expect(submitted()).toEqual([['stop', 'mine', '']])
    })
  })

  // Design §12, item 61. A form without an edit of its own shows whatever is stored, also while the page is submitting.
  const CHANGED =
    'Q2 "Question q2" has changed on the server; this round was not submitted. Look at it, then submit again.'
  test.each(['an answer of the colleague', 'an answer of mine, saved before'])(
    'P-34 the other question holds %s, which is replaced while that save is awaited: nobody has seen that, so it is not submitted',
    async (held) => {
      startRound()
      const isMine = held.includes('mine')
      if (!isMine) pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
      const page = await openPage()
      if (isMine) write('mine too', 'q2')
      await pass(DELAY)
      expect(stored('q2')).toBe(isMine ? 'mine too' : 'old too')
      const works = pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      works()
      const answer = pages.hold('save')
      await submit()
      colleagueWrites('theirs too', 'q2')
      tellPages()
      await settle()
      expect(shown('q2')).toBe('theirs too')

      answer()
      await settle()
      expect(pages.submissions()).toEqual([])
      expect([notices('q2'), page.path()]).toEqual([[], HERE])
      says(CHANGED)

      await submit()
      expect(submittedTexts()).toEqual([['mine', 'theirs too']])
    },
  )

  describe('P-35 that save does not get through', () => {
    const TITLE = 'Some answers are not synced to the server yet'
    const isAsked = (): boolean => document.body.textContent!.includes(TITLE)
    const reply = async (name: string): Promise<void> => {
      fireEvent.click(screen.getByText(name))
      await settle()
    }

    test.each(['fails again', 'has no result after five seconds'])(
      'P-35 it %s: the user decides',
      async (how) => {
        const { page } = await failedSave()
        const fails = how === 'fails again'
        if (fails) pages.fail('save', 503)
        else pages.hold('save')
        const submitAndWait = async (): Promise<void> => {
          await submit()
          if (fails) return
          expect(isAsked()).toBe(false)
          await pass(LIMIT)
        }
        await submitAndWait()
        expect(pages.submissions()).toEqual([])
        expect(isAsked()).toBe(true)
        says('Q1 "Question q1" could not be saved to the server first.')
        expect(document.activeElement?.textContent).toBe('Go back')
        await reply('Go back')
        expect([isAsked(), pages.submissions(), page.path()]).toEqual([false, [], HERE])
        expect(shown()).toBe('mine')
        expect(screen.queryByTestId('clarify-submit-error-footer')).toBeNull()

        await submitAndWait()
        await reply('Submit anyway')
        expect(submittedTexts()).toEqual([['mine', '']])
        expect(isSubmitted(page)).toBe(true)
      },
    )

    test('P-35 another question is replaced while the user is being asked: "Submit anyway" would take that along, so the question closes', async () => {
      pages.server.addRound(clarifyRound())
      pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
      const page = await openPage()
      pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      await submit()
      // The user takes a minute. The question lies over the forms.
      await pass(60_000)
      colleagueWrites('theirs too', 'q2')
      tellPages()
      await settle()
      expect([isAsked(), pages.submissions(), page.path()]).toEqual([false, [], HERE])
      says(CHANGED)
    })

    // Found by the second reading: only the question that is over was named, and the next click submitted the other
    // one, which nobody had seen.
    test('P-35 it is told that the question is submitted, and another one has changed: that one is named', async () => {
      pages.server.addRound(clarifyRound())
      pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
      await openPage()
      const works = pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      works()
      pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
      colleagueWrites('theirs too', 'q2')
      await submit()
      expect(pages.submissions()).toEqual([])
      expect([shown('q2'), notices('q2')]).toEqual(['theirs too', []])
      says(CHANGED)
    })

    test('P-35 two others have changed by then: both are named', async () => {
      const questions = ['q1', 'q2', 'q3'].map((id) => clarifyQuestion(id))
      pages.server.addRound(clarifyRound({ questions }))
      await openPage()
      const works = pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      works()
      const answer = pages.hold('save')
      await submit()
      colleagueWrites('theirs too', 'q2')
      colleagueWrites('and this', 'q3')
      tellPages()
      await settle()
      answer()
      await settle()
      says(
        'Q2 "Question q2", Q3 "Question q3" have changed on the server; this round was not submitted. Look at them, then submit again.',
      )
      expect(pages.submissions()).toEqual([])
      await submit()
      expect(submittedTexts()).toEqual([['mine', 'theirs too', 'and this']])
    })

    test('P-35 another round is opened while the user is being asked: the question goes with the first one', async () => {
      startTwoRounds()
      // The tab knows the other round already, so its forms take the place of the first ones at once.
      const page = await openPage({}, 'run-b')
      await go(page, '/clarify/run-a')
      pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      await submit()
      expect(isAsked()).toBe(true)
      await go(page, '/clarify/run-b')
      expect([isAsked(), pages.submissions()]).toEqual([false, []])
      expect(page.path()).toBe('/clarify/run-b')
    })

    test('P-35 it is refused while the user is being asked: the question closes', async () => {
      await failedSave()
      colleagueWrites('theirs')
      const answer = pages.hold('save')
      await submit()
      await pass(LIMIT)
      expect(pages.submissions()).toEqual([])
      expect(isAsked()).toBe(true)

      answer()
      await settle()
      expect(isAsked()).toBe(false)
      says(stoppedAt(1))
      expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
      expect(pages.submissions()).toEqual([])
    })

    test('P-35 the saves of two questions are refused while the user is being asked: the question closes, and both are named', async () => {
      startRound()
      pages.server.seedDraft(RUN, 'q2', { customText: 'old too' }, { by: COLLEAGUE })
      await openPage()
      const works = pages.fail('save', 503)
      write('mine')
      write('mine too', 'q2')
      await pass(DELAY)
      works()
      colleagueWrites('theirs')
      colleagueWrites('theirs too', 'q2')
      pages.hold('save')
      await submit()
      await pass(LIMIT)
      expect(isAsked()).toBe(true)
      underWay('q1').answer()
      await settle()
      underWay('q2').answer()
      await settle()
      expect(isAsked()).toBe(false)
      says(
        'Q1 "Question q1", Q2 "Question q2" now have different answers on the server; this round was not submitted.',
      )
      expect(pages.submissions()).toEqual([])
    })

    // Without a word the button seems to be broken, and the rest of the round to be submitted.
    test.each([
      { whose: 'another answer', answer: 'theirs', beside: [['read-only', 'mine']] },
      { whose: 'the same answer', answer: 'mine', beside: [] },
    ])(
      'P-35 it is told that the question is submitted, with $whose: mine does not replace that, and the page says that the rest still waits',
      async ({ answer, beside }) => {
        startRound()
        const page = await openPage()
        write('the rest', 'q2')
        await pass(DELAY)
        const works = pages.fail('save', 503)
        write('mine')
        await pass(DELAY)
        works()
        pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: answer } })
        await submit()
        expect(pages.submissions()).toEqual([])
        expect([shown(), notices()]).toEqual([answer, beside])
        expect([isAsked(), page.path()]).toEqual([false, HERE])
        expect(screen.getByTestId('clarify-submit-error-footer').textContent).toContain(
          '"Question q1" has already been submitted elsewhere; this round was not submitted.',
        )

        await submit()
        expect(submittedTexts()).toEqual([['the rest']])
        expect(isSubmitted(page)).toBe(true)
      },
    )

    test('P-35 it is told that the round is closed: nothing is left to submit, and the page asks for nothing', async () => {
      const { page } = await failedSave()
      colleagueSubmits()
      await submit()
      expect(pages.submissions()).toEqual([])
      expect([shown(), notices()]).toEqual(['theirs', [['read-only', 'mine']]])
      expect([submitIsOff(), page.path()]).toEqual([[true, true], HERE])
      expect(document.body.textContent).not.toContain('was not submitted')
    })

    // Found by the second reading: the page gave no reason for the click, and only the dialog did.
    test('P-35 it is told that the round is canceled: the page says so', async () => {
      const { page } = await failedSave()
      pages.server.cancel(RUN)
      await submit()
      expect(pages.submissions()).toEqual([])
      expect(notices()).toEqual([['read-only', 'mine']])
      expect([submitIsOff(), page.path()]).toEqual([[true, true], HERE])
      expect(screen.getByTestId('clarify-submit-error-footer').textContent).toContain(
        'This clarify round is sealed (its task ended or the round was withdrawn); the answer was not saved.',
      )
    })

    // Found by the second reading, too: only the first one was named.
    test('P-35 it is told that two questions are submitted: both are named', async () => {
      const questions = ['q1', 'q2', 'q3'].map((id) => clarifyQuestion(id))
      pages.server.addRound(clarifyRound({ questions }))
      await openPage()
      write('the rest', 'q3')
      await pass(DELAY)
      const works = pages.fail('save', 503)
      write('mine')
      write('mine too', 'q2')
      await pass(DELAY)
      works()
      const theirs = { customText: 'theirs' }
      pages.server.submitQuestions(COLLEAGUE, RUN, { q1: theirs, q2: theirs })
      await submit()
      expect(pages.submissions()).toEqual([])
      says(
        '"Question q1", "Question q2" have already been submitted elsewhere; this round was not submitted.',
      )
      await submit()
      expect(submittedTexts()).toEqual([['the rest']])
    })

    test('P-35 the round is submitted elsewhere after that was said: it is not said any longer', async () => {
      const { page } = await failedSave()
      colleagueWrites('theirs')
      await submit()
      says(stoppedAt(1))
      colleagueSubmits()
      fetchAgain(page)
      await settle()
      expect(submitIsOff()).toEqual([true, true])
      expect(notices()).toEqual([['read-only', 'mine']])
      expect(document.body.textContent).not.toContain('was not submitted')
    })

    // Passes before the RFC, too.
    test('P-35 two questions have the same id, so neither can have a draft: nobody is asked', async () => {
      startRound()
      const page = await openPage()
      pages.fail('save', { status: 409, code: 'clarify-question-ambiguous' })
      write('mine')
      await pass(DELAY)
      await submit()
      expect(isAsked()).toBe(false)
      expect(submittedTexts()).toEqual([['mine', '']])
      expect(isSubmitted(page)).toBe(true)
    })
  })

  // Design §12, item 12. The page that submits keeps its forms from being changed. Once it is gone, nobody does.
  describe('P-33 the page is left while that save is awaited', () => {
    /** `replied`: the server answers, to this save and to the later ones. */
    async function leaveWhileItWaits({ both = false } = {}) {
      const { page } = await failedSave()
      if (both) {
        const works = pages.fail('save', 503)
        write('mine too', 'q2')
        await pass(DELAY)
        works()
      }
      const answer = pages.hold('save')
      await submit()
      await go(page, AWAY)
      expect(pages.submissions()).toEqual([])
      const replied = async (): Promise<void> => {
        answer()
        await settle()
      }
      return { page, save: underWay(), replied }
    }
    /** A page that was opened takes the focus somewhere one frame later. */
    const FRAME = 20
    /** Whether the page is at the buttons, with what it says right above them. */
    const isAtButtons = (): boolean => {
      const buttons = screen.getByTestId('clarify-submit-group')
      const { contexts } = vi.mocked(Element.prototype.scrollIntoView).mock
      return document.activeElement === buttons && contexts.at(-1) === buttons
    }

    test('P-33 it is stored: submitted as it stood in the forms, and the user stays where they are', async () => {
      const { page, replied } = await leaveWhileItWaits()
      await replied()
      expect(submittedTexts()).toEqual([['mine', '']])
      expect(kept()).toEqual([])
      expect(page.path()).toBe(AWAY)
    })

    const NOT_SAVED =
      'Q1 "Question q1" could not be saved to the server first; this round was not submitted. Submit again.'

    test('P-33 it is not stored: nothing is submitted, the answer is there again, and the page says so', async () => {
      const { page, save, replied } = await leaveWhileItWaits()
      save.reply = { status: 503, body: null }
      await replied()
      expect(pages.submissions()).toEqual([])
      expect(await comeBack(page)).toBe('mine')
      await pass(FRAME)
      says(NOT_SAVED)
      expect([submitIsOff(), isAtButtons()]).toEqual([[false, false], true])
      await submit()
      expect(submittedTexts()).toEqual([['mine', '']])
      expect(isSubmitted(page)).toBe(true)
    })

    // Found by the fourth reading: "submit again" was about a question that could not be answered any more.
    test('P-33 it is not stored, and somebody submits the question before the user is back: that is said instead', async () => {
      const { page, save, replied } = await leaveWhileItWaits()
      save.reply = { status: 503, body: null }
      await replied()
      pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
      await comeBack(page)
      await settle()
      expect(notices()).toEqual([['read-only', 'mine']])
      expect(document.body.textContent).not.toContain(NOT_SAVED)
      says(
        '"Question q1" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
      )

      colleagueSubmits()
      fetchAgain(page)
      await settle()
      expect(screen.queryByTestId('clarify-submit-error-footer')).toBeNull()
    })

    test('P-33 two are not stored, and somebody submits one of them: the other one still is not', async () => {
      const { page, replied } = await leaveWhileItWaits({ both: true })
      for (const save of pages.waiting('save')) save.reply = { status: 503, body: null }
      await replied()
      pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
      await comeBack(page)
      await settle()
      says(
        'Q1 "Question q1", Q2 "Question q2" could not be saved to the server first; this round was not submitted. Submit again.',
      )
    })

    // Found by the second reading in a real browser: the buttons opened again without a word. Whoever stays there
    // is asked.
    test('P-33 opened again, and there is no result after five seconds: nothing is submitted, and the page says so', async () => {
      const { page } = await leaveWhileItWaits()
      await comeBack(page)
      await pass(LIMIT)
      expect(pages.submissions()).toEqual([])
      expect([shown(), page.path()]).toEqual(['mine', HERE])
      says(NOT_SAVED)
      expect([submitIsOff(), isAtButtons()]).toEqual([[false, false], true])
    })

    test('P-33 another round is opened meanwhile: it says nothing about the first one', async () => {
      startTwoRounds()
      const page = await openPage({}, 'run-b')
      await go(page, '/clarify/run-a')
      const works = pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      works()
      pages.hold('save')
      await submit()
      await go(page, '/clarify/run-b')
      await pass(LIMIT)
      expect(pages.submissions()).toEqual([])
      expect(document.body.textContent).not.toContain('was not submitted')
      await go(page, '/clarify/run-a')
      await pass(FRAME)
      says(NOT_SAVED)
    })

    // The forms could be changed then, and the button pressed once more.
    test('P-33 opened again before it went out: still being submitted, as if nobody had left', async () => {
      const { page, replied } = await leaveWhileItWaits()
      expect(await comeBack(page)).toBe('mine')
      await settle()
      expect([submitIsOff(), field()?.disabled]).toEqual([[true, true], true])
      await pass(FRAME)
      expect(isAtButtons()).toBe(true)
      const put = pages.db.holdNextWrite()
      await replied()
      expect(submittedTexts()).toEqual([['mine', '']])
      expect(submitIsOff()).toEqual([true, true])
      put.release()
      await settle()
      expect([page.path(), status()]).toEqual([HERE, 'sealed'])
    })

    test('P-33 opened again, and a colleague has changed it since: theirs is not replaced, and the page says so', async () => {
      const { page, save, replied } = await leaveWhileItWaits()
      save.arrive()
      colleagueWrites('theirs, on top of mine')
      await comeBack(page)
      await pass(FRAME)
      const saidWhenScrolled: boolean[] = []
      vi.mocked(Element.prototype.scrollIntoView).mockImplementation(() => {
        saidWhenScrolled.push(screen.queryByTestId('clarify-submit-error-footer') !== null)
      })
      await replied()
      expect(pages.submissions()).toEqual([])
      expect([shown(), notices()]).toEqual(['theirs, on top of mine', []])
      says(
        'Q1 "Question q1" has changed on the server; this round was not submitted. Look at it, then submit again.',
      )
      expect(submitIsOff()).toEqual([false, false])
      // It pushes the buttons down, so the page goes there once more.
      expect([isAtButtons(), saidWhenScrolled.at(-1)]).toEqual([true, true])
    })

    test('P-33 not submitted while the user was somewhere else: said when they are back', async () => {
      const { page, replied } = await leaveWhileItWaits()
      colleagueWrites('theirs')
      await replied()
      expect([pages.submissions(), page.path()]).toEqual([[], AWAY])
      await comeBack(page)
      await settle()
      expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
      says(stoppedAt(1))
      // The notice comes first: there the user has to choose.
      await pass(FRAME)
      expect(document.activeElement).toBe(question('q1'))
    })

    // Found by the second reading in a real browser: the page was open at its first question, and the reason far below.
    test.each([
      {
        what: 'a colleague has submitted the question with the same answer',
        happens: async (replied: () => Promise<void>) => {
          pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'mine' } })
          await replied()
        },
      },
      {
        what: 'the server cannot take it',
        happens: async (replied: () => Promise<void>) => {
          pages.failNext('submit', 503)
          await replied()
        },
      },
    ])('P-33 not submitted meanwhile, because $what: the page opens at the reason', async (one) => {
      const { page, replied } = await leaveWhileItWaits()
      await one.happens(replied)
      await comeBack(page)
      await pass(FRAME)
      expect([page.path(), notices()]).toEqual([HERE, []])
      expect(screen.queryByTestId('clarify-submit-error-footer')).not.toBeNull()
      expect(isAtButtons()).toBe(true)
    })

    test('P-33 not submitted meanwhile, because the round was canceled: closed, and nothing says that somebody has submitted it', async () => {
      const { page, replied } = await leaveWhileItWaits()
      pages.server.cancel(RUN)
      await replied()
      await comeBack(page)
      await settle()
      expect([pages.submissions(), submitIsOff()]).toEqual([[], [true, true]])
      expect(notices()).toEqual([['read-only', 'mine']])
      expect(document.body.textContent).not.toContain('submitted elsewhere')
    })

    // The router brings a closed page back to where the user was reading it.
    test('P-33 the round is over, and still says why nothing was submitted: the page does not move when it is opened again', async () => {
      const { page, replied } = await leaveWhileItWaits()
      pages.failNext('submit', { status: 409, code: 'clarify-already-answered' })
      await replied()
      colleagueSubmits()
      await comeBack(page)
      await settle()
      const { contexts } = vi.mocked(Element.prototype.scrollIntoView).mock
      const { length: before } = contexts
      await go(page, AWAY)
      await comeBack(page)
      await pass(FRAME)
      expect(screen.queryByTestId('clarify-submit-error-footer')).not.toBeNull()
      expect(submitIsOff()).toEqual([true, true])
      expect([document.activeElement === document.body, contexts.length]).toEqual([true, before])
    })

    test('P-33 the reason is gone, because the user has chosen since: the page opens at a question again', async () => {
      const { page, replied } = await leaveWhileItWaits()
      colleagueWrites('theirs')
      await replied()
      await comeBack(page)
      await settle()
      says(stoppedAt(1))
      choose(DISCARD)
      await settle()
      expect(screen.queryByTestId('clarify-submit-error-footer')).toBeNull()

      await go(page, AWAY)
      await comeBack(page)
      await pass(FRAME)
      // The first one without an answer.
      expect(document.activeElement).toBe(question('q2'))
    })
  })

  // Passes before the RFC, too.
  test('P-36 nothing has failed: submitted at once, and saved no second time', async () => {
    startRound()
    const page = await openPage()
    write('mine')
    await submit()
    expect(submittedTexts()).toEqual([['mine', '']])
    expect(isSubmitted(page)).toBe(true)
    await pass(1000)
    expect(pages.saves()).toEqual([])
  })

  // Passes before the RFC, too, and stays like that on purpose (proposal §3, item 11).
  test('P-36 typed just now: mine is submitted, although a colleague has stored another answer', async () => {
    startRound()
    const page = await openPage()
    pages.hold('save')
    write('mine')
    await pass(DELAY)
    colleagueWrites('theirs')
    await submit()
    expect(submittedTexts()).toEqual([['mine', '']])
    expect(isSubmitted(page)).toBe(true)
  })

  test('P-39 another round is opened meanwhile, and left with the reply: what was kept there goes out', async () => {
    const [, b] = startTwoRounds()
    pages.server.seedDraft('run-a', 'q1', { customText: 'old' }, { by: COLLEAGUE })
    pages.setDraftArray(b, { q1: { customText: 'mine in b' } })
    const page = await openPage({}, 'run-a')
    const replied = pages.hold('submit')
    await submit()
    await go(page, '/clarify/run-b')
    expect(shown()).toBe('mine in b')
    replied()
    await settle()
    expect(isSubmitted(page)).toBe(true)
    await pass(DELAY)
    expect(stored('q1', 'run-b')).toBe('mine in b')
    expect(sent()).toEqual([['q1', 'mine in b', null]])
  })

  test('P-39 another round is opened while that save is awaited: answered and submitted like any other', async () => {
    startTwoRounds()
    const page = await openPage({}, 'run-a')
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    pages.hold('save')
    await submit()
    expect([submitIsOff(), field()?.disabled]).toEqual([[true, true], true])

    await go(page, '/clarify/run-b')
    expect(submitIsOff()).toEqual([false, false])
    write('mine in b', 'q2')
    await pass(DELAY)
    underWay('q2').answer()
    await settle()
    expect(stored('q2', 'run-b')).toBe('mine in b')
    await submit()
    expect(submittedTexts()).toEqual([['', 'mine in b']])
    expect(isSubmitted(page)).toBe(true)

    underWay('q1').answer()
    await settle()
    expect(submittedTexts().slice(1)).toEqual([['mine', '']])
  })

  test('P-39 a submission fails while another round is open: said in its own round', async () => {
    startTwoRounds()
    const page = await openPage({}, 'run-a')
    pages.hold('submit')
    await submit()
    await go(page, '/clarify/run-b')
    pages.waiting('submit')[0]!.refuse(503)
    await settle()
    const isSaid = (): boolean => screen.queryByTestId('clarify-submit-error-footer') !== null
    expect([page.path(), isSaid()]).toEqual(['/clarify/run-b', false])
    await go(page, '/clarify/run-a')
    expect(isSaid()).toBe(true)
  })

  // Found by the second reading. The page knew of one submission only, the last one: nothing said what had become of
  // the first round, its forms could be changed while it was being submitted, and a second click sent it once more.
  describe('P-39 two rounds are submitted one right after the other', () => {
    const reason = (): string | null =>
      screen.queryByTestId('clarify-submit-error-footer')?.textContent ?? null
    const runs = () =>
      pages.requests.filter(({ kind }) => kind === 'submit').map(({ nodeRunId }) => nodeRunId)

    /** The first one waits for the save before it, or is out already. The user is in the second one. */
    async function submitBoth(first: 'waits' | 'is out') {
      startTwoRounds()
      const page = await openPage({}, 'run-a')
      const works = pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      works()
      if (first === 'waits') pages.hold('save')
      pages.hold('submit')
      await submit()
      await go(page, '/clarify/run-b')
      await submit()
      expect(runs()).toEqual(first === 'waits' ? ['run-b'] : ['run-a', 'run-b'])
      return page
    }
    const submission = (run: string): ClarifyRequest =>
      pages.waiting('submit').find(({ nodeRunId }) => nodeRunId === run)!

    test.each(['waits', 'is out'] as const)(
      'P-39 back in the first one, which %s: it is being submitted, and cannot be changed or submitted again',
      async (first) => {
        const page = await submitBoth(first)
        await go(page, '/clarify/run-a')
        expect([submitIsOff(), field()?.disabled]).toEqual([[true, true], true])
        await go(page, '/clarify/run-b')
        expect([submitIsOff(), field()?.disabled]).toEqual([[true, true], true])
      },
    )

    test('P-39 the first one is stopped by a newer answer: said in it, and not in the other one', async () => {
      const page = await submitBoth('waits')
      pages.server.write(COLLEAGUE, 'run-a', 'q1', { customText: 'theirs' })
      underWay().answer()
      await settle()
      expect(reason()).toBeNull()
      await go(page, '/clarify/run-a')
      expect(reason()).toContain(stoppedAt(1))
      expect([submitIsOff(), runs()]).toEqual([[false, false], ['run-b']])
    })

    test('P-39 the server cannot take the first one: said in it, whatever became of the second', async () => {
      const page = await submitBoth('is out')
      submission('run-a').refuse(503)
      submission('run-b').answer()
      await settle()
      expect(page.path()).toBe('/tasks/task-1')
      await go(page, '/clarify/run-a')
      expect(reason()).not.toBeNull()
      expect(submitIsOff()).toEqual([false, false])

      // The next attempt has its own result.
      await submit()
      expect(reason()).toBeNull()
      submission('run-a').answer()
      await settle()
      expect(runs()).toEqual(['run-a', 'run-b', 'run-a'])
      expect(page.path()).toBe('/tasks/task-1')
    })
  })

  test('P-39 the button is pressed twice before the page is drawn again: submitted once', async () => {
    startRound()
    await openPage()
    pages.hold('submit')
    act(() => {
      button('clarify-submit-continue').click()
      button('clarify-submit-continue').click()
    })
    await settle()
    expect(pages.submissions()).toHaveLength(1)
  })

  test('P-39 a round of another task is opened after the request went out: the page goes on to the task of the submitted one', async () => {
    startTwoRounds({}, { taskId: 'task-2' })
    const page = await openPage({}, 'run-a')
    pages.hold('submit')
    await submit()
    await go(page, '/clarify/run-b')
    pages.waiting('submit')[0]!.answer()
    await settle()
    expect(page.path()).toBe('/tasks/task-1')
  })

  // A refusal may ask for something that is done on another page: a task that has failed is to go on first. It is not
  // true any longer when the user comes back from there. What only failed can be tried again at any time.
  describe.each([
    {
      how: 'takes nothing while the task has stopped',
      failure: { status: 409, code: 'task-stopped' },
      stays: false,
    },
    {
      how: 'takes nothing while the task is at work',
      failure: { status: 409, code: 'illegal-task-transition' },
      stays: false,
    },
    {
      how: 'takes nothing before a node has been tried again',
      failure: { status: 409, code: 'task-execution-outcome-unknown' },
      stays: false,
    },
    { how: 'could not be reached', failure: 503 as const, stays: true },
  ])('P-39 the server $how', ({ failure, stays }) => {
    const isSaid = (): boolean => screen.queryByTestId('clarify-submit-error-footer') !== null

    test.each(['/tasks/task-1', '/clarify/run-b'])(
      `read there, and then the user goes to %s: whether it is said again: ${stays}`,
      async (elsewhere) => {
        startTwoRounds()
        const page = await openPage({}, 'run-a')
        pages.failNext('submit', failure)
        await submit()
        expect(isSaid()).toBe(true)
        await go(page, elsewhere)
        expect(isSaid()).toBe(false)
        await go(page, '/clarify/run-a')
        expect([isSaid(), submitIsOff()]).toEqual([stays, [false, false]])
        await submit()
        expect(pages.submissions()).toHaveLength(2)
        expect(isSubmitted(page)).toBe(true)
      },
    )

    test(`the user was somewhere else by then: said when they are back, and whether once more: ${stays}`, async () => {
      startTwoRounds()
      const page = await openPage({}, 'run-a')
      pages.hold('submit')
      await submit()
      await go(page, '/tasks/task-1')
      const [request] = pages.waiting('submit')
      if (typeof failure === 'number') request!.refuse(failure)
      else request!.refuse(failure.status, failure.code)
      await settle()
      await go(page, '/clarify/run-a')
      expect(isSaid()).toBe(true)
      await go(page, '/tasks/task-1')
      await go(page, '/clarify/run-a')
      expect(isSaid()).toBe(stays)
    })
  })

  // Passes before the RFC, too, which did not say any reason again.
  test('P-39 refused at the second attempt: neither reason is said again, when the user comes back', async () => {
    startRound()
    const page = await openPage()
    for (const failure of [503, { status: 409, code: 'task-stopped' }] as const) {
      pages.failNext('submit', failure)
      await submit()
    }
    expect(pages.submissions()).toHaveLength(2)
    await go(page, '/tasks/task-1')
    await comeBack(page)
    await settle()
    expect(screen.queryByTestId('clarify-submit-error-footer')).toBeNull()
  })

  test('P-39 neither of two rounds was taken: leaving the refused one leaves the reason of the other', async () => {
    const isSaid = (): boolean => screen.queryByTestId('clarify-submit-error-footer') !== null
    startTwoRounds()
    const page = await openPage({}, 'run-a')
    pages.failNext('submit', 503)
    await submit()
    await go(page, '/clarify/run-b')
    pages.failNext('submit', { status: 409, code: 'task-stopped' })
    await submit()
    expect(isSaid()).toBe(true)
    await go(page, '/clarify/run-a')
    expect(isSaid()).toBe(true)
    await go(page, '/clarify/run-b')
    expect(isSaid()).toBe(false)
  })

  // Nothing can be tried again then. Why the server did not take it still explains what the page shows, if it was the
  // round; its task is of no use to this round any more.
  test.each([
    { how: 'could not be reached', failure: 503 as const, stays: false },
    {
      how: 'refused it',
      failure: { status: 409, code: 'clarify-already-answered' },
      stays: true,
    },
    {
      how: 'takes nothing while the task has stopped',
      failure: { status: 409, code: 'task-stopped' },
      stays: false,
    },
  ])(
    'P-39 the server $how, and the round is submitted elsewhere: whether that is still said: $stays',
    async ({ failure, stays }) => {
      startRound()
      const page = await openPage()
      pages.failNext('submit', failure)
      await submit()
      const isSaid = (): boolean => screen.queryByTestId('clarify-submit-error-footer') !== null
      expect([isSaid(), submitIsOff()]).toEqual([true, [false, false]])
      colleagueSubmits()
      fetchAgain(page)
      await settle()
      expect([isSaid(), submitIsOff()]).toEqual([stays, [true, true]])
    },
  )

  test('P-39 the submission waits for another source, and the page stays: the other round goes on', async () => {
    const cross = { kind: 'cross', targetConsumerNodeId: 'designer' } as const
    startTwoRounds(cross, cross)
    pages.server.seedDraft('run-a', 'q1', { customText: 'old' }, { by: COLLEAGUE })
    const page = await openPage({}, 'run-a')
    pages.hold('submit')
    await submit()
    await go(page, '/clarify/run-b')
    await storeAndWait()
    expect(page.path()).toBe('/clarify/run-b')

    write('mine in b')
    await settle()
    expect(browserHolds('mine in b')).toBe(true)
    await pass(DELAY)
    expect(stored('q1', 'run-b')).toBe('mine in b')
    // What the first one waits for is said there only. The list of the task's rounds is read every ten seconds.
    await pass(10_000)
    const isWaitingSaid = (): boolean =>
      screen.queryByTestId('cross-clarify-multi-source-banner') !== null
    expect(isWaitingSaid()).toBe(false)
    await go(page, '/clarify/run-a')
    expect(isWaitingSaid()).toBe(true)
  })

  test('P-39 it waits for another source, and the round has not been fetched again yet: said and closed at once', async () => {
    startRound({ kind: 'cross', targetConsumerNodeId: 'designer' })
    await openPage()
    pages.hold('submit')
    await submit()
    pages.hold('round')
    await storeAndWait()
    expect(screen.queryByTestId('cross-clarify-multi-source-banner')).not.toBeNull()
    expect([status(), field()!.disabled, ...submitIsOff()]).toEqual(['sealed', true, true, true])
  })

  test('P-40 what was submitted is not kept any longer, what differs from it is', async () => {
    const v1 = startRound()
    for (const customText of ['mine', 'another']) {
      pages.addRow(ROUND, 'q1', { customText }, { base: v1, refused: true })
    }
    const page = await openPage()
    // A tab with the version before the RFC may still write this one.
    pages.setDraftArray(ROUND, { q1: { customText: 'mine' } })
    expect(kept()).toEqual(['another', 'mine'])
    write('mine')
    await submit()
    expect(submittedTexts()).toEqual([['mine', '']])
    expect(kept()).toEqual(['another'])
    expect(pages.draftArray(ROUND)).toBeNull()

    await comeBack(page)
    await settle()
    expect([shown(), notices()]).toEqual(['mine', [['read-only', 'another']]])
  })

  // Passes before the RFC, too, which put nothing away.
  test('P-40 this browser is still putting away what it kept: the page does not turn read-only meanwhile', async () => {
    startRound()
    const page = await openPage()
    write('mine')
    await settle()
    const hint = screen.getByTestId('clarify-keyboard-hint')
    const put = pages.db.holdNextWrite()
    await submit()
    expect(pages.submissions()).toHaveLength(1)
    expect([page.path(), document.contains(hint)]).toEqual([HERE, true])
    put.release()
    await settle()
    expect(isSubmitted(page)).toBe(true)
  })

  test('P-40 a colleague had submitted the question, so the server leaves mine out: it is still kept', async () => {
    startRound()
    const page = await openPage()
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    write('mine')
    await submit()
    expect(submittedTexts()).toEqual([['mine', '']])
    expect(isSubmitted(page)).toBe(true)
    expect(kept()).toEqual(['mine'])

    await comeBack(page)
    await settle()
    expect([shown(), notices()]).toEqual(['theirs', [['read-only', 'mine']]])
  })
})

describe('RFC-750 P-41 to P-44, P-49 — what this browser keeps', () => {
  // Passes before the RFC, too, which did not know such answers.
  test('P-41 an answer of another account is neither shown nor sent, and stays where it is', async () => {
    const v1 = startRound()
    const theirs = { customText: 'of another account' }
    pages.addRow(ROUND, 'q1', theirs, { base: v1, userId: SOMEBODY_ELSE })
    await openPage()
    await pass(1000)
    expect([shown(), notices(), pages.saves()]).toEqual(['old', [], []])
    expect(kept()).toEqual(['of another account'])
  })

  test('P-41 the next account answers the same question: the one before it finds its own again', async () => {
    const v1 = startRound()
    const theirs = { customText: 'of another account' }
    pages.addRow(ROUND, 'q1', theirs, { base: v1, userId: SOMEBODY_ELSE })
    await openPage()
    write('mine')
    await pass(DELAY)
    expect(stored()).toBe('mine')

    await pages.reloadPage()
    pages.signIn(SOMEBODY_ELSE)
    await openPage()
    expect(notices()).toEqual([['differs', 'of another account']])
    expect([shown(), stored()]).toEqual(['mine', 'mine'])
    await pass(1000)
    expect(sentSinceReload()).toEqual([])
    expect(kept()).toEqual(['of another account'])
  })

  test('P-41 nobody can say who is signed in: only what names no account is sent', async () => {
    const v1 = startRound()
    pages.addRow(ROUND, 'q1', { customText: 'named' }, { base: v1 })
    pages.addRow(ROUND, 'q2', { customText: 'unnamed' }, { base: null, userId: null })
    const works = pages.fail('me', 503)
    await openPage()
    await pass(LIMIT)
    expect(readError()).not.toBeNull()
    says('Could not check whether this browser still holds unsynced answers. Try again.')
    expect(sent()).toEqual([['q2', 'unnamed', null]])
    expect([shown('q1'), shown('q2')]).toEqual(['old', 'unnamed'])

    works()
    readAgain()
    await settle()
    expect(sent().slice(1)).toEqual([['q1', 'named', v1]])
    expect([shown(), stored(), kept()]).toEqual(['named', 'named', []])
    expect(readError()).toBeNull()
  })

  // "Saved" would also speak for what could not be read, so it is not said there.
  test.each([
    {
      name: 'reading it fails',
      sign: 'clarify-kept-read-error',
      spoil: () => void pages.db.failReads(() => true),
      atRest: null,
    },
    {
      name: 'reading it has no result after five seconds',
      sign: 'clarify-kept-read-error',
      spoil: () => void pages.db.holdNextRead(),
      atRest: null,
    },
    {
      name: 'an answer in it is damaged',
      sign: 'clarify-kept-damaged-broken',
      spoil: () => pages.db.put(pages.rowKey(ROUND, 'broken'), 'not json'),
      atRest: 'saved',
    },
  ])('P-42 $name: the page says so, and is as useful as before', async (is) => {
    startRound()
    is.spoil()
    const page = await openPage()
    await pass(LIMIT)
    expect(screen.queryByTestId(is.sign)).not.toBeNull()
    expect([shown(), status()]).toEqual(['old', is.atRest])
    write('mine')
    expect(status()).toBe('saving')
    await pass(DELAY)
    expect([stored(), status()]).toEqual(['mine', is.atRest])
    await go(page, AWAY)
    expect(page.path()).toBe(AWAY)
    expect(await comeBack(page)).toBe('mine')
    click('clarify-submit-continue')
    await settle()
    expect(submittedTexts()).toEqual([['mine', '']])
    expect(page.path()).toBe('/tasks/task-1')
  })

  test.each(['only works when it is tried again', 'comes to an end much later'])(
    'P-42 reading it %s: what was kept of a question answered meanwhile is a notice',
    async (how) => {
      const v1 = startRound()
      pages.addRow(ROUND, 'q1', { customText: 'kept' }, { base: v1 })
      let goOn: () => void
      if (how === 'only works when it is tried again') {
        const readable = pages.db.failReads(() => true)
        goOn = () => {
          readable()
          readAgain()
        }
      } else {
        const read = pages.db.holdNextRead()
        goOn = () => read.release()
      }
      await openPage()
      await pass(LIMIT)
      expect(readError()).not.toBeNull()
      write('mine')
      await pass(DELAY)
      expect(stored()).toBe('mine')

      goOn()
      await settle()
      expect(notices()).toEqual([['differs', 'kept']])
      expect(shown()).toBe('mine')
      expect(readError()).toBeNull()
      await pass(1000)
      expect(sentTexts()).toEqual(['mine'])
    },
  )

  describe.each([
    {
      browser: 'cannot be read',
      says: 'clarify-kept-read-error',
      prepare: () => pages.db.failReads(() => true),
    },
    {
      browser: 'holds a damaged answer',
      says: 'clarify-kept-damaged-broken',
      prepare: () => pages.db.put(pages.rowKey(ROUND, 'broken'), 'not json'),
    },
  ])('P-42 this browser $browser', (one) => {
    test.each([
      { when: 'the page opens at its top, where it says so', hasFailed: false },
      { when: 'the same, although it also says that nothing was submitted', hasFailed: true },
    ])('$when', async ({ hasFailed }) => {
      const { contexts } = vi.mocked(Element.prototype.scrollIntoView).mock
      startRound()
      const page = await openPage()
      // Otherwise it goes to the first question without an answer.
      expect([document.activeElement === question('q2'), contexts.length]).toEqual([true, 1])
      if (hasFailed) {
        pages.failNext('submit', 503)
        click('clarify-submit-continue')
        await settle()
      }

      await go(page, AWAY)
      one.prepare()
      const { length: before } = contexts
      await comeBack(page)
      await pass(20)
      expect(screen.queryByTestId(one.says)).not.toBeNull()
      expect(screen.queryByTestId('clarify-submit-error-footer') !== null).toBe(hasFailed)
      // The question may be out of sight, where a digit must not answer it.
      expect([document.activeElement === document.body, contexts.length]).toEqual([true, before])
    })
  })

  test('P-42 a damaged answer can be dismissed, and does not come back', async () => {
    startRound()
    const key = pages.rowKey(ROUND, 'broken')
    pages.db.put(key, 'not json')
    const page = await openPage()
    const damaged = () => screen.queryByTestId('clarify-kept-damaged-broken')
    expect(damaged()).not.toBeNull()
    says('An answer this browser kept for this round is damaged and cannot be sent.')
    expect(pages.db.get(key)).toBe('not json')
    fireEvent.click(within(damaged()!).getByRole('button', { name: GOT_IT }))
    await settle()
    expect(damaged()).toBeNull()
    expect(pages.db.get(key)).toBeUndefined()

    await go(page, AWAY)
    await comeBack(page)
    await settle()
    expect(damaged()).toBeNull()
  })

  test('P-43 while the browser is being read: loading, nothing "saved", and nothing to submit', async () => {
    startRound()
    const read = pages.db.holdNextRead()
    await openPage()
    expect(screen.queryByTestId('loading-state')).not.toBeNull()
    expect(status()).toBeNull()
    expect(submitIsOff()).toEqual([true, true])

    read.release()
    await settle()
    expect(screen.queryByTestId('loading-state')).toBeNull()
    expect([shown(), status()]).toEqual(['old', 'saved'])
    expect(submitIsOff()).toEqual([false, false])
  })

  // The answers of that one have not been read by then, and it was not the one to be stopped.
  test('P-43 "submit and stop" was being confirmed when the page went to another round: closed', async () => {
    startTwoRounds()
    const page = await openPage({}, 'run-a')
    const isAsked = (): boolean => screen.queryByTestId('clarify-stop-modal') !== null
    click('clarify-submit-stop')
    await settle()
    expect([isAsked(), button('clarify-stop-confirm').disabled]).toEqual([true, false])

    const read = pages.db.holdNextRead()
    await go(page, '/clarify/run-b')
    expect(isAsked()).toBe(false)
    read.release()
    await settle()
    await go(page, '/clarify/run-a')
    expect(isAsked()).toBe(false)
  })

  test('P-43 in a mind map the way to the review is closed until then', async () => {
    startRound(MINDMAP)
    const read = pages.db.holdNextRead()
    await openPage()
    expect(button('mindmap-review-open').disabled).toBe(true)
    expect(status()).toBeNull()

    read.release()
    await settle()
    expect(button('mindmap-review-open').disabled).toBe(false)
    expect(status()).toBe('saved')
  })

  test('P-44 what an older version kept is sent, and what fails of it is there again', async () => {
    pages.server.addRound(ROUND)
    pages.setDraftArray(ROUND, { q1: { customText: 'one' }, q2: { customText: 'two' } })
    const online = pages.hold('save')
    await openPage()
    await pass(DELAY)
    const first = sent()
    underWay('q1').answer()
    underWay('q2').refuse(503)
    online()
    await settle()
    const left = { rows: kept(), array: pages.draftArray(ROUND) }

    await pages.reloadPage()
    await openPage()
    await pass(DELAY)
    expect(shown('q2')).toBe('two')
    expect(left).toEqual({ rows: ['two'], array: null })
    expect(first).toEqual([
      ['q1', 'one', null],
      ['q2', 'two', null],
    ])
    expect(sentSinceReload()).toEqual([['q2', 'two', null]])
    expect([stored('q1'), stored('q2'), kept()]).toEqual(['one', 'two', []])
  })

  test('P-44 a colleague has stored an answer meanwhile: that stays, and the old one is asked about', async () => {
    pages.server.addRound(ROUND)
    const before = pages.server.shown(RUN)
    pages.setDraftArray(ROUND, { q1: { customText: 'mine' } })
    colleagueWrites('theirs')
    pages.hold('round')
    await openPage({ cached: before })
    await pass(DELAY)
    expect(stored()).toBe('theirs')
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
    expect(sent()).toEqual([['q1', 'mine', null]])
    expect([kept(), pages.draftArray(ROUND)]).toEqual([['mine'], null])
  })

  test('P-49 nothing is kept: the round the tab has is shown, and nothing is fetched twice, sent or written', async () => {
    startRound()
    const roundArrives = pages.hold('round')
    await openPage({ cached: pages.server.shown(RUN) })
    expect([shown(), status()]).toEqual(['old', 'saved'])
    roundArrives()
    await pass(1000)
    expect(pages.db.finished.filter(({ mode }) => mode === 'readwrite')).toEqual([])
    expect(countOf('round')).toBe(1)
    expect(pages.saves()).toEqual([])
  })
})

describe('RFC-750 P-45, P-46, P-48 — mind maps, questions that come later, and more than one notice', () => {
  /** The questions of a mind map get an answer of the colleague that is confirmed. */
  function confirmAll(run = RUN, ids = ['q1', 'q2']): void {
    for (const one of MINDMAP.questions!.filter(({ id }) => ids.includes(id))) {
      const answer = pageAnswer(one.id, { customText: 'old' })
      const confirmedBasis = clarifyAnswerBasis(one, answer)
      const draft = { customText: 'old', confirmedBasis }
      pages.server.seedDraft(run, one.id, draft, { by: COLLEAGUE })
    }
  }
  function startConfirmed(): void {
    pages.server.addRound(clarifyRound(MINDMAP))
    confirmAll()
  }
  const inPane = (name: string): void => void fireEvent.click(pane().getByRole('button', { name }))

  test('P-45 back while the save is under way: the new answer, which can be submitted once it is saved', async () => {
    startConfirmed()
    const page = await openPage()
    const answer = pages.hold('save')
    select('q1')
    write('new')
    inPane('Confirm this answer')
    await pass(DELAY)
    await go(page, AWAY)
    await go(page, HERE)
    select('q1')
    expect(shown()).toBe('new')
    click('mindmap-review-open')
    await settle()
    expect(button('mindmap-review-submit').disabled).toBe(true)

    answer()
    await settle()
    expect(button('mindmap-review-submit').disabled).toBe(false)
    fireEvent.click(button('mindmap-review-submit'))
    await settle()
    expect(submittedTexts()).toEqual([['new', 'old']])
    expect(page.path()).toBe('/tasks/task-1')
  })

  const submitReviewed = async (): Promise<void> => {
    click('mindmap-review-open')
    await settle()
    click('mindmap-review-submit')
    await settle()
  }

  test('P-39 another mind map is opened while the first one is being submitted: submitted like any other', async () => {
    startTwoRounds(MINDMAP, MINDMAP)
    confirmAll('run-a')
    confirmAll('run-b')
    const page = await openPage({}, 'run-a')
    pages.hold('submit')
    await submitReviewed()
    await go(page, '/clarify/run-b')
    await submitReviewed()
    expect(pages.waiting('submit')).toHaveLength(2)
  })

  // Found by the second reading: the page remembered the last submission only, so the first one could go out twice.
  test('P-39 back in the first of two mind maps that are both being submitted: not once more', async () => {
    startTwoRounds(MINDMAP, MINDMAP)
    confirmAll('run-a')
    confirmAll('run-b')
    const page = await openPage({}, 'run-a')
    pages.hold('submit')
    await submitReviewed()
    await go(page, '/clarify/run-b')
    await submitReviewed()
    await go(page, '/clarify/run-a')
    expect(button('mindmap-review-open').disabled).toBe(true)
    select('q1')
    // Neither can the answer be changed there.
    expect(pane().queryByRole('button', { name: 'Decide later' })).toBeNull()
    expect(pages.waiting('submit').map(({ nodeRunId }) => nodeRunId)).toEqual(['run-a', 'run-b'])
  })

  test('P-39 a mind map could not be submitted, and another round went out meanwhile: it can be submitted again', async () => {
    startTwoRounds(MINDMAP)
    confirmAll('run-a')
    const page = await openPage({}, 'run-a')
    pages.hold('submit')
    await submitReviewed()
    await go(page, '/clarify/run-b')
    click('clarify-submit-continue')
    await settle()
    const [ofA, ofB] = pages.waiting('submit')
    ofA!.refuse(503)
    ofB!.refuse(503)
    await settle()
    await go(page, '/clarify/run-a')
    expect(pages.waiting('submit')).toEqual([])
    await submitReviewed()
    expect(pages.waiting('submit')).toHaveLength(1)
  })

  test('P-39 the user has gone on to a mind map: its review stays open when the other round is not submitted', async () => {
    startTwoRounds({}, MINDMAP)
    confirmAll('run-b')
    const page = await openPage({}, 'run-a')
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    pages.hold('save')
    click('clarify-submit-continue')
    await settle()
    await go(page, '/clarify/run-b')
    click('mindmap-review-open')
    await settle()
    underWay('q1').refuse(503)
    await settle()
    expect(screen.queryByTestId('mindmap-review')).not.toBeNull()
    expect(pages.submissions()).toEqual([])
  })

  test('P-39 the same when the other round is submitted, and waits for another source', async () => {
    startTwoRounds({ kind: 'cross', targetConsumerNodeId: 'designer' }, MINDMAP)
    pages.server.seedDraft('run-a', 'q1', { customText: 'old' }, { by: COLLEAGUE })
    confirmAll('run-b')
    const page = await openPage({}, 'run-a')
    pages.hold('submit')
    click('clarify-submit-continue')
    await settle()
    await go(page, '/clarify/run-b')
    click('mindmap-review-open')
    await settle()
    await storeAndWait()
    expect(page.path()).toBe('/clarify/run-b')
    expect(screen.queryByTestId('mindmap-review')).not.toBeNull()
  })

  // The review covers the line on top. It used to show another answer from one moment to the next, and to be ready to
  // submit it.
  test('P-45 refused while the review is open: said there, too, with the way to the question', async () => {
    startConfirmed()
    await openPage()
    const [q1] = MINDMAP.questions!
    const theirs = { customText: 'theirs' }
    const confirmedBasis = clarifyAnswerBasis(q1!, pageAnswer('q1', theirs))
    pages.server.write(COLLEAGUE, RUN, 'q1', { ...theirs, confirmedBasis })
    const answer = pages.hold('save')
    select('q1')
    write('mine')
    inPane('Confirm this answer')
    await pass(DELAY)
    click('mindmap-review-open')
    await settle()
    const review = () => screen.queryByTestId('mindmap-review')
    const line = () => screen.queryByTestId('clarify-kept-summary-review')
    expect(review()!.textContent).toContain('mine')
    expect([line(), button('mindmap-review-submit').disabled]).toEqual([null, true])

    answer()
    await settle()
    expect(review()!.textContent).toContain('theirs')
    expect(button('mindmap-review-submit').disabled).toBe(false)
    expect(review()!.contains(line())).toBe(true)
    expect(line()!.textContent).toContain('still keeps another answer for 1 question(s).')

    const show = () => within(line()!).getByRole<HTMLButtonElement>('button', { name: 'Show' })
    // The answer in the list is another one than when the review was opened.
    click('mindmap-review-submit')
    await settle()
    expect(pages.submissions()).toEqual([])
    expect(review()!.textContent).toContain(
      'Q1 "Question q1" now has a different answer on the server; this round was not submitted.',
    )

    pages.hold('submit')
    click('mindmap-review-submit')
    await settle()
    expect([show().disabled, button('mindmap-review-submit').disabled]).toEqual([true, true])
    pages.waiting('submit')[0]!.refuse(503)
    await settle()
    select('q2')
    fireEvent.click(show())
    await settle()
    expect(review()).toBeNull()
    expect(pane().getByRole('heading', { name: 'Question q1' })).toBeTruthy()
    expect(notices()).toEqual([['differs', 'mine']])
  })

  // Found by the fifth reading, and it was so before the RFC: the row changes without a word, and the button
  // submitted what nobody here had read.
  describe('P-45 the review is open, and the list in it changes', () => {
    const review = (): string => screen.getByTestId('mindmap-review').textContent!
    async function openReview(start = startConfirmed): Promise<OpenedPage> {
      start()
      const page = await openPage()
      click('mindmap-review-open')
      await settle()
      return page
    }
    const submitReview = async (): Promise<void> => {
      click('mindmap-review-submit')
      await settle()
    }
    function colleagueConfirms(customText: string): void {
      const [q1] = MINDMAP.questions!
      const confirmedBasis = clarifyAnswerBasis(q1!, pageAnswer('q1', { customText }))
      pages.server.write(COLLEAGUE, RUN, 'q1', { customText, confirmedBasis })
    }

    test('a colleague confirms another answer: not submitted before the user has looked at it', async () => {
      await openReview()
      colleagueConfirms('theirs')
      tellPages()
      await settle()
      expect(review()).toContain('theirs')

      await submitReview()
      expect(pages.submissions()).toEqual([])
      expect(review()).toContain(
        'Q1 "Question q1" has changed on the server; this round was not submitted. Look at it, then submit again.',
      )

      await submitReview()
      expect(submittedTexts()).toEqual([['theirs', 'old']])
    })

    test('and it changes once more after the user was told: that one has not been read either', async () => {
      await openReview()
      colleagueConfirms('theirs')
      tellPages()
      await settle()
      await submitReview()
      colleagueConfirms('theirs 2')
      tellPages()
      await pass(1000)
      expect(review()).toContain('theirs 2')
      await submitReview()
      expect(pages.submissions()).toEqual([])
      await submitReview()
      expect(submittedTexts()).toEqual([['theirs 2', 'old']])
    })

    test('somebody submits one of them: said, before the rest is submitted', async () => {
      const page = await openReview()
      pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
      fetchAgain(page)
      await settle()
      await submitReview()
      expect(pages.submissions()).toEqual([])
      expect(review()).toContain(
        '"Question q1" has already been submitted elsewhere; this round was not submitted. To submit the rest, submit again.',
      )
      await submitReview()
      expect(submittedTexts()).toEqual([['old']])
    })

    // Found by the sixth reading: that press did nothing, and the same sentence stood there.
    test('somebody submits the one that the user was told of: that is said instead, and the next press will do', async () => {
      const page = await openReview()
      colleagueConfirms('theirs')
      tellPages()
      await settle()
      await submitReview()
      expect(review()).toContain('Look at it, then submit again.')

      pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
      fetchAgain(page)
      await settle()
      expect(review()).toContain('"Question q1" has already been submitted elsewhere;')
      await submitReview()
      expect(submittedTexts()).toEqual([['old']])
    })

    // Found by the sixth reading. The page was to say which one it is; "complete and confirm each unlocked answer
    // first", it said, and there was none.
    test.each([
      { had: 'an answer', q1: 'old' },
      { had: 'none', q1: '' },
    ])(
      'somebody submits one that had $had, and only the list of questions tells: said, before the rest is submitted',
      async ({ q1 }) => {
        const page = await openReview(() => {
          pages.server.addRound(clarifyRound(MINDMAP))
          confirmAll(RUN, q1 === '' ? ['q2'] : undefined)
        })
        expect(button('mindmap-review-submit').disabled).toBe(q1 === '')
        pages.listQuestion(RUN, 'q1', { sealed: true, phase: 'staged' })
        fetchListAgain(page)
        await settle()
        await submitReview()
        expect(pages.submissions()).toEqual([])
        expect(review()).toContain('"Question q1" has already been submitted elsewhere;')
        await submitReview()
        expect(submittedTexts()).toEqual([['old']])
      },
    )

    // Passes before the RFC, too.
    test('one was submitted when it was opened, and can be answered again since: it is submitted with the rest', async () => {
      pages.listQuestion(RUN, 'q1', { sealed: true, phase: 'staged' })
      const page = await openReview()
      pages.listQuestion(RUN, 'q1', { sealed: false, phase: 'pending' })
      fetchListAgain(page)
      await settle()
      await submitReview()
      expect(submittedTexts()).toEqual([['old', 'old']])
    })

    // Passes before the RFC, too.
    test('the review is opened again: what is in it then is what the user reads', async () => {
      await openReview()
      colleagueConfirms('theirs')
      tellPages()
      await settle()
      fireEvent.click(screen.getByRole('button', { name: 'Back to answers' }))
      await submitReviewed()
      expect(submittedTexts()).toEqual([['theirs', 'old']])
    })
  })

  test('P-45 a follow-up waits for a save that is refused: the page says so, and stops waiting', async () => {
    startConfirmed()
    await openPage()
    colleagueWrites('theirs')
    select('q1')
    write('mine')
    inPane('Write my own…')
    inPane('Generate follow-ups')
    await settle()
    expect(screen.queryByTestId('clarify-followup-stopped')).not.toBeNull()
    says('Q1 "Question q1" now has a different answer on the server; no follow-up was generated.')
    expect([shown(), notices()]).toEqual(['theirs', [['differs', 'mine']]])
    expect(countOf('followup')).toBe(0)
    expect(document.body.textContent).not.toContain('Generating questions…')

    // It asks for a choice, which has been made then.
    choose(DISCARD)
    await settle()
    expect(screen.queryByTestId('clarify-followup-stopped')).toBeNull()
  })

  test('P-45 the same, and then somebody submits that question: no choice is asked for any more', async () => {
    startConfirmed()
    const page = await openPage()
    colleagueWrites('theirs')
    select('q1')
    write('mine')
    inPane('Write my own…')
    inPane('Generate follow-ups')
    await settle()
    const stopped = (): string => screen.getByTestId('clarify-followup-stopped').textContent!
    expect(stopped()).toContain('Choose which answer to use, then try again.')

    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    fetchAgain(page)
    await settle()
    expect(stopped()).toBe(
      '"Question q1" has already been submitted elsewhere; no follow-up was generated.',
    )
  })

  // Found by the sixth reading: "This clarify round is sealed", next to a question that could be answered.
  test('P-45 the same, the other one was submitted before, and a new question has come since: the round is not over', async () => {
    startConfirmed()
    pages.server.submitQuestions(COLLEAGUE, RUN, { q2: { customText: 'theirs too' } })
    const page = await openPage()
    colleagueWrites('theirs')
    select('q1')
    write('mine')
    inPane('Write my own…')
    inPane('Generate follow-ups')
    await settle()
    const mindmap = { categoryPath: ['Scope'], parentQuestionId: 'q1' }
    pages.server.addQuestions(RUN, [clarifyQuestion('q3', { mindmap })])
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    fetchAgain(page)
    await settle()
    expect(screen.getByTestId('clarify-followup-stopped').textContent).toBe(
      '"Question q1" has already been submitted elsewhere; no follow-up was generated.',
    )
  })

  test.each([
    {
      what: 'this question',
      said: '"Question q1" has already been submitted elsewhere; no follow-up was generated.',
    },
    { what: 'the round', said: 'This clarify round is sealed; no follow-up was generated.' },
  ])(
    'P-45 a follow-up waits for a save that is told that $what is submitted: the page says why there is none',
    async ({ what, said }) => {
      startConfirmed()
      await openPage()
      select('q1')
      const works = pages.fail('save', 503)
      write('mine')
      await pass(DELAY)
      works()
      if (what === 'the round') colleagueSubmits()
      else pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
      select('q2')
      inPane('Write my own…')
      inPane('Generate follow-ups')
      await settle()
      expect(countOf('followup')).toBe(0)
      expect(screen.getByTestId('clarify-followup-stopped').textContent).toContain(said)
      // The other question can still be answered, unless the whole round is closed.
      expect(field('q2')!.disabled).toBe(what === 'the round')
    },
  )

  test('P-45 the same, and the other question was submitted before: that is all of the round', async () => {
    startConfirmed()
    pages.server.submitQuestions(COLLEAGUE, RUN, { q2: { customText: 'theirs too' } })
    await openPage()
    select('q1')
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    pages.server.submitQuestions(COLLEAGUE, RUN, { q1: { customText: 'theirs' } })
    inPane('Write my own…')
    inPane('Generate follow-ups')
    await settle()
    expect(countOf('followup')).toBe(0)
    expect(screen.getByTestId('clarify-followup-stopped').textContent).toContain(
      'This clarify round is sealed; no follow-up was generated.',
    )
  })

  /** What is typed in q1 is being saved, a follow-up waits for that, and a colleague changes q2. */
  async function followupWhileAnotherAnswerChanges(): Promise<() => void> {
    startConfirmed()
    await openPage()
    const answer = pages.hold('save')
    select('q1')
    write('mine')
    inPane('Write my own…')
    inPane('Generate follow-ups')
    await settle()
    colleagueWrites('theirs too', 'q2')
    tellPages()
    await settle()
    return answer
  }

  test('P-45 a follow-up waits for a save that is refused, and another answer has changed: both are named', async () => {
    const answer = await followupWhileAnotherAnswerChanges()
    colleagueWrites('theirs')
    answer()
    await settle()
    expect(countOf('followup')).toBe(0)
    says(
      'Q1 "Question q1", Q2 "Question q2" have changed on the server; no follow-up was generated. Look at them, then try again.',
    )
  })

  test('P-45 the same, and then the round is called off: nothing is asked for any more', async () => {
    const answer = await followupWhileAnotherAnswerChanges()
    colleagueWrites('theirs')
    answer()
    await settle()
    expect(screen.getByTestId('clarify-followup-stopped').textContent).toContain('Look at them')

    pages.server.cancel(RUN)
    channelOpens()
    await settle()
    expect(field()!.disabled).toBe(true)
    expect(screen.queryByTestId('clarify-followup-stopped')).toBeNull()
  })

  test('P-45 a follow-up waits for two saves that are refused one after the other: both are named', async () => {
    startConfirmed()
    await openPage()
    colleagueWrites('theirs')
    colleagueWrites('theirs too', 'q2')
    pages.hold('save')
    select('q1')
    write('mine')
    select('q2')
    write('mine too', 'q2')
    inPane('Write my own…')
    inPane('Generate follow-ups')
    await settle()
    for (const id of ['q1', 'q2']) {
      expect(screen.queryByTestId('clarify-followup-stopped')).toBeNull()
      underWay(id).answer()
      await settle()
    }
    says(
      'Q1 "Question q1", Q2 "Question q2" now have different answers on the server; no follow-up was generated.',
    )
    expect(countOf('followup')).toBe(0)
  })

  // Passes before the RFC, too.
  test('P-45 the same, and that save fails: that is why there is no follow-up', async () => {
    await followupWhileAnotherAnswerChanges()
    underWay('q1').refuse(503)
    await settle()
    expect(countOf('followup')).toBe(0)
    expect(screen.queryByTestId('clarify-followup-stopped')).toBeNull()
    says('The follow-up did not finish.')
  })

  // Found by the second reading: "already been submitted elsewhere", which nobody had done.
  test('P-45 a follow-up waits for a save, and the round turns out to be canceled: that is the reason given', async () => {
    startConfirmed()
    await openPage()
    select('q1')
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    works()
    pages.server.cancel(RUN)
    select('q2')
    inPane('Write my own…')
    inPane('Generate follow-ups')
    await settle()
    expect(countOf('followup')).toBe(0)
    expect(screen.getByTestId('clarify-followup-stopped').textContent).toContain(
      'This clarify round is sealed; no follow-up was generated.',
    )
    expect(document.body.textContent).not.toContain('submitted elsewhere')
  })

  test('P-46 a question the tab does not know yet: its answer is sent once the question is there', async () => {
    startRound()
    const before = pages.server.shown(RUN)
    pages.server.addQuestions(RUN, [clarifyQuestion('q3')])
    const v3 = pages.server.seedDraft(RUN, 'q3', { customText: 'old' }, { by: COLLEAGUE })
    pages.addRow(ROUND, 'q3', { customText: 'mine' }, { base: v3 })
    const roundArrives = pages.hold('round')
    await openPage({ cached: before })
    await pass(1000)
    const early = pages.saves()
    roundArrives()
    await settle()
    expect(shown('q3')).toBe('mine')
    expect(early).toEqual([])
    expect(sent()).toEqual([['q3', 'mine', v3]])
    expect([stored('q3'), kept()]).toEqual(['mine', []])
  })

  test('P-48 the page opens at the notice, not at the first question without an answer', async () => {
    const v1 = startRound()
    const page = await openPage()
    expect(document.activeElement).toBe(question('q2'))

    await go(page, AWAY)
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v1, refused: true })
    await comeBack(page)
    await pass(20)
    expect([shown('q1'), shown('q2')]).toEqual(['old', ''])
    expect(document.activeElement).toBe(question('q1'))
  })

  test('P-48 refused while I am in another question: said next to the submit buttons, too', async () => {
    const { page } = await leaveUnsaved()
    colleagueWrites('theirs')
    const answer = pages.hold('save')
    await comeBack(page)
    await pass(20)
    expect(document.activeElement).toBe(question('q2'))
    expect(footer()).toEqual(['clarify-draft-indicator', 'clarify-submit-group'])

    answer()
    await settle()
    expect(notices()).toEqual([['differs', 'mine']])
    expect(document.activeElement).toBe(question('q2'))
    expect(footer()).toEqual([
      'clarify-kept-summary-footer',
      'clarify-draft-indicator',
      'clarify-submit-group',
    ])
    const [atTheTop, atTheButtons] = screen.getAllByTestId(/^clarify-kept-summary/)
    expect(atTheButtons!.textContent).toBe(atTheTop!.textContent)
    says('This browser still keeps another answer for 1 question(s).')
    fireEvent.click(within(atTheButtons!).getByRole('button', { name: 'Show' }))
    expect(document.activeElement).toBe(question('q1'))

    choose(DISCARD)
    await settle()
    expect(screen.queryAllByTestId(/^clarify-kept-summary/)).toEqual([])
  })

  test('P-48 nothing can be submitted any more: only the line at the top', async () => {
    const v1 = startRound()
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v1 })
    colleagueSubmits()
    await openPage()
    expect(screen.queryByTestId('clarify-kept-summary')).not.toBeNull()
    expect(footer()).toEqual(['clarify-draft-indicator', 'clarify-submit-group'])
  })

  describe('P-48 two questions have a notice', () => {
    const LONG = ['one', 'two', 'three', 'four', 'five', 'six'].join('\n')

    function startWithTwoNotices(over?: Partial<ClarifyRound>): void {
      const v1 = startRound(over)
      const draft = { customText: 'old too' }
      const v2 = pages.server.seedDraft(RUN, 'q2', draft, { by: COLLEAGUE })
      pages.addRow(ROUND, 'q1', { customText: LONG }, { base: v1, refused: true })
      pages.addRow(ROUND, 'q2', { customText: 'short' }, { base: v2, refused: true })
    }

    const summary = () => screen.queryByTestId('clarify-kept-summary')
    const SUMMARY = 'This browser still keeps another answer for 2 question(s).'
    const isFolded = (id: string): boolean =>
      noticesOf(id)!.querySelector('.clamped-text__body--clamped') !== null

    test('P-48 each stands with its question, a long one folded; the line on top leads to the first', async () => {
      startWithTwoNotices()
      await openPage()
      expect([notices('q1'), notices('q2')]).toEqual([[['differs', LONG]], [['differs', 'short']]])
      expect([isFolded('q1'), isFolded('q2')]).toEqual([true, false])
      fireEvent.click(within(noticesOf('q1')!).getByRole('button', { name: 'Show all' }))
      expect(isFolded('q1')).toBe(false)

      expect(summary()!.textContent).toContain(SUMMARY)
      act(() => question('q2').focus())
      fireEvent.click(within(summary()!).getByRole('button', { name: 'Show' }))
      await settle()
      expect(question('q1').contains(document.activeElement)).toBe(true)
      expect(pages.saves()).toEqual([])
    })

    test('P-48 in a mind map the line on top opens the first of them', async () => {
      startWithTwoNotices(MINDMAP)
      await openPage()
      expect(summary()).not.toBeNull()
      expect(summary()!.textContent).toContain(SUMMARY)
      fireEvent.click(within(summary()!).getByRole('button', { name: 'Show' }))
      await settle()
      expect(pane().getByRole('heading', { name: 'Question q1' })).toBeTruthy()
      expect(notices('q1')).toEqual([['differs', LONG]])
      expect(isFolded('q1')).toBe(true)

      select('q2')
      await settle()
      expect([notices('q1'), notices('q2')]).toEqual([[], [['differs', 'short']]])
      expect(pages.saves()).toEqual([])
    })
  })
})

describe('RFC-750 P-50, P-52 — the same question in two tabs', () => {
  /**
   * The pages find the queues of their tab in a module, and another tab starts that anew. So the tab that is left and
   * opened again has to be opened last: that is `one`.
   */
  async function openTwoTabs(): Promise<{ one: OpenedPage; two: OpenedPage }> {
    const two = await openPage()
    pages.startAnotherTab()
    const one = await openPage()
    return { one, two }
  }

  test('P-50 the later answer stays, and the one that did not get there is asked about', async () => {
    startRound()
    const { one, two } = await openTwoTabs()
    const works = pages.fail('save', 503)
    write('first', 'q1', one)
    await pass(DELAY)
    works()
    write('second', 'q1', two)
    await pass(DELAY)
    expect(stored()).toBe('second')
    await go(one, AWAY)
    await comeBack(one)
    await pass(1000)
    expect(notices('q1', one)).toEqual([['differs', 'first']])
    expect([shown('q1', one), stored()]).toEqual(['second', 'second'])
    expect(kept()).toEqual(['first'])
  })

  test('P-50 what the other tab has saved is not taken for an earlier answer of this one', async () => {
    const v1 = startRound()
    const { one, two } = await openTwoTabs()
    write('first', 'q1', one)
    await pass(DELAY)
    write('second', 'q1', two)
    await pass(DELAY)
    expect(notices('q1', two)).toEqual([['differs', 'second']])
    await pass(1000)
    expect([shown('q1', two), stored()]).toEqual(['first', 'first'])
    expect(sent()).toEqual([
      ['q1', 'first', v1],
      ['q1', 'second', v1],
    ])
  })

  test('P-50 discarded in the other tab: this one neither shows nor sends it any more', async () => {
    startRound()
    // Tab two could not read the browser, and does so once tab one has left its answer there.
    const readable = pages.db.failReads(() => true)
    const two = await openPage()
    readable()
    pages.startAnotherTab()
    const one = await openPage()
    const works = pages.fail('save', 503)
    write('first', 'q1', one)
    await pass(DELAY)
    works()
    colleagueWrites('theirs')
    fetchAgain(two)
    await settle()
    expect(readError(two)).not.toBeNull()
    readAgain(two)
    await settle()
    expect(notices('q1', two)).toEqual([['differs', 'first']])
    choose(DISCARD)
    await settle()
    expect(kept()).toEqual([])

    pages.hold('round')
    await go(one, AWAY)
    const first = await comeBack(one)
    await pass(1000)
    expect(first).toBe('old')
    expect([shown('q1', one), notices('q1', one)]).toEqual(['old', []])
    expect(sentTexts()).toEqual(['first'])
    expect(stored()).toBe('theirs')
  })

  test('P-52 neither answer was saved: the later one in the form, the earlier one next to it at once', async () => {
    startRound()
    const { one, two } = await openTwoTabs()
    pages.fail('save', 503)
    write('first', 'q1', one)
    await pass(DELAY)
    await go(one, AWAY)
    write('second', 'q1', two)
    await pass(DELAY)
    const first = await comeBack(one)
    expect(notices('q1', one)).toEqual([['earlier', 'first']])
    expect(first).toBe('second')
    await pass(1000)
    expect([shown('q1', one), notices('q1', one)]).toEqual(['second', [['earlier', 'first']]])
    expect(status(one)).toBe('local-only')
  })

  test('P-52 the same answer twice becomes one, which knows all that either of them knew', async () => {
    const v1 = startRound()
    const v2 = colleagueWrites('theirs')
    const tried = pageAnswer('q1', { customText: 'tried before' })
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v2, sent: [tried] })
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v1 })
    const answer = pages.hold('save')
    await openPage()
    expect(pages.rows(ROUND)).toMatchObject([
      { answer: { customText: 'mine' }, base: v2, sent: [{ customText: 'tried before' }] },
    ])
    expect([shown(), notices()]).toEqual(['mine', []])
    expect(sent()).toEqual([['q1', 'mine', v2]])

    answer()
    await settle()
    expect([stored(), kept(), notices()]).toEqual(['mine', [], []])
  })
})

describe('RFC-750 P-51, P-53, P-54 — the round or the account becomes known while the page is open', () => {
  /** The round is fetched twice, and nobody has changed anything in it. */
  async function fetchTwice(page: OpenedPage): Promise<void> {
    const rounds = countOf('round')
    for (const more of [1, 2]) {
      fetchAgain(page)
      await pass(1000)
      expect(countOf('round')).toBe(rounds + more)
    }
  }

  // Passes before the RFC, too.
  test.each([503, 403])(
    'P-51 a save that failed with %i does not go out again because the round is fetched',
    async (how) => {
      startRound()
      const page = await openPage()
      pages.fail('save', how)
      write('mine')
      await pass(DELAY)
      await fetchTwice(page)
      expect(pages.saves()).toHaveLength(1)
      expect([shown(), status()]).toEqual(['mine', 'local-only'])
    },
  )

  test.each([503, 403])(
    'P-51 nor does an answer that was sent again after opening, and failed with %i',
    async (how) => {
      const { page } = await leaveUnsaved()
      pages.fail('save', how)
      await comeBack(page)
      await settle()
      expect(pages.saves()).toHaveLength(2)
      await fetchTwice(page)
      expect(pages.saves()).toHaveLength(2)
      expect([shown(), status(), notices()]).toEqual(['mine', 'local-only', []])
    },
  )

  // Passes before the RFC, too.
  test('P-51 what was typed just now does not go out early because the round is fetched', async () => {
    startRound()
    const page = await openPage()
    write('mine')
    await pass(200)
    fetchAgain(page)
    await settle()
    expect(countOf('round')).toBe(2)
    expect(pages.saves()).toEqual([])
    await pass(DELAY)
    expect(sentTexts()).toEqual(['mine'])
  })

  test('P-51 a newer round came during a save that fails then: asked at once, not at the next round', async () => {
    startRound()
    const page = await openPage()
    pages.hold('save')
    write('mine')
    await pass(DELAY)
    colleagueWrites('theirs')
    fetchAgain(page)
    await settle()
    const during = [shown(), notices()]
    const rounds = countOf('round')
    underWay().refuse(503)
    await settle()
    expect(notices()).toEqual([['differs', 'mine']])
    expect(during).toEqual(['mine', []])
    expect([shown(), pages.saves().length]).toEqual(['theirs', 1])
    expect([rounds, countOf('round')]).toEqual([2, 2])
  })

  test('P-53 typed back to what was there: the form follows the server, which has a newer answer', async () => {
    startRound()
    await openPage()
    write('old and')
    await settle()
    colleagueWrites('theirs')
    tellPages()
    await settle()
    const during = shown()
    write('old')
    await settle()
    expect(shown()).toBe('theirs')
    expect(during).toBe('old and')
    await pass(1000)
    expect(pages.saves()).toEqual([])
    expect([shown(), notices(), kept()]).toEqual(['theirs', [], []])
  })

  // Passes before the RFC, too.
  test('P-54 who is signed in becomes known while I am typing: saved once, without an error', async () => {
    startRound()
    const known = pages.hold('me')
    await openPage()
    write('mine')
    await pass(200)
    known()
    await settle()
    await pass(DELAY)
    expect(sentTexts()).toEqual(['mine'])
    expect([shown(), stored(), status()]).toEqual(['mine', 'mine', 'saved'])
    expect(readError()).toBeNull()
    expect(screen.queryByTestId('clarify-draft-local-error')).toBeNull()
  })
})

describe('RFC-750 P-55, P-56 — the round was submitted, and a repair of the task has opened it again', () => {
  /**
   * Its answers are gone then, and the drafts went when it was submitted. The task still waits, so its question list
   * goes on calling both questions submitted.
   */
  function submitAndReopen(): void {
    colleagueSubmits()
    pages.server.reopen(RUN)
  }

  /** An empty form that takes nothing, and nothing to submit. */
  function expectNothingToDo(): void {
    expect([shown(), field()!.disabled]).toEqual(['', true])
    expect(screen.queryByTestId('clarify-locked-note-q1')).not.toBeNull()
    expect(submitIsOff()).toEqual([true, true])
  }

  async function useIt(): Promise<void> {
    const before = pages.saves().length
    choose(USE)
    await pass(1000)
    expect(sent().slice(before)).toEqual([['q1', 'mine', null]])
    expect([stored(), notices(), kept()]).toEqual(['mine', [], []])
    // The form is locked, and shows it.
    expect([shown(), field()!.disabled]).toEqual(['mine', true])
  }

  /** Typed on the draft from before the submission. Opening sends it once, and it is refused. */
  async function openWithAnOlderAnswer(options?: { cached: ClarifyRound }): Promise<number> {
    const v1 = version()!
    submitAndReopen()
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: v1 })
    await openPage(options)
    expect(notices()).toEqual([['none', 'mine']])
    expectNothingToDo()
    expect(sent()).toEqual([['q1', 'mine', v1]])
    return v1
  }

  test('P-55 (1) typed on the old draft, and used: it becomes the draft', async () => {
    startRound()
    await openWithAnOlderAnswer()
    await useIt()
  })

  test('P-55 (1) typed on the old draft, and discarded: it goes at once, and cannot come back', async () => {
    startRound()
    const v1 = await openWithAnOlderAnswer()
    choose(DISCARD)
    await pass(1000)
    expect(pages.saves()).toHaveLength(1)
    expect([notices(), kept()]).toEqual([[], []])
    expect([arrivesLate('mine', v1), stored()]).toEqual([409, undefined])
  })

  test('P-55 (2) typed while there was no draft, and discarded: an empty one keeps its request out', async () => {
    startRound()
    submitAndReopen()
    pages.addRow(ROUND, 'q1', { customText: 'mine' }, { base: null, refused: true })
    await openPage()
    expect(notices()).toEqual([['none', 'mine']])
    expectNothingToDo()
    await pass(1000)
    expect(pages.saves()).toEqual([])

    choose(DISCARD)
    await pass(1000)
    expect(sent()).toEqual([['q1', '', null]])
    expect([arrivesLate('mine', null), stored()]).toEqual([409, ''])
    expect([shown(), notices(), kept()]).toEqual(['', [], []])
  })

  test('P-55 (3) the tab still has the round from before: its draft is not shown, and mine can be used', async () => {
    startRound()
    const before = pages.server.shown(RUN)
    const roundArrives = pages.hold('round')
    await openWithAnOlderAnswer({ cached: before })
    const texts = [...document.querySelectorAll('textarea')].map(({ value }) => value)
    expect(texts).not.toContain('old')
    await useIt()

    roundArrives()
    await pass(1000)
    expect([shown(), stored(), notices()]).toEqual(['mine', 'mine', []])
    expect(pages.saves()).toHaveLength(2)
  })

  test('P-56 what this tab had saved before that is neither shown as saved nor sent again', async () => {
    startRound()
    const page = await openPage()
    write('first')
    await pass(DELAY)
    expect(stored()).toBe('first')
    await go(page, AWAY)
    submitAndReopen()
    // The tab has forgotten the round, not what it saved.
    page.client.removeQueries({ queryKey: ['clarify', 'detail', RUN] })

    await comeBack(page)
    await pass(1000)
    expect(stored()).toBeUndefined()
    expectNothingToDo()
    expect(pages.saves()).toHaveLength(1)
    const texts = [...document.querySelectorAll('textarea')].map(({ value }) => value)
    expect(texts).not.toContain('first')
  })

  test('P-56 nobody has submitted it, the tab only has an older round: what it saved is shown', async () => {
    startRound()
    const page = await openPage()
    write('first')
    await pass(DELAY)
    await go(page, AWAY)
    pages.hold('round')
    expect(await comeBack(page)).toBe('first')
    await settle()
    expect([shown(), status(), notices()]).toEqual(['first', 'saved', []])
  })

  // Passes before the RFC, too: the queue of the submitted round must not be the one that goes on.
  test('P-56 submitted here, and the task has failed since: what is typed now is kept and sent', async () => {
    startRound()
    const page = await openPage()
    write('mine')
    click('clarify-submit-continue')
    await settle()
    expect(page.path()).toBe('/tasks/task-1')
    pages.server.reopen(RUN)
    // A task that does not wait any more has no open questions in its list.
    pages.listQuestions([])

    await comeBack(page)
    await settle()
    write('again')
    await settle()
    expect(browserHolds('again')).toBe(true)
    await pass(DELAY)
    expect([shown(), stored(), status()]).toEqual(['again', 'again', 'saved'])
  })
})

describe('RFC-750 P-57 — signing out', () => {
  const MENU = 'in the menu'
  /** Shown instead of the menu where nobody can say whose token it is. */
  const BUTTON = 'with the button of a token without an account'
  function signOut(where: string): void {
    if (where === MENU) {
      fireEvent.click(screen.getByRole('button', { name: /^me/i }))
      fireEvent.click(screen.getByText('Sign out'))
    } else fireEvent.click(document.querySelector('.user-menu__trigger--orphan')!)
  }
  /** Returns what makes the account known again. */
  const hideAccount = (where: string): (() => void) =>
    where === BUTTON ? pages.fail('me', 403) : () => undefined
  /** The button leaves at once, so the page still asks about an answer that this browser does not hold. */
  async function leaveAllTheSame(page: OpenedPage, where: string): Promise<void> {
    if (where === BUTTON) click('unsaved-discard')
    await settle()
    expect(page.path()).toBe('/auth')
  }

  // Passes before the RFC, too: what the tab remembers of the round must go as well.
  test('P-57 the same account signs in again in this tab: nothing is left of an unsaved answer', async () => {
    startRound()
    const page = await openPage({ withMenu: true })
    const works = pages.fail('save', 503)
    write('mine')
    await pass(DELAY)
    expect(browserHolds('mine')).toBe(true)
    signOut(MENU)
    await settle()
    expect(page.path()).toBe('/auth')
    works()

    act(() => pages.signIn(ME))
    await comeBack(page)
    await pass(1000)
    expect(browserHolds('mine')).toBe(false)
    expect([shown(), notices(), stored()]).toEqual(['old', [], 'old'])
    expect(pages.saves()).toHaveLength(1)
  })

  // Passes before the RFC, too.
  test.each([MENU, BUTTON])(
    'P-57 %s, and nothing but the memory of this tab holds the answer: it is gone as well',
    async (where) => {
      startRound()
      const works = [hideAccount(where)]
      const page = await openPage({ withMenu: true })
      await pass(LIMIT)
      works.push(pages.fail('save', 503), pages.db.failWrites())
      write('mine')
      await pass(DELAY)
      signOut(where)
      await settle()
      for (const work of works) work()
      await leaveAllTheSame(page, where)

      act(() => pages.signIn(ME))
      await comeBack(page)
      await pass(1000)
      expect([shown(), notices(), stored(), kept()]).toEqual(['old', [], 'old', []])
      expect(pages.saves()).toHaveLength(1)
    },
  )

  // In the menu it passes before the RFC, too.
  test.each([MENU, BUTTON])(
    'P-57 %s, while this browser is still writing: what was typed after that write is not written any more',
    async (where) => {
      startRound()
      const known = hideAccount(where)
      const page = await openPage({ withMenu: true })
      await pass(LIMIT)
      const writing = pages.db.holdNextWrite()
      write('mine')
      await pass(1)
      write('mine, and on')
      await pass(1)
      signOut(where)
      await settle()
      writing.release()
      known()
      await settle()
      await leaveAllTheSame(page, where)
      expect(kept()).toEqual([])
    },
  )
})
