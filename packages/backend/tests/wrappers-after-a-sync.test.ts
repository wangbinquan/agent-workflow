// RFC-751 — a workflow is changed, and a person brings a task up to date with it. A wrapper of the task goes on afterwards as
// it would have without that, whatever was changed around it: its nodes keep what they have done, and one that has stood
// aside or has failed is taken up in the round it stopped in. Only when its own structure is another one (which nodes are in
// it, how they are connected, when a loop ends) does it start anew: the old runs do not fit into it any more, and a rerun that
// stands among them would never be started.
//
// The real command brings the task up to date and goes on with it. It raises the revision of the workflow in the task, by which
// the operations of a run are counted: a wrapper that ran again after that used to fail the whole task.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import {
  ASK,
  ask,
  ASKED,
  ASKED_TOO,
  DONE,
  say,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import {
  adds,
  CODED,
  LOOKS,
  LOOPED,
  wrapperScenes,
  type Picture,
  type Plan,
  type Script,
} from './helpers/wrapperScenes'

const CRASH: Step = { crash: true }
const NO = say('no')
const AN_ANSWER = { asker: [ASK, DONE] }

/** planner → git{coder → tester} → asker. */
const PLANNED = {
  ...CODED,
  agents: {
    planner: { req: 'in' },
    coder: { plan: 'planner' },
    tester: { made: 'coder' },
    asker: { diff: 'box' },
  },
  git: { box: ['coder', 'tester'] },
} as const satisfies Plan
/** git{coder → tester} → loop{asker → fixer}. */
const TESTED = {
  ...LOOPED,
  agents: { ...LOOPED.agents, tester: { made: 'coder' } },
  git: { box: ['coder', 'tester'] },
} as const satisfies Plan
/** loop{coder → judge} → asker. The loop ends when the judge says the right word. */
const judged = (is: string): Plan => ({
  agents: { coder: { req: 'in' }, judge: { made: 'coder' }, asker: { verdict: 'rounds' } },
  loop: { rounds: { nodes: ['coder', 'judge'], max: 3, until: 'judge', is } },
  asks: ['asker'],
})

describeEachProvider('RFC-751 wrappers after their workflow was synced', (provider) => {
  // The service goes on with the task by itself after a sync, with a lease.
  const scene = wrapperScenes(provider, { leased: true })

  describe('one that had finished goes on, when only the title of a node was changed', () => {
    test.each([
      [
        'a git wrapper',
        CODED,
        { coder: [adds('a'), adds('c')], ...AN_ANSWER },
        {
          turns: 'coder asker coder asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
        },
        ['coder#0 done initial', 'coder#0 done cross-clarify-answer'],
      ],
      [
        'a loop, in the round it stopped in',
        judged('ready'),
        { coder: [say('fix')], judge: [NO, DONE], ...AN_ANSWER },
        {
          turns: 'coder judge coder judge asker coder judge asker',
          rounds: ['done wrapper-init: ready', 'done wrapper-goes-on: ready'],
        },
        ['coder#0 done initial', 'coder#1 done initial', 'coder#1 done cross-clarify-answer'],
      ],
    ] as const satisfies readonly [string, Plan, Script, Picture, readonly string[]][])(
      '%s',
      async (_, plan, script, picture, coder) => {
        const f = await scene(plan, script)
        await f.sync({ ...plan, titles: { asker: 'The auditor' } })
        await f.hand('coder')
        await f.shows(picture)
        expect(await f.runs('coder')).toEqual([...coder])
        expect((await f.prompts('coder')).at(-1)).toContain(ASKED)
      },
      TURNS_LIMIT,
    )
  })

  // The rerun that the question asks for stands in the old body: nobody will ever start it, and it is taken back.
  describe('one that had finished starts anew', () => {
    const plan = (git: Plan['git'], agents: Plan['agents'] = {}): Plan => ({
      agents: { coder: { req: 'in' }, ...agents, asker: { diff: 'box' } },
      git,
      asks: ['asker'],
    })
    const script: Script = { coder: [adds('a'), adds('c')], check: [say('fine')], ...AN_ANSWER }
    const coder = [
      'coder#0 done initial',
      'coder#0 canceled cross-clarify-answer',
      'coder#0 done initial',
    ]
    const intoAnotherWrapper = {
      before: plan({ box: ['coder'] }),
      after: plan({ box: ['new'], new: ['coder'] }),
      script,
      picture: {
        turns: 'coder asker coder asker',
        box: ['done wrapper-init: a', 'done wrapper-init: a c'],
        new: ['done wrapper-init: c'],
      },
      coder,
    }
    interface Case {
      readonly before: Plan
      /** Version 0.20.1 has stored the progress of the wrapper. */
      readonly stored?: 'by version 0.20.1'
      readonly after: Plan
      readonly script: Script
      readonly picture: Picture
      readonly coder: readonly string[]
    }
    test.each([
      [
        'when it has lost a node',
        {
          before: PLANNED,
          after: {
            ...PLANNED,
            agents: { planner: { req: 'in' }, coder: { plan: 'planner' }, asker: { diff: 'box' } },
            git: { box: ['coder'] },
          },
          script: { ...script, planner: [say('plan 1')], tester: [adds('t')] },
          picture: {
            turns: 'planner coder tester asker coder asker',
            box: ['done wrapper-init: a t', 'done wrapper-init: a c t'],
          },
          coder,
        },
      ],
      [
        'when it is a loop that ends with another word',
        {
          before: judged('ready'),
          after: judged('fine'),
          script: { coder: [say('fix')], judge: [NO, DONE, say('fine')], ...AN_ANSWER },
          picture: {
            turns: 'coder judge coder judge asker coder judge asker',
            rounds: ['done wrapper-init: ready', 'done wrapper-init: fine'],
          },
          coder: [
            'coder#0 done initial',
            'coder#1 done initial',
            'coder#1 canceled cross-clarify-answer',
            'coder#0 done initial',
          ],
        },
      ],
      ['when the node was put into a new wrapper in it', intoAnotherWrapper],
      [
        'the same, and version 0.20.1 has stored its progress',
        { ...intoAnotherWrapper, stored: 'by version 0.20.1' },
      ],
      [
        'when the node was put into a new wrapper in it, and had been in another one in it',
        {
          before: plan({ box: ['old'], old: ['coder', 'check'] }, { check: { made: 'coder' } }),
          after: plan(
            { box: ['new', 'old'], new: ['coder'], old: ['check'] },
            { check: { made: 'new' } },
          ),
          script,
          picture: {
            turns: 'coder check asker coder check asker',
            box: ['done wrapper-init: a', 'done wrapper-init: a c'],
            new: ['done wrapper-init: c'],
          },
          coder,
        },
      ],
      [
        'when the node was put into a new wrapper in it, and had been in front of it',
        {
          before: plan({ box: ['check'] }, { check: { made: 'coder' } }),
          after: plan({ box: ['new', 'check'], new: ['coder'] }, { check: { made: 'new' } }),
          script,
          picture: {
            turns: 'coder check asker coder check asker',
            box: ['done wrapper-init: ', 'done wrapper-init: c'],
            new: ['done wrapper-init: c'],
          },
          coder,
        },
      ],
    ] as [string, Case][])(
      '%s',
      async (_, { before, stored, after, ...expected }) => {
        const f = await scene(before, expected.script)
        if (stored !== undefined) await f.storedAsBefore('box')
        await f.sync(after)
        await f.hand('coder')
        await f.shows(expected.picture)
        expect(await f.runs('coder')).toEqual([...expected.coder])
        expect((await f.prompts('coder')).at(-1)).toContain(ASKED)
      },
      TURNS_LIMIT,
    )
  })

  test(
    'one that starts anew shows its document to a person again, although that is made outside of it and was approved',
    async () => {
      const plan = {
        agents: { writer: { req: 'in' }, fixer: { doc: 'check' }, asker: { diff: 'box' } },
        git: { box: ['check', 'fixer'] },
        reviews: { check: { shows: 'writer' } },
        asks: ['asker'],
      } as const satisfies Plan
      const f = await scene(plan, {
        writer: [say('doc')],
        fixer: [adds('a'), adds('b')],
        late: [say('late')],
        ...AN_ANSWER,
      })
      await f.decide('approved')
      await f.sync({
        ...plan,
        agents: { ...plan.agents, late: { made: 'fixer' } },
        git: { box: ['check', 'fixer', 'late'] },
      })
      await f.hand('fixer')
      await f.shows({ task: 'awaiting_review', turns: 'writer fixer asker' })
      await f.decide('approved')
      await f.shows({
        turns: 'writer fixer asker fixer late asker',
        box: ['done wrapper-init: a', 'done wrapper-init: a b'],
      })
      expect(await f.documents()).toEqual(['doc approved', 'doc approved'])
    },
    TURNS_LIMIT,
  )

  // It has not read it. It was taken for one that follows all the same, because it is behind it on the canvas: it got no
  // rerun, nothing was refused, and the task ended although nobody had heard the answer (seen on 2026-12-30, in a built
  // service as well; without a wrapper around the node this is as old as the board).
  describe('a node hears its answer that is sent together with one for what is in front of it since the sync', () => {
    const OWN = 'Name it b.'
    const script: Script = {
      norms: [say('norms 1'), say('norms 2')],
      coder: [adds('a', 'code 1'), adds('c', 'code 2')],
      ...AN_ANSWER,
    }
    const inside = (what: string, coder: Record<string, string>, more: Plan['agents']): Plan => ({
      agents: {
        ...more,
        coder,
        asker: { diff: what === 'no wrapper' ? 'coder' : 'box' },
      },
      ...(what === 'a git wrapper' ? { git: { box: ['coder'] } } : {}),
      ...(what === 'a loop'
        ? { loop: { box: { nodes: ['coder'], max: 3, until: 'coder', is: '*' } } }
        : {}),
      asks: ['asker'],
    })

    describe.each(['a git wrapper', 'a loop', 'no wrapper'])('the node is in %s', (what) => {
      const before = inside(what, { req: 'in' }, {})
      const after = inside(what, { req: 'in', norms: 'norms' }, { norms: { req: 'in' } })
      test.each([
        ['a sync has put it there', before, 'coder asker norms', 'req=x'],
        ['it was there from the start', after, 'norms coder asker', 'req=x norms=norms 1'],
      ] as const)(
        '%s',
        async (_, plan, turns, coder) => {
          const f = await scene(plan, script)
          await f.giveTo('coder')
          await f.answer('continue')
          if (plan === before) await f.sync(after)
          await f.addQuestion('norms', OWN)
          await f.dispatch(...(await f.unsent()))
          await f.goOn()
          const [once, twice] =
            what === 'a git wrapper' ? ['a', 'a c'] : (['code 1', 'code 2'] as const)
          await f.shows({
            turns: `${turns} norms coder asker`,
            norms: ['req=x', `req=x | ${OWN}`],
            coder: [coder, `req=x norms=norms 2 | ${ASKED}`],
            asker: [`diff=${once}`, `diff=${twice} | ${ASKED}`],
          })
        },
        TURNS_LIMIT,
      )
    })

    // The wrapper is new in front of who asked, and the question goes to a node in it.
    describe.each(['a git wrapper', 'no wrapper'])('only the edge is new, from %s', (what) => {
      const drawn = inside(what, { plan: 'planner' }, { planner: { req: 'in' } })
      const { diff } = drawn.agents.asker!
      const asker = { plan: 'planner', diff: diff! }
      const before = { ...drawn, agents: { ...drawn.agents, asker: { plan: 'planner' } } }
      const after = { ...drawn, agents: { ...drawn.agents, asker } }
      test.each([
        ['a sync has drawn it', before],
        ['it was there from the start', after],
      ] as const)(
        '%s',
        async (_, plan) => {
          const f = await scene(plan, { ...script, planner: [say('plan 1')] })
          if (plan === before) await f.sync(after)
          await f.giveTo('coder')
          await f.answer('continue')
          await f.dispatch(...(await f.unsent()))
          await f.goOn()
          const [once, twice] = what === 'a git wrapper' ? ['a', 'a c'] : ['code 1', 'code 2']
          await f.shows({
            ran: 'asker asker coder coder planner',
            coder: ['plan=plan 1', `plan=plan 1 | ${ASKED}`],
            asker: [
              plan === before ? 'plan=plan 1' : `plan=plan 1 diff=${once}`,
              `plan=plan 1 diff=${twice} | ${ASKED}`,
            ],
          })
        },
        TURNS_LIMIT,
      )
    })
  })

  // The second one has read the tester, and that one the coder: both are out of date once the coder has run, whatever the
  // workflow says now. With a rerun of its own it ran beside the coder. Then it should have run once more behind the tester,
  // which nothing does in one drive: the task failed (seen on 2026-12-30).
  test.each(['a git wrapper', 'no wrapper'])(
    'a node hears its answer together with one that a sync has cut off from it, with %s around that one: it runs behind it',
    async (what) => {
      const boxed = what === 'a git wrapper'
      const before = {
        agents: {
          planner: { req: 'in' },
          rules: { plan: 'planner' },
          coder: { rules: 'rules' },
          tester: { made: boxed ? 'box' : 'coder' },
          asker: { tested: 'tester' },
        },
        ...(boxed ? { git: { box: ['coder'] } } : {}),
        asks: ['asker'],
      } satisfies Plan
      const f = await scene(before, {
        planner: [say('plan')],
        rules: [say('rules')],
        coder: [adds('a', 'code 1'), adds('c', 'code 2')],
        tester: [say('tested 1'), say('tested 2')],
        ...AN_ANSWER,
      })
      await f.sync({ ...before, agents: { ...before.agents, tester: { made: 'in' } } })
      const own = 'Name it c.'
      await f.addQuestion('coder', own)
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      await f.shows({
        turns: 'planner rules coder tester asker coder tester asker',
        coder: ['rules=rules', `rules=rules | ${own}`],
        tester: [`made=${boxed ? 'a' : 'code 1'}`, 'made=x'],
        asker: ['tested=tested 1', `tested=tested 2 | ${ASKED}`],
      })
    },
    TURNS_LIMIT,
  )

  // The card said that the wrapper starts over behind it (seen on 2026-12-30).
  describe('a wrapper goes on behind a node that a sync has put in front of it, and the card says that it waits', () => {
    const NORMED = {
      ...CODED,
      agents: { ...CODED.agents, norms: { req: 'in' }, coder: { req: 'in', norms: 'norms' } },
    } as const satisfies Plan
    const script: Script = { coder: [adds('a'), adds('c')], ...AN_ANSWER }
    const said = (reason: string) => ({
      wrapperNodeId: 'box',
      startsOver: null,
      waitsFor: { wrapperNodeId: 'box', reason, nodeId: 'norms' },
      loops: [],
      startsOverWithOthers: null,
    })

    test(
      'that node has a question which is not sent',
      async () => {
        const f = await scene(CODED, { ...script, norms: [say('long names'), say('short names')] })
        await f.sync(NORMED)
        await f.giveTo('coder')
        const its = await f.addQuestion('norms', 'Name it b.')
        expect((await f.announced()).coder?.goesOn).toEqual(said('waits-for-question'))
        await f.answer('continue')
        await f.dispatch(...(await f.unsent(ASKED)))
        await f.goOn()
        await f.shows({ task: 'awaiting_human', turns: 'coder asker norms' })
        await f.dispatch(its)
        await f.goOn()
        await f.shows({
          turns: 'coder asker norms norms coder asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          coder: ['req=x', `req=x norms=short names | ${ASKED}`],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'that node has failed, and runs again when the task goes on',
      async () => {
        const f = await scene(CODED, { ...script, norms: [CRASH, say('short names')] })
        await f.sync(NORMED)
        await f.giveTo('coder')
        expect((await f.announced()).coder?.goesOn).toEqual(said('waits-for-node'))
        await f.answer('continue')
        await f.dispatch(...(await f.unsent()))
        await f.goOn()
        await f.shows({
          turns: 'coder asker norms norms coder asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          coder: ['req=x', `req=x norms=short names | ${ASKED}`],
        })
      },
      TURNS_LIMIT,
    )
  })

  test(
    'a node that was taken out of one that had finished, and has not run there yet: it hears its answer where it is now',
    async () => {
      const f = await scene(CODED, {
        coder: [adds('a', 'made 1'), adds('c', 'made 2')],
        norms: [ask(ASKED_TOO), say('short names')],
        ...AN_ANSWER,
      })
      await f.giveTo('coder')
      await f.sync({
        agents: { norms: { req: 'in' }, coder: { norms: 'norms' }, asker: { made: 'coder' } },
        asks: ['asker', 'norms'],
      })
      // The new node has asked something as well, and so the coder has to wait.
      await f.shows({ task: 'awaiting_human', turns: 'coder asker norms' })
      await f.answer('continue', ASKED)
      await f.dispatch(...(await f.unsent(ASKED)))
      await f.answer('continue', ASKED_TOO)
      await f.goOn()
      await f.shows({
        turns: 'coder asker norms norms coder asker',
        coder: ['req=x', `norms=short names | ${ASKED}`],
        asker: ['diff=a', `made=made 2 | ${ASKED}`],
      })
      // The rerun was left in the wrapper that it had been in, where nobody starts it.
      expect(await f.runs('coder')).toEqual([
        'coder#0 done initial',
        'coder#0 done cross-clarify-answer',
      ])
    },
    TURNS_LIMIT,
  )

  // That node has run later than the wrapper. What counts is what the wrapper has read, and nothing of that is out of date.
  test(
    'a node that was put before one that had finished has run: the wrapper goes on all the same, and the card says so',
    async () => {
      const f = await scene(CODED, {
        coder: [adds('a'), adds('c')],
        norms: [say('short names')],
        ...AN_ANSWER,
      })
      await f.sync({
        ...CODED,
        agents: { ...CODED.agents, norms: { req: 'in' }, coder: { req: 'in', norms: 'norms' } },
      })
      await f.shows({ task: 'awaiting_human', turns: 'coder asker norms' })
      await f.giveTo('coder')
      expect((await f.announced()).coder?.goesOn).toMatchObject({
        wrapperNodeId: 'box',
        startsOver: null,
        waitsFor: null,
      })
      await f.answer('continue')
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      await f.shows({
        turns: 'coder asker norms coder asker',
        box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
      })
      expect((await f.prompts('coder')).at(-1)).toContain('short names')
    },
    TURNS_LIMIT,
  )

  test(
    'a node that was put into one that had finished, and has never run: it gets a question only when one in front of it has',
    async () => {
      const f = await scene(CODED, {
        coder: [adds('a', 'made 1'), adds('c', 'made 2')],
        tester: [say('fine')],
        ...AN_ANSWER,
      })
      await f.sync({
        ...CODED,
        agents: { ...CODED.agents, tester: { made: 'coder' } },
        git: { box: ['coder', 'tester'] },
      })
      await expect(f.giveTo('tester')).rejects.toMatchObject({
        code: 'manual-question-target-never-run',
        details: { nodeId: 'tester' },
      })
      await f.addQuestion('coder', 'Name it c.')
      await f.giveTo('tester')
      await f.answer('continue')
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      await f.shows({
        turns: 'coder asker coder tester asker',
        box: ['done wrapper-init: a', 'done wrapper-init: a c'],
        coder: ['req=x', 'req=x | Name it c.'],
        tester: ['made=made 2 | Which database?'],
      })
    },
    TURNS_LIMIT,
  )

  describe('one that has failed is taken up where it stopped', () => {
    test(
      'with the loop behind it that has stood aside, when only the title of a node was changed',
      async () => {
        const f = await scene(TESTED, {
          coder: [adds('a', 'made 1'), adds('c', 'made 2')],
          tester: [say('fine'), CRASH, say('fine')],
          asker: [say('look again'), ASK, LOOKS],
          fixer: [adds('f', 'fixed'), adds('g', 'ready')],
        })
        await f.hand('coder')
        await f.shows({
          task: 'failed',
          turns: 'coder tester asker fixer asker coder tester',
          desk: ['pending wrapper-init'],
        })
        await f.sync({ ...TESTED, titles: { fixer: 'The one who repairs' } })
        await f.shows({
          turns: 'coder tester asker fixer asker coder tester tester asker fixer',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          desk: ['done wrapper-init: ready'],
          files: 'a c f g',
        })
        expect((await f.all('asker')).map((run) => run.iteration + 1)).toEqual([1, 2, 2])
      },
      TURNS_LIMIT,
    )

    test(
      'although its nodes are told other words, and edges have changed that do not belong to it',
      async () => {
        const f = await scene(PLANNED, {
          planner: [say('plan 1')],
          coder: [adds('a', 'made 1'), adds('c', 'made 2')],
          tester: [say('fine'), CRASH, say('fine')],
          ...AN_ANSWER,
        })
        await f.hand('coder')
        await f.sync({
          ...PLANNED,
          agents: {
            ...PLANNED.agents,
            coder: { plan: 'planner', round: '{{__iteration__}}' },
            tester: { made: 'coder', plan: 'planner' },
            asker: { diff: 'box', again: 'box' },
          },
        })
        await f.shows({
          turns: 'planner coder tester asker coder tester tester asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          tester: ['made=made 1', 'made=made 2', 'made=made 2 plan=plan 1'],
          asker: ['diff=a', 'diff=a c again=a c | Which database?'],
        })
      },
      TURNS_LIMIT,
    )
  })

  describe('one that has failed starts anew', () => {
    test(
      'when it has got another node',
      async () => {
        const f = await scene(PLANNED, {
          planner: [say('plan 1')],
          coder: [adds('a', 'made 1'), adds('c', 'made 2'), adds('d', 'made 3')],
          tester: [say('fine'), CRASH, say('fine')],
          late: [say('late')],
          ...AN_ANSWER,
        })
        await f.hand('coder')
        await f.sync({
          ...PLANNED,
          agents: { ...PLANNED.agents, late: { checked: 'tester' } },
          git: { box: ['coder', 'tester', 'late'] },
        })
        await f.shows({
          turns: 'planner coder tester asker coder tester coder tester late asker',
          box: ['done wrapper-init: a', 'failed wrapper-goes-on', 'done wrapper-init: a d'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'when it is the loop that had stood aside, and may go more rounds now; what it had brought back is there',
      async () => {
        const f = await scene(TESTED, {
          coder: [adds('a'), adds('c')],
          tester: [say('fine')],
          asker: [say('look again'), ASK, LOOKS],
          fixer: [adds('f', 'fixed'), CRASH, adds('g', 'ready')],
        })
        await f.hand('coder')
        await f.shows({ task: 'failed', desk: ['failed wrapper-init'] })
        await f.sync({ ...TESTED, loop: { desk: { ...TESTED.loop.desk, max: 6 } } })
        await f.shows({
          turns: 'coder tester asker fixer asker coder tester asker fixer asker fixer',
          desk: ['failed wrapper-init', 'done wrapper-init: ready'],
          files: 'a c f g',
        })
        expect((await f.all('asker')).map((run) => run.iteration + 1)).toEqual([1, 2, 2, 1])
      },
      TURNS_LIMIT,
    )
  })

  test(
    'a loop that is over may be changed, although one of its runs never ended: that is in a body that was given up',
    async () => {
      const plan = {
        ...LOOPED,
        git: { box: ['coder'], big: ['box', 'desk'] },
      } as const satisfies Plan
      const f = await scene(plan, {
        coder: [adds('a'), CRASH, adds('d')],
        asker: [say('look again'), ASK, LOOKS],
        fixer: [adds('f', 'fixed'), adds('g', 'ready')],
      })
      await f.hand('coder')
      await f.goOn()
      const over = {
        turns: 'coder asker fixer asker coder coder asker fixer',
        desk: ['canceled wrapper-init', 'done wrapper-init: ready'],
      }
      await f.shows(over)
      await f.sync({ ...plan, loop: { desk: { ...plan.loop.desk, max: 6 } } })
      await f.shows(over)
    },
    TURNS_LIMIT,
  )
})
