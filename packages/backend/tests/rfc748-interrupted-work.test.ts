// RFC-748: the rules that keep a step that something else would push aside. The first says which request of a person waits
// for the due step; it catches an older one that leaves the work for a later one half done. The second says what a round
// of a digital employee remembers; a round that a person asked for remembered the step before it, a second piece of news
// threw away what the first one had kept, or a step was still remembered long after a look had decided against it, and
// each of them is caught here. The third says what the graph delivery does with it once the merge request has been looked
// at, and with changes that wait in its workspace; it catches a step that goes on although the workspace was rebuilt under
// it, finished work that is forgotten, and work that disappears without a word.
// The journeys are in rfc748-news-and-work.test.ts and rfc748-finished-work.test.ts.
import { describe, expect, test } from 'bun:test'
import {
  interruptedGraphWork,
  type InterruptedGraphWork,
} from '@/modules/development-automation/domain/graph-development/interruptedWork'
import {
  comesAfterDueWork,
  interruptedWorkItem,
} from '@/modules/digital-employee/domain/interruptedWork'

describe('whether a request of a person waits for the step that is due', () => {
  /** The round that another request had started began at 20, and its next step is due. */
  const waits = (askedAt: number, change: Partial<Parameters<typeof comesAfterDueWork>[0]> = {}) =>
    comesAfterDueWork({
      due: 'check',
      starting: 'clarify',
      askedAt,
      requestBeganAt: 20,
      ...change,
    })

  test('it takes the place of what was under way when it was made', () => {
    expect(waits(21)).toBe(false)
    // The first steps of a task: nobody has asked for anything yet.
    expect(waits(10, { requestBeganAt: null })).toBe(false)
  })
  test('what another request has started since comes first', () => {
    expect(waits(10)).toBe(true)
    expect(waits(20)).toBe(true)
  })
  test('it does not wait when nothing is due, or when it asks for the due step itself', () => {
    expect(waits(10, { due: null })).toBe(false)
    expect(waits(10, { starting: 'check' })).toBe(false)
  })
})

describe('what a round remembers of the step that was due', () => {
  const news = { workItemRef: 'look', preemptsContinuation: true }
  const request = { workItemRef: 'build', preemptsContinuation: true, resumesBlocked: true }
  const rules = [news, request, { workItemRef: 'wait', preemptsContinuation: false }]
  const remembers = (
    round: Partial<Omit<Parameters<typeof interruptedWorkItem>[0], 'rules'>> & { starting: string },
  ) => interruptedWorkItem({ due: null, rule: null, before: null, rules, ...round })
  /** The round before was a look that kept `check`. */
  const looked = { workItemRef: 'look', remembered: 'check' }

  test('news that starts in the place of a due step keeps that step', () => {
    expect(remembers({ due: 'check', starting: 'look', rule: news })).toBe('check')
    // Nothing was due: the Case waited.
    expect(remembers({ starting: 'look', rule: news })).toBeUndefined()
  })
  test('a step that starts because it was due keeps nothing of itself', () => {
    expect(remembers({ due: 'check', starting: 'check' })).toBeUndefined()
    expect(remembers({ due: 'check', starting: 'check', before: looked })).toBeUndefined()
  })
  test('the look that follows a look keeps what the first one had kept', () => {
    // It ended and asked for another one, or it was stopped and somebody let it go on.
    expect(remembers({ due: 'look', starting: 'look', before: looked })).toBe('check')
    // More news came before that, or while it waited for an answer.
    expect(remembers({ due: 'look', starting: 'look', rule: news, before: looked })).toBe('check')
    expect(remembers({ starting: 'look', rule: news, before: looked })).toBe('check')
  })
  test('a step that a look did not go on with is over, whatever comes next', () => {
    expect(remembers({ due: 'repair', starting: 'repair', before: looked })).toBeUndefined()
    // More news came before the step that the look had chosen, which is the one to come back to now.
    expect(remembers({ due: 'repair', starting: 'look', rule: news, before: looked })).toBe(
      'repair',
    )
    // A round that is no look decides nothing about it.
    const other = { ...looked, workItemRef: 'wait' }
    expect(remembers({ due: 'repair', starting: 'repair', before: other })).toBe('check')
  })
  test('a step that is due now replaces an older one', () => {
    expect(remembers({ due: 'send', starting: 'look', rule: news, before: looked })).toBe('send')
  })
  test('what a person asked for replaces everything, and is itself kept like any other step', () => {
    expect(remembers({ due: 'check', starting: 'build', rule: request })).toBeUndefined()
    expect(
      remembers({ due: 'look', starting: 'build', rule: request, before: looked }),
    ).toBeUndefined()
    expect(remembers({ due: 'build', starting: 'look', rule: news })).toBe('build')
  })
})

describe('what becomes of the work once the merge request has been looked at', () => {
  const OLD = 'a'.repeat(40)
  const NEW = 'b'.repeat(40)
  const LATER = 'f'.repeat(40)
  const OWN = 'e'.repeat(40)
  const tree = 'c'.repeat(40)
  const other = 'd'.repeat(40)
  /** Made of the tree that was verified last, and handed to the merge request. */
  const handedOver = {
    status: 'prepared',
    treeOid: tree,
    baselineSha: OLD,
    commitSha: OWN as string | null,
  }
  const published = { ...handedOver, status: 'published' }
  const pipeline = { source: 'pipeline', status: 'resolved', headSha: OLD as string | null }
  /** The commit of the merge request: its own once the candidate is published. */
  const standsOn = ({ candidate }: Partial<InterruptedGraphWork>) =>
    candidate?.status === 'published' ? OWN : OLD
  const outcome = (
    step: string | null,
    change: Partial<InterruptedGraphWork> = {},
    now = standsOn(change),
    before = standsOn(change),
  ) =>
    interruptedGraphWork({
      step,
      result: 'monitoring',
      verifiedTreeOid: null,
      candidate: null,
      problems: null,
      head: { before, now },
      ...change,
    })
  /** On the commit from before, and on one from elsewhere. */
  const both = (step: string | null, change: Partial<InterruptedGraphWork> = {}) => [
    outcome(step, change),
    outcome(step, change, NEW),
  ]

  test('an implementation goes on, on the code before or on a new one', () => {
    expect(both('implement-change')).toEqual(['go-on', 'go-on'])
    // What an earlier one had left does not hold it up.
    expect(both('implement-change', { result: 'implemented' })).toEqual(['go-on', 'go-on'])
  })
  test('finished changes are verified as long as they lie in the workspace, whatever became of the last verification', () => {
    for (const work of [
      { result: 'implemented' },
      { result: 'implemented', verifiedTreeOid: tree, candidate: published },
      { result: 'verified', verifiedTreeOid: tree },
      { result: 'verified', verifiedTreeOid: tree, candidate: { ...published, treeOid: other } },
      { result: 'verification-failed', verifiedTreeOid: tree },
      // Verified once more while its publication had stopped.
      { result: 'monitoring', verifiedTreeOid: tree, candidate: handedOver },
      { result: 'verification-failed', verifiedTreeOid: tree, candidate: handedOver },
    ])
      expect([work, both('verify-change', work)]).toEqual([work, ['go-on', 'lost']])
  })
  test('a verification with nothing behind it is not taken up again', () => {
    for (const work of [
      { result: 'monitoring' },
      // There was nothing to verify.
      { result: 'verification-failed' },
      // Published work was verified once more.
      { result: 'verified', verifiedTreeOid: tree, candidate: published },
      { result: 'verification-failed', verifiedTreeOid: tree, candidate: published },
      { result: 'monitoring', verifiedTreeOid: tree, candidate: published },
      { result: 'monitoring', verifiedTreeOid: tree, candidate: { ...published, treeOid: other } },
    ])
      expect([work, both('verify-change', work)]).toEqual([work, [null, null]])
  })
  test('a tree that was published before does not say that the changes are in the merge request now', () => {
    // Somebody pushed on top of it, and the last implementation took that change back.
    const work = { verifiedTreeOid: tree, candidate: published }
    for (const result of ['verified', 'verification-failed'])
      expect([
        result,
        outcome('verify-change', { ...work, result }, NEW, NEW),
        outcome('verify-change', { ...work, result }, LATER, NEW),
      ]).toEqual([result, 'go-on', 'lost'])
    // Nothing was implemented since.
    for (const now of [NEW, LATER])
      expect(outcome('verify-change', { ...work, result: 'monitoring' }, now, NEW)).toBeNull()
  })
  test('a verified candidate is handed over, and published on the commit it was made for', () => {
    expect(both('deliver-result', { result: 'verified', verifiedTreeOid: tree })).toEqual([
      'go-on',
      'lost',
    ])
    expect(
      both('deliver-result', { result: 'verified', verifiedTreeOid: tree, candidate: published }),
    ).toEqual(['go-on', null])
    expect(both('deliver-result')).toEqual([null, null])

    const work = { verifiedTreeOid: tree, candidate: handedOver }
    for (const result of ['verified', 'monitoring'])
      expect([result, both('publish-mr', { ...work, result })]).toEqual([result, ['go-on', 'lost']])
    for (const status of ['published', 'obsolete'])
      expect(both('publish-mr', { ...work, candidate: { ...handedOver, status } })).toEqual([
        null,
        null,
      ])
    expect(both('publish-mr')).toEqual([null, null])
  })
  test('its own commit is not the push of somebody else', () => {
    const work = { result: 'verified', verifiedTreeOid: tree, candidate: handedOver }
    expect(outcome('publish-mr', work, OWN)).toBe('go-on')
    // Whatever was due instead: the changes are in the merge request.
    for (const step of ['verify-change', 'deliver-result', null])
      expect([step, outcome(step, work, OWN)]).toEqual([step, null])
    // Somebody pushed on top of it later on.
    expect(outcome('publish-mr', work, NEW, OWN)).toBeNull()
    // The next implementation was done by then, and it is not in that commit.
    expect(outcome('verify-change', { ...work, result: 'implemented' }, OWN)).toBe('lost')
  })
  test('the changes of a care round are not missed: the merge request asks for them again', () => {
    const candidate = { ...handedOver, treeOid: other }
    const work = { verifiedTreeOid: tree, candidate }
    expect(both('publish-mr', work)).toEqual(['go-on', null])
    expect(outcome('publish-mr', work, OWN)).toBe('go-on')
    // They were made on top of an implementation that had not been published yet.
    for (const result of ['implemented', 'verified'])
      expect([
        result,
        both('publish-mr', { ...work, result }),
        outcome('publish-mr', { ...work, result }, OWN),
      ]).toEqual([result, ['go-on', 'lost'], 'go-on'])
  })
  test('an implementation that waits without a due step is missed as well', () => {
    for (const work of [
      { result: 'implemented' },
      { result: 'verified', verifiedTreeOid: tree },
      { result: 'verification-failed', verifiedTreeOid: tree },
      { verifiedTreeOid: tree, candidate: handedOver },
    ])
      expect([work, both(null, work)]).toEqual([work, [null, 'lost']])
    expect(both(null)).toEqual([null, null])
    expect(both(null, { result: 'awaiting-request' })).toEqual([null, null])
  })
  test('the repair of a pipeline is committed on the commit whose pipeline failed', () => {
    expect(both('prepare-change', { problems: pipeline })).toEqual(['go-on', null])
    // Published long ago, so something else is due; not repaired yet; or the ledger of the review knows about it.
    expect(outcome('prepare-change', { problems: { ...pipeline, headSha: OWN } })).toBeNull()
    expect(outcome('prepare-change', { problems: { ...pipeline, status: 'open' } })).toBeNull()
    expect(outcome('prepare-change', { problems: { ...pipeline, source: 'review' } })).toBeNull()
    expect(outcome('prepare-change')).toBeNull()
  })
  test('every other step is found again by the look itself', () => {
    for (const step of ['repair-feedback', 'collect-pipeline', 'repair-conflict', 'review-design'])
      expect([step, both(step)]).toEqual([step, [null, null]])
  })
})
