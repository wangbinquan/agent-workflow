// RFC-751 — a node fails in a wrapper that had finished and goes on. Whatever the person presses then, the wrapper is taken
// up where it stopped: the node that was asked has heard its question and has changed files that lie only in the folder of
// this run. The wrapper behind it that has stood aside keeps its run and its rounds as well. A wrapper that failed used to
// start anew every time, and both were lost.
//
// It does start anew where nothing leads on: a node in front of it has run again, or a loop in it has used up its rounds.
// So does one that fails in its first run. Nothing that was approved or done in the body before counts in the new one.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import { ASK, ASKED, DONE, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import {
  adds,
  CODED,
  LISTS,
  LOOKS,
  LOOPED,
  wrapperScenes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

const CRASH: Step = { crash: true }

/** git{coder → tester} → loop{asker → fixer}. The question comes up in the second round of the loop. */
const TESTED: Plan = {
  ...LOOPED,
  agents: { ...LOOPED.agents, tester: { made: 'coder' } },
  git: { box: ['coder', 'tester'] },
}
const EDGE_TO_THE_LOOP: Plan = {
  ...TESTED,
  agents: { ...TESTED.agents, asker: { diff: 'desk.diff' } },
  takes: { desk: { diff: 'box' } },
}

describeEachProvider('RFC-751 a wrapper that has gone on fails', (provider) => {
  const scene = wrapperScenes(provider)

  describe('and is taken up where it stopped, with the loop behind it that has stood aside', () => {
    test.each([
      [
        'the task is resumed, after the hourly clean-up',
        TESTED,
        async (f: Scene) => {
          expect(await f.cleanUp()).toMatchObject({ scanned: 1, removed: 0 })
          await f.goOn()
        },
      ],
      [
        'the wrapper is retried with what follows',
        TESTED,
        (f: Scene) => f.retry('box', 'with what follows'),
      ],
      [
        'the node is retried, the edge from the wrapper ending at the loop',
        EDGE_TO_THE_LOOP,
        (f: Scene) => f.retry('tester', 'alone'),
      ],
      [
        'the wrapper is retried with what follows, the edge from it ending at the loop',
        EDGE_TO_THE_LOOP,
        (f: Scene) => f.retry('box', 'with what follows'),
      ],
    ] as const)(
      '%s',
      async (_, plan, press) => {
        const f = await scene(plan, {
          coder: [adds('a', 'made 1'), adds('c', 'made 2')],
          tester: [say('fine'), CRASH, say('fine')],
          asker: [say('look again'), ASK, LOOKS],
          fixer: [adds('f', 'fixed'), adds('g', 'ready')],
        })
        await f.hand('coder')
        await f.shows({
          task: 'failed',
          turns: 'coder tester asker fixer asker coder tester',
          box: ['done wrapper-init: a', 'failed wrapper-goes-on'],
          desk: ['pending wrapper-init'],
        })
        await press(f)
        await f.shows({
          turns: 'coder tester asker fixer asker coder tester tester asker fixer',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          coder: ['req=x', 'req=x | Which database?'],
          tester: ['made=made 1', 'made=made 2', 'made=made 2'],
          desk: ['done wrapper-init: ready'],
          files: 'a c f g',
        })
        expect(await f.said('asker')).toEqual(['look again', 'a c f'])
        expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
      },
      TURNS_LIMIT,
    )
  })

  describe('and starts anew', () => {
    test(
      'when a node in front of it has run again; its list is not empty although nothing was changed this time',
      async () => {
        const f = await scene(
          {
            ...CODED,
            agents: {
              planner: { req: 'in' },
              coder: { plan: 'planner' },
              tester: { made: 'coder' },
              asker: { diff: 'box' },
            },
            git: { box: ['coder', 'tester'] },
          },
          {
            planner: [say('plan 1'), say('plan 2')],
            coder: [adds('a', 'made 1'), adds('c', 'made 2'), say('nothing to change')],
            tester: [say('fine'), CRASH, say('fine')],
            asker: [ASK, DONE],
          },
        )
        await f.hand('coder')
        await f.retry('planner', 'alone')
        await f.shows({
          turns: 'planner coder tester asker coder tester planner coder tester asker',
          box: ['done wrapper-init: a', 'failed wrapper-goes-on', 'done wrapper-init: a'],
          coder: ['plan=plan 1', 'plan=plan 1 | Which database?', 'plan=plan 2'],
          asker: ['diff=a', 'diff=a | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'when a loop in it has used up its rounds, and gets through',
      async () => {
        const f = await scene(
          {
            agents: { coder: { req: 'in' }, check: { made: 'coder' }, asker: { diff: 'box' } },
            git: { box: ['rounds'] },
            loop: { rounds: { nodes: ['coder', 'check'], max: 2, until: 'check' } },
            asks: ['asker'],
          },
          {
            coder: [adds('a'), adds('b'), adds('c'), adds('d')],
            check: [DONE, say('no'), say('no'), DONE],
            asker: [ASK, DONE],
          },
        )
        await f.hand('coder')
        expect(await f.task()).toMatchObject({
          status: 'failed',
          errorSummary: 'wrapper-loop rounds exhausted after 2 iterations',
        })
        await f.goOn()
        await f.shows({
          turns: 'coder check asker coder check coder check coder check asker',
          box: ['done wrapper-init: a', 'failed wrapper-goes-on', 'done wrapper-init: a d'],
        })
        expect(await f.runs('rounds')).toEqual([
          'rounds#0 done wrapper-init',
          'rounds#0 exhausted wrapper-goes-on',
          'rounds#0 done wrapper-init',
        ])
      },
      TURNS_LIMIT,
    )
  })

  describe('one that fails in its first run starts anew', () => {
    test(
      'and a person is asked again about a document that they had approved in it',
      async () => {
        const f = await scene(
          {
            agents: { writer: { req: 'in' }, fixer: { doc: 'check' }, reader: { fixed: 'rounds' } },
            loop: { rounds: { nodes: ['check', 'fixer'], max: 3, until: 'fixer' } },
            reviews: { check: { shows: 'writer' } },
          },
          { writer: [say('doc')], fixer: [CRASH, DONE], reader: [DONE] },
        )
        await f.decide('approved')
        await f.shows({ task: 'failed', turns: 'writer fixer' })
        await f.goOn()
        await f.shows({ task: 'awaiting_review', turns: 'writer fixer' })
        await f.decide('approved')
        await f.shows({
          turns: 'writer fixer fixer reader',
          rounds: ['failed wrapper-init', 'done wrapper-init: ready'],
        })
        expect(await f.documents()).toEqual(['doc approved', 'doc approved'])
      },
      TURNS_LIMIT,
    )

    test(
      'and a fan-out in it does every part again, and sums them up again: what they had changed is gone with the folder',
      async () => {
        const f = await scene(
          {
            agents: {
              writer: { req: 'in' },
              worker: { item: 'fan.item' },
              // Of the parts it has only their files: no port says that they were done again.
              total: {},
              checker: { over: 'fan.out' },
            },
            fanOut: { fan: { nodes: ['worker', 'total'], over: 'writer' } },
            git: { box: ['fan', 'checker'] },
          },
          {
            writer: [say('x')],
            worker: [adds('v'), adds('w')],
            total: [LOOKS],
            checker: [CRASH, DONE],
          },
          { agents: { writer: LISTS, total: { role: 'aggregator' } } },
        )
        await f.goOn()
        await f.shows({
          turns: 'writer worker total checker worker total checker',
          worker: ['item=x', 'item=x'],
          checker: ['over=v', 'over=w'],
          box: ['failed wrapper-init', 'done wrapper-init: w'],
          files: 'w',
        })
      },
      TURNS_LIMIT,
    )
  })
})
