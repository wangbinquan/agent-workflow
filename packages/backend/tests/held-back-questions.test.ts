// Two kinds of question may wait for one agent: the answers to what it asked, and what a person asks of it on the board. A run
// takes one kind. The other is held back, and is sent on by itself once that run is over. In some of these ways the task could
// not be finished, or not from its page, and in one a change was lost while the task said “done”. The gate of RFC-751 found
// them on 2026-12-30; all are older, and need no wrapper.
// - The agent runs behind another one that hears its question first. Its answers were in its queue already, and what the
//   person asks of it was put behind them. Its start was refused then, whatever anybody did: resuming the task and retrying
//   the node ended in the same way. While its run was still to come, the whole batch was refused instead, although nothing
//   was at work.
// - What was held back was sent on while the agent's last run was being merged. The new run took the place of that one, the
//   merge was refused, and the task said “running” for ever.
// - It was sent on although a person was still to settle that merge. The new run took the place of that one as well: the change
//   was given up, and nobody was asked about it any more. The same happened when the merge had broken off with an error,
//   and when the service had stopped before it (`wrapper-goes-on-after-a-kill.test.ts`).
// - It was sent on although the agent had asked again in that run. The new run could not start before that was answered, and
//   stood in the way of the answer: it could not be sent from the board, though nothing was at work.
// - The page sends everything that is staged at once. One question for an agent that still had to run for an earlier one, and
//   the whole batch was refused, what was for the others too. Nothing was at work, though: a question that a person has written
//   holds the task until it is sent, and so that run could not come either.
import { describe, expect, test } from 'bun:test'

import { MERGE_AGENT_NAME } from '@/modules/source-control/domain/mergeConflictResolution'

import { describeEachProvider } from './helpers/eachProvider'
import {
  ACTED,
  ask,
  ASK,
  ASKED,
  ASKED_TOO,
  DONE,
  IN_FLIGHT,
  say,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { rejectionOf } from './helpers/rejectionOf'
import { adds, LOOKS, wrapperScenes, writes, type Plan } from './helpers/wrapperScenes'

/** What a person asks on the board. */
const OWN = 'Name it c.'
const OWN_TOO = 'Shorter, please.'
const OWN_AGAIN = 'Name the owner.'
const NOBODY_ELSE = 'Name the reader.'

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

  // first → check → asker → last, and a neighbour. The asker is to run behind a document that waits for its review.
  describe('something in the batch is for an agent that still has to run for an earlier question', () => {
    const plan: Plan = {
      agents: {
        first: { req: 'in' },
        neighbour: { req: 'in' },
        asker: { doc: 'check' },
        last: { doc: 'asker' },
      },
      reviews: { check: { shows: 'first' } },
      asks: ['asker', 'last'],
    }

    test.each(['asker', 'neighbour'])(
      'of another kind: it waits, and one more question for the %s goes',
      async (other) => {
        const f = await scene(plan, {
          first: [say('doc 1'), say('doc 2')],
          neighbour: [DONE, DONE],
          asker: [ASK, DONE, DONE],
          last: [DONE],
        })
        await f.decide('approved')
        await f.addQuestion('first', OWN)
        await f.addQuestion('asker', OWN_TOO)
        await f.answerOnTheBoard(ASKED)
        await f.dispatch(...(await f.unsent()))
        const [heldBack] = await f.unsent()
        await f.goOn()
        await f.shows({ task: 'awaiting_review', ran: 'asker first first neighbour' })
        await f.addQuestion(other, OWN_AGAIN)
        await f.decide('approved')
        await f.shows({ task: 'awaiting_human', ran: 'asker first first neighbour' })

        expect(await f.dispatch(...(await f.unsent()))).toMatchObject({
          reruns: [{ targetNodeId: other }],
          deferred: [{ entryId: heldBack, homeNodeId: 'asker' }],
        })
        expect(await f.cards()).toMatchObject({ [ASKED]: 'staged', [OWN_AGAIN]: 'processing' })
        await f.goOn()
        const isForTheAsker = other === 'asker'
        await f.shows({
          neighbour: isForTheAsker ? ['req=x'] : ['req=x', `req=x | ${OWN_AGAIN}`],
          asker: [
            'doc=doc 1',
            `doc=doc 2 |${isForTheAsker ? ` ${OWN_AGAIN} |` : ''} ${OWN_TOO}`,
            `doc=doc 2 | ${ASKED}`,
          ],
          last: ['doc=ready'],
        })
      },
      TURNS_LIMIT,
    )

    test(
      'of the same kind, and its run is there already: it waits for that run, and what is for the neighbour goes',
      async () => {
        const f = await scene(plan, {
          first: [say('doc 1'), say('doc 2')],
          neighbour: [DONE, DONE],
          asker: [DONE, DONE, DONE],
          last: [ASK, DONE],
        })
        await f.decide('approved')
        await f.dispatch(await f.addQuestion('first', OWN))
        await f.goOn()
        await f.shows({ task: 'awaiting_review', ran: 'asker first first last neighbour' })
        const sentAlone = await f.addQuestion('asker', OWN_TOO)
        await f.goOn()
        await f.dispatch(sentAlone)
        await f.answer('continue')
        await f.goOn()
        await f.shows({ task: 'awaiting_review', ran: 'asker first first last neighbour' })
        const later = await f.addQuestion('asker', OWN_AGAIN)
        await f.addQuestion('neighbour', NOBODY_ELSE)
        await f.decide('approved')
        await f.shows({ task: 'awaiting_human', ran: 'asker first first last neighbour' })
        expect(await f.statuses('asker')).toEqual(['done', 'pending'])

        // By itself it cannot go, and there is nothing else to send.
        expect(await rejectionOf(f.dispatch(later))).toMatchObject(IN_FLIGHT)
        expect(await f.dispatch(...(await f.unsent()))).toMatchObject({
          reruns: [{ targetNodeId: 'neighbour' }],
          deferred: [{ entryId: later, homeNodeId: 'asker' }],
        })
        await f.goOn()
        await f.shows({
          neighbour: ['req=x', `req=x | ${NOBODY_ELSE}`],
          asker: ['doc=doc 1', `doc=doc 2 | ${OWN_TOO}`, `doc=doc 2 | ${OWN_AGAIN}`],
        })
        expect((await f.prompts('last')).at(-1)).toContain(ASKED)
      },
      TURNS_LIMIT,
    )
  })

  describe.each([
    ['no wrapper', {}],
    ['a git wrapper', { git: { box: ['asker'] } }],
  ] as const)(
    'the agent asks again in the run for the first ones, with %s around it',
    (_, around) => {
      const asksAgain = async () => {
        const f = await scene(
          { agents: { first: { req: 'in' }, asker: { doc: 'first' } }, asks: ['asker'], ...around },
          { first: [say('doc')], asker: [ASK, ask(ASKED_TOO), DONE, DONE] },
        )
        await f.answerOnTheBoard(ASKED)
        const heldBack = await f.addQuestion('asker', OWN)
        await f.dispatch(...(await f.unsent()))
        await f.goOn()
        await f.shows({ task: 'awaiting_human', turns: 'first asker asker' })
        expect(await f.statuses('asker')).toEqual(['done', 'done'])
        expect(await f.unsent()).toContain(heldBack)
        return f
      }
      const before = ['doc=doc', `doc=doc | ${ASKED}`]

      test(
        'the answer on its page comes first, and then what was held back',
        async () => {
          const f = await asksAgain()
          await f.answer('continue', ASKED_TOO)
          await f.goOn()
          await f.shows({
            asker: [...before, `doc=doc | ${ASKED} | ${ASKED_TOO}`, `doc=doc | ${OWN}`],
          })
        },
        TURNS_LIMIT,
      )

      test(
        'the answer on the board can be sent, together with what was held back',
        async () => {
          const f = await asksAgain()
          await f.answerOnTheBoard(ASKED_TOO)
          await f.dispatch(...(await f.unsent()))
          await f.goOn()
          // Of two kinds in one batch, the older one goes first.
          await f.shows({
            asker: [...before, `doc=doc | ${OWN} | ${ASKED}`, `doc=doc | ${ASKED_TOO}`],
          })
        },
        TURNS_LIMIT,
      )
    },
  )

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

      // The task went on to “done” without that change, if only the next merge came through.
      test(
        'nor is it sent on when that merge breaks off: the task fails for it, as it does without a question',
        async () => {
          const isInAWrapper = around === 'a git wrapper'
          const f = await scene(
            {
              agents: { first: { req: 'in' }, asker: { doc: 'first' } },
              asks: ['asker'],
              ...(isInAWrapper ? { git: { box: ['asker'] } } : {}),
            },
            {
              first: [say('doc')],
              asker: [ASK, { ...adds('c', 'found 1'), waitFile: ACTED }, adds('c d'), LOOKS],
            },
          )
          await f.answerOnTheBoard(ASKED)
          await f.addQuestion('asker', OWN_TOO)
          await f.dispatch(...(await f.unsent()))
          const release = await f.duringTurn(3, async () =>
            f.jam(isInAWrapper ? (await f.newest('box')).isoWorktreePath! : f.worktree),
          )
          await f.shows({ task: 'failed', turns: 'first asker asker', files: '' })

          release()
          // A wrapper that has failed starts anew by itself. Without one, a person has the agent run again.
          if (isInAWrapper) await f.goOn()
          else await f.retry('asker', 'alone')
          await f.shows({
            files: 'c d',
            asker: [
              'doc=doc',
              `doc=doc | ${ASKED}`,
              ...(isInAWrapper ? [] : ['doc=doc']),
              `doc=doc | ${OWN_TOO}`,
            ],
          })
        },
        TURNS_LIMIT,
      )

      test(
        'or until a person has settled that change with the one of its neighbour',
        async () => {
          const same = (says: string): Step => writes({ 'same.txt': `${says}\n` }, says)
          const f = await scene(
            {
              agents: {
                first: { req: 'in' },
                neighbour: { doc: 'first' },
                asker: { doc: 'first' },
              },
              asks: ['asker'],
              ...(around === 'a git wrapper' ? { git: { box: ['neighbour', 'asker'] } } : {}),
            },
            {
              first: [say('doc')],
              neighbour: [adds('a', 'read 1'), same('theirs')],
              asker: [ASK, { ...same('mine'), waitFile: ACTED }, LOOKS],
              [MERGE_AGENT_NAME]: [{ output: { resolution: 'cannot' } }],
            },
          )
          await f.answerOnTheBoard(ASKED)
          await f.addQuestion('neighbour', OWN)
          const heldBack = await f.addQuestion('asker', OWN_TOO)
          await f.dispatch(...(await f.unsent()))
          await f.duringTurn(5, async () => {
            while ((await f.newest('neighbour')).mergeState !== 'merged') await Bun.sleep(5)
            expect(await f.statuses('neighbour')).toEqual(['done', 'done'])
          })
          const ran = `asker asker first ${MERGE_AGENT_NAME} neighbour neighbour`
          await f.shows({ task: 'awaiting_human', ran: ran.split(' ').sort().join(' ') })
          expect(await f.unsent()).toEqual([heldBack])
          expect(f.unsettled()).toBe(1)

          f.settle({ 'same.txt': 'both\n' })
          await f.goOn()
          await f.shows({
            files: 'a same=both',
            asker: ['doc=doc', `doc=doc | ${ASKED}`, `doc=doc | ${OWN_TOO}`],
          })
          expect(await f.said('asker')).toEqual(['mine', 'a same=both'])
        },
        TURNS_LIMIT,
      )
    },
  )
})
