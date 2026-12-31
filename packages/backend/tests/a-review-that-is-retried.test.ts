// A person retries a review. The page has a button for it only when the review has failed or was canceled; otherwise it is
// asked for through the interface or MCP (`retry_node`).
//
// Found on 2026-12-30 with the gate of RFC-751, and older than that. Of a review that had been approved the decision went on
// counting, for it was about the same document, while the newest run of the review was the one that the retry had written: the
// task failed (“scheduler stalled”), and did so again each time somebody let it go on. A review that was open asked a second
// time beside the first; when the older of the two was sent back, its run stayed `pending` in a task that was done.
import { expect, test } from 'bun:test'

import { joinMarkdownDocs } from '@agent-workflow/shared'

import { describeEachProvider } from './helpers/eachProvider'
import { say, TURNS_LIMIT } from './helpers/questionTurns'
import { adds, wrapperScenes, type Plan, type Scene } from './helpers/wrapperScenes'

describeEachProvider('a review that is retried', (provider) => {
  const scene = wrapperScenes(provider)
  const PLAIN: Plan = {
    agents: { writer: { req: 'in' }, reader: { doc: 'check' }, next: { word: 'reader' } },
    reviews: { check: { shows: 'writer' } },
  }
  const start = async (...drafts: string[]) =>
    await scene(PLAIN, {
      writer: drafts.map(say),
      reader: [say('one'), say('two')],
      next: [say('one'), say('two')],
    })
  const statusesOf = async (f: Scene, nodeId: string) =>
    (await f.all(nodeId)).map(({ status }) => status)

  test.each(['alone', 'with what follows'] as const)(
    'asks again once it has been approved, and what has read it runs again after that: retried %s',
    async (how) => {
      const f = await start('doc')
      await f.decide()
      await f.shows({ turns: 'writer reader next' })
      await f.retry('check', how)
      await f.shows({ task: 'awaiting_review', turns: 'writer reader next' })
      expect(await f.documents()).toEqual(['doc approved', 'doc pending'])
      await f.decide()
      await f.shows({ turns: 'writer reader next reader next' })
      expect(await statusesOf(f, 'check')).toEqual(['done', 'failed', 'done'])
    },
    TURNS_LIMIT,
  )

  test(
    'the document can be sent back this time',
    async () => {
      const f = await start('doc one', 'doc two')
      await f.decide()
      await f.retry('check', 'alone')
      await f.decide('iterated')
      expect(await f.documents()).toEqual([
        'doc one approved',
        'doc one iterated',
        'doc two pending',
      ])
      await f.decide()
      await f.shows({
        writer: ['req=x', 'req=x | Shorter, please.'],
        reader: ['doc=doc one', 'doc=doc two'],
      })
    },
    TURNS_LIMIT,
  )

  test(
    'of a list it shows what was chosen before',
    async () => {
      const f = await scene(
        { ...PLAIN, agents: { ...PLAIN.agents, reader: { docs: 'check.accepted' } } },
        {
          writer: [say(joinMarkdownDocs(['doc one', 'doc two']))],
          reader: [say('one'), say('two')],
          next: [say('one'), say('two')],
        },
        { agents: { writer: { outputKinds: { out: 'list<markdown>' } } } },
      )
      await f.decide('approved', 'check', [1])
      await f.retry('check', 'alone')
      await f.shows({ task: 'awaiting_review' })
      await f.decide()
      await f.shows({ reader: ['docs=doc two', 'docs=doc two'] })
    },
    TURNS_LIMIT,
  )

  test(
    'in a git wrapper that has finished: the wrapper goes on',
    async () => {
      const f = await scene(
        {
          ...PLAIN,
          agents: { ...PLAIN.agents, next: { list: 'box' } },
          git: { box: ['writer', 'check', 'reader'] },
        },
        {
          writer: [{ ...adds('w'), output: { out: 'doc' } }],
          reader: [adds('a'), adds('b')],
          next: [say('one'), say('two')],
        },
      )
      await f.decide()
      await f.shows({ next: ['list=a w'] })
      await f.retry('check', 'alone')
      await f.shows({ task: 'awaiting_review' })
      await f.decide()
      await f.shows({
        turns: 'writer reader next reader next',
        next: ['list=a w', 'list=a b w'],
      })
    },
    TURNS_LIMIT,
  )

  test.each(['approved', 'iterated', 'rejected'] as const)(
    'one that is open stays as it is, and can be %s',
    async (decision) => {
      const f = await start('doc one', 'doc two')
      await f.retry('check', 'alone')
      expect(await f.documents()).toEqual(['doc one pending'])
      await f.decide(decision)
      if (decision !== 'approved') await f.decide()
      await f.shows({ reader: [decision === 'approved' ? 'doc=doc one' : 'doc=doc two'] })
      expect(await statusesOf(f, 'check')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test(
    'one that is open once more stays as it is as well when its first run is retried, which has been decided',
    async () => {
      const f = await start('doc')
      await f.decide()
      await f.retry('check', 'alone')
      const asItWas = await statusesOf(f, 'check')
      await f.retry('check', 'alone', 0)
      expect(await statusesOf(f, 'check')).toEqual(asItWas)
      expect(await f.documents()).toEqual(['doc approved', 'doc pending'])
      await f.decide()
      await f.shows({ turns: 'writer reader next reader next' })
    },
    TURNS_LIMIT,
  )

  test(
    'one that waits for the document that it has sent back gets it',
    async () => {
      const f = await scene(PLAIN, {
        writer: [say('doc one'), { crash: true }, say('doc two')],
        reader: [say('one')],
        next: [say('one')],
      })
      await f.decide('iterated')
      await f.shows({ task: 'failed' })
      await f.retry('check', 'alone')
      expect(await f.documents()).toEqual(['doc one iterated', 'doc two pending'])
      await f.decide()
      await f.shows({ reader: ['doc=doc two'] })
      expect(await statusesOf(f, 'check')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )
})
