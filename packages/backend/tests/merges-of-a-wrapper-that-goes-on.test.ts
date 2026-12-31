// RFC-751 — a wrapper brings its changes back more than once now: every time it stands aside, and again when it ends. What
// if somebody else has changed the same place meanwhile, if the merge breaks off, or if the wrapper's folder is gone? Then
// a person's work in the folder of a merge must not be thrown away, the rounds of a loop must not be lost, and nothing may
// wait for a run that nobody goes on with: neither the task for a person nor a person for the task.
//
// The change beside the wrapper is written by the case itself, once the task has stopped, as a node next to the wrapper
// would have left it: with two agents side by side it would be a matter of luck which one comes first.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { MERGE_AGENT_NAME } from '@/modules/source-control/domain/mergeConflictResolution'

import { describeEachProvider } from './helpers/eachProvider'
import { readClarifyRoundFixtures } from './helpers/model'
import {
  ACTED,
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
import {
  adds,
  CODED,
  IN_ROUND_TWO,
  LOOKS,
  LOOPED,
  wrapperScenes,
  writes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

const CRASH: Step = { crash: true }
/** What the merge agent does: it settles a conflict by writing these files, or it leaves it to a person. */
const settles = (files: Readonly<Record<string, string>>): Step => ({
  output: { resolution: 'done' },
  writeFiles: files,
})
const GIVES_UP: Step = { output: { resolution: 'cannot' } }
/** The person's own question for a node. */
const OWN = 'Name it c.'

/** Somebody beside the wrapper writes the file that both change. */
const besideIt = (f: Scene) => writeFileSync(join(f.worktree, 'a.txt'), 'side\n')
const mergeStates = async (f: Scene, ...nodeIds: string[]) =>
  (await Promise.all(nodeIds.map(f.all))).flat().map((run) => run.mergeState)
/** What agents have asked, the oldest first, and what became of it. */
const asked = async (f: Scene) =>
  (await readClarifyRoundFixtures(f.db, { taskId: f.taskId }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map(
      (round) =>
        `${(JSON.parse(round.questions) as { title: string }[])[0]!.title} ${round.status}`,
    )

describeEachProvider('RFC-751 the merges of a wrapper that goes on', (provider) => {
  const scene = wrapperScenes(provider)

  describe('somebody else has changed the same place', () => {
    test(
      'the merge agent settles it, and the node in front sees the settled code',
      async () => {
        const f = await scene(LOOPED, {
          ...IN_ROUND_TWO,
          coder: [writes({ 'a.txt': 'one\n' }), adds('c')],
          fixer: [writes({ 'a.txt': 'fixed\n', 'f.txt': '1\n' }, 'fixed'), adds('g', 'ready')],
          [MERGE_AGENT_NAME]: [settles({ 'a.txt': 'both\n' })],
        })
        besideIt(f)
        await f.hand('coder')
        await f.shows({
          turns: `coder asker fixer asker ${MERGE_AGENT_NAME} coder asker fixer`,
          desk: ['done wrapper-init: ready'],
          files: 'a=both c f g',
        })
        expect(await f.said('coder')).toEqual(['a=one', 'a=both c f'])
      },
      TURNS_LIMIT,
    )

    test(
      'a person is at it: whatever else happens meanwhile, nothing moves and their folder stays as it is',
      async () => {
        const f = await scene(
          {
            ...LOOPED,
            agents: { ...LOOPED.agents, planner: { req: 'in' }, coder: { plan: 'planner' } },
          },
          {
            ...IN_ROUND_TWO,
            planner: [adds('p', 'plan 1'), adds('q', 'plan 2')],
            coder: [writes({ 'a.txt': 'one\n' }), adds('c')],
            fixer: [writes({ 'a.txt': 'fixed\n', 'f.txt': '1\n' }, 'fixed'), adds('g', 'ready')],
            [MERGE_AGENT_NAME]: [GIVES_UP],
          },
        )
        const send = async (nodeId: string, question: string) => {
          await f.addQuestion(nodeId, question)
          await f.dispatch(...(await f.unsent(question)))
          await f.goOn()
        }
        const nothingMoves = async () => {
          await f.shows({
            task: 'awaiting_human',
            turns: `planner coder asker fixer asker ${MERGE_AGENT_NAME}`,
            desk: ['awaiting_human wrapper-init'],
          })
          expect(f.unsettled()).toBe(1)
        }
        besideIt(f)
        await send('coder', 'Name it c.')
        await nothingMoves()
        f.settle({ 'half.txt': '1\n' })
        await f.answer('continue')
        await f.goOn()
        await nothingMoves()
        await send('planner', 'Plan it again.')
        await nothingMoves()

        f.settle({ 'a.txt': 'settled\n' })
        await f.goOn()
        await f.shows({
          turns: `planner coder asker fixer asker ${MERGE_AGENT_NAME} planner coder asker fixer`,
          planner: ['req=x', 'req=x | Plan it again.'],
          coder: ['plan=plan 1', 'plan=plan 2 | Name it c.'],
          desk: ['done wrapper-init: ready'],
          files: 'a=settled c f g half p q',
        })
        expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
      },
      TURNS_LIMIT,
    )

    test(
      'a document in the wrapper is approved while a person is at its merge: that starts nothing in it either',
      async () => {
        const f = await scene(
          {
            agents: {
              coder: { req: 'in' },
              sketch: { req: 'in' },
              writer: { req: 'in' },
              last: { doc: 'inner', diff: 'box' },
            },
            git: { box: ['coder'], desk: ['writer', 'inner', 'last'] },
            reviews: { outer: { shows: 'sketch', again: ['coder'] }, inner: { shows: 'writer' } },
          },
          {
            coder: [adds('b'), adds('c')],
            sketch: [say('doc 1'), say('doc 2')],
            writer: [writes({ 'a.txt': 'desk\n' }, 'doc')],
            last: [adds('k')],
            [MERGE_AGENT_NAME]: [GIVES_UP],
          },
        )
        besideIt(f)
        await f.decide('iterated', 'outer')
        const ran = `${MERGE_AGENT_NAME} coder sketch sketch writer`
        // The other document is there for its next review. It can be decided, although the task shows that a merge waits.
        await f.shows({ task: 'awaiting_human', ran, desk: ['awaiting_human wrapper-init'] })
        f.settle({ 'half.txt': '1\n' })
        await f.decide('approved', 'inner')
        await f.shows({ task: 'awaiting_human', ran, desk: ['awaiting_human wrapper-init'] })
        expect(f.unsettled()).toBe(1)

        f.settle({ 'a.txt': 'settled\n' })
        await f.goOn()
        await f.decide('approved', 'outer')
        await f.shows({
          ran: `${MERGE_AGENT_NAME} coder coder last sketch sketch writer`,
          box: ['done wrapper-init: b', 'done wrapper-goes-on: b c'],
          last: ['doc=doc diff=b c'],
          desk: ['done wrapper-init: a k'],
          files: 'a=settled b c half k',
        })
        expect(await f.said('coder')).toEqual(['b', 'a=settled b c half'])
      },
      TURNS_LIMIT,
    )

    test.each([
      [
        'a node in front of it is to run again',
        async (f: Scene) => await f.hand('coder'),
        {
          ran: `asker asker ${MERGE_AGENT_NAME} coder coder last left right`,
          box: ['done wrapper-init: b', 'done wrapper-goes-on: b c'],
          files: 'a=settled b c k',
        },
        ['b', 'a=settled b c'],
      ],
      [
        'one has run again since it was opened, as version 0.20.1 let it',
        async (f: Scene) => {
          await f.storedAsBefore('desk')
          await f.hasReadAnEarlierRun('desk', 'box')
          await f.answer('continue')
          await f.goOn()
        },
        {
          ran: `asker asker ${MERGE_AGENT_NAME} coder last left right`,
          box: ['done wrapper-init: b'],
          files: 'a=settled b k',
        },
        ['b'],
      ],
    ] as const)(
      'a person is at the merge of a node in the open wrapper, and %s: the wrapper brings nothing back before that is settled',
      async (_, act, after, said) => {
        const f = await scene(
          {
            agents: {
              coder: { req: 'in' },
              asker: { diff: 'box' },
              left: { req: 'in' },
              right: { req: 'in' },
              last: { one: 'left', other: 'right', found: 'asker' },
            },
            git: { box: ['coder'], desk: ['asker', 'left', 'right', 'last'] },
            asks: ['asker'],
          },
          {
            coder: [adds('b'), adds('c')],
            asker: [ASK, DONE],
            left: [writes({ 'a.txt': 'left\n' }, 'left')],
            right: [writes({ 'a.txt': 'right\n' }, 'right')],
            last: [adds('k')],
            [MERGE_AGENT_NAME]: [GIVES_UP],
          },
        )
        expect(f.unsettled()).toBe(1)
        await act(f)
        await f.shows({
          task: 'awaiting_human',
          ran: `asker ${MERGE_AGENT_NAME} coder left right`,
          desk: ['awaiting_human wrapper-init'],
        })
        // The wrapper has been opened again for that, and goes on with the body it has: what waits in it, waits.
        expect(f.unsettled()).toBe(1)
        expect((await mergeStates(f, 'left', 'right')).sort()).toEqual(['conflict-human', 'merged'])

        f.settle({ 'a.txt': 'settled\n' })
        await f.goOn()
        await f.shows({ ...after, desk: ['done wrapper-init: a k'] })
        expect(await f.said('coder')).toEqual([...said])
      },
      TURNS_LIMIT,
    )

    test(
      'a person settles the merge of a wrapper that has gone on, and the next time it goes on its list is still complete',
      async () => {
        const f = await scene(CODED, {
          coder: [
            writes({ 'a.txt': 'one\n' }),
            { ...writes({ 'a.txt': 'two\n', 'c.txt': '1\n' }), waitFile: ACTED },
            adds('d'),
          ],
          asker: [ASK, ask(ASKED_TOO), DONE],
          [MERGE_AGENT_NAME]: [GIVES_UP],
        })
        await f.giveTo('coder')
        await f.answer('continue')
        await f.sendStaged()
        await f.duringTurn(3, async () => besideIt(f))
        await f.shows({
          task: 'awaiting_human',
          box: ['done wrapper-init: a', 'awaiting_human wrapper-goes-on'],
        })
        f.settle({ 'a.txt': 'settled\n' })
        await f.goOn()
        await f.hand('coder', ASKED_TOO)
        await f.shows({
          turns: `coder asker coder ${MERGE_AGENT_NAME} asker coder asker`,
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c', 'done wrapper-goes-on: a c d'],
          files: 'a=settled c d',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'a person settles the last merge of a loop, and the node in front of it runs again: the loop keeps its round, also when it fails then',
      async () => {
        const f = await scene(
          LOOPED,
          {
            coder: [adds('b'), adds('c')],
            asker: [say('look again'), DONE],
            fixer: [
              writes({ 'a.txt': 'desk\n', 'f.txt': '1\n' }, 'fixed'),
              { ...adds('g', 'ready'), waitFile: ACTED },
              CRASH,
              adds('h', 'ready'),
            ],
            [MERGE_AGENT_NAME]: [GIVES_UP],
          },
          { unstarted: true },
        )
        await f.duringTurn(5, async () => besideIt(f))
        await f.addQuestion('coder', OWN)
        await f.dispatch(...(await f.unsent(OWN)))
        await f.goOn()
        f.settle({ 'a.txt': 'both\n' })
        await f.goOn()
        const turns = `coder asker fixer asker fixer ${MERGE_AGENT_NAME} coder asker fixer`
        await f.shows({ task: 'failed', turns, desk: ['failed wrapper-init'] })
        await f.goOn()
        await f.shows({
          turns: `${turns} fixer`,
          desk: ['done wrapper-init: ready'],
          files: 'a=both b c f g h',
        })
      },
      TURNS_LIMIT,
    )
  })

  describe('the merge breaks off, and the task fails', () => {
    test(
      'while a wrapper stands aside in the second round of the loop around it: both keep their runs, and it is tried again',
      async () => {
        const f = await scene(
          {
            ...LOOPED,
            agents: { ...LOOPED.agents, judge: { verdict: 'desk' } },
            loop: {
              ...LOOPED.loop,
              years: { nodes: ['box', 'desk', 'judge'], max: 4, until: 'judge' },
            },
          },
          {
            coder: [adds('a'), adds('b'), adds('c')],
            asker: [say('fine'), say('look again'), ASK, LOOKS],
            fixer: [adds('d', 'ready'), adds('f', 'fixed'), adds('g', 'ready')],
            judge: [say('once more'), DONE],
          },
        )
        const release = await f.jam((await f.newest('years')).isoWorktreePath!)
        await f.hand('coder')
        await f.shows({
          task: 'failed',
          turns: 'coder asker fixer judge coder asker fixer asker',
          years: ['interrupted wrapper-init'],
          desk: ['done wrapper-init: ready', '#1 interrupted wrapper-init'],
        })
        expect((await f.task()).errorSummary).toContain('merge-back failed')
        release()
        await f.goOn()
        await f.shows({
          turns: 'coder asker fixer judge coder asker fixer asker coder asker fixer judge',
          years: ['done wrapper-init: ready'],
          box: ['done wrapper-init: a', '#1 done wrapper-init: b', '#1 done wrapper-goes-on: b c'],
          desk: ['done wrapper-init: ready', '#1 done wrapper-init: ready'],
          files: 'a b c d f g',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'while a node beside it really fails: the wrapper around both has failed then, and starts anew',
      async () => {
        const f = await scene(
          {
            ...LOOPED,
            agents: { ...LOOPED.agents, aside: { req: 'in' } },
            git: { box: ['coder'], big: ['box', 'desk', 'aside'] },
          },
          { ...IN_ROUND_TWO, aside: [adds('s'), CRASH, adds('t')] },
        )
        await f.addQuestion('aside', 'Name it t.')
        await f.giveTo('coder')
        await f.answer('continue')
        await f.dispatch(...(await f.unsent()))
        const release = await f.jam((await f.newest('big')).isoWorktreePath!)
        await f.goOn()
        await f.shows({
          task: 'failed',
          ran: 'aside aside asker asker coder fixer',
          big: ['failed wrapper-init'],
          desk: ['interrupted wrapper-init'],
        })
        release()
        await f.goOn()
        await f.shows({
          ran: 'aside aside aside asker asker asker coder coder fixer fixer',
          big: ['failed wrapper-init', 'done wrapper-init: c g t'],
          files: 'c g t',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'when a wrapper that has gone on ends: nothing in it is repeated, and only the merge is tried again',
      async () => {
        const f = await scene(CODED, {
          coder: [adds('a'), { ...adds('c'), waitFile: ACTED }],
          asker: [ASK, DONE],
        })
        await f.giveTo('coder')
        await f.answer('continue')
        await f.sendStaged()
        const release = await f.duringTurn(3, () => f.jam(f.worktree))
        await f.shows({
          task: 'failed',
          turns: 'coder asker coder',
          box: ['done wrapper-init: a', 'failed wrapper-goes-on'],
        })
        release()
        await f.goOn()
        await f.shows({
          turns: 'coder asker coder asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          files: 'a c',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'when a loop that had stood aside ends: nothing in it is repeated either',
      async () => {
        const f = await scene(LOOPED, {
          ...IN_ROUND_TWO,
          fixer: [adds('f', 'fixed'), { ...adds('g', 'ready'), waitFile: ACTED }],
        })
        await f.giveTo('coder')
        await f.answer('continue')
        await f.sendStaged()
        const release = await f.duringTurn(7, () => f.jam(f.worktree))
        const turns = 'coder asker fixer asker coder asker fixer'
        await f.shows({ task: 'failed', turns, desk: ['failed wrapper-init'] })
        release()
        await f.goOn()
        await f.shows({ turns, desk: ['done wrapper-init: ready'], files: 'a c f g' })
      },
      TURNS_LIMIT,
    )

    test(
      'when a node in a wrapper that has gone on ends: its change is lost, and the wrapper starts anew',
      async () => {
        const f = await scene(
          {
            ...CODED,
            agents: { ...CODED.agents, tester: { made: 'coder' } },
            git: { box: ['coder', 'tester'] },
          },
          {
            coder: [
              adds('a', 'made'),
              { ...adds('b', 'made'), waitFile: ACTED },
              adds('c', 'made'),
            ],
            tester: [say('fine')],
            asker: [ASK, DONE],
          },
        )
        await f.giveTo('coder')
        await f.answer('continue')
        await f.sendStaged()
        const release = await f.duringTurn(4, async () =>
          f.jam((await f.newest('box')).isoWorktreePath!),
        )
        await f.shows({ task: 'failed', turns: 'coder tester asker coder' })
        release()
        await f.goOn()
        await f.shows({
          turns: 'coder tester asker coder coder tester asker',
          box: ['done wrapper-init: a', 'failed wrapper-goes-on', 'done wrapper-init: a c'],
          files: 'a c',
        })
      },
      TURNS_LIMIT,
    )
  })

  // The hourly clean-up takes the folders of a canceled task away; or somebody did it by hand.
  describe('the folder of the wrapper is gone', () => {
    test.each([
      ['the task is resumed', (f: Scene) => f.goOn(), 'coder asker fixer asker asker fixer', 'a g'],
      [
        'the node in front of it is retried with what follows',
        (f: Scene) => f.retry('coder', 'with what follows'),
        'coder asker fixer asker coder asker fixer',
        'a c g',
      ],
    ] as const)(
      'and it starts anew, without waiting for the question of before, when %s',
      async (_, press, turns, files) => {
        const f = await scene(LOOPED, IN_ROUND_TWO)
        await f.cancel()
        expect(await f.cleanUp()).toMatchObject({ removed: 1 })
        await press(f)
        await f.shows({
          turns,
          // It was taken up, and given up when its folder was not there.
          desk: ['interrupted wrapper-init', 'done wrapper-init: ready'],
          files,
        })
      },
      TURNS_LIMIT,
    )

    test(
      'and a wrapper that has failed starts anew, while the one that stood aside for it needs none and goes on',
      async () => {
        const f = await scene(LOOPED, { ...IN_ROUND_TWO, coder: [adds('a'), CRASH, adds('c')] })
        await f.hand('coder')
        await f.shows({ task: 'failed', desk: ['pending wrapper-init'] })
        await f.loseFolders()
        await f.goOn()
        await f.shows({
          turns: 'coder asker fixer asker coder coder asker fixer',
          box: ['done wrapper-init: a', 'interrupted wrapper-goes-on', 'done wrapper-init: a c'],
          desk: ['done wrapper-init: ready'],
          files: 'a c f g',
        })
      },
      TURNS_LIMIT,
    )

    const PAIR: Plan = {
      agents: {
        left: { req: 'in' },
        right: { req: 'in' },
        last: { one: 'left', other: 'right' },
      },
      loop: { rounds: { nodes: ['left', 'right', 'last'], max: 2, until: 'last' } },
    }
    test.each([
      ['in it', PAIR, { rounds: ['interrupted wrapper-init', 'done wrapper-init: ready'] }],
      [
        'in a wrapper in it',
        { ...PAIR, git: { big: ['rounds'] } },
        {
          big: ['interrupted wrapper-init', 'done wrapper-init: l r'],
          rounds: ['canceled wrapper-init', 'done wrapper-init: ready'],
        },
      ],
    ] as const)(
      'and a merge %s that waited for a person is given up with the old body',
      async (_, plan, wrappers) => {
        const f = await scene(plan, {
          left: [writes({ 'a.txt': 'left\n' }, 'left'), adds('l', 'left')],
          right: [writes({ 'a.txt': 'right\n' }, 'right'), adds('r', 'right')],
          last: [DONE],
          [MERGE_AGENT_NAME]: [GIVES_UP],
        })
        expect((await mergeStates(f, 'left', 'right')).sort()).toEqual(['conflict-human', 'merged'])
        await f.cancel()
        await f.cleanUp()
        await f.goOn()
        await f.shows({
          ran: `${MERGE_AGENT_NAME} last left left right right`,
          files: 'l r',
          ...wrappers,
        })
        // Nothing in the task says any more that a person has to settle something.
        expect((await mergeStates(f, 'left', 'right')).sort()).toEqual([
          'abandoned',
          'merged',
          'merged',
          'merged',
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'and a document that waits in it is taken back when the one beside it is approved: both are shown anew',
      async () => {
        const f = await scene(
          {
            agents: { writer: { req: 'in' }, reader: { diff: 'box' } },
            git: { box: ['writer', 'check1', 'check2'] },
            reviews: { check1: { shows: 'writer' }, check2: { shows: 'writer' } },
          },
          { writer: [adds('a', 'doc 1'), adds('b', 'doc 2')], reader: [DONE] },
        )
        await f.loseFolders()
        await f.decide('approved', 'check1')
        await f.shows({ task: 'awaiting_review', turns: 'writer writer' })
        expect((await f.all('check2')).map((run) => [run.status, run.errorMessage])).toEqual([
          ['canceled', 'wrapper-started-anew'],
          ['awaiting_review', null],
        ])
        await f.decide('approved', 'check1')
        await f.decide('approved', 'check2')
        await f.shows({
          turns: 'writer writer reader',
          box: ['interrupted wrapper-init', 'done wrapper-init: b'],
          files: 'b',
        })
        expect((await f.documents()).sort()).toEqual([
          'doc 1 approved',
          'doc 1 superseded',
          'doc 2 approved',
          'doc 2 approved',
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'and a document that waits in it is taken back when one in front of it is sent back',
      async () => {
        const f = await scene(
          {
            agents: {
              planner: { req: 'in' },
              coder: { plan: 'planner' },
              draft: { made: 'coder' },
            },
            git: { box: ['coder', 'draft', 'inner'] },
            reviews: { check: { shows: 'planner' }, inner: { shows: 'draft' } },
          },
          {
            planner: [say('doc plan 1'), say('doc plan 2')],
            coder: [adds('a', 'made 1'), adds('b', 'made 2')],
            draft: [say('doc 1'), say('doc 2')],
          },
        )
        await f.loseFolders()
        await f.decide('iterated', 'check')
        await f.decide('approved', 'inner')
        await f.decide('approved', 'check')
        await f.shows({
          turns: 'planner coder draft planner coder draft',
          box: ['interrupted wrapper-init', 'done wrapper-init: b'],
          files: 'b',
        })
        expect((await f.documents()).sort()).toEqual([
          'doc 1 superseded',
          'doc 2 approved',
          'doc plan 1 iterated',
          'doc plan 2 approved',
        ])
      },
      TURNS_LIMIT,
    )

    const ASKING: Plan = {
      agents: { planner: { req: 'in' }, coder: { plan: 'planner' }, asker: { made: 'coder' } },
      git: { desk: ['coder', 'asker'] },
      asks: ['asker'],
    }
    const ASKING_THE_CODER: Plan = {
      agents: ASKING.agents,
      git: { desk: ['coder', 'asker', 'gate-asker'] },
      more: () => ({
        nodes: [{ id: 'gate-asker', kind: 'clarify-cross-agent', title: 'ask the coder' }],
        edges: [
          edge('q1', ['asker', '__clarify__'], ['gate-asker', 'questions']),
          edge('q2', ['gate-asker', 'to_designer'], ['coder', '__external_feedback__']),
          edge('q3', ['gate-asker', 'to_questioner'], ['asker', '__clarify_response__']),
        ],
      }),
    }
    test.each([
      ['for the agent itself', ASKING, 'canceled'],
      ['for another node', ASKING_THE_CODER, 'abandoned'],
    ] as const)(
      'and a question that waits in it, %s, is taken back: nobody is to answer more than what the agent asks now',
      async (_, plan, closed) => {
        const f = await scene(plan, {
          planner: [say('plan 1'), say('plan 2')],
          coder: [adds('a', 'made 1'), adds('b', 'made 2')],
          asker: [ASK, ask(ASKED_TOO), DONE],
        })
        await f.addQuestion('planner', OWN)
        await f.dispatch(...(await f.unsent(OWN)))
        await f.loseFolders()
        await f.goOn()
        const turns = 'planner coder asker planner coder asker'
        await f.shows({ task: 'awaiting_human', turns })
        expect(await asked(f)).toEqual([`${ASKED} ${closed}`, `${ASKED_TOO} awaiting_human`])
        expect((await f.all('gate-asker')).map((run) => [run.status, run.errorMessage])).toEqual([
          ['canceled', 'wrapper-started-anew'],
          ['awaiting_human', null],
        ])
        expect(Object.keys(await f.cards()).sort()).toEqual([OWN, ASKED_TOO].sort())
        // An agent that has a gate for another node must ask again otherwise.
        await f.answer('stop')
        await f.goOn()
        await f.shows({
          turns: `${turns} asker`,
          desk: ['interrupted wrapper-init', 'done wrapper-init: b'],
          files: 'b',
        })
      },
      TURNS_LIMIT,
    )
  })
})
