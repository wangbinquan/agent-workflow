// RFC-751 — an open wrapper has stood aside, so half of its work lies outside of it. When something fails then, or the task
// is canceled, the wrapper goes on all the same with the run and the round that it was in, whichever way the person starts
// the task again. It used to start with its first round, and the agent that had its answer already asked once more.
//
// It does start anew when the node in front of it is to run once more after the failure. What it had brought back is there
// then, and in its list.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import { ASK, ask, ASKED, ASKED_TOO, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import {
  adds,
  IN_ROUND_TWO,
  LOOPED,
  wrapperScenes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

const CRASH: Step = { crash: true }
/** The fixer fails in the round that the wrapper goes on in. */
const FAILS_LATER = {
  ...IN_ROUND_TWO,
  fixer: [adds('f', 'fixed'), CRASH, adds('g', 'ready')],
}
const UP_TO_THE_FAILURE = 'coder asker fixer asker coder asker fixer'
/** The node in front asks back before it does what it was asked for: the wrapper waits as long as that takes. */
const COMES_BACK = {
  ...IN_ROUND_TWO,
  coder: [adds('a'), ask(ASKED_TOO), adds('c')],
}

describeEachProvider('RFC-751 a failure after a wrapper has stood aside', (provider) => {
  const scene = wrapperScenes(provider)

  test.each(['alone', 'with what follows'] as const)(
    'the task is canceled while the wrapper waits for a node that asks back, and that node is retried %s',
    async (how) => {
      const f = await scene({ ...LOOPED, asks: ['asker', 'coder'] }, COMES_BACK)
      await f.hand('coder')
      await f.shows({
        task: 'awaiting_human',
        turns: 'coder asker fixer asker coder',
        desk: ['pending wrapper-init'],
      })
      await f.cancel()
      await f.retry('coder', how)
      await f.shows({
        turns: 'coder asker fixer asker coder coder asker fixer',
        box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
        desk: ['done wrapper-init: ready'],
        files: 'a c f g',
      })
      expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
    },
    TURNS_LIMIT,
  )

  test(
    'the wrapper is retried while it waits for a node that asks back: it waits on, and goes on in its round',
    async () => {
      const f = await scene({ ...LOOPED, asks: ['asker', 'coder'] }, COMES_BACK)
      await f.hand('coder')
      await f.retry('desk', 'alone')
      const turns = 'coder asker fixer asker coder'
      await f.shows({ task: 'awaiting_human', turns, desk: ['pending wrapper-init'] })
      await f.answer('continue', ASKED_TOO)
      await f.goOn()
      await f.shows({ turns: `${turns} coder asker fixer`, desk: ['done wrapper-init: ready'] })
    },
    TURNS_LIMIT,
  )

  describe('a node in it fails, and the wrapper is taken up where it stopped', () => {
    test.each([
      ['the task is resumed', (f: Scene) => f.goOn()],
      ['the node is retried', (f: Scene) => f.retry('fixer', 'alone')],
      [
        'the node is retried with what follows',
        (f: Scene) => f.retry('fixer', 'with what follows'),
      ],
      ['the wrapper is retried', (f: Scene) => f.retry('desk', 'with what follows')],
    ] as const)(
      'when %s',
      async (_, press) => {
        const f = await scene(LOOPED, FAILS_LATER)
        await f.hand('coder')
        await f.shows({
          task: 'failed',
          turns: UP_TO_THE_FAILURE,
          desk: ['failed wrapper-init'],
        })
        await press(f)
        await f.shows({
          turns: `${UP_TO_THE_FAILURE} fixer`,
          desk: ['done wrapper-init: ready'],
          files: 'a c f g',
        })
        expect((await f.newest('fixer')).iteration).toBe(1)
        // It does not say any more why it had stopped.
        expect((await f.newest('desk')).errorMessage).toBeNull()
      },
      TURNS_LIMIT,
    )

    const IN_ANOTHER: Plan = { ...LOOPED, git: { box: ['coder'], big: ['desk'] } }
    const IN_ONE: Plan = { ...LOOPED, git: { box: ['coder'], big: ['box', 'desk'] } }
    test.each([
      [
        'when the one around it has stood aside as well',
        IN_ANOTHER,
        `${UP_TO_THE_FAILURE} fixer`,
        ['done wrapper-init: f g'],
      ],
      [
        'but not when the one around it had only been open: that starts anew',
        IN_ONE,
        `${UP_TO_THE_FAILURE} coder asker fixer`,
        ['failed wrapper-init', 'done wrapper-init: d g'],
      ],
    ] as const)(
      '%s',
      async (_, plan, turns, big) => {
        const f = await scene(plan, { ...FAILS_LATER, coder: [adds('a'), adds('c'), adds('d')] })
        await f.hand('coder')
        await f.shows({ task: 'failed', turns: UP_TO_THE_FAILURE, big: ['failed wrapper-init'] })
        await f.goOn()
        await f.shows({ turns, big })
      },
      TURNS_LIMIT,
    )
  })

  test(
    'the node in front of it is retried after the failure: it starts anew, with all that it had brought back in its list',
    async () => {
      const f = await scene(
        {
          agents: {
            coder: { req: 'in' },
            first: { req: 'in' },
            asker: { one: 'first', diff: 'box' },
            fixer: { found: 'asker' },
          },
          git: { box: ['coder'], desk: ['first', 'asker', 'fixer'] },
          asks: ['asker'],
        },
        {
          coder: [adds('a'), adds('c'), adds('d')],
          first: [adds('n'), say('nothing more')],
          // What it adds after the wrapper has stood aside is lost with the folder of the failed run.
          asker: [ASK, adds('q'), say('fine')],
          fixer: [CRASH, adds('g')],
        },
      )
      await f.hand('coder')
      await f.shows({
        task: 'failed',
        turns: 'coder first asker coder asker fixer',
        desk: ['failed wrapper-init'],
      })
      await f.retry('coder', 'with what follows')
      await f.shows({
        turns: 'coder first asker coder asker fixer coder first asker fixer',
        box: ['done wrapper-init: a', 'done wrapper-goes-on: a c', 'done wrapper-goes-on: a c d'],
        desk: ['failed wrapper-init', 'done wrapper-init: g n'],
        files: 'a c d g n',
      })
    },
    TURNS_LIMIT,
  )
})
