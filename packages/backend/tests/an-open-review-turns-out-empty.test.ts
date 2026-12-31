// A review shows the documents of a list, and is open. The list is written again and is empty now: there is nothing to
// decide any more, so the review is approved by itself (RFC-202), in the middle of the drive that has found it out.
//
// Found on 2026-12-30: that also moved the task from `awaiting_review` to `pending`, as a person's decision does (RFC-333).
// But a task that waits while its drive is at work waits for something else, a gate that has opened in the same drive. A
// `pending` task that nobody has asked to go on stays as it is, and the document that was open could not be decided either
// (`illegal-task-transition`, “cannot release-review”). It is the end of the drive that says what the task waits for.
import { expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import { ACTED, say, TURNS_LIMIT } from './helpers/questionTurns'
import { wrapperScenes, type Scene } from './helpers/wrapperScenes'

describeEachProvider('an open review whose list turns out empty', (provider) => {
  const scene = wrapperScenes(provider)
  const start = async (secondDraft: string) =>
    await scene(
      {
        agents: { lister: { req: 'in' }, writer: { req: 'in' } },
        reviews: { list: { shows: 'lister' }, draft: { shows: 'writer', again: ['lister'] } },
      },
      {
        lister: [say('doc one'), { ...say(''), waitFile: ACTED }],
        writer: [say('doc first'), say(secondDraft)],
      },
      { agents: { lister: { outputKinds: { out: 'list<markdown>' } } } },
    )
  /** The draft is sent back; what the list shows is written again as well, and comes to its end after `isReached`. */
  const sendBack = async (f: Scene, isReached: () => Promise<boolean>) => {
    expect(await f.statuses('list')).toEqual(['awaiting_review'])
    await f.duringTurn(
      4,
      async () => {
        while (!(await isReached())) await Bun.sleep(20) // sleep-ok: the scheduler opens it, there is nothing to await here
      },
      () => f.decide('iterated', 'draft'),
    )
  }

  test(
    'the task goes on waiting for the document that has just opened, which can be decided',
    async () => {
      const f = await start('doc second')
      await sendBack(f, async () => (await f.newest('draft')).status === 'awaiting_review')
      expect(await f.statuses('list')).toEqual(['done'])
      await f.shows({ task: 'awaiting_review' })
      await f.decide('approved', 'draft')
      await f.shows({ ran: 'lister lister writer writer' })
    },
    TURNS_LIMIT,
  )
})
