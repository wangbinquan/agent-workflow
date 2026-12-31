// RFC-751 — a person retries a node while a wrapper in the task has finished. A node in that wrapper runs again, and the
// wrapper goes on with it, even when a wrapper around it waits for an answer: the retry used to do nothing until somebody
// had answered. An agent behind the wrapper that may ask a node in it leaves the wrapper alone: the way that its question
// would take is no work to be done again, and a node that has never run is none that was left unfinished.
//
// An open wrapper behind the retried node keeps its run and its round as well. Whether it is open is asked where it stands
// now, not in the body of the retried node. The wrapper itself starts anew when a person retries a run of it that a newer
// one has replaced.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import {
  ask,
  ASK,
  ASKED,
  ASKED_TOO,
  DONE,
  edge,
  say,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { adds, wrapperScenes, type Plan, type Scene } from './helpers/wrapperScenes'

const CRASH: Step = { crash: true }

/** The asker puts its questions to the coder. */
const TO_THE_CODER: Pick<Plan, 'more'> = {
  more: () => ({
    nodes: [{ id: 'gate', kind: 'clarify-cross-agent', title: 'ask the coder' }],
    edges: [
      edge('q1', ['asker', '__clarify__'], ['gate', 'questions']),
      edge('q2', ['gate', 'to_designer'], ['coder', '__external_feedback__']),
      edge('q3', ['gate', 'to_questioner'], ['asker', '__clarify_response__']),
    ],
  }),
}
const ALONE: Plan = {
  ...TO_THE_CODER,
  agents: { coder: { req: 'in' }, asker: { made: 'coder' } },
}
const IN_A_WRAPPER: Plan = {
  ...TO_THE_CODER,
  agents: { coder: { req: 'in' }, asker: { diff: 'box' } },
  git: { box: ['coder'] },
}

describeEachProvider('RFC-751 retry around a finished wrapper', (provider) => {
  // One case syncs the workflow. The service goes on with the task by itself then, with a lease.
  const scene = wrapperScenes(provider, { leased: true })

  describe('a node in it', () => {
    test(
      'the wrapper goes on, and nothing in front of the node runs again',
      async () => {
        const f = await scene(
          {
            agents: {
              planner: { req: 'in' },
              coder: { plan: 'planner' },
              tester: { made: 'coder' },
              audit: { diff: 'box' },
            },
            git: { box: ['coder', 'tester'] },
          },
          {
            planner: [say('plan')],
            coder: [adds('a', 'made 1'), adds('c', 'made 2')],
            tester: [say('fine')],
            audit: [CRASH, DONE],
          },
        )
        await f.retry('coder', 'with what follows')
        await f.shows({
          turns: 'planner coder tester audit coder tester audit',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          tester: ['made=made 1', 'made=made 2'],
          audit: ['diff=a', 'diff=a c'],
        })
      },
      TURNS_LIMIT,
    )

    test.each([
      ['in a finished git wrapper', 'with what follows', { box: ['coder'] }, ['box'], 'box'],
      ['in the loop itself', 'alone', {}, ['coder'], 'coder'],
    ] as const)(
      '%s runs at once, while the loop around it waits for an answer',
      async (_, how, git, first, read) => {
        const f = await scene(
          {
            agents: { coder: {}, asker: { made: read }, fixer: { found: 'asker' } },
            git,
            loop: { desk: { nodes: [...first, 'asker', 'fixer'], max: 4, until: 'fixer' } },
            asks: ['asker'],
          },
          { coder: [adds('a'), adds('b')], asker: [ASK, say('found')], fixer: [DONE] },
        )
        await f.retry('coder', how)
        await f.shows({ task: 'awaiting_human', turns: 'coder asker coder' })
        await f.answer('continue')
        await f.goOn()
        await f.shows({
          turns: 'coder asker coder asker fixer',
          desk: ['done wrapper-init: ready'],
          asker: ['made=a', 'made=a b | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'one with a question of its own that nobody will answer any more runs again as well',
      async () => {
        const f = await scene(
          {
            agents: { coder: { req: 'in' }, asker: { diff: 'box' } },
            git: { box: ['coder'] },
            loop: { desk: { nodes: ['box', 'asker'], max: 3, until: 'asker' } },
            asks: ['coder', 'asker'],
          },
          { coder: [ask(ASKED_TOO), adds('a'), adds('c')], asker: [ASK, DONE] },
        )
        await f.cancel()
        await f.retry('coder', 'alone')
        await f.shows({ task: 'awaiting_human', turns: 'coder coder asker' })
        await f.giveTo('coder')
        await f.answer('continue', ASKED)
        await f.dispatch(...(await f.unsent(ASKED)))
        await f.goOn()
        await f.shows({
          turns: 'coder coder asker coder asker',
          desk: ['done wrapper-init: ready'],
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
        })
      },
      TURNS_LIMIT,
    )
  })

  describe('a node in it, with what follows: an open wrapper that reads from that node', () => {
    /** loop{fixer → judge} → loop{asker → helper}: the second loop takes the judge's word straight from inside the first. */
    const READS_FROM_INSIDE = {
      agents: {
        fixer: { req: 'in' },
        judge: { fix: 'fixer' },
        asker: { verdict: 'desk.verdict' },
        helper: { found: 'asker' },
      },
      loop: {
        rounds: { nodes: ['fixer', 'judge'], max: 3, until: 'judge' },
        desk: { nodes: ['asker', 'helper'], max: 4, until: 'helper' },
      },
      takes: { desk: { verdict: 'judge' } },
      asks: ['asker'],
    } as const satisfies Plan
    const JUDGE = { fixer: [say('fix')], judge: [DONE] }

    test(
      'goes on in its round',
      async () => {
        const f = await scene(READS_FROM_INSIDE, {
          ...JUDGE,
          asker: [say('look again'), ASK, say('fine')],
          helper: [say('fixed'), DONE],
        })
        await f.cancel()
        await f.retry('judge', 'with what follows')
        await f.shows({
          turns: 'fixer judge asker helper asker judge asker helper',
          desk: ['done wrapper-init: ready'],
        })
        expect((await f.runs('asker')).slice(1)).toEqual([
          'asker#1 done initial',
          'asker#1 failed retry-node-cascade',
          'asker#1 done revival',
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'goes on, in the second round of a loop around both',
      async () => {
        const f = await scene(
          {
            ...READS_FROM_INSIDE,
            agents: { ...READS_FROM_INSIDE.agents, closer: { over: 'desk' } },
            loop: {
              ...READS_FROM_INSIDE.loop,
              outer: { nodes: ['rounds', 'desk', 'closer'], max: 3, until: 'closer' },
            },
          },
          { ...JUDGE, asker: [DONE, ASK, DONE], helper: [DONE], closer: [say('again'), DONE] },
        )
        const round = 'fixer judge asker helper closer'
        await f.shows({ task: 'awaiting_human', turns: `${round} fixer judge asker` })
        await f.cancel()
        await f.retry('judge', 'with what follows')
        await f.shows({
          turns: `${round} fixer judge asker judge asker helper closer`,
          desk: ['done wrapper-init: ready', '#1 done wrapper-init: ready'],
        })
      },
      TURNS_LIMIT,
    )
  })

  test(
    'a failed run of the wrapper that a newer one has replaced: the wrapper starts anew',
    async () => {
      const f = await scene(
        {
          agents: {
            planner: { req: 'in' },
            coder: { plan: 'planner' },
            tester: { made: 'coder' },
            asker: { diff: 'box' },
          },
          git: { box: ['coder', 'tester'] },
          asks: ['asker'],
        },
        {
          planner: [say('plan 1'), say('plan 2')],
          coder: [adds('a'), adds('b'), adds('c'), adds('d')],
          tester: [DONE, CRASH, DONE],
          asker: [ASK, DONE],
        },
      )
      await f.hand('coder')
      await f.retry('planner', 'alone')
      const turns = 'planner coder tester asker coder tester planner coder tester asker'
      const box = ['done wrapper-init: a', 'failed wrapper-goes-on', 'done wrapper-init: a c']
      await f.shows({ turns, box })
      await f.retry('box', 'alone', 1)
      await f.shows({
        turns: `${turns} coder tester asker`,
        box: [...box, 'failed retry-node', 'done wrapper-init: a c d'],
      })
    },
    TURNS_LIMIT,
  )

  describe('an agent behind it that may ask a node in it', () => {
    test.each([
      [
        'has not asked yet; the wrapper has got another node since, which has never run',
        IN_A_WRAPPER,
        [CRASH, CRASH, ASK],
        (f: Scene) =>
          f.sync({
            ...IN_A_WRAPPER,
            agents: { ...IN_A_WRAPPER.agents, late: { made: 'coder' } },
            git: { box: ['coder', 'late'] },
          }),
      ],
      ['has not asked yet, without a wrapper', ALONE, [CRASH, ASK], async () => {}],
      ['waits for an answer', IN_A_WRAPPER, [ASK, ask(ASKED_TOO)], async () => {}],
    ] as const)(
      '%s: nobody else runs again',
      async (_, plan, asker, act) => {
        const f = await scene(plan, { coder: [adds('a')], asker, late: [say('late')] })
        await act(f)
        await f.retry('asker', 'with what follows')
        await f.shows({
          task: 'awaiting_human',
          turns: ['coder', ...asker.map(() => 'asker')].join(' '),
        })
        expect(await f.runs('coder', 'box')).toEqual(
          (plan === ALONE ? ['coder#0'] : ['box#0', 'coder#0']).map(
            (run) => `${run} done ${run.startsWith('box') ? 'wrapper-init' : 'initial'}`,
          ),
        )
      },
      TURNS_LIMIT,
    )

    test(
      'has got its answer: nobody else runs again',
      async () => {
        const f = await scene(IN_A_WRAPPER, {
          coder: [adds('a'), adds('b')],
          asker: [ASK, CRASH, ask(ASKED_TOO)],
        })
        await f.hand('coder')
        await f.shows({ task: 'failed', turns: 'coder asker coder asker' })
        await f.retry('asker', 'with what follows')
        await f.shows({
          task: 'awaiting_human',
          turns: 'coder asker coder asker asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a b'],
        })
      },
      TURNS_LIMIT,
    )
  })
})
