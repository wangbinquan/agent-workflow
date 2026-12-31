// RFC-751 — a loop that has finished goes on in the round it stopped in when a person gives a question to a node in it. If
// its exit condition does not hold any more, it goes round again, and its rounds are counted anew from that round: one that
// had finished in its last round would otherwise fail the task over a question. A loop that may end with its rounds used
// up does not get any more of them.
//
// A loop in another one does not go on when that one goes round: it begins anew, and nothing counts that was approved or
// done in it in the round before.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import {
  ask,
  ASK,
  ASKED,
  ASKED_TOO,
  DONE,
  say,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { adds, LISTS, wrapperScenes, type Plan, type Scene } from './helpers/wrapperScenes'

const NO = say('no')
const OUT_OF_ROUNDS = 'wrapper-loop rounds exhausted after 3 iterations'

/** loop{fixer → judge} → asker: the loop ends when the judge is content. */
const upTo = (max: number, more: { goesOnAnyway?: boolean; asks?: string[] } = {}): Plan => ({
  agents: {
    fixer: { req: 'in', left: '{{__clarify_remaining__}}' },
    judge: { fix: 'fixer' },
    asker: { verdict: 'rounds' },
  },
  loop: {
    rounds: {
      nodes: ['fixer', 'judge'],
      max,
      until: 'judge',
      ...(more.goesOnAnyway === undefined ? {} : { goesOnAnyway: more.goesOnAnyway }),
    },
  },
  asks: ['asker', ...(more.asks ?? [])],
})
/** In which rounds the judge spoke, counted from 1. */
const rounds = async (f: Scene) => (await f.all('judge')).map((run) => run.iteration + 1)
const causes = async (f: Scene) => await f.runs('rounds')

describeEachProvider('RFC-751 a finished loop goes on', (provider) => {
  const scene = wrapperScenes(provider)
  const judged = (...judge: Step[]) => ({ fixer: [say('fix')], judge, asker: [ASK, DONE] })

  describe('without a word that it may end with its rounds used up', () => {
    test.each([
      [
        'in the round it stopped in, when the judge is content at once',
        3,
        [NO, DONE, DONE],
        [1, 2, 2],
      ],
      [
        'once more round, although it had finished in its last one',
        2,
        [NO, DONE, NO, DONE],
        [1, 2, 2, 3],
      ],
    ] as const)(
      '%s',
      async (_, max, judge, expected) => {
        const f = await scene(upTo(max), judged(...judge))
        await f.hand('fixer')
        await f.shows({ rounds: ['done wrapper-init: ready', 'done wrapper-goes-on: ready'] })
        expect(await rounds(f)).toEqual([...expected])
      },
      TURNS_LIMIT,
    )

    test(
      'up to its limit counted from the round it stopped in; then the task fails, and only the loop as a whole starts again',
      async () => {
        const f = await scene(upTo(2), judged(NO, DONE, NO, NO, DONE))
        await f.hand('fixer')
        expect(await rounds(f)).toEqual([1, 2, 2, 3])
        expect(await f.task()).toMatchObject({ status: 'failed', errorSummary: OUT_OF_ROUNDS })
        expect(await causes(f)).toEqual([
          'rounds#0 done wrapper-init',
          'rounds#0 exhausted wrapper-goes-on',
        ])
        // The question is told in every round from then on. What is left to ask is not counted from the loop's rounds.
        await f.shows({
          task: 'failed',
          fixer: [
            'req=x left=',
            'req=x left=',
            'req=x left=1 | Which database?',
            'req=x left=2 | Which database?',
          ],
        })

        const before = f.turns()
        await f.goOn()
        expect(f.turns()).toEqual(before)
        expect((await f.task()).status).toBe('failed')
        await expect(f.addQuestion('fixer', 'Name it b.')).rejects.toMatchObject({
          code: 'task-question-target-will-not-rerun',
        })

        await f.retry('rounds', 'with what follows')
        expect(await rounds(f)).toEqual([1, 2, 2, 3, 1])
        expect((await f.task()).status).toBe('done')
      },
      TURNS_LIMIT,
    )

    test(
      'no further for having waited for a person on the way',
      async () => {
        const f = await scene(upTo(2, { asks: ['fixer'] }), {
          fixer: [say('fix'), ask('Which one?'), say('fix'), ask('And now?'), say('fix')],
          judge: [DONE, NO],
          asker: [ASK, DONE],
        })
        await f.hand('fixer')
        await f.answer('continue', 'Which one?')
        await f.goOn()
        await f.answer('continue', 'And now?')
        await f.goOn()
        expect(await rounds(f)).toEqual([1, 1, 2])
        expect(await f.task()).toMatchObject({
          status: 'failed',
          errorSummary: 'wrapper-loop rounds exhausted after 2 iterations',
        })
        expect(await causes(f)).toEqual([
          'rounds#0 done wrapper-init',
          'rounds#0 exhausted wrapper-goes-on',
        ])
      },
      TURNS_LIMIT,
    )
  })

  test(
    'one that may end with its rounds used up: what is left of them, and with none left the round it stopped in',
    async () => {
      const f = await scene(upTo(2, { goesOnAnyway: true }), {
        fixer: [say('fix')],
        judge: [DONE, NO],
        asker: [ASK, ask(ASKED_TOO), DONE],
      })
      await f.hand('fixer', ASKED)
      expect(await rounds(f)).toEqual([1, 1, 2])
      await f.hand('fixer', ASKED_TOO)
      expect(await rounds(f)).toEqual([1, 1, 2, 2])
      await f.shows({
        rounds: [
          'done wrapper-init: ready',
          'done wrapper-goes-on: no',
          'done wrapper-goes-on: no',
        ],
      })
    },
    TURNS_LIMIT,
  )

  describe('but it begins anew when the loop around it goes round', () => {
    /** outer{inner{…} → judge}: the judge is content after the second round. */
    const twice = (inner: readonly string[], until: string) => ({
      outer: { nodes: ['inner', 'judge'], max: 3, until: 'judge' },
      inner: { nodes: inner, max: 2, until },
    })
    const JUDGE = { judge: [say('again'), DONE] }

    test(
      'and a person is asked again about a document in it that is made in front of both',
      async () => {
        const f = await scene(
          {
            agents: { writer: { req: 'in' }, worker: { doc: 'check' }, judge: { found: 'inner' } },
            loop: twice(['check', 'worker'], 'worker'),
            reviews: { check: { shows: 'writer' } },
          },
          { writer: [say('doc')], worker: [DONE], ...JUDGE },
        )
        await f.decide('approved')
        await f.shows({ task: 'awaiting_review', turns: 'writer worker judge' })
        await f.decide('approved')
        await f.shows({
          turns: 'writer worker judge worker judge',
          inner: ['done wrapper-init: ready', '#1 done wrapper-init: ready'],
        })
        expect(await f.documents()).toEqual(['doc approved', 'doc approved'])
      },
      TURNS_LIMIT,
    )

    test(
      'and a fan-out in it does every part again',
      async () => {
        const f = await scene(
          {
            agents: {
              writer: { req: 'in' },
              worker: { item: 'fan.item' },
              checker: { over: 'fan' },
              judge: { found: 'inner' },
            },
            fanOut: { fan: { nodes: ['worker'], over: 'writer' } },
            loop: twice(['fan', 'checker'], 'checker'),
          },
          { writer: [say('x')], worker: [adds('v'), adds('w')], checker: [DONE], ...JUDGE },
          { agents: { writer: LISTS } },
        )
        await f.shows({
          turns: 'writer worker checker judge worker checker judge',
          worker: ['item=x', 'item=x'],
          files: 'v w',
        })
      },
      TURNS_LIMIT,
    )
  })
})
