// Two kinds of question may wait for one agent: the answers to what it asked, and what a person asks of it on the board. A run
// takes one kind. The other is held back, and is sent on by itself once that run is over. Two of these ways ended with a task
// that nobody could finish. The gate of RFC-751 found them on 2026-12-30; both are older, and need no wrapper.
// - The agent runs behind another one that hears its question first. Its answers were in its queue already, and what the
//   person asks of it was put behind them. Its start was refused then, whatever anybody did: resuming the task and retrying
//   the node ended in the same way. While its run was still to come, the whole batch was refused instead, although nothing
//   was at work.
// - What was held back was sent on while the agent's last run was being merged. The new run took the place of that one, the
//   merge was refused, and the task said “running” for ever.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import {
  ACTED,
  ask,
  ASK,
  ASKED,
  ASKED_TOO,
  DONE,
  say,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { adds, LOOKS, wrapperScenes, type Plan } from './helpers/wrapperScenes'

/** What a person asks on the board. */
const OWN = 'Name it c.'
const OWN_TOO = 'Shorter, please.'
const OWN_AGAIN = 'Name the owner.'

describeEachProvider('questions that were held back', (provider) => {
  // As the service drives a task: only then does a merge that was refused leave the task's folder blocked.
  const scene = wrapperScenes(provider, { leased: true })

  describe('the agent runs behind another one that hears its question first', () => {
    /** coder → asker. Both may ask. */
    const plan = (around: string): Plan => ({
      agents: { coder: { req: 'in' }, asker: { diff: around === 'no wrapper' ? 'coder' : 'box' } },
      asks: ['coder', 'asker'],
      ...(around === 'a git wrapper' ? { git: { box: ['coder'] } } : {}),
      ...(around === 'a loop'
        ? { loop: { box: { nodes: ['coder'], max: 3, until: 'coder', is: '*' } } }
        : {}),
    })

    // The asker's answer follows the coder, which was given the question, and has not run with it yet when the coder asks too.
    test.each(['no wrapper', 'a git wrapper', 'a loop'])(
      'its answers have waited since an earlier batch, with %s around the other one: it hears them, then the rest',
      async (around) => {
        const f = await scene(plan(around), {
          coder: [adds('a', 'code 1'), ask(ASKED_TOO), adds('c', 'code 2')],
          asker: [ASK, DONE, DONE],
        })
        await f.giveTo('coder')
        await f.answerOnTheBoard(ASKED)
        await f.sendStaged()
        await f.goOn()
        await f.shows({ task: 'awaiting_human', turns: 'coder asker coder' })

        const own = await f.addQuestion('asker', OWN)
        await f.answerOnTheBoard(ASKED_TOO)
        const sent = await f.dispatch(...(await f.unsent()))
        expect(sent.reruns.map(({ targetNodeId }) => targetNodeId)).toEqual(['coder'])
        expect(sent.deferred).toEqual([
          { entryId: own, homeNodeId: 'asker', reason: expect.stringContaining("'asker'") },
        ])
        expect(await f.unsent()).toEqual([own])

        await f.goOn()
        const [once, twice] = around === 'a git wrapper' ? ['a', 'a c'] : ['code 1', 'code 2']
        await f.shows({
          turns: 'coder asker coder coder asker asker',
          coder: ['req=x', `req=x | ${ASKED}`, `req=x | ${ASKED} | ${ASKED_TOO}`],
          asker: [`diff=${once}`, `diff=${twice} | ${ASKED}`, `diff=${twice} | ${OWN}`],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'both kinds are sent for each of the two in one batch: each runs once for either kind, the first one first',
      async () => {
        const f = await scene(plan('no wrapper'), {
          coder: [say('code 1'), ask(ASKED_TOO), say('code 2'), say('code 3')],
          asker: [ASK, DONE, DONE],
        })
        await f.dispatch(await f.addQuestion('coder', OWN))
        await f.goOn()
        await f.shows({ task: 'awaiting_human', turns: 'coder asker coder' })

        for (const title of [ASKED, ASKED_TOO]) await f.answerOnTheBoard(title)
        await f.addQuestion('coder', OWN_TOO)
        await f.addQuestion('asker', OWN_AGAIN)
        await f.dispatch(...(await f.unsent()))
        await f.goOn()
        await f.shows({
          turns: 'coder asker coder coder coder asker asker',
          coder: ['req=x', `req=x | ${OWN}`, `req=x | ${OWN} | ${ASKED_TOO}`, `req=x | ${OWN_TOO}`],
          asker: ['diff=code 1', `diff=code 3 | ${ASKED}`, `diff=code 3 | ${OWN_AGAIN}`],
        })
      },
      TURNS_LIMIT,
    )

    // Its answer was sent alone, and it got a run for that. The task stopped before the run: a question for the coder can be
    // sent at once, and goes first. All of it is sent now. Nothing is at work, so there was no sense in refusing it.
    test(
      'its run for the answers is still to come: the batch is taken, and the rest waits for that run',
      async () => {
        const f = await scene(plan('no wrapper'), {
          coder: [say('code 1'), say('code 2')],
          asker: [ASK, DONE, DONE],
        })
        await f.addQuestion('coder', OWN)
        await f.addQuestion('asker', OWN_TOO)
        await f.answer('continue')
        await f.goOn()
        await f.shows({ task: 'awaiting_human', turns: 'coder asker' })
        expect(await f.statuses('asker')).toEqual(['done', 'pending'])

        await f.dispatch(...(await f.unsent()))
        expect(await f.statuses('asker')).toEqual(['done', 'pending'])
        await f.goOn()
        await f.shows({
          turns: 'coder asker coder asker asker',
          asker: ['diff=code 1', `diff=code 2 | ${ASKED}`, `diff=code 2 | ${OWN_TOO}`],
        })
      },
      TURNS_LIMIT,
    )
  })

  // first → neighbour, and first → asker. The neighbour's run ends the pause of whoever drives the task, which then sends on
  // what was held back: also while the asker, in a wrapper or not, is being merged.
  describe.each(['no wrapper', 'a git wrapper'])(
    'the agent is still at work, with %s around it',
    (around) => {
      test(
        'what was held back for it waits until its change is in the task',
        async () => {
          const waits: Step = { ...adds('c', 'found 1'), waitFile: ACTED }
          const f = await scene(
            {
              agents: {
                first: { req: 'in' },
                neighbour: { doc: 'first' },
                asker: { doc: 'first' },
              },
              asks: ['asker'],
              ...(around === 'a git wrapper' ? { git: { box: ['asker'] } } : {}),
            },
            {
              first: [say('doc')],
              neighbour: [adds('a', 'read 1'), adds('b', 'read 2')],
              asker: [ASK, waits, LOOKS],
            },
          )
          await f.answerOnTheBoard(ASKED)
          await f.addQuestion('neighbour', OWN)
          await f.addQuestion('asker', OWN_TOO)
          await f.dispatch(...(await f.unsent()))
          // The asker ends as soon as the neighbour is done, and waits behind that one to be merged.
          await f.duringTurn(5, async () => {
            while ((await f.statuses('neighbour')).join() !== 'done,done') await Bun.sleep(5)
          })
          await f.shows({
            files: 'a b c',
            ran: 'asker asker asker first neighbour neighbour',
            neighbour: ['doc=doc', `doc=doc | ${OWN}`],
            asker: ['doc=doc', `doc=doc | ${ASKED}`, `doc=doc | ${OWN_TOO}`],
          })
          expect((await f.all('asker')).slice(1).map((run) => run.mergeState)).toEqual([
            'merged',
            'merged',
          ])
        },
        TURNS_LIMIT,
      )
    },
  )
})
