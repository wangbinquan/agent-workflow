// RFC-751 — a document is sent back, and what is to run again lies in another round than the review itself: in a loop that
// had finished after several rounds, in the loop within the round that the outer one is in, or in front of the review's own
// loop. The decision used to look for it in the round of the review. There it found nothing, or an old round that nobody
// starts any more, and the same document came back unchanged.
//
// Just as much must stay as it is: what a node or another review has done where nobody goes on any more. A rerun written
// there would wait for ever in a task that is done.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import { ASK, DONE, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import { adds, wrapperScenes, type Plan, type Scene } from './helpers/wrapperScenes'

const NO = say('no')
/** The answer closes the branch behind it. */
const CLOSED: Step = { output: { 'out" active="false': 'not needed' } }
/** A document that lists the files its writer sees. */
const DOC = 'doc {{files}}'
/** In which rounds a node ran, counted from 1. */
const rounds = async (f: Scene, nodeId: string) =>
  (await f.all(nodeId)).map((run) => run.iteration + 1)

/** loop{fixer → judge} → writer → review; the fixer runs again when the document is sent back. */
const FIXED: Plan = {
  agents: { fixer: { req: 'in' }, judge: { fix: 'fixer' }, writer: { verdict: 'rounds' } },
  loop: { rounds: { nodes: ['fixer', 'judge'], max: 3, until: 'judge' } },
  reviews: { check: { shows: 'writer', again: ['fixer'] } },
}

describeEachProvider('RFC-751 a document is sent back', (provider) => {
  const scene = wrapperScenes(provider)

  describe('and a node in a finished loop runs again', () => {
    test.each([
      ['third', [NO, NO, DONE], 'fixer judge fixer judge fixer judge writer', 3, 'a b c'],
      ['first', [DONE], 'fixer judge writer', 1, 'a'],
    ] as const)(
      'in the %s round, which was its last; then the document is sent back once more',
      async (_, judge, before, last, made) => {
        const f = await scene(FIXED, {
          fixer: ['a', 'b', 'c', 'd', 'e'].map((name) => adds(name)),
          judge: [...judge, DONE, DONE],
          writer: [say(DOC)],
        })
        await f.shows({ task: 'awaiting_review', turns: before })
        await f.decide('rejected')
        await f.decide('iterated')
        await f.decide('approved')
        await f.shows({
          turns: `${before} fixer judge writer fixer judge writer`,
          rounds: [
            'done wrapper-init: ready',
            'done wrapper-goes-on: ready',
            'done wrapper-goes-on: ready',
          ],
        })
        expect((await rounds(f, 'fixer')).slice(last - 1)).toEqual([last, last, last])
        const [next, then] = last === 3 ? ['d', 'e'] : ['b', 'c']
        expect(await f.documents()).toEqual([
          `doc ${made} rejected`,
          `doc ${made} ${next} iterated`,
          `doc ${made} ${next} ${then} approved`,
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'in the round that the outer loop is in, not in the one before',
      async () => {
        const f = await scene(
          {
            agents: { ...FIXED.agents, closer: { doc: 'check' } },
            loop: {
              ...FIXED.loop,
              outer: { nodes: ['rounds', 'writer', 'check', 'closer'], max: 3, until: 'closer' },
            },
            reviews: FIXED.reviews!,
          },
          {
            fixer: [adds('a'), adds('b'), adds('c'), adds('d')],
            judge: [NO, DONE],
            writer: [say(DOC)],
            closer: [say('again'), DONE],
          },
        )
        await f.decide('approved')
        await f.decide('iterated')
        await f.decide('approved')
        await f.shows({
          turns:
            'fixer judge fixer judge writer closer fixer judge writer fixer judge writer closer',
          outer: ['done wrapper-init: ready'],
          rounds: [
            'done wrapper-init: ready',
            '#1 done wrapper-init: ready',
            '#1 done wrapper-goes-on: ready',
          ],
        })
        expect(await rounds(f, 'fixer')).toEqual([1, 2, 1, 1])
        expect(await f.documents()).toEqual([
          'doc a b approved',
          'doc a b c iterated',
          'doc a b c d approved',
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'in the body of the loop that is there now, although its last run is one that was retried in the body before',
      async () => {
        const f = await scene(
          {
            agents: { ...FIXED.agents, closer: { doc: 'check' } },
            loop: {
              ...FIXED.loop,
              outer: { nodes: ['rounds', 'writer', 'check', 'closer'], max: 3, until: 'closer' },
            },
            reviews: FIXED.reviews!,
          },
          {
            fixer: [adds('a'), adds('b'), adds('c')],
            judge: [DONE],
            writer: [say(DOC)],
            closer: [say('again'), DONE],
          },
        )
        await f.decide('approved')
        // Accepted, and nothing comes of it: the outer loop is past that round.
        await f.retry('fixer', 'alone', 0)
        await f.decide('iterated')
        expect(await f.documents()).toEqual([
          'doc a approved',
          'doc a b iterated',
          'doc a b c pending',
        ])
      },
      TURNS_LIMIT,
    )
  })

  test.each([
    [
      'the document itself is made in front of the loop',
      { writer: { req: 'in' } },
      [],
      ['check', 'closer'],
      { writer: [adds('a', DOC), adds('b', DOC)] },
      'writer closer writer closer',
    ],
    [
      'a plan in front of the loop is made again as well',
      { planner: { req: 'in' }, writer: { plan: 'planner' } },
      ['planner'],
      ['writer', 'check', 'closer'],
      { planner: [adds('a'), adds('b')], writer: [say(DOC)] },
      'planner writer closer writer planner writer closer',
    ],
  ] as const)(
    'by a review in the second round of a loop, and %s: the loop stays in its round',
    async (_, agents, again, nodes, script, turns) => {
      const f = await scene(
        {
          agents: { ...agents, closer: { doc: 'check' } },
          loop: { outer: { nodes, max: 3, until: 'closer' } },
          reviews: { check: { shows: 'writer', again } },
        },
        { ...script, closer: [say('again'), DONE] },
      )
      await f.decide('approved')
      await f.decide('iterated')
      await f.decide('approved')
      await f.shows({ turns, outer: ['done wrapper-init: ready'] })
      expect(await f.documents()).toEqual(['doc a approved', 'doc a iterated', 'doc a b approved'])
    },
    TURNS_LIMIT,
  )

  test(
    'and of the nodes that are to run again one has failed since, and one is on a branch that was not taken',
    async () => {
      const f = await scene(
        {
          agents: {
            coder: { req: 'in' },
            chooser: { made: 'coder' },
            extra: { go: 'chooser' },
            writer: { made: 'coder', more: 'extra' },
          },
          reviews: { check: { shows: 'writer', again: ['coder', 'extra'] } },
        },
        {
          coder: [adds('a'), { crash: true }, adds('b')],
          chooser: [CLOSED],
          extra: [say('never said')],
          writer: [say(DOC)],
        },
        { agents: { chooser: { branchPorts: ['out'] } } },
      )
      await f.retry('coder', 'alone')
      await f.shows({ task: 'awaiting_review', turns: 'coder chooser writer coder' })
      await f.decide('iterated')
      await f.decide('approved')
      await f.shows({ turns: 'coder chooser writer coder coder chooser writer' })
      expect(await f.documents()).toEqual(['doc a iterated', 'doc a b approved'])
      expect((await f.all('extra')).map((run) => run.status)).not.toContain('pending')
    },
    TURNS_LIMIT,
  )

  test(
    'and a node that is to run again is on a branch that this round of the loop does not take: its run of the round before stays',
    async () => {
      const f = await scene(
        {
          agents: {
            chooser: { req: 'in' },
            extra: { go: 'chooser' },
            writer: { req: 'in', more: 'box' },
            closer: { doc: 'check' },
          },
          git: { box: ['extra'] },
          takes: { box: { go: 'chooser' } },
          loop: {
            outer: {
              nodes: ['chooser', 'box', 'writer', 'check', 'closer'],
              max: 3,
              until: 'closer',
            },
          },
          reviews: { check: { shows: 'writer', again: ['extra'] } },
        },
        {
          chooser: [say('go'), CLOSED],
          extra: [adds('a')],
          writer: [say(DOC)],
          closer: [say('again'), DONE],
        },
        { agents: { chooser: { branchPorts: ['out'] } } },
      )
      await f.decide('approved')
      await f.shows({
        task: 'awaiting_review',
        box: ['done wrapper-init: a', '#1 skipped branch-skip'],
      })
      await f.decide('iterated')
      await f.decide('approved')
      await f.shows({ turns: 'chooser extra writer closer chooser writer writer closer' })
      expect(await f.runs('extra')).toEqual(['extra#0 done initial'])
      expect(await f.documents()).toEqual(['doc a approved', 'doc a iterated', 'doc a approved'])
    },
    TURNS_LIMIT,
  )

  describe('by one of two reviews of it: the other one is asked again', () => {
    const REVIEWS = { check1: { shows: 'writer' }, check2: { shows: 'writer' } }
    const DOCS = [say('doc 1'), say('doc 2'), say('doc 3')]

    test(
      'where it waits, and what it had approved before the wrapper around both went on stays approved',
      async () => {
        const f = await scene(
          {
            agents: { writer: { req: 'in' }, asker: { diff: 'box' } },
            git: { box: ['writer', 'check1', 'check2'] },
            reviews: REVIEWS,
            asks: ['asker'],
          },
          { writer: DOCS, asker: [ASK, DONE] },
        )
        const approveBoth = async () => {
          await f.decide('approved', 'check1')
          await f.decide('approved', 'check2')
        }
        await approveBoth()
        await f.hand('writer')
        await f.decide('rejected', 'check1')
        await approveBoth()
        await f.shows({ turns: 'writer asker writer writer asker' })
        expect((await f.all('check2')).map((run) => run.status)).toEqual(['done', 'done'])
        expect((await f.documents()).sort()).toEqual([
          'doc 1 approved',
          'doc 1 approved',
          // What the other one was shown goes back with it.
          'doc 2 rejected',
          'doc 2 rejected',
          'doc 3 approved',
          'doc 3 approved',
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'where it waits, although its last run is one that was retried in the body before',
      async () => {
        const f = await scene(
          {
            agents: { writer: { req: 'in' }, closer: { over: 'inner' } },
            loop: {
              inner: { nodes: ['writer', 'check1', 'check2'], max: 2, until: 'writer', is: '*' },
              outer: { nodes: ['inner', 'closer'], max: 3, until: 'closer' },
            },
            reviews: REVIEWS,
          },
          { writer: DOCS, closer: [say('again'), DONE] },
        )
        await f.decide('approved', 'check1')
        await f.decide('approved', 'check2')
        // Accepted, and nothing comes of it: the outer loop is past that round.
        await f.retry('check2', 'alone', 0)
        await f.decide('rejected', 'check1')
        await f.shows({ task: 'awaiting_review', turns: 'writer closer writer writer' })
        expect((await f.documents()).sort()).toEqual([
          'doc 1 approved',
          'doc 1 approved',
          'doc 2 rejected',
          'doc 2 rejected',
          'doc 3 pending',
          'doc 3 pending',
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'in the new body of a finished loop around it, which starts anew; what it had approved in the old one stays approved',
      async () => {
        const f = await scene(
          {
            agents: { writer: { req: 'in' }, closer: { doc: 'check2' } },
            loop: { inner: { nodes: ['check2', 'closer'], max: 2, until: 'closer' } },
            reviews: REVIEWS,
          },
          { writer: DOCS, closer: [DONE] },
        )
        await f.decide('approved', 'check2')
        await f.decide('rejected', 'check1')
        await f.decide('approved', 'check1')
        await f.decide('approved', 'check2')
        await f.shows({
          turns: 'writer closer writer closer',
          inner: ['done wrapper-init: ready', 'done wrapper-init: ready'],
        })
        expect((await f.all('check2')).map((run) => run.status)).toEqual(['done', 'done'])
      },
      TURNS_LIMIT,
    )
  })

  test(
    'and a whole wrapper runs again: its list stays complete, and it is out of date when what it read is made anew',
    async () => {
      const f = await scene(
        {
          agents: { planner: { req: 'in' }, coder: { plan: 'planner' }, writer: { diff: 'box' } },
          git: { box: ['coder'] },
          reviews: { check: { shows: 'writer', again: ['box'] } },
        },
        {
          planner: [say('plan 1'), say('plan 2')],
          coder: [adds('a'), adds('b'), adds('c')],
          writer: [say(DOC)],
        },
      )
      await f.decide('iterated')
      await f.shows({
        task: 'awaiting_review',
        turns: 'planner coder writer coder writer',
        box: ['canceled wrapper-init: a', 'done review-iterate: a b'],
      })
      await f.retry('planner', 'alone')
      await f.decide('approved')
      await f.shows({
        turns: 'planner coder writer coder writer planner coder writer',
        box: ['canceled wrapper-init: a', 'done review-iterate: a b', 'done wrapper-init: a b c'],
      })
    },
    TURNS_LIMIT,
  )

  test(
    'and a whole wrapper runs again while another document waits in it: that is taken back, and the new one is shown',
    async () => {
      const f = await scene(
        {
          agents: {
            coder: { req: 'in' },
            draft: { made: 'coder' },
            left: { diff: 'box' },
            right: { diff: 'box' },
          },
          git: { box: ['coder', 'draft', 'inner'] },
          reviews: {
            inner: { shows: 'draft' },
            one: { shows: 'left', again: ['box'] },
            two: { shows: 'right', again: ['box'] },
          },
        },
        {
          coder: [adds('a'), adds('b'), adds('c')],
          draft: [say('doc 1'), say('doc 2'), say('doc 3')],
          left: [say('doc left')],
          right: [say('doc right')],
        },
      )
      await f.decide('approved', 'inner')
      await f.decide('iterated', 'one')
      await f.decide('iterated', 'two')
      expect((await f.all('inner')).map((run) => run.status)).toEqual([
        'done',
        'canceled',
        'awaiting_review',
      ])
      await f.decide('approved', 'inner')
      expect((await f.documents()).filter((shown) => /\d/.test(shown))).toEqual([
        'doc 1 approved',
        'doc 2 superseded',
        'doc 3 approved',
      ])
    },
    TURNS_LIMIT,
  )
})
