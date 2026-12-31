// A question that is not sent yet holds its node back, and the wrapper around that node stops with it. Until 2026-12-31 that
// wrapper was never taken up again when the question went to a node outside after all: no run in it told of that. The task
// stood at “awaiting human” with nothing left to answer. Without a wrapper it went on. RFC-751 did not bring this about, its
// gate found it. The rule by itself is in dispatch-frontier.test.ts.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import { ASK, ASKED, DONE, TURNS_LIMIT } from './helpers/questionTurns'
import { wrapperScenes, type Plan } from './helpers/wrapperScenes'

/** The person's own questions for the agent in the wrapper. */
const OWN = 'Name it c.'
const OWN_TOO = 'Name the owner.'

/** asker → after, both in a wrapper, and a node beside it. */
const BESIDE = {
  agents: { asker: { req: 'in' }, after: { found: 'asker' }, other: { req: 'in' } },
  git: { desk: ['asker', 'after'] },
  asks: ['asker'],
} as const satisfies Plan
const ROUNDS = { nodes: ['asker', 'after'], max: 2, until: 'after' }

describeEachProvider('an open wrapper in which nobody waits for an answer any more', (provider) => {
  const scene = wrapperScenes(provider)

  /** The asker has its answer and has worked with it. The person's own questions are not sent: they hold it back. */
  async function held(plan: Plan, ...questions: readonly string[]) {
    const f = await scene(plan, {
      asker: [ASK, DONE, DONE],
      after: [DONE],
      other: [DONE, DONE],
    })
    const own: string[] = []
    for (const question of questions) own.push(await f.addQuestion('asker', question))
    await f.answer('continue')
    await f.goOn()
    await f.shows({ task: 'awaiting_human', ran: 'asker asker other' })
    /** One of them goes to the node beside after all, which hears it. */
    const giveAway = async (index: number) => {
      await f.giveTo('other', questions[index])
      await f.dispatch(own[index]!)
      await f.goOn()
      expect((await f.prompts('other')).at(-1)).toContain(questions[index])
    }
    return { ...f, own, giveAway }
  }

  describe('the question for a node in it is given to a node beside it', () => {
    test.each([
      ['a git wrapper', BESIDE, ['desk']],
      ['a loop', { ...BESIDE, git: {}, loop: { desk: ROUNDS } }, ['desk']],
      [
        'a loop in a git wrapper',
        { ...BESIDE, git: { big: ['desk'] }, loop: { desk: ROUNDS } },
        ['big', 'desk'],
      ],
    ] as const)(
      '%s goes on, in the same run',
      async (_, plan, wrappers) => {
        const f = await held(plan, OWN)
        for (const id of wrappers) expect(await f.statuses(id)).toEqual(['awaiting_human'])
        await f.giveAway(0)
        await f.shows({ ran: 'after asker asker other other' })
        for (const id of wrappers) expect(await f.statuses(id)).toEqual(['done'])
      },
      TURNS_LIMIT,
    )
  })

  test(
    'there is another question for the node: the wrapper goes on once that is sent',
    async () => {
      const f = await held(BESIDE, OWN, OWN_TOO)
      await f.giveAway(0)
      await f.shows({ task: 'awaiting_human', ran: 'asker asker other other' })
      await f.dispatch(f.own[1]!)
      await f.goOn()
      await f.shows({ ran: 'after asker asker asker other other' })
      expect((await f.prompts('asker')).at(-1)).toContain(OWN_TOO)
      expect(await f.statuses('desk')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test(
    'the agent in it still waits for its own answer: nothing in it runs before that',
    async () => {
      const f = await scene(BESIDE, { asker: [ASK, DONE], after: [DONE], other: [DONE, DONE] })
      const own = await f.addQuestion('asker', OWN)
      await f.giveTo('other', OWN)
      await f.dispatch(own)
      await f.goOn()
      await f.shows({ task: 'awaiting_human', ran: 'asker other other' })
      expect(await f.openQuestions()).toEqual([ASKED])
      await f.answer('continue')
      await f.goOn()
      await f.shows({ ran: 'after asker asker other other' })
      expect(await f.statuses('desk')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )
})
