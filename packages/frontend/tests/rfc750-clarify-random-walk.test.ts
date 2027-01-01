// RFC-750 — a random walk over the clarify answers (design §8.6).
//
// What becomes of an answer depends on the order in which things happen: two tabs of the same user, a colleague,
// requests that come late or lose their answers, a browser that does not write, rounds that are closed and opened
// again. Every mistake that the reviews of the design found was an order nobody had thought of, so the cases written
// by hand are not enough. Here chance decides the order, and after every step an onlooker who saw everything checks
// that no answer is lost, that nobody's answer is replaced behind their back, and that "saved" is true.
//
// The save queues and the table are the real ones (`helpers/clarifyWalk.ts`); the checks and what they let through are
// in `helpers/clarifyWalkWatcher.ts`. The walks are the same in every run. The first line below takes more of them, the
// second begins with number 1234, for example because that one failed:
//
//   AW_CLARIFY_WALK_SEEDS=2000 bunx vitest run tests/rfc750-clarify-random-walk.test.ts
//   AW_CLARIFY_WALK_FROM=1234 bunx vitest run tests/rfc750-clarify-random-walk.test.ts
//
// Of more walks about one in 600 fails. Those are four known orders of events, nearly all of them after a task repair
// that opened a submitted round again; the design tells them and says why they stay (§13.4). Any other one is a mistake.
import type { ClarifyDraftValue } from '@agent-workflow/shared'
import { describe, expect, test, vi } from 'vitest'
import { answersEqual } from '@/lib/clarify/answers'
import * as unconfirmed from '@/lib/clarify/unconfirmed'
import {
  ClarifyWalk,
  type Fate,
  type QuestionId,
  type RoundId,
  type TabId,
  type WalkEvent,
  type WalkOptions,
} from './helpers/clarifyWalk'
import { EXEMPTIONS, type Exemption, type WalkFailure } from './helpers/clarifyWalkWatcher'

/** Twenty at least: that many in a row have every beginning among them. */
const SEEDS = Math.max(20, Number(process.env.AW_CLARIFY_WALK_SEEDS ?? 0))
const FIRST_SEED = Number(process.env.AW_CLARIFY_WALK_FROM ?? 0)
const STEPS = 400

// ---------------------------------------------------------------------------
// The beginnings
// ---------------------------------------------------------------------------

const Q1 = 0
const Q2 = 1

const open = (tab: TabId, cache: 'new' | 'old' = 'new'): WalkEvent => ({
  do: 'open',
  tab,
  round: 0,
  cache,
})
const leave = (tab: TabId): WalkEvent => ({ do: 'leave', tab })
const reload = (tab: TabId): WalkEvent => ({ do: 'reload', tab })
const refetch = (tab: TabId): WalkEvent => ({ do: 'refetch', tab, pick: 0.99 })
const answer = (
  tab: TabId,
  question: QuestionId,
  value: Partial<ClarifyDraftValue>,
): WalkEvent => ({ do: 'type', tab, question, click: true, answer: value })
const type = (tab: TabId, question: QuestionId, text: string): WalkEvent =>
  answer(tab, question, { customText: text })
/** The user stops typing, and the save goes out. */
const pause = (tab: TabId): WalkEvent => ({ do: 'pause', tab, all: true })
/** Of the requests on their way, the oldest unless told otherwise. */
const request = (what: Fate, pick = 0): WalkEvent => ({ do: 'request', what, pick })
const discard = (tab: TabId): WalkEvent => ({ do: 'press', tab, use: false, pick: 0 })
/** The page has not drawn yet what the last step brought. */
const lateKey = (tab: TabId, text: string): WalkEvent => ({
  do: 'type',
  tab,
  question: Q1,
  click: true,
  answer: { customText: text },
  late: true,
})
const lateUse = (tab: TabId): WalkEvent => ({ do: 'press', tab, use: true, pick: 0, late: true })
const colleagueWrites = (text: string): WalkEvent => ({
  do: 'colleague',
  what: 'writes',
  round: 0,
  question: Q1,
  text,
})
const colleagueSubmitsAll: WalkEvent = {
  do: 'colleague submits',
  round: 0,
  question: null,
  text: 'submitted by the colleague',
}
const repair: WalkEvent = { do: 'repair', round: 0 }

/**
 * One tab has left an answer typed on the newer version, the latest answer of the other was typed on the older one,
 * and both saves are still on their way.
 */
const INTERLEAVED: readonly WalkEvent[] = [
  colleagueWrites('the older version'),
  open(0),
  colleagueWrites('the newer version'),
  open(1),
  type(1, Q1, 'typed on the newer version'),
  pause(1),
  leave(1),
  type(0, Q1, 'typed on the older version'),
  pause(0),
]

/** Walk number n begins with the entry n % 20 and goes on by chance. */
const BEGINNINGS: readonly (readonly WalkEvent[])[] = [
  INTERLEAVED,
  INTERLEAVED,
  INTERLEAVED,
  INTERLEAVED,
  // "Discard" has to wait for the save of the later answer, and the tab is reloaded before it is carried out.
  [
    ...INTERLEAVED,
    leave(0),
    open(0, 'old'),
    discard(0),
    request('is answered', 0.5),
    reload(0),
    request('is answered'),
    request('is answered'),
  ],
  // The other tab stores just what was typed here first, and what was typed here since goes on top of that.
  [
    open(0),
    open(1),
    answer(0, Q1, { selectedOptionIndices: [0] }),
    pause(0),
    request('is lost'),
    type(0, Q1, 'typed over the option'),
    answer(1, Q1, { selectedOptionIndices: [0] }),
    pause(1),
    request('is answered'),
    pause(0),
    request('is answered'),
    request('is answered'),
  ],
  // The save of a discarded answer finds an empty question, because the round was submitted and opened again.
  [
    open(0),
    type(0, Q1, 'discarded and late'),
    pause(0),
    request('times out'),
    colleagueWrites('in the meantime'),
    refetch(0),
    discard(0),
    colleagueSubmitsAll,
    repair,
    request('arrives'),
  ],
  // An emptied answer and a written one were never stored, and the colleague submits the round.
  [
    colleagueWrites('to be emptied'),
    open(0),
    answer(0, Q1, {}),
    pause(0),
    request('is lost'),
    type(0, Q2, 'never stored'),
    pause(0),
    request('is lost'),
    leave(0),
    colleagueSubmitsAll,
    open(0),
  ],
  // This browser does not write the answer, says so, and the tab is reloaded.
  [open(0), { do: 'browser fails', at: 'write' }, type(0, Q1, 'not written'), reload(0)],
  [open(0), type(0, Q1, 'only in this browser'), { do: 'sign out', tab: 0 }],
  // Typed and submitted at once, over an answer that the page has not heard of.
  [
    open(0),
    colleagueWrites('nobody has seen this'),
    type(0, Q1, 'submitted at once'),
    { do: 'submit', tab: 0, all: true, stay: false },
    request('is answered'),
  ],
  [
    open(0),
    type(0, Q1, 'stored and submitted'),
    pause(0),
    request('is answered'),
    colleagueSubmitsAll,
    repair,
  ],
  // What a version before this RFC left in the browser.
  [{ do: 'old array', round: 0, texts: ['kept from before', 'this one too'] }, open(0)],
  [{ do: 'old array', round: 0, texts: ['kept from before', ''] }, open(0), pause(0), open(1)],
  // Stored, and only the answer got lost: once alone, once with an earlier save that may still arrive.
  [
    open(0),
    type(0, Q1, 'stored after all'),
    pause(0),
    request('loses its answer'),
    leave(0),
    open(0),
  ],
  [
    open(0),
    type(0, Q1, 'may still arrive'),
    pause(0),
    request('times out'),
    type(0, Q1, 'stored after all'),
    pause(0),
    request('loses its answer', 0.5),
    leave(0),
    open(0),
  ],
  // Refused, and the user comes back to it.
  [
    open(0),
    colleagueWrites('came first'),
    type(0, Q1, 'refused'),
    pause(0),
    request('is answered'),
    leave(0),
    open(0),
  ],
  // Submitted and opened again. While the page gets the round, the colleague stores a draft.
  [
    open(0),
    colleagueSubmitsAll,
    type(0, Q1, 'typed too late'),
    pause(0),
    request('is answered'),
    repair,
    request('is being read'),
    colleagueWrites('stored in the middle of reading'),
    request('is answered'),
    type(0, Q1, 'typed on no draft'),
    pause(0),
    request('is answered'),
    discard(0),
  ],
  // The colleague's next answer is there, and not on the screen: a key, and "use this answer".
  [
    open(0),
    colleagueWrites('came first'),
    type(0, Q1, 'refused'),
    pause(0),
    request('is answered'),
    colleagueWrites('came second'),
    refetch(0),
    lateKey(0, 'typed on the first'),
    pause(0),
    request('is answered'),
    colleagueWrites('came third'),
    refetch(0),
    lateUse(0),
    request('is answered'),
  ],
  [],
]

// ---------------------------------------------------------------------------
// Chance
// ---------------------------------------------------------------------------

type Random = () => number

/** Mulberry32: a seed gives the same numbers on every machine. */
function numbersOf(seed: number): Random {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

/** `newText` never gives the same text twice. */
type Make = (random: Random, newText: (kind: string) => string) => WalkEvent

const someTab = (random: Random): TabId => (random() < 0.6 ? 0 : 1)
const someRound = (random: Random): RoundId => (random() < 0.92 ? 0 : 1)
const someQuestion = (random: Random): QuestionId => (random() < 0.7 ? Q1 : Q2)
const someCache = (random: Random): 'new' | 'old' => (random() < 0.6 ? 'new' : 'old')

function someAnswer(random: Random, newText: (kind: string) => string): Partial<ClarifyDraftValue> {
  const kind = random()
  if (kind < 0.72) return { customText: newText('text') }
  if (kind < 0.86) return { selectedOptionIndices: [random() < 0.5 ? 0 : 1] }
  // A note without an answer is an answer in the mind map.
  if (kind < 0.93) return { decision: { rationale: newText('note') } }
  return {}
}

const fate =
  (what: Fate): Make =>
  (random) => ({ do: 'request', what, pick: random() })

/** How often each event comes, compared with the others. */
const EVENTS: readonly (readonly [weight: number, make: Make])[] = [
  [
    16,
    (random, newText) => ({
      do: 'type',
      tab: someTab(random),
      question: someQuestion(random),
      click: random() < 0.6,
      answer: someAnswer(random, newText),
      late: random() < 0.1,
    }),
  ],
  [
    3,
    (random) => ({
      do: 'type back',
      tab: someTab(random),
      question: someQuestion(random),
      pick: random(),
    }),
  ],
  [14, (random) => ({ do: 'pause', tab: someTab(random), all: random() < 0.6 })],
  [1.5, (random) => ({ do: 'wait', tab: someTab(random) })],
  [5, fate('arrives')],
  [2, fate('is being read')],
  [13, fate('is answered')],
  [2, fate('loses its answer')],
  [2, fate('is lost')],
  [2.5, fate('times out')],
  [
    2.5,
    (random) => ({
      do: 'request',
      what: 'fails',
      pick: random(),
      status: [503, 503, 401, 403, 404][Math.floor(random() * 5)],
    }),
  ],
  [4, (random) => ({ do: 'leave', tab: someTab(random) })],
  [
    12,
    (random) => ({
      do: 'open',
      tab: someTab(random),
      round: someRound(random),
      cache: someCache(random),
    }),
  ],
  [2, (random) => ({ do: 'reload', tab: someTab(random) })],
  [7, (random) => ({ do: 'refetch', tab: someTab(random), pick: random() })],
  [
    8,
    (random) => ({
      do: 'press',
      tab: someTab(random),
      use: random() < 0.5,
      pick: random(),
      late: random() < 0.1,
    }),
  ],
  [2, (random) => ({ do: 'retry', tab: someTab(random), what: 'server' })],
  [1, (random) => ({ do: 'retry', tab: someTab(random), what: 'browser' })],
  [1, (random) => ({ do: 'retry', tab: someTab(random), what: 'read' })],
  [1, (random) => ({ do: 'discard changes', tab: someTab(random) })],
  [
    2,
    (random) => ({
      do: 'submit',
      tab: someTab(random),
      all: random() < 0.5,
      stay: random() < 0.3,
    }),
  ],
  [3, (random) => ({ do: 'answer the question', tab: someTab(random), anyway: random() < 0.6 })],
  [
    2.5,
    (random) => ({
      do: 'colleague',
      what: 'looks',
      round: someRound(random),
      question: Q1,
      text: '',
    }),
  ],
  [
    5,
    (random, newText) => ({
      do: 'colleague',
      what: random() < 0.85 ? 'writes' : 'clears',
      round: someRound(random),
      question: someQuestion(random),
      text: newText('colleague'),
    }),
  ],
  [
    0.8,
    (random, newText) => ({
      do: 'colleague submits',
      round: someRound(random),
      question: random() < 0.5 ? null : someQuestion(random),
      text: newText('colleague'),
    }),
  ],
  [0.5, (random) => ({ do: 'close the round', round: someRound(random) })],
  // Nothing happens in a closed round, so it does not stay closed for long.
  [5, (random) => ({ do: 'repair', round: someRound(random) })],
  [2, (random) => ({ do: 'browser fails', at: random() < 0.7 ? 'write' : 'read' })],
  [1, (random) => ({ do: 'other account', round: someRound(random), cache: someCache(random) })],
  [0.5, (random) => ({ do: 'sign out', tab: someTab(random) })],
  [
    1,
    (random) => ({
      do: 'server clock',
      to: (['stand still', 'run', 'go back'] as const)[Math.floor(random() * 3)]!,
    }),
  ],
]

const ALL_WEIGHTS = EVENTS.reduce((sum, [weight]) => sum + weight, 0)

function eventsOf(seed: number): WalkEvent[] {
  const random = numbersOf(seed)
  let texts = 0
  const newText = (kind: string): string => `${kind} ${(texts += 1)}`
  const events = [...BEGINNINGS[seed % BEGINNINGS.length]!]
  while (events.length < STEPS) {
    let left = random() * ALL_WEIGHTS
    const [, make] = EVENTS.find(([weight]) => (left -= weight) < 0) ?? EVENTS[0]!
    events.push(make(random, newText))
  }
  return events
}

// ---------------------------------------------------------------------------
// Walking
// ---------------------------------------------------------------------------

interface Walked {
  readonly failure: WalkFailure | null
  /** How many of the events were played. */
  readonly steps: number
  readonly passed: Readonly<Record<Exemption, number>>
  readonly stored: unknown
}

async function walk(events: readonly WalkEvent[], options?: WalkOptions): Promise<Walked> {
  const world = new ClarifyWalk(options)
  let steps = 0
  while (steps < events.length && world.failure === null) {
    await world.play(events[steps]!)
    steps += 1
  }
  if (world.failure === null) await world.finish()
  const { failure, passed, stored } = world
  return { failure, steps, passed, stored }
}

/** Leaves out one event after the other, from the last to the first, as long as the same check fails. */
async function shorten(
  events: readonly WalkEvent[],
  check: WalkFailure['check'],
): Promise<readonly WalkEvent[]> {
  const until = performance.now() + 60_000
  let short = events
  for (let index = events.length - 1; index >= 0 && performance.now() < until; index -= 1) {
    if (index >= short.length) continue
    const rest = [...short.slice(0, index), ...short.slice(index + 1)]
    const { failure, steps } = await walk(rest)
    if (failure?.check === check) short = rest.slice(0, steps)
  }
  return short
}

async function report(
  seed: number,
  events: readonly WalkEvent[],
  { check, message }: WalkFailure,
): Promise<string> {
  const short = await shorten(events, check)
  const { failure } = await walk(short)
  return [
    `Seed ${seed}, event ${events.length}: ${check}: ${message}`,
    `${short.length} of the events are enough for ${failure?.check}: ${failure?.message}`,
    ...short.map((event) => JSON.stringify(event)),
  ].join('\n')
}

/** The row of the table in design §4 that gives this answer. */
function rowOf(
  { edit, from, server }: unconfirmed.UnconfirmedInput,
  next: unconfirmed.UnconfirmedNext,
): number {
  if (next.do === 'forget') return 1
  if (next.do === 'read-only') return 2
  const version = server.state === 'draft' ? server.updatedAt : null
  const isNewer = version !== null && (edit.base === null || version > edit.base)
  if (from === 'round' && !isNewer) return 3
  if (next.do === 'settled') return 4
  const held =
    server.state === 'draft'
      ? server.answer
      : unconfirmed.emptyClarifyAnswer(edit.answer.questionId)
  if (answersEqual(edit.answer, held)) return 5
  if (edit.refused) return 6
  return next.do === 'send' ? 7 : 8
}

describe('RFC-750 a random walk over the clarify answers', () => {
  test(
    `${SEEDS} walks of ${STEPS} events`,
    async () => {
      const passed = Object.fromEntries(EXEMPTIONS.map((one) => [one, 0])) as Record<
        Exemption,
        number
      >
      const rows = new Set<number>()
      let isReopening = false
      const decide = unconfirmed.decideUnconfirmed
      const table = vi.spyOn(unconfirmed, 'decideUnconfirmed').mockImplementation((input) => {
        const next = decide(input)
        // What the checks open to look at it does not count.
        if (!isReopening) rows.add(rowOf(input, next))
        return next
      })
      const onReopening = (running: boolean): void => {
        isReopening = running
      }

      let failed: Parameters<typeof report> | null = null
      try {
        const end = FIRST_SEED + SEEDS
        for (let seed = FIRST_SEED; seed < end && failed === null; seed += 1) {
          const events = eventsOf(seed)
          const walked = await walk(events, { onReopening })
          table.mockClear()
          for (const one of EXEMPTIONS) passed[one] += walked.passed[one]
          if (walked.failure !== null)
            failed = [seed, events.slice(0, walked.steps), walked.failure]
        }
      } finally {
        table.mockRestore()
      }
      if (failed !== null) throw new Error(await report(...failed))
      // More walks than usual are for the record (plan §5).
      if (SEEDS > 20) console.info(`Let through in ${SEEDS} walks: ${JSON.stringify(passed)}`)

      expect([...rows].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      // What is let through has to happen, or else the walk does not get that far.
      expect(EXEMPTIONS.filter((one) => passed[one] === 0)).toEqual([])
    },
    // Two minutes to find the shortest sequence when one fails.
    120_000 + SEEDS * 6_000,
  )

  test('the same events lead to the same end', async () => {
    const events = eventsOf(1)
    expect(await walk(events)).toEqual(await walk(events))
  })

  describe('the checks notice', () => {
    test('a save that does not name the version it was typed on', async () => {
      const events = [...INTERLEAVED, request('is answered', 0.5)]
      const { failure } = await walk(events, { fault: 'saves without a condition' })
      expect(failure?.check).toBe('P2')
    })

    test('a browser that says "written" and keeps nothing', async () => {
      const { failure } = await walk(INTERLEAVED, { fault: 'browser that keeps nothing' })
      expect(failure?.check).toBe('P1')
    })

    test('an answer that is sent again after it was refused', async () => {
      const decide = unconfirmed.decideUnconfirmed
      const table = vi.spyOn(unconfirmed, 'decideUnconfirmed').mockImplementation((input) => {
        const { server } = input
        const next = decide(input)
        if (next.do !== 'ask' || server.state !== 'draft') return next
        return { do: 'send', on: server.updatedAt }
      })
      try {
        const { failure } = await walk([...INTERLEAVED, request('is answered', 0.5)])
        expect(failure?.check).toBe('refused')
      } finally {
        table.mockRestore()
      }
    })
  })
})
