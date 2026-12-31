// RFC-751 — a git wrapper now does its work in several stretches: up to a question, after it has stood aside, and in a new
// body when a wrapper around it starts anew. What it hands over has to name every file that it has changed itself in all of
// them, and no other. A list with too little lets the audit behind it pass over a change; one with too much makes the audit
// look at the work of others.
import { describe, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { MERGE_AGENT_NAME } from '@/modules/source-control/domain/mergeConflictResolution'

import { describeEachProvider } from './helpers/eachProvider'
import { ACTED, ASK, DONE, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import {
  adds,
  CODED,
  wrapperScenes,
  writes,
  type Plan,
  type Scene,
  type Script,
} from './helpers/wrapperScenes'

const CRASH: Step = { crash: true }
/** The agent that settles merges cannot do it, and a person has to. */
const GIVES_UP: Step = { output: { resolution: 'cannot' } }
/** The answer closes the branch behind it. */
const CLOSED: Step = { output: { 'out" active="false': 'not needed' } }

/** git{coder} → git{first → asker → last}: the second one is open when the asker asks. */
const TWO: Plan = {
  agents: {
    coder: { req: 'in' },
    first: { req: 'in' },
    asker: { one: 'first', diff: 'box' },
    last: { found: 'asker' },
  },
  git: { box: ['coder'], desk: ['first', 'asker', 'last'] },
  asks: ['asker'],
}
/** planner → loop{git{coder} → check} → reader, which asks the planner. */
const ROUNDS = {
  agents: {
    planner: { req: 'in' },
    coder: { plan: 'planner' },
    check: { diff: 'box' },
    reader: { r: 'rounds' },
  },
  git: { box: ['coder'] },
  loop: { rounds: { nodes: ['box', 'check'], max: 4, until: 'check' } },
  asks: ['reader'],
} as const satisfies Plan
const PLANS: Script = { planner: [say('plan 1'), say('plan 2')], reader: [ASK, DONE] }

describeEachProvider('RFC-751 what a git wrapper lists', (provider) => {
  const scene = wrapperScenes(provider)

  describe('that has stood aside', () => {
    test.each(['as today', 'by version 0.20.1'] as const)(
      'what it changed before and after, but not what it put back nor what the node in front of it changed; stored %s',
      async (stored) => {
        const f = await scene(TWO, {
          coder: [adds('a'), writes({ 'c.txt': '1\n', 'l.txt': 'two\n' })],
          first: [writes({ 'l.txt': '1\n', 'r.md': '# other\n' }, 'first')],
          asker: [ASK, DONE],
          last: [writes({ 'm.txt': '1\n', 'r.md': '# r\n' }, 'put it back')],
        })
        if (stored !== 'as today') await f.storedAsBefore('desk')
        await f.hand('coder')
        await f.shows({
          turns: 'coder first asker coder asker last',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c l'],
          desk: ['done wrapper-init: l m'],
          files: 'a c l=two m',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'the same in two repositories',
      async () => {
        const f = await scene(
          TWO,
          {
            // The agents work in the folder of `a`.
            coder: [
              writes({ 'a.txt': '1\n', '../b/b.txt': '1\n' }),
              writes({ 'c.txt': '1\n', '../b/d.txt': '1\n' }),
            ],
            first: [writes({ 'f.txt': '1\n', '../b/g.txt': '1\n' }, 'first')],
            asker: [ASK, DONE],
            last: [writes({ 'l.txt': '1\n', '../b/m.txt': '1\n' }, 'last')],
          },
          { mounts: ['a', 'b'] },
        )
        await f.hand('coder')
        await f.shows({
          box: ['done wrapper-init: a/a b/b', 'done wrapper-goes-on: a/a a/c b/b b/d'],
          desk: ['done wrapper-init: a/f a/l b/g b/m'],
          files: 'a/a a/c a/f a/l b/b b/d b/g b/m',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'and has finished, and starts anew with nothing left to do: what has come out of it before and after',
      async () => {
        const f = await scene(TWO, {
          coder: [adds('a'), adds('c')],
          first: [adds('f', 'first'), say('first')],
          asker: [ASK, DONE],
          last: [adds('l', 'last'), say('last')],
        })
        await f.hand('coder')
        await f.retry('desk', 'alone')
        await f.shows({
          turns: 'coder first asker coder asker last first asker last',
          desk: ['done wrapper-init: f l', 'failed retry-node', 'done wrapper-init: f l'],
          files: 'a c f l',
        })
      },
      TURNS_LIMIT,
    )
  })

  test.each(['as today', 'by version 0.20.1'] as const)(
    'whose merge a person has settled: not what others have changed while it waited for them; stored %s',
    async (stored) => {
      const f = await scene(
        CODED,
        {
          coder: [{ ...writes({ 'a.txt': 'one\n' }), waitFile: ACTED }],
          asker: [DONE],
          [MERGE_AGENT_NAME]: [GIVES_UP],
        },
        { unstarted: true },
      )
      const besideIt = (file: string) => writeFileSync(join(f.worktree, file), 'side\n')
      await f.duringTurn(1, async () => besideIt('a.txt'))
      await f.shows({ task: 'awaiting_human', box: ['awaiting_human wrapper-init'] })
      if (stored !== 'as today') await f.storedAsBefore('box')
      besideIt('b.txt')
      f.settle({ 'a.txt': 'settled\n' })
      await f.goOn()
      await f.shows({ box: ['done wrapper-init: a'], asker: ['diff=a'], files: 'a=settled b=side' })
    },
    TURNS_LIMIT,
  )

  describe('that has changed more after it had stood aside, but that has not come out: the list stays what it was then', () => {
    /** coder → git{maker → asker} → reader. The question goes to the coder. */
    const OPEN = {
      agents: {
        coder: { req: 'in' },
        maker: { made: 'coder' },
        asker: { one: 'maker' },
        reader: { diff: 'desk' },
      },
      git: { desk: ['maker', 'asker'] },
      asks: ['asker'],
    } as const satisfies Plan
    /** Afterwards the maker adds `k` and puts `r.md` back. That is lost, and it is the coder who writes `k` in the end. */
    const PUTS_BACK = {
      coder: [say('1'), say('2'), writes({ 'k.txt': 'of the coder\n' }, '3')],
      maker: [
        writes({ 'm.txt': '1\n', 'r.md': '# other\n' }, 'm 1'),
        writes({ 'k.txt': '1\n', 'r.md': '# r\n' }, 'm 2'),
        say('nothing to change'),
      ],
      asker: [ASK, DONE],
      reader: [DONE],
    } satisfies Script

    test.each([
      [
        'when its last merge has broken off',
        async (f: Scene) => {
          const release = await f.jam(f.worktree)
          return async () => release()
        },
        'diff=r.md m',
      ],
      [
        'when a person was at its last merge, and the task was canceled and the folders are gone',
        async (f: Scene) => {
          writeFileSync(join(f.worktree, 'k.txt'), 'side\n')
          return async () => {
            await f.cancel()
            await f.loseFolders()
          }
        },
        // What nobody else had changed has come out of that merge already: `r.md` is as it was at first.
        'diff=m',
      ],
    ] as const)(
      '%s',
      async (_, act, diff) => {
        const f = await scene(OPEN, {
          ...PUTS_BACK,
          asker: [ASK, { ...DONE, waitFile: ACTED }, DONE],
          [MERGE_AGENT_NAME]: [GIVES_UP],
        })
        await f.giveTo('coder')
        await f.answer('continue')
        await f.sendStaged()
        const { after } = await f.duringTurn(6, async () => ({ after: await act(f) }))
        await after()
        await f.retry('coder', 'with what follows')
        await f.shows({ reader: [diff], files: 'k=of the coder m' })
      },
      TURNS_LIMIT,
    )

    test(
      'when the loop around it, which had stood aside with it, has failed',
      async () => {
        const f = await scene(
          { ...OPEN, loop: { rounds: { nodes: ['desk', 'reader'], max: 2, until: 'reader' } } },
          { ...PUTS_BACK, reader: [CRASH, DONE] },
        )
        await f.hand('coder')
        await f.shows({ task: 'failed', desk: ['done wrapper-init: k m'] })
        await f.retry('coder', 'with what follows')
        await f.shows({ reader: ['diff=k m', 'diff=r.md m'], files: 'k=of the coder m' })
      },
      TURNS_LIMIT,
    )
  })

  describe('whose loop starts anew: the first list there takes in those of the body before', () => {
    const cases: Readonly<Record<string, readonly [Plan, Script, readonly string[]]>> = {
      'of all rounds, the next one is its own again': [
        {
          ...ROUNDS,
          agents: { ...ROUNDS.agents, beside: { r: 'rounds' }, reader: { r: 'beside' } },
        },
        {
          ...PLANS,
          coder: [adds('a'), adds('b'), adds('x'), adds('y')],
          check: [say('more'), DONE, say('more'), DONE],
          beside: [writes({ 'b.txt': 'side\n', 't.txt': '1\n' }), say('nothing more')],
        },
        [
          'done wrapper-init: a',
          '#1 done wrapper-init: b',
          'done wrapper-init: a b x',
          '#1 done wrapper-init: y',
        ],
      ],
      'through two loops': [
        {
          ...ROUNDS,
          agents: { ...ROUNDS.agents, judge: { r: 'rounds' }, reader: { r: 'years' } },
          loop: { ...ROUNDS.loop, years: { nodes: ['rounds', 'judge'], max: 3, until: 'judge' } },
        },
        {
          ...PLANS,
          coder: [adds('a'), adds('b'), adds('c'), say('nothing to do')],
          check: [say('more'), DONE],
          judge: [say('more'), DONE],
        },
        [
          'done wrapper-init: a',
          '#1 done wrapper-init: b',
          'done wrapper-init: c',
          'done wrapper-init: a b c',
        ],
      ],
      'and a loop until nothing changes takes one round more': [
        {
          ...ROUNDS,
          agents: {
            planner: { req: 'in' },
            coder: { plan: 'planner' },
            reader: { r: 'rounds' },
          },
          loop: { rounds: { nodes: ['box'], max: 4, until: 'box', is: '' } },
        },
        { ...PLANS, coder: [adds('a'), say('nothing to do')] },
        [
          'done wrapper-init: a',
          '#1 done wrapper-init: ',
          'done wrapper-init: a',
          '#1 done wrapper-init: ',
        ],
      ],
      'and a loop until something changes is content with the first round': [
        {
          ...ROUNDS,
          agents: {
            planner: { req: 'in' },
            coder: { plan: 'planner' },
            reader: { r: 'rounds' },
          },
          loop: { rounds: { nodes: ['box'], max: 4, until: 'box', is: '*' } },
        },
        { ...PLANS, coder: [say('not yet'), adds('a'), say('nothing to do')] },
        ['done wrapper-init: ', '#1 done wrapper-init: a', 'done wrapper-init: a'],
      ],
      'also when that is in the second round, for it was left out in the first': [
        {
          ...ROUNDS,
          agents: {
            planner: { req: 'in' },
            chooser: { plan: 'planner' },
            coder: { req: 'in' },
            check: { plan: 'planner' },
            reader: { r: 'rounds' },
          },
          loop: { rounds: { nodes: ['chooser', 'box', 'check'], max: 4, until: 'check' } },
          takes: { box: { go: 'chooser' } },
        },
        {
          ...PLANS,
          chooser: [say('go'), CLOSED, say('go')],
          coder: [adds('a'), adds('x')],
          check: [DONE, say('more'), DONE],
        },
        ['done wrapper-init: a', 'skipped branch-skip', '#1 done wrapper-init: a x'],
      ],
    }
    test.each(Object.keys(cases))(
      '%s',
      async (what) => {
        const [plan, script, box] = cases[what]!
        const f = await scene(plan, script, {
          agents: { ...('chooser' in script ? { chooser: { branchPorts: ['out'] } } : {}) },
        })
        await f.hand('planner')
        await f.shows({ box })
      },
      TURNS_LIMIT,
    )
  })

  describe('whose loop starts anew after a failure: what was lost with the folder is not in the list', () => {
    test(
      'when the loop had finished before, and failed when it went on',
      async () => {
        const f = await scene(ROUNDS, {
          ...PLANS,
          coder: [adds('a'), adds('b'), adds('x')],
          check: [DONE, CRASH, DONE],
        })
        await f.hand('coder')
        await f.shows({ task: 'failed' })
        await f.retry('planner', 'with what follows')
        await f.shows({
          rounds: [
            'done wrapper-init: ready',
            'failed wrapper-goes-on',
            'done wrapper-init: ready',
          ],
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a b', 'done wrapper-init: a x'],
          files: 'a x',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'when the loop had stood aside before, and failed when it went on',
      async () => {
        const f = await scene(
          {
            agents: {
              planner: { req: 'in' },
              coder: { plan: 'planner' },
              asker: { diff: 'box' },
              check: { found: 'asker' },
            },
            git: { box: ['coder'] },
            loop: { rounds: { nodes: ['box', 'asker', 'check'], max: 2, until: 'check' } },
            asks: ['asker'],
          },
          {
            planner: [say('plan 1'), say('plan 2'), say('plan 3')],
            coder: [adds('a'), adds('b'), adds('x')],
            asker: [ASK, say('fine')],
            check: [CRASH, DONE],
          },
        )
        await f.hand('planner')
        await f.shows({ task: 'failed', rounds: ['failed wrapper-init'] })
        await f.retry('planner', 'with what follows')
        await f.shows({
          rounds: ['failed wrapper-init', 'done wrapper-init: ready'],
          box: ['done wrapper-init: a', 'done wrapper-init: a b', 'done wrapper-init: a x'],
          files: 'a x',
        })
      },
      TURNS_LIMIT,
    )
  })
})
