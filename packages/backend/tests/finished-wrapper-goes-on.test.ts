// RFC-751 — a wrapper that has finished goes on when a person gives a question to a node in it. The node hears it where it
// ran, what stands in front of it in the wrapper stays as it is, what follows runs again, and a git wrapper hands over
// everything it has changed since it first started.
//
// Until 2026-12 such a question was refused. A git wrapper that started anew ran all of its nodes again and listed only
// what it changed that time, which could be nothing: the audit behind it had nothing to look at and let it pass.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runGit } from '@/platform/execution/local/gitProcess'

import { describeEachProvider } from './helpers/eachProvider'
import {
  ACTED,
  ask,
  ASK,
  ASKED_TOO,
  DONE,
  say,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { adds, CODED, wrapperScenes, writes, type Plan } from './helpers/wrapperScenes'

/** The person's own question for a node. */
const OWN = 'Name it b.'
const ASKED_LAST = 'Which port?'
/** planner → git{coder} → asker. */
const PLANNED: Plan = {
  ...CODED,
  agents: { planner: { req: 'in' }, coder: { plan: 'planner' }, asker: { diff: 'box' } },
}

describeEachProvider('RFC-751 a finished wrapper goes on', (provider) => {
  const scene = wrapperScenes(provider)

  describe('what it hands over', () => {
    test(
      'a node that answers without changing a file leaves the list full, and the review behind it asks again',
      async () => {
        const f = await scene(
          {
            ...CODED,
            agents: { coder: { req: 'in' }, audit: { diff: 'box' }, asker: { checked: 'check' } },
            reviews: { check: { shows: 'audit', again: ['audit'] } },
          },
          {
            coder: [adds('a b'), say('nothing to change')],
            audit: [say('audit 1'), say('audit 2')],
            asker: [ASK, DONE],
          },
        )
        await f.decide('approved')
        await f.hand('coder')
        await f.shows({ task: 'awaiting_review', turns: 'coder audit asker coder audit' })
        await f.decide('approved')
        await f.shows({
          turns: 'coder audit asker coder audit asker',
          box: ['done wrapper-init: a b', 'done wrapper-goes-on: a b'],
          coder: ['req=x', 'req=x | Which database?'],
          audit: ['diff=a b', 'diff=a b'],
          asker: ['checked=audit 1', 'checked=audit 2 | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    // An answer that starts it by itself is all that it is told in there. So nothing may start it by itself here.
    test(
      'to the agent that asked, too, though it would go on in its session',
      async () => {
        const f = await scene(
          { ...CODED, resumes: ['asker'] },
          {
            coder: [adds('a'), adds('c')],
            asker: [
              { ...ASK, sessionId: 'the first' },
              { ...DONE, sessionId: 'another' },
            ],
          },
        )
        await f.hand('coder')
        await f.shows({
          turns: 'coder asker coder asker',
          asker: ['diff=a', 'diff=a c | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    for (const stored of ['as today', 'by version 0.20.1'] as const)
      test(
        `not what another node changed in between, nor what it put back itself; its progress stored ${stored}`,
        async () => {
          const f = await scene(
            {
              ...CODED,
              agents: { coder: { req: 'in' }, fixer: { diff: 'box' }, asker: { fixed: 'fixer' } },
            },
            {
              coder: [
                writes({ 'a.txt': 'one\n', 'r.md': '# other\n' }, 'wrote'),
                writes({ 'c.txt': '1\n', 'r.md': '# r\n' }, 'put it back'),
              ],
              fixer: [writes({ 'a.txt': 'repaired\n', 'f.txt': '1\n' }, 'fixed'), say('fine')],
              asker: [ASK, DONE],
            },
          )
          if (stored !== 'as today') await f.storedAsBefore('box')
          await f.hand('coder')
          await f.shows({
            turns: 'coder fixer asker coder fixer asker',
            box: ['done wrapper-init: r.md a', 'done wrapper-goes-on: a c'],
            files: 'a=repaired c f',
          })
        },
        TURNS_LIMIT,
      )

    test(
      'not what somebody committed in between, whether it goes on or starts anew',
      async () => {
        const f = await scene(PLANNED, {
          planner: [say('plan 1'), say('plan 2')],
          coder: [adds('a'), adds('b'), adds('c'), adds('d')],
          asker: [ASK, ask(ASKED_TOO), ask(ASKED_LAST), DONE],
        })
        const next = async (to: string, title?: string) => {
          writeFileSync(join(f.worktree, `other-${f.turns().length}.txt`), '1\n')
          await runGit(f.worktree, ['add', '.'])
          await runGit(f.worktree, ['commit', '-q', '-m', 'of somebody else'])
          await f.hand(to, title)
        }
        await next('coder')
        await next('planner', ASKED_TOO)
        await next('coder', ASKED_LAST)
        await f.shows({
          turns: 'planner coder asker coder asker planner coder asker coder asker',
          box: [
            'done wrapper-init: a',
            'done wrapper-goes-on: a b',
            'done wrapper-init: a b c',
            'done wrapper-goes-on: a b c d',
          ],
        })
        // The last question found the coder in the body of the wrapper's second start, not of its first.
        const [first, , anew] = await f.all('box')
        expect((await f.all('coder')).map((run) => run.containerRunId)).toEqual([
          first!.id,
          first!.id,
          anew!.id,
          anew!.id,
        ])
      },
      TURNS_LIMIT,
    )

    test(
      'both names of a file that it renamed, although the rename was committed since',
      async () => {
        const f = await scene(
          CODED,
          {
            coder: [
              { ...writes({ 's.md': '# r\n', 'a.txt': '1\n' }), removeFiles: ['r.md'] },
              adds('c'),
            ],
            asker: [ASK, DONE],
          },
          { columns: { autoCommitPush: true } },
        )
        await f.hand('coder')
        await f.shows({
          box: ['done wrapper-init: r.md a s.md', 'done wrapper-goes-on: a r.md s.md c'],
        })
        // What was committed already is not committed again.
        expect(await f.history()).toEqual({ commits: ['a r.md s.md', 'c'], open: '' })
      },
      TURNS_LIMIT,
    )

    test(
      'of two repositories, also when it had stopped for an answer before it finished',
      async () => {
        const f = await scene(
          { ...PLANNED, asks: ['asker', 'coder'] },
          {
            // It works in the folder of `a`.
            planner: [writes({ '../b/p.txt': '1\n' }, 'plan')],
            coder: [
              ask(ASKED_TOO),
              writes({ 'x.txt': '1\n', '../b/y.txt': '1\n' }, 'wrote'),
              writes({ '../b/z.txt': '1\n' }, 'wrote more'),
            ],
            asker: [ASK, DONE],
          },
          { mounts: ['a', 'b'] },
        )
        await f.answer('continue', ASKED_TOO)
        await f.goOn()
        await f.hand('coder')
        await f.shows({
          turns: 'planner coder coder asker coder asker',
          box: ['done wrapper-init: a/x b/y', 'done wrapper-goes-on: a/x b/y b/z'],
          files: 'a/x b/p b/y b/z',
        })
      },
      TURNS_LIMIT,
    )
  })

  describe('what runs again', () => {
    test(
      'nothing in front of the node, not even the review that was approved',
      async () => {
        const f = await scene(
          {
            agents: {
              design: { req: 'in' },
              coder: { design: 'check' },
              tester: { made: 'coder' },
              asker: { diff: 'box' },
            },
            reviews: { check: { shows: 'design', again: ['design'] } },
            git: { box: ['design', 'check', 'coder', 'tester'] },
            asks: ['asker'],
          },
          {
            design: [say('doc')],
            coder: [adds('a', 'made 1'), adds('b', 'made 2')],
            tester: [say('fine')],
            asker: [ASK, DONE],
          },
        )
        await f.decide('approved')
        await f.hand('coder')
        await f.shows({
          turns: 'design coder tester asker coder tester asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a b'],
          coder: ['design=doc', 'design=doc | Which database?'],
          tester: ['made=made 1', 'made=made 2'],
        })
        expect(await f.documents()).toEqual(['doc approved'])
      },
      TURNS_LIMIT,
    )

    test(
      'every wrapper around the node, the outer one first; the node stays in the body it first ran in',
      async () => {
        const f = await scene(
          {
            agents: { coder: { req: 'in' }, judge: { diff: 'box' }, asker: { diff: 'big' } },
            git: { big: ['rounds'], box: ['coder'] },
            loop: { rounds: { nodes: ['box', 'judge'], max: 2, until: 'judge' } },
            asks: ['asker'],
          },
          {
            coder: [adds('a'), adds('b'), adds('c')],
            judge: [DONE],
            asker: [ASK, ask(ASKED_TOO), DONE],
          },
        )
        await f.hand('coder')
        await f.hand('coder', ASKED_TOO)
        await f.shows({
          turns: 'coder judge asker coder judge asker coder judge asker',
          big: ['done wrapper-init: a', 'done wrapper-goes-on: a b', 'done wrapper-goes-on: a b c'],
        })
        expect(await f.runs('big', 'rounds', 'box')).toEqual(
          ['wrapper-init', 'wrapper-goes-on', 'wrapper-goes-on'].flatMap((cause) =>
            ['big', 'rounds', 'box'].map((wrapper) => `${wrapper}#0 done ${cause}`),
          ),
        )
        const [box] = await f.all('box')
        expect((await f.all('coder')).map((run) => run.containerRunId)).toEqual(
          Array(3).fill(box!.id),
        )
      },
      TURNS_LIMIT,
    )

    test(
      'behind it a fan-out, with a part for every entry of the new list',
      async () => {
        const f = await scene(
          {
            ...CODED,
            agents: { coder: { req: 'in' }, auditor: { doc: 'fan.item' }, asker: { over: 'fan' } },
            fanOut: { fan: { nodes: ['auditor'], over: 'box' } },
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
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a c'],
          files: 'a c w x',
        })
        // The two parts are done side by side: either can be the first.
        expect([...(await f.look('auditor'))].sort()).toEqual(['doc=a', 'doc=a', 'doc=c'])
      },
      TURNS_LIMIT,
    )

    test(
      'in a loop that is still open: the node in this round, and the one that asked waits for it',
      async () => {
        const f = await scene(
          {
            ...CODED,
            loop: { rounds: { nodes: ['box', 'asker'], max: 3, until: 'asker' } },
          },
          { coder: [adds('a'), adds('b'), adds('c')], asker: [ASK, say('not yet'), DONE] },
        )
        await f.hand('coder')
        await f.shows({
          turns: 'coder asker coder asker coder asker',
          rounds: ['done wrapper-init: ready'],
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a b', '#1 done wrapper-init: c'],
          asker: ['diff=a', 'diff=a b | Which database?', 'diff=c | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'the wrapper once for two questions in it, and it waits in the same run when the node asks back',
      async () => {
        const f = await scene(
          {
            agents: { coder: { req: 'in' }, tester: { made: 'coder' }, asker: { diff: 'box' } },
            git: { box: ['coder', 'tester'] },
            asks: ['asker', 'coder'],
          },
          {
            coder: [adds('a', 'made 1'), ask(ASKED_TOO), adds('b', 'made 2')],
            tester: [say('fine')],
            asker: [ASK, DONE],
          },
        )
        await f.hand('coder')
        await f.shows({
          task: 'awaiting_human',
          turns: 'coder tester asker coder',
          box: ['done wrapper-init: a', 'awaiting_human wrapper-goes-on'],
        })
        await f.addQuestion('tester', OWN)
        await f.answer('continue', ASKED_TOO)
        await f.dispatch(...(await f.unsent()))
        await f.goOn()
        await f.shows({
          turns: 'coder tester asker coder coder tester asker',
          box: ['done wrapper-init: a', 'done wrapper-goes-on: a b'],
          coder: ['req=x', 'req=x | Which database?', 'req=x | Which database? | Which region?'],
          tester: ['made=made 1', `made=made 2 | ${OWN}`],
          asker: ['diff=a', 'diff=a b | Which database?'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'the wrapper from its beginning, once, when the node in front of it got a question as well',
      async () => {
        const f = await scene(PLANNED, {
          planner: [say('plan 1'), say('plan 2')],
          coder: [adds('a'), adds('b')],
          asker: [ASK, DONE],
        })
        await f.giveTo('coder')
        await f.addQuestion('planner', OWN)
        await f.answer('continue')
        await f.dispatch(...(await f.unsent()))
        await f.goOn()
        await f.shows({
          turns: 'planner coder asker planner coder asker',
          box: ['done wrapper-init: a', 'done wrapper-init: a b'],
          coder: ['plan=plan 1', 'plan=plan 2 | Which database?'],
        })
      },
      TURNS_LIMIT,
    )
  })

  test(
    'a question that nobody has sent yet holds the task, however deep its node sits in finished wrappers',
    async () => {
      const waits: Step = { ...DONE, waitFile: ACTED }
      const f = await scene(
        {
          agents: { coder: { req: 'in' }, asker: { diff: 'big' } },
          git: { big: ['box'], box: ['coder'] },
          asks: ['asker'],
        },
        { coder: [adds('a'), adds('b'), adds('c')], asker: [ASK, waits, DONE] },
      )
      // Left over from the answer.
      await f.giveTo('coder')
      await f.answer('continue')
      await f.goOn()
      await f.shows({ task: 'awaiting_human', turns: 'coder asker' })
      await f.sendStaged()
      // Asked by the person while a node behind the wrappers is at work.
      await f.duringTurn(4, () => f.addQuestion('coder', OWN))
      await f.shows({ task: 'awaiting_human', turns: 'coder asker coder asker' })
      await f.goOn()
      await f.shows({ task: 'awaiting_human', turns: 'coder asker coder asker' })
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      await f.shows({
        turns: 'coder asker coder asker coder asker',
        big: ['done wrapper-init: a', 'done wrapper-goes-on: a b', 'done wrapper-goes-on: a b c'],
        coder: ['req=x', 'req=x | Which database?', `req=x | ${OWN}`],
      })
    },
    TURNS_LIMIT,
  )
})
