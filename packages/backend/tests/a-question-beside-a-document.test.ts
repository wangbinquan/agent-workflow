// A question and a document may be open at the same time: of two branches of a task that stand side by side, one hands a
// document to a review, and the agent of the other asks. The first of the two gates stops the task at once (RFC-333), while
// the branch beside it goes on and comes to its own gate, or calls another workflow.
//
// Found on 2026-12-30 with the gate of RFC-751, and older than that. With the document first, the question was refused
// (`illegal-task-transition`, “cannot park-human”) and nobody was shown it: once the document was approved, the node that had
// asked counted as done, the next one was handed nothing at that port, and the task ended as done. With the question first,
// the document was not opened before the answer (`review-task-not-dispatchable`), and a node that calls another workflow
// failed until then (`parent-task-not-running`). What RFC-023 §7.3 says holds now: on the task the question goes before the
// document, and either of the two can be settled first.
import { expect, test } from 'bun:test'

import { MERGE_AGENT_NAME } from '@/modules/source-control/domain/mergeConflictResolution'

import { describeEachProvider } from './helpers/eachProvider'
import { ACTED, ASK, ASKED, DONE, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import {
  adds,
  CALLS_ANOTHER,
  tellsTheCaller,
  theOtherWorkflow,
  wrapperScenes,
  writes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

/** Until the gate of this node is open. The branch beside it is at work meanwhile. */
async function isOpen(f: Scene, gate: string) {
  while (!(await f.statuses(gate)).some((status) => status.startsWith('awaiting_')))
    await Bun.sleep(20) // sleep-ok: the scheduler opens it, there is nothing to await here
}

describeEachProvider('a question beside a document', (provider) => {
  const scene = wrapperScenes(provider)
  const answers = async (f: Scene) => {
    await f.answer('continue')
    await f.goOn()
  }

  const FLAT: Plan = {
    agents: {
      writer: { req: 'in' },
      asker: { req: 'in' },
      reader: { doc: 'check', word: 'asker' },
    },
    reviews: { check: { shows: 'writer' } },
    asks: ['asker'],
  }
  const cases = (['document', 'question'] as const).flatMap((first) =>
    (['document', 'question'] as const).map((settled) => [first, settled] as const),
  )
  test.each(cases)(
    'the %s opens first, and the %s is settled first: the next node gets both',
    async (first, settled) => {
      const f = await scene(
        FLAT,
        {
          writer: [first === 'document' ? say('doc') : { ...say('doc'), waitFile: ACTED }],
          asker: [first === 'question' ? ASK : { ...ASK, waitFile: ACTED }, say('told')],
          reader: [DONE],
        },
        { unstarted: true },
      )
      await f.duringTurn(2, () => isOpen(f, first === 'document' ? 'check' : 'gate-asker'))
      expect(await f.statuses('check')).toEqual(['awaiting_review'])
      expect(await f.statuses('gate-asker')).toEqual(['awaiting_human'])
      await f.shows({ task: 'awaiting_human', reader: [] })
      if (settled === 'question') {
        await answers(f)
        await f.shows({ task: 'awaiting_review', reader: [] })
        await f.decide('approved')
      } else {
        await f.decide('approved')
        await f.shows({ task: 'awaiting_human', reader: [] })
        await answers(f)
      }
      await f.shows({
        ran: 'asker asker reader writer',
        asker: ['req=x', `req=x | ${ASKED}`],
        reader: ['doc=doc word=told'],
      })
      expect(await f.statuses('check')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test(
    'one of them is in a wrapper',
    async () => {
      const f = await scene(
        {
          git: { box: ['asker'] },
          agents: {
            writer: { req: 'in' },
            asker: { req: 'in' },
            reader: { doc: 'check', changes: 'box' },
          },
          reviews: { check: { shows: 'writer' } },
          asks: ['asker'],
        },
        { writer: [say('doc')], asker: [{ ...ASK, waitFile: ACTED }, adds('a')], reader: [DONE] },
        { unstarted: true },
      )
      await f.duringTurn(2, () => isOpen(f, 'check'))
      await f.shows({ task: 'awaiting_human', box: ['awaiting_human wrapper-init'] })
      await f.decide('approved')
      await f.shows({ task: 'awaiting_human', reader: [] })
      await answers(f)
      await f.shows({ reader: ['doc=doc changes=a'] })
    },
    TURNS_LIMIT,
  )

  test(
    'a merge that waits for a person goes before the document in the same way',
    async () => {
      const same = (says: string): Step => ({
        ...writes({ 'same.txt': `${says}\n` }),
        waitFile: ACTED,
      })
      const f = await scene(
        {
          agents: { writer: { req: 'in' }, one: { req: 'in' }, two: { req: 'in' } },
          reviews: { check: { shows: 'writer' } },
        },
        {
          writer: [say('doc')],
          one: [same('one')],
          two: [same('two')],
          [MERGE_AGENT_NAME]: [{ output: { resolution: 'cannot' } }],
        },
        { unstarted: true },
      )
      await f.duringTurn(3, () => isOpen(f, 'check'))
      await f.shows({ task: 'awaiting_human' })
      expect(f.unsettled()).toBe(1)
      f.settle({ 'same.txt': 'both\n' })
      await f.goOn(true)
      await f.shows({ task: 'awaiting_review', files: 'same=both' })
      await f.decide('approved')
      await f.shows({ ran: `${MERGE_AGENT_NAME} one two writer`.split(' ').sort().join(' ') })
    },
    TURNS_LIMIT,
  )

  test(
    'a question that a person has written while a document opened can be sent as well',
    async () => {
      const f = await scene(
        {
          agents: { writer: { req: 'in' }, other: { req: 'in' } },
          reviews: { check: { shows: 'writer' } },
        },
        { writer: [say('doc'), say('short')], other: [{ ...DONE, waitFile: ACTED }] },
        { unstarted: true },
      )
      const question = await f.duringTurn(2, async () => {
        await isOpen(f, 'check')
        return await f.addQuestion('writer', 'Say it shorter.')
      })
      await f.shows({ task: 'awaiting_human' })
      await f.dispatch(question)
      await f.goOn()
      await f.shows({ task: 'awaiting_review', writer: ['req=x', 'req=x | Say it shorter.'] })
      await f.decide('approved')
      await f.shows({})
      expect(await f.documents()).toEqual(['doc superseded', 'short approved'])
    },
    TURNS_LIMIT,
  )

  test(
    'a node calls another workflow while the task waits already',
    async () => {
      const uninstall = tellsTheCaller(provider)
      try {
        const f = await scene(
          {
            git: { box: ['coder'] },
            agents: { coder: { req: 'in' }, asker: { req: 'in' } },
            asks: ['asker'],
            more: CALLS_ANOTHER,
          },
          {
            coder: [{ ...adds('a'), waitFile: ACTED }],
            asker: [ASK, DONE],
            worker: [say('report')],
          },
          { unstarted: true, columns: theOtherWorkflow(provider.db) },
        )
        await f.duringTurn(2, () => isOpen(f, 'gate-asker'))
        await f.shows({ task: 'awaiting_human' })
        expect(await f.statuses('call')).toEqual(['done'])
        await answers(f)
        await f.shows({ ran: 'asker asker coder worker' })
      } finally {
        uninstall()
      }
    },
    TURNS_LIMIT,
  )
})
