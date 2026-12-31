// RFC-751 — a wrapper is still open, because a node in it has asked, and something in front of it is to run again. The
// wrapper stands aside: it brings back what it has changed so far, the node in front sees all of that, and then the wrapper
// goes on, with the same run and in the same round. Such a question used to be refused. Where a rerun in front got through,
// the task ended as "scheduler stalled", or the wrapper started again with its first round and lost what it had done.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { ACTED, ASK, ask, ASKED, ASKED_TOO, DONE, say, TURNS_LIMIT } from './helpers/questionTurns'
import {
  adds,
  IN_ROUND_TWO,
  LOOKS,
  LOOPED,
  wrapperScenes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

/** The person's own question for a node. */
const OWN = 'Name it c.'
/** In which rounds a node ran, counted from 1. */
const rounds = async (f: Scene, nodeId: string) =>
  (await f.all(nodeId)).map((run) => run.iteration + 1)

describeEachProvider('RFC-751 an open wrapper stands aside', (provider) => {
  const scene = wrapperScenes(provider)

  describe('and goes on with the same run, in the same round', () => {
    test.each([
      [
        'a loop behind a git wrapper',
        LOOPED,
        { box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'] },
      ],
      [
        'a loop in a git wrapper of its own',
        { ...LOOPED, git: { box: ['coder'], big: ['desk'] } },
        {
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          big: ['done wrapper-init: f g'],
        },
      ],
      [
        'a loop behind the node, both in the same git wrapper',
        {
          ...LOOPED,
          agents: { ...LOOPED.agents, asker: { diff: 'coder' } },
          git: { big: ['coder', 'desk'] },
        },
        { big: ['done wrapper-init: a c f g'] },
      ],
    ] as const)(
      '%s',
      async (_, plan, wrappers) => {
        const f = await scene(plan, IN_ROUND_TWO)
        await f.hand('coder')
        await f.shows({
          turns: 'coder asker fixer asker coder asker fixer',
          coder: ['req=x', 'req=x | Which database?'],
          desk: ['done wrapper-init: ready'],
          files: 'a c f g',
          ...wrappers,
        })
        // The coder saw what the fixer had changed, and the one that asked got its answer with all of it.
        expect(await f.said('coder')).toEqual(['a', 'a c f'])
        expect(await f.said('asker')).toEqual(['look again', 'a c f'])
        expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
        expect(await rounds(f, 'asker')).toEqual([1, 2, 2])
      },
      TURNS_LIMIT,
    )

    test(
      'both in a loop that is in its second round',
      async () => {
        const f = await scene(
          {
            ...LOOPED,
            agents: { ...LOOPED.agents, judge: { verdict: 'desk' } },
            loop: {
              ...LOOPED.loop,
              rounds: { nodes: ['box', 'desk', 'judge'], max: 4, until: 'judge' },
            },
          },
          {
            coder: [adds('a'), adds('b'), adds('c')],
            asker: [say('fine'), say('look again'), ASK, LOOKS],
            fixer: [adds('d', 'ready'), adds('e', 'fixed'), adds('f', 'ready')],
            judge: [say('once more'), DONE],
          },
        )
        await f.hand('coder')
        await f.shows({
          turns: 'coder asker fixer judge coder asker fixer asker coder asker fixer judge',
          rounds: ['done wrapper-init: ready'],
          box: ['done wrapper-init: a', '#1 done wrapper-init: b', '#1 done wrapper-goes-on: b c'],
          desk: ['done wrapper-init: ready', '#1 done wrapper-init: ready'],
        })
        expect(await f.said('coder')).toEqual(['a', 'a b d', 'a b c d e'])
      },
      TURNS_LIMIT,
    )

    test(
      'with a loop in between that has finished',
      async () => {
        const f = await scene(
          {
            agents: {
              coder: { req: 'in' },
              check: { diff: 'box' },
              before: { verdict: 'between' },
              asker: { found: 'before' },
            },
            git: { box: ['coder'], desk: ['before', 'asker'] },
            loop: { between: { nodes: ['check'], max: 2, until: 'check' } },
            asks: ['asker'],
          },
          {
            coder: [adds('a'), adds('c')],
            check: [DONE],
            before: [adds('b'), adds('d')],
            asker: [ASK, DONE],
          },
        )
        await f.hand('coder')
        await f.shows({
          turns: 'coder check before asker coder check before asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          desk: ['done wrapper-init: b d'],
          asker: ['found=a b', 'found=a b c d | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'with a fan-out in it, which has a part for every entry of the new list and does all of them again',
      async () => {
        const f = await scene(
          {
            agents: { coder: { req: 'in' }, auditor: { doc: 'fan.item' }, asker: { over: 'fan' } },
            fanOut: { fan: { nodes: ['auditor'], over: 'box' } },
            git: { box: ['coder'], desk: ['fan', 'asker'] },
            asks: ['asker'],
          },
          {
            coder: [adds('a'), adds('c')],
            auditor: [adds('v'), adds('w'), adds('x')],
            asker: [ASK, DONE],
          },
        )
        await f.hand('coder')
        await f.shows({
          turns: 'coder auditor asker coder auditor auditor asker',
          // What a part has changed the last time is taken back before it is done again: `v` is not there any more.
          desk: ['done wrapper-init: w x'],
          files: 'a c w x',
        })
        // The two parts are done side by side: either can be the first.
        expect([...(await f.look('auditor'))].sort()).toEqual(['doc=a', 'doc=a', 'doc=c'])
      },
      TURNS_LIMIT,
    )

    test(
      'two side by side, one of which goes on waiting for its own answer',
      async () => {
        const f = await scene(
          {
            ...LOOPED,
            agents: {
              ...LOOPED.agents,
              first: { req: 'in' },
              second: { one: 'first', diff: 'box' },
            },
            git: { box: ['coder'], side: ['first', 'second'] },
            asks: ['asker', 'second'],
          },
          { ...IN_ROUND_TWO, first: [adds('h')], second: [ask(ASKED_TOO), adds('k')] },
        )
        await f.hand('coder')
        await f.shows({
          task: 'awaiting_human',
          ran: 'asker asker asker coder coder first fixer fixer second',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          desk: ['done wrapper-init: ready'],
          side: ['awaiting_human wrapper-init'],
        })
        await f.answer('continue', ASKED_TOO)
        await f.goOn()
        await f.shows({
          ran: 'asker asker asker coder coder first fixer fixer second second',
          side: ['done wrapper-init: h k'],
          files: 'a c f g h k',
        })
        // Its folder was made anew when the first of the two went on, so it has not seen what that one did afterwards.
        expect(await f.said('second')).toEqual(['a c f h k'])
      },
      TURNS_LIMIT,
    )
  })

  describe('for whatever runs again in front of it', () => {
    test(
      "a person's own question, as soon as it is sent and not before; the wrapper then waits for its own answer again",
      async () => {
        const f = await scene(LOOPED, IN_ROUND_TWO)
        await f.addQuestion('coder', OWN)
        await f.goOn()
        await f.shows({
          task: 'awaiting_human',
          turns: 'coder asker fixer asker',
          desk: ['awaiting_human wrapper-init'],
          files: 'a',
        })
        await f.dispatch(...(await f.unsent(OWN)))
        await f.goOn()
        await f.shows({
          task: 'awaiting_human',
          turns: 'coder asker fixer asker coder',
          coder: ['req=x', `req=x | ${OWN}`],
          desk: ['awaiting_human wrapper-init'],
          files: 'a c f',
        })
        await f.answer('continue')
        await f.goOn()
        await f.shows({
          turns: 'coder asker fixer asker coder asker fixer',
          desk: ['done wrapper-init: ready'],
          asker: ['diff=a', 'diff=a', 'diff=a c | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'a retry after the task was canceled',
      async () => {
        const f = await scene(LOOPED, IN_ROUND_TWO)
        await f.giveTo('coder')
        await f.answer('continue')
        await f.sendStaged()
        await f.cancel()
        await f.retry('coder', 'alone')
        await f.shows({
          turns: 'coder asker fixer asker coder asker fixer',
          coder: ['req=x', 'req=x | Which database?'],
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          desk: ['done wrapper-init: ready'],
          asker: ['diff=a', 'diff=a', 'diff=a c | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    const PLANNED: Plan = {
      agents: { planner: { req: 'in' }, asker: { plan: 'planner' }, fixer: { found: 'asker' } },
      loop: LOOPED.loop,
      asks: ['asker'],
    }
    // A node keeps no record of what it reads from the loop around it. So nothing but a rerun of its own starts it again.
    const THROUGH_THE_LOOP: Plan = {
      ...PLANNED,
      agents: { ...PLANNED.agents, asker: { plan: 'desk.plan' } },
      takes: { desk: { plan: 'planner' } },
    }
    test.each([
      [
        'a question for a plain node, whose edge ends at the node in the wrapper',
        PLANNED,
        (f: Scene) => f.hand('planner'),
      ],
      [
        'a question for a plain node, whose edge ends at the wrapper',
        THROUGH_THE_LOOP,
        (f: Scene) => f.hand('planner'),
      ],
      [
        'a retry of a plain node with what follows, whose edge ends at the wrapper',
        THROUGH_THE_LOOP,
        async (f: Scene) => {
          await f.cancel()
          await f.retry('planner', 'with what follows')
        },
      ],
    ] as const)(
      '%s',
      async (_, plan, act) => {
        const f = await scene(plan, { ...IN_ROUND_TWO, planner: [adds('p'), adds('q')] })
        await act(f)
        await f.shows({
          turns: 'planner asker fixer asker planner asker fixer',
          desk: ['done wrapper-init: ready'],
          files: 'f g p q',
        })
        expect(await f.said('planner')).toEqual(['p', 'f p q'])
        expect(await f.said('asker')).toEqual(['look again', 'f p q'])
        expect(await rounds(f, 'fixer')).toEqual([1, 2])
      },
      TURNS_LIMIT,
    )

    test(
      'a question for the writer of a document, which has to be approved again first',
      async () => {
        const f = await scene(
          {
            ...PLANNED,
            agents: { writer: { req: 'in' }, asker: { doc: 'check' }, fixer: { found: 'asker' } },
            reviews: { check: { shows: 'writer' } },
          },
          { ...IN_ROUND_TWO, writer: [say('doc {{files}}')] },
        )
        await f.decide('approved')
        await f.hand('writer')
        await f.shows({ task: 'awaiting_review', turns: 'writer asker fixer asker writer' })
        await f.decide('approved')
        await f.shows({
          turns: 'writer asker fixer asker writer asker fixer',
          desk: ['done wrapper-init: ready'],
          asker: ['doc=doc', 'doc=doc', 'doc=doc f | Which database?'],
        })
      },
      TURNS_LIMIT,
    )
  })
})

describeEachProvider(
  'RFC-751 a node in the open wrapper is at work when something is sent to a node in front',
  (provider) => {
    const scene = wrapperScenes(provider, { leased: true })
    /** git{coder} → git{asker and slow → judge}: the asker has asked while the slow one is still at work. */
    const whileSlowIsAtWork = async (
      act: (f: Scene) => Promise<void>,
      left: { readonly task: string; readonly desk: readonly string[] },
    ) => {
      const f = await scene(
        {
          agents: {
            coder: { req: 'in' },
            asker: { diff: 'box' },
            slow: { diff: 'box' },
            judge: { found: 'asker', made: 'slow' },
          },
          git: { box: ['coder'], desk: ['asker', 'slow', 'judge'] },
          asks: ['asker'],
        },
        {
          coder: [adds('a'), adds('c'), adds('d')],
          asker: [ASK, LOOKS],
          slow: [{ ...adds('s'), waitFile: ACTED }, adds('t'), adds('u')],
          judge: [DONE],
        },
        { unstarted: true },
      )
      await f.duringTurn(3, async () => {
        await eventually(
          async () => (await f.task()).status,
          (status) => status === 'awaiting_human',
          { what: 'the question is asked', timeoutMs: 30_000 },
        )
        await act(f)
      })
      // The drive has let the slow one finish, and has started nothing more.
      await f.shows({ ...left, ran: 'asker coder slow', files: 'a' })
      return f
    }

    test(
      "the person's own question: the next drive lets the wrapper stand aside, and it asks for its own answer again",
      async () => {
        const f = await whileSlowIsAtWork(
          async ({ addQuestion, dispatch, unsent }) => {
            await addQuestion('coder', OWN)
            await dispatch(...(await unsent(OWN)))
          },
          { task: 'pending', desk: ['interrupted wrapper-init'] },
        )
        await f.goOn()
        await f.shows({
          task: 'awaiting_human',
          ran: 'asker coder coder slow slow',
          coder: ['req=x', `req=x | ${OWN}`],
          desk: ['awaiting_human wrapper-init'],
        })
        await f.hand('coder')
        await f.shows({
          ran: 'asker asker coder coder coder judge slow slow slow',
          coder: ['req=x', `req=x | ${OWN}`, 'req=x | Which database?'],
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c', 'done wrapper-goes-on: a c d'],
          desk: ['done wrapper-init: s t u'],
        })
        expect(await f.said('coder')).toEqual(['a', 'a c s', 'a c d s t'])
      },
      TURNS_LIMIT,
    )

    test(
      'the answer to the question of the wrapper: it waits until that is sent, and then stands aside',
      async () => {
        const f = await whileSlowIsAtWork(
          async ({ giveTo, answer }) => {
            await giveTo('coder')
            await answer('continue')
          },
          { task: 'awaiting_human', desk: ['awaiting_human wrapper-init'] },
        )
        await f.goOn()
        await f.shows({ task: 'awaiting_human', ran: 'asker coder slow' })
        await f.sendStaged()
        await f.goOn()
        await f.shows({
          ran: 'asker asker coder coder judge slow slow',
          coder: ['req=x', 'req=x | Which database?'],
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          desk: ['done wrapper-init: s t'],
        })
        expect(await f.said('coder')).toEqual(['a', 'a c s'])
      },
      TURNS_LIMIT,
    )
  },
)
