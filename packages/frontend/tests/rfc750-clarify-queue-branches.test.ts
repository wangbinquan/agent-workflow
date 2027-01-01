// RFC-750 Q (design §5, §8.3) — the rarer turns of the clarify save queue.
//
// The implementation gate took one branch of the queue after the other out, and no case noticed these. Each of them
// decides whether an answer that a user has typed is kept, sent once and shown again where two things happen at the same
// time: the browser is still writing while the user goes on typing, another tab or another account has the same round, or
// a reply comes after the page has moved on. The ordinary course of an answer is in `clarify-draft-durability.test.ts`.

import type { ClarifyRound } from '@agent-workflow/shared'
import { describe, expect, test } from 'vitest'
import { ApiError } from '../src/api/client'
import type { UnconfirmedRow } from '../src/lib/clarify/draftStore'
import {
  createClarifyRoundQueues,
  type ClarifyRoundOpenOptions,
  type ClarifyRoundQueues,
  type ClarifyRoundSession,
} from '../src/lib/clarify/roundQueue'
import { clarifyRound } from './helpers/clarifyDraftServer'
import {
  COLLEAGUE,
  ME,
  OFFLINE,
  UNAVAILABLE,
  answer,
  deferred,
  draft,
  openQueue,
  roundWith,
  settle,
  startTab,
  value,
  writtenBy,
} from './helpers/clarifyQueue'
import { CLARIFY_ROUND_KEY as ROUND, unconfirmedRow } from './helpers/clarifyRowStore'

const NOT_AWAITING = new ApiError(409, 'clarify-round-not-awaiting', 'not awaiting')
const GONE = new ApiError(404, 'not-found', 'gone')
const never = (): Promise<never> => new Promise(() => undefined)

/** My refused B next to what the colleague has stored. */
async function withNotice() {
  const queue = await openQueue()
  queue.controller.edit('q1', answer('B'))
  queue.pause()
  await queue.sent[0]!.refuse(draft('theirs', 2000))
  expect(queue.shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
  return queue
}

const texts = (rows: readonly UnconfirmedRow[]): string[] =>
  rows.map((row) => `${row.answer.customText}${row.refused ? ' (refused)' : ''}`).sort()

/** A page of the round, which has not read this browser yet. */
const page = (
  queues: ClarifyRoundQueues,
  over: Partial<ClarifyRoundOpenOptions> = {},
): ClarifyRoundSession =>
  queues.open({
    round: roundWith({ q1: draft('A', 1000) }),
    userId: ME,
    fetchRound: never,
    ...over,
  })

const formOf = (session: ClarifyRoundSession, id = 'q1') => {
  const question = session.getView().questions[id]!
  return {
    form: question.answer.customText,
    notices: question.notices.map(({ kind, answer: kept }) => [kind, kept.customText]),
  }
}

describe('RFC-750 Q — "use this answer" while it is being carried out', () => {
  test('typed on meanwhile: that stays in the form, and the chosen one is a notice again', async () => {
    const { store, controller, notice, shown, rows, pause, sent } = await withNotice()
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    controller.edit('q1', answer('typed'))
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'typed', notices: [['earlier', 'B']] })
    expect(texts(rows())).toEqual(['B (refused)', 'typed'])
    pause()
    expect(sent.slice(1)).toMatchObject([{ answer: answer('typed'), on: 2000 }])
    await sent[1]!.confirm(3000)
    expect(shown()).toEqual({ form: 'typed', notices: [['server-differs', 'B']] })
    expect(texts(rows())).toEqual(['B (refused)'])
    expect(sent).toHaveLength(2)
  })

  test('typed on meanwhile, on top of an unconfirmed edit, and chosen after all later', async () => {
    const { store, controller, notice, shown, rows, pause, sent } = await withNotice()
    controller.edit('q1', answer('C'))
    await settle()
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    controller.edit('q1', answer('C and more'))
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'C and more', notices: [['earlier', 'B']] })
    expect(texts(rows())).toEqual(['B (refused)', 'C and more'])
    pause()
    expect(sent.slice(1)).toMatchObject([{ answer: answer('C and more'), on: 2000 }])
    await sent[1]!.confirm(3000)
    expect(shown()).toEqual({ form: 'C and more', notices: [['server-differs', 'B']] })
    // Chosen after all: on the version just stored.
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent.slice(2)).toMatchObject([{ answer: answer('B'), on: 3000 }])
  })

  test('what is typed meanwhile waits for it, and goes out then', async () => {
    const { store, controller, notice, shown, pause, sent } = await withNotice()
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    controller.edit('q1', answer('typed'))
    pause()
    expect(sent).toHaveLength(1)
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'typed', notices: [['earlier', 'B']] })
    expect(sent.slice(1)).toMatchObject([{ answer: answer('typed'), on: 2000 }])
  })

  test('typed on meanwhile, and this browser cannot write the choice', async () => {
    const { store, controller, notice, shown, rows, pause, sent, status } = await withNotice()
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    controller.edit('q1', answer('typed'))
    held.fail()
    await settle()
    expect(shown()).toEqual({ form: 'typed', notices: [['earlier', 'B']] })
    expect(notice()).toMatchObject({ busy: false, failed: true })
    expect(texts(rows())).toEqual(['B (refused)', 'typed'])
    pause()
    expect(sent.slice(1)).toMatchObject([{ answer: answer('typed'), on: 2000 }])
    expect(status().kind).toBe('saving')
  })

  test('submitted meanwhile: what is left can only be dismissed', async () => {
    const { store, controller, notice, shown, rows, sent } = await withNotice()
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    void controller.submitted([answer('theirs')])
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['read-only', 'B']] })
    expect(rows()).toHaveLength(1)
    controller.acknowledge(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(rows()).toEqual([])
    expect(sent).toHaveLength(1)
  })

  test('submitted meanwhile, and this browser cannot write the choice', async () => {
    const { store, controller, notice, shown, rows } = await withNotice()
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    void controller.submitted([answer('theirs')])
    held.fail()
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['read-only', 'B']] })
    controller.acknowledge(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(rows()).toEqual([])
  })

  test('submitted meanwhile with just that answer: nothing is left of it', async () => {
    const { store, controller, notice, shown, rows } = await withNotice()
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    void controller.submitted([answer('B')])
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(rows()).toEqual([])
  })

  test('the answer in the form is refused meanwhile: it has made way already', async () => {
    const { store, controller, notice, shown, rows, pause, sent } = await withNotice()
    controller.edit('q1', answer('C'))
    await settle()
    pause()
    expect(sent).toHaveLength(2)
    const held = store.holdNextWrite()
    controller.take(notice().rowId)
    await sent[1]!.refuse(draft('theirs again', 3000))
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(texts(rows())).toEqual(['B'])
  })

  test('another tab was done with it while I am typing: what I type is still saved', async () => {
    const { store, controller, notice, shown, pause, sent } = await withNotice()
    controller.edit('q1', answer('typed'))
    await settle()
    store.removeRow(ROUND, notice().rowId)
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'typed', notices: [] })
    pause()
    expect(sent.slice(1)).toMatchObject([{ answer: answer('typed'), on: 2000 }])
  })

  test('this browser cannot write the choice while I am typing: what I type is still saved', async () => {
    const { store, controller, notice, shown, pause, sent } = await withNotice()
    controller.edit('q1', answer('typed'))
    await settle()
    store.failNextWrite()
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'typed', notices: [['earlier', 'B']] })
    expect(notice()).toMatchObject({ busy: false, failed: true })
    pause()
    expect(sent.slice(1)).toMatchObject([{ answer: answer('typed'), on: 2000 }])
  })

  test('this browser cannot write the choice: all stays as it was, the notice says so, and the next try works', async () => {
    const { store, controller, notice, shown, rows, sent, status } = await withNotice()
    store.failNextWrite()
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    expect(notice()).toMatchObject({ busy: false, failed: true })
    expect(texts(rows())).toEqual(['B (refused)'])
    expect(status().kind).toBe('saved')
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent.slice(1)).toMatchObject([{ answer: answer('B'), on: 2000 }])
  })
})

describe('RFC-750 Q — typed before the page knew who was there', () => {
  /** I was here before, and now the page does not know who I am. */
  async function openUnnamed(
    found: readonly UnconfirmedRow[] = [],
    round = roundWith({ q1: draft('A', 1000) }),
  ) {
    const tab = startTab()
    const queues: ClarifyRoundQueues = createClarifyRoundQueues(tab.options)
    const open = (over: Partial<ClarifyRoundOpenOptions>): ClarifyRoundSession =>
      queues.open({ round, userId: ME, fetchRound: never, ...over })
    const before = open({})
    await settle()
    before.close()
    for (const row of found) tab.store.addRow(ROUND, row)
    const session = open({ userId: null })
    await settle()
    expect(session.getView().phase).toBe('loading')
    tab.elapse(5_000)
    await settle()
    expect(session.getView()).toMatchObject({ phase: 'ready', readFailed: true })
    return { tab, queues, session, shown: (id?: string) => formOf(session, id) }
  }

  test('the edit goes on in the queue of the user', async () => {
    const { tab, session, shown } = await openUnnamed()
    session.edit('q1', answer('B'))
    await settle()
    session.setUser(ME)
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(session.getView().readFailed).toBe(false)
    expect(tab.sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
    await tab.sent[0]!.confirm(2000)
    expect(tab.rows()).toEqual([])
    expect(session.getView().status.kind).toBe('saved')
  })

  test('what was not written yet is written once, and does not come back', async () => {
    const { tab, session, shown } = await openUnnamed()
    const held = tab.store.holdNextWrite()
    session.edit('q1', answer('X'))
    session.edit('q1', answer('Y'))
    session.setUser(ME)
    await settle()
    expect(shown()).toEqual({ form: 'Y', notices: [] })
    expect(tab.sent).toMatchObject([{ answer: answer('Y'), on: 1000 }])
    await tab.sent[0]!.confirm(2000)
    held.release()
    await settle()
    expect(texts(tab.rows())).toEqual([])
  })

  test('what was about to be deleted is not taken for an earlier answer', async () => {
    const { tab, session, shown } = await openUnnamed([
      unconfirmedRow('left', answer('left'), { base: 1000, userId: null }),
    ])
    expect(shown()).toEqual({ form: 'left', notices: [] })
    const held = tab.store.holdNextWrite()
    session.edit('q1', answer('typed over it'))
    session.setUser(ME)
    await settle()
    expect(shown()).toEqual({ form: 'typed over it', notices: [] })
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'typed over it', notices: [] })
    expect(texts(tab.rows())).toEqual(['typed over it'])
  })

  test('the array of an older version is turned into rows once', async () => {
    const tab = startTab()
    const queues: ClarifyRoundQueues = createClarifyRoundQueues(tab.options)
    const open = (over: Partial<ClarifyRoundOpenOptions>): ClarifyRoundSession =>
      queues.open({ round: roundWith({}), userId: ME, fetchRound: never, ...over })
    const before = open({})
    await settle()
    before.close()
    tab.store.setDraftArray(ROUND, [answer('from before')])
    const session = open({ userId: null })
    await settle()
    const held = tab.store.holdNextWrite()
    tab.elapse(5_000)
    session.edit('q1', answer('typed over it'))
    session.setUser(ME)
    await settle()
    const question = session.getView().questions['q1']!
    expect([question.answer.customText, question.notices.length]).toEqual(['typed over it', 0])
    held.release()
    await settle()
    expect(texts(tab.rows())).toEqual(['typed over it'])
    expect(tab.store.draftArray(ROUND)).toBeNull()
  })

  test('this tab has a queue of the user already: the page goes on with that, and nothing is lost', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const before = page(queues)
    await settle()
    before.edit('q1', answer('from before'))
    before.close()
    const session = page(queues, { userId: null })
    await settle()
    tab.elapse(5000)
    await settle()
    session.edit('q1', answer('typed now'))
    session.setUser(ME)
    await settle()
    expect(formOf(session)).toEqual({ form: 'typed now', notices: [['earlier', 'from before']] })
    session.edit('q1', answer('typed now, and on'))
    await settle()
    expect(formOf(session).form).toBe('typed now, and on')
    tab.pause()
    await settle()
    // What was typed before is on its way, so the later one waits for it.
    expect(tab.sent.map((one) => one.answer.customText)).toEqual(['from before'])
    await tab.sent[0]!.confirm(2000)
    tab.pause()
    await settle()
    expect(tab.sent.at(-1)).toMatchObject({ answer: answer('typed now, and on') })
  })

  test('an answer that names no user is there at the next opening', async () => {
    const { shown, sent } = await openQueue(roundWith({ q1: draft('A', 1000) }), [
      unconfirmedRow('mine', answer('B'), { base: 1000, userId: null }),
    ])
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
  })
})

describe('RFC-750 Q — "discard" is not carried out at once', () => {
  /** Another tab may still send it, so what the server holds is stored once more first (design §5.4). */
  async function declining() {
    const queue = await openQueue(roundWith({ q1: draft('A', 2000) }), [
      unconfirmedRow('other-tab', answer('B'), { base: 2000, editedAt: 10 }),
      unconfirmedRow('delivered', answer('A'), { base: 1000, editedAt: 20 }),
    ])
    queue.controller.decline('other-tab')
    expect(queue.sent).toHaveLength(1)
    return queue
  }

  test('the round takes no answers any more: the answer goes', async () => {
    const { sent, fetched, shown, rows } = await declining()
    await sent[0]!.fail(NOT_AWAITING)
    expect(fetched).toHaveLength(1)
    fetched[0]!.resolve(roundWith({ q1: draft('A', 2000) }, { status: 'canceled' }))
    await settle()
    expect(shown()).toEqual({ form: 'A', notices: [] })
    expect(rows()).toEqual([])
    expect(sent).toHaveLength(1)
  })

  test('the server said so, and the round is open after all: the notice says that it did not go through', async () => {
    const { controller, sent, fetched, notice, rows } = await declining()
    await sent[0]!.fail(NOT_AWAITING)
    fetched[0]!.resolve(roundWith({ q1: draft('A', 2000) }))
    await settle()
    expect(notice()).toMatchObject({ busy: false, failed: true })
    controller.decline('other-tab')
    await sent[1]!.confirm(3000)
    expect(rows()).toEqual([])
  })

  test('submitted before that: the answer does not come back', async () => {
    const queue = await openQueue(roundWith({ q1: draft('A', 2000) }), [
      unconfirmedRow('other-tab', answer('B'), { base: 2000, editedAt: 10 }),
      unconfirmedRow('delivered', answer('A'), { base: 1000, editedAt: 20 }),
    ])
    const { controller, sent, rows, shown } = queue
    controller.decline('other-tab')
    expect(sent).toHaveLength(1)
    void controller.submitted([answer('A')])
    await settle()
    expect(rows()).toEqual([])
    expect(shown()).toEqual({ form: 'A', notices: [] })
  })

  test('the answer had arrived, and what stood there cannot be put back: it can be tried again', async () => {
    const { controller, sent, shown, notice, rows } = await openQueue(
      roundWith({ q1: draft('A', 2000) }),
      [
        unconfirmedRow('other-tab', answer('B'), { base: 2000, editedAt: 10 }),
        unconfirmedRow('delivered', answer('A'), { base: 1000, editedAt: 20 }),
      ],
    )
    controller.decline('other-tab')
    await sent[0]!.refuse(draft('B', 2500, ME))
    await sent[1]!.fail(UNAVAILABLE)
    expect(notice()).toMatchObject({ busy: false, failed: true })
    expect(shown()).toEqual({ form: 'B', notices: [['server-differs', 'B']] })
    controller.loadRound(roundWith({ q1: draft('B', 2500, ME) }))
    expect(shown()).toEqual({ form: 'B', notices: [['server-differs', 'B']] })
    expect(notice()).toMatchObject({ busy: false, failed: true })
    controller.decline('other-tab')
    expect(sent[2]).toMatchObject({ answer: answer('A'), on: 2500 })
    await sent[2]!.confirm(3000)
    expect(shown()).toEqual({ form: 'A', notices: [] })
    expect(rows()).toEqual([])
  })

  test('there is no draft at all: it goes at once, whatever version it was typed on', async () => {
    const { controller, sent, rows } = await openQueue(roundWith({ q1: draft('A', 1000) }), [
      unconfirmedRow('earlier', answer('B'), { base: 3000, editedAt: 10 }),
      unconfirmedRow('latest', answer('C'), { base: 1000, editedAt: 20 }),
    ])
    await sent[0]!.refuse({ state: 'none' })
    controller.decline('earlier')
    await settle()
    expect(sent).toHaveLength(1)
    expect(rows().map(({ id }) => id)).toEqual(['latest'])
  })

  test('it goes after what is being typed', async () => {
    const { controller, sent, pause, shown, notice } = await openQueue(
      roundWith({ q1: draft('A', 1000) }),
      [
        unconfirmedRow('earlier', answer('B'), { base: 2000, editedAt: 10 }),
        unconfirmedRow('latest', answer('C'), { base: 1000, editedAt: 20 }),
      ],
    )
    await sent[0]!.fail(UNAVAILABLE)
    controller.edit('q1', answer('D'))
    controller.decline(notice().rowId)
    await settle()
    expect(sent).toHaveLength(1)
    pause()
    expect(sent.slice(1)).toMatchObject([{ answer: answer('D'), on: 1000 }])
    expect(shown().form).toBe('D')
  })

  test('what was stored once more is still the answer of the colleague', async () => {
    const { controller, sent, shown, open } = await openQueue(roundWith({ q1: draft('A', 2000) }), [
      unconfirmedRow('other-tab', answer('B'), { base: 2000, editedAt: 10 }),
      unconfirmedRow('delivered', answer('A'), { base: 1000, editedAt: 20 }),
    ])
    controller.decline('other-tab')
    await sent[0]!.confirm(3000)
    expect(controller.serverHolds('q1')).toMatchObject({ editorId: COLLEAGUE, updatedAt: 3000 })
    expect(shown()).toEqual({ form: 'A', notices: [] })
    await open(roundWith({ q1: draft('A', 3000) }))
    expect(shown()).toEqual({ form: 'A', notices: [] })
  })

  test('discarded while it is being saved: what stood there is stored again', async () => {
    const { controller, store, sent, open, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await settle()
    // Typed later in another tab, on what a colleague has stored since, and refused there.
    store.addRow(
      ROUND,
      unconfirmedRow('other', answer('C'), { base: 500, editedAt: 99, refused: true }),
    )
    await open(roundWith({ q1: draft('A', 1000) }))
    const { notices } = controller.question('q1')!
    expect(notices).toMatchObject([{ answer: answer('B') }, { answer: answer('C') }])
    controller.decline(notices[0]!.rowId)
    await sent[0]!.confirm(2000)
    await settle()
    expect(sent[1]).toMatchObject({ answer: answer('A'), on: 2000 })
    await sent[1]!.confirm(3000)
    expect(shown()).toEqual({ form: 'A', notices: [['server-differs', 'C']] })
  })
})

describe('RFC-750 Q — what is read from this browser', () => {
  test('a read that began before a row was deleted does not bring it back', async () => {
    const { controller, store, sent, rows, shown } = await openQueue(
      roundWith({ q1: draft('A', 1000) }),
      [unconfirmedRow('mine', answer('B'), { base: 1000 })],
    )
    const stored = controller.storedRowIds()
    const read = await store.read(ROUND)
    await sent[0]!.confirm(2000)
    expect(rows()).toEqual([])
    controller.restore(read, stored)
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent).toHaveLength(1)
    expect(controller.getStatus().kind).toBe('saved')
  })

  test('typed while it could not be read: reading it later does not send that early', async () => {
    const tab = startTab()
    tab.store.addRow(ROUND, unconfirmedRow('left', answer('left'), { base: 1000, editedAt: 0.5 }))
    const queues = createClarifyRoundQueues(tab.options)
    tab.store.failNextRead()
    const session = queues.open({
      round: roundWith({ q1: draft('A', 1000) }),
      userId: ME,
      fetchRound: never,
    })
    await settle()
    expect(session.getView()).toMatchObject({ phase: 'ready', readFailed: true })
    session.edit('q1', answer('typ'))
    await settle()
    session.retryRead()
    await settle()
    const question = session.getView().questions['q1']!
    expect(question.answer.customText).toBe('typ')
    expect(question.notices).toMatchObject([{ kind: 'earlier', answer: answer('left') }])
    expect(tab.sent).toEqual([])
    tab.pause()
    expect(tab.sent).toMatchObject([{ answer: answer('typ'), on: 1000 }])
  })

  test('a refused answer that is just what the form shows is no notice', async () => {
    const { shown, rows } = await openQueue(roundWith({ q1: draft('B', 2000) }), [
      unconfirmedRow('mine', answer('B'), { base: 3000, refused: true }),
    ])
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(rows()).toHaveLength(1)
  })

  test('the array of an older version is taken once, also when a second read still brings it', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    tab.store.setDraftArray(ROUND, [answer('from before')])
    const held = tab.store.holdNextWrite()
    const session = queues.open({ round: roundWith({}), userId: ME, fetchRound: never })
    await settle()
    session.edit('q1', answer('typed over it'))
    session.retryRead()
    await settle()
    const question = session.getView().questions['q1']!
    expect([question.answer.customText, question.notices.length]).toEqual(['typed over it', 0])
    held.release()
    await settle()
    expect(texts(tab.rows())).toEqual(['typed over it'])
  })

  test('the array of an older version is older than every row', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    tab.store.setDraftArray(ROUND, [answer('from before')])
    tab.store.addRow(ROUND, unconfirmedRow('mine', answer('typed since'), { editedAt: 0.5 }))
    const session = queues.open({ round: roundWith({}), userId: ME, fetchRound: never })
    await settle()
    const question = session.getView().questions['q1']!
    expect(question.answer.customText).toBe('typed since')
    expect(question.notices).toMatchObject([{ answer: answer('from before') }])
  })

  test('of the array of an older version only what was filled in becomes a row', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    tab.store.setDraftArray(ROUND, [answer('from before'), answer('', 'q2')])
    const session = queues.open({ round: roundWith({}), userId: ME, fetchRound: never })
    await settle()
    expect(session.getView().questions['q1']!.answer.customText).toBe('from before')
    expect(tab.sent).toMatchObject([{ questionId: 'q1', answer: answer('from before'), on: null }])
    expect(tab.rows()).toHaveLength(1)
  })

  test('a damaged row that cannot be deleted says so, and can be tried again', async () => {
    const tab = startTab()
    const { store } = tab
    let damaged = ['broken']
    const queues = createClarifyRoundQueues({
      ...tab.options,
      store: {
        read: async (key) => ({ ...(await store.read(key)), damaged }),
        change: async (key, change) => {
          const changed = await store.change(key, change)
          damaged = damaged.filter((id) => change.remove?.includes(id) !== true)
          return changed
        },
      },
    })
    const session = page(queues)
    await settle()
    expect(session.getView().damaged).toEqual([{ rowId: 'broken', busy: false, failed: false }])
    store.failNextWrite()
    session.dismissDamaged('broken')
    await settle()
    expect(session.getView().damaged).toEqual([{ rowId: 'broken', busy: false, failed: true }])
    session.retryRead()
    await settle()
    expect(session.getView().damaged).toEqual([{ rowId: 'broken', busy: false, failed: true }])
    session.dismissDamaged('broken')
    await settle()
    expect(session.getView().damaged).toEqual([])
  })
})

describe('RFC-750 Q — another tab deals with the same question', () => {
  test('it was done with my answer before my save is refused: no notice', async () => {
    const { controller, store, sent, rows, shown, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await settle()
    expect(rows()).toHaveLength(1)
    store.removeRow(ROUND, rows()[0]!.id)
    await sent[0]!.refuse(draft('theirs', 2000))
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(rows()).toEqual([])
  })

  test('the same for an answer found when the round was opened', async () => {
    const { store, sent, rows, shown } = await openQueue(roundWith({ q1: draft('A', 1000) }), [
      unconfirmedRow('mine', answer('B'), { base: 1000 }),
    ])
    store.removeRow(ROUND, 'mine')
    await sent[0]!.refuse(draft('theirs', 2000))
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(rows()).toEqual([])
  })

  test('it was done with an earlier answer: that goes once the latest has its result', async () => {
    const { store, sent, shown } = await openQueue(roundWith({ q1: draft('A', 1000) }), [
      unconfirmedRow('earlier', answer('B'), { base: 1000, editedAt: 10 }),
      unconfirmedRow('latest', answer('C'), { base: 1000, editedAt: 20 }),
    ])
    expect(shown()).toEqual({ form: 'C', notices: [['earlier', 'B']] })
    store.removeRow(ROUND, 'earlier')
    await sent[0]!.confirm(2000)
    expect(shown()).toEqual({ form: 'C', notices: [] })
  })

  test('looking after an earlier answer leaves the other questions alone', async () => {
    const { controller, store, sent, shown } = await openQueue(
      roundWith({ q1: draft('A', 1000) }),
      [
        unconfirmedRow('earlier', answer('B'), { base: 1000, editedAt: 10 }),
        unconfirmedRow('latest', answer('C'), { base: 1000, editedAt: 20 }),
      ],
    )
    controller.edit('q2', answer('typing', 'q2'))
    await settle()
    const mine = store.rows(ROUND).find((row) => row.questionId === 'q2')!
    store.removeRow(ROUND, mine.id)
    await sent[0]!.confirm(2000)
    await settle()
    expect(shown('q2')).toEqual({ form: 'typing', notices: [] })
  })

  test('typed on what it had left, before that went out here: it is remembered', async () => {
    const { controller, store, sent, open, pause, rows } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await settle()
    store.addRow(ROUND, unconfirmedRow('other', answer('C'), { base: 1000, editedAt: 99 }))
    await open(roundWith({ q1: draft('A', 1000) }))
    expect(sent).toHaveLength(1)
    controller.edit('q1', answer('D'))
    await settle()
    expect(rows().find((row) => row.answer.customText === 'D')).toMatchObject({
      sent: [answer('C')],
    })
  })

  test('it has the same answer while mine is under way: one save is enough', async () => {
    const { controller, store, sent, open, pause, rows, shown, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await settle()
    store.addRow(ROUND, unconfirmedRow('other', answer('B'), { base: 1000, editedAt: 99 }))
    await open(roundWith({ q1: draft('A', 1000) }))
    await sent[0]!.confirm(2000)
    await settle()
    expect(sent).toHaveLength(1)
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(status().kind).toBe('saved')
    expect(rows()).toEqual([])
  })
})

describe('RFC-750 Q — what a reply or a round says, and what it does not', () => {
  test('typed back to the start while a later answer of the colleague is known: a new form', async () => {
    const { controller, shown, formKey, sent, pause, rows } = await openQueue()
    controller.edit('q1', answer('B'))
    controller.loadRound(roundWith({ q1: draft('theirs', 2000) }))
    expect(shown().form).toBe('B')
    const before = formKey()
    controller.edit('q1', answer('A'))
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(formKey()).not.toBe(before)
    pause()
    await settle()
    expect(sent).toHaveLength(0)
    expect(rows()).toEqual([])
  })

  test('the round is over, and shows the question as submitted: the list of questions is told', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    let told = 0
    const rounds: ((round: ClarifyRound) => void)[] = []
    const session = queues.open({
      round: roundWith({ q1: draft('A', 1000) }),
      userId: ME,
      fetchRound: () => new Promise((resolve) => rounds.push(resolve)),
      onSubmittedElsewhere: () => {
        told += 1
      },
    })
    await settle()
    session.edit('q1', answer('B'))
    tab.pause()
    await tab.sent[0]!.fail(NOT_AWAITING)
    rounds[0]!(roundWith({}, { status: 'answered', answers: [answer('S')] }))
    await settle()
    expect(session.getView().questions['q1']).toMatchObject({ editable: false })
    expect(told).toBe(1)
  })

  test('after 404 nothing more is sent of the question, also not what is typed then', async () => {
    const { controller, sent, pause, status, rows } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(GONE)
    controller.edit('q1', answer('C'))
    pause()
    await settle()
    expect(sent).toHaveLength(1)
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: false })
    expect(rows()).toMatchObject([{ answer: answer('C') }])
  })

  test('a reply without a version: what was saved stays in the form', async () => {
    const { controller, sent, shown, pause, status } = await openQueue()
    controller.edit('q1', answer('C'))
    pause()
    await sent[0]!.confirm()
    expect(shown()).toEqual({ form: 'C', notices: [] })
    expect(status().kind).toBe('saved')
    controller.edit('q1', answer('E'))
    pause()
    expect(sent[1]).toMatchObject({ answer: answer('E'), on: 1000 })
  })

  test('a round that came first shows something later than the one asked for: that counts', async () => {
    const { controller, sent, fetched, shown, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse({ state: 'none' })
    expect(fetched).toHaveLength(1)
    controller.loadRound(roundWith({ q1: draft('theirs since', 5000) }))
    const emptied = {
      submittedByRole: 'user',
      answerAttributions: writtenBy(COLLEAGUE, 4000),
    } as const
    fetched[0]!.resolve(roundWith({}, emptied))
    await settle()
    expect(shown().form).toBe('theirs since')
  })

  test('opened again while a save is under way that fails then: it is not repeated by itself', async () => {
    const { controller, sent, open, pause, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await open(roundWith({ q1: draft('A', 1000) }))
    expect(sent).toHaveLength(1)
    await sent[0]!.fail(UNAVAILABLE)
    expect(sent).toHaveLength(1)
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: true })
  })

  test('the round did not take it, and is open after all: "Retry" sends it, without asking for the round again', async () => {
    const { controller, sent, fetched, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(NOT_AWAITING)
    fetched[0]!.resolve(roundWith({ q1: draft('A', 1000) }))
    await settle()
    controller.retryServer()
    expect(sent).toHaveLength(2)
    expect(fetched).toHaveLength(1)
  })

  test('the round is asked for twice: the answer to the first request does not count as the latest', async () => {
    const { controller, sent, fetched, shown, pause } = await openQueue(
      roundWith({ q1: draft('A', 1000), q2: draft('old', 1500) }),
    )
    controller.edit('q1', answer('B'))
    pause()
    controller.edit('q2', answer('C', 'q2'))
    pause()
    await sent[0]!.refuse({ state: 'none' })
    expect(fetched).toHaveLength(1)
    await sent[1]!.refuse({ state: 'none' })
    expect(fetched).toHaveLength(2)
    expect(shown('q2').form).toBe('')
    fetched[0]!.resolve(roundWith({ q2: draft('old', 1500) }))
    await settle()
    expect(shown('q2').form).toBe('')
  })

  test('the request for the round failed: the next one the page gets will do', async () => {
    const { controller, sent, fetched, shown, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse({ state: 'none' })
    fetched[0]!.reject(OFFLINE)
    await settle()
    controller.loadRound(roundWith({ q1: draft('stored since', 5000) }))
    await settle()
    expect(shown().form).toBe('stored since')
    expect(fetched).toHaveLength(1)
  })

  test('... but only the next one', async () => {
    const { controller, sent, fetched, shown, pause } = await openQueue(
      roundWith({ q1: draft('A', 1000), q2: draft('old', 1500) }),
    )
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse({ state: 'none' })
    fetched[0]!.reject(OFFLINE)
    await settle()
    controller.loadRound(roundWith({ q2: draft('old', 1500) }))
    await settle()
    controller.edit('q2', answer('C', 'q2'))
    pause()
    await sent[1]!.refuse({ state: 'none' })
    expect(shown('q2').form).toBe('')
    controller.loadRound(roundWith({ q2: draft('old', 1500) }))
    await settle()
    expect(shown('q2').form).toBe('')
  })

  test('the same answer once more is no edit', async () => {
    const { controller, sent, rows, pause, status } = await openQueue()
    controller.edit('q1', answer('A'))
    await settle()
    pause()
    expect(sent).toEqual([])
    expect(rows()).toEqual([])
    expect(status().kind).toBe('saved')
  })

  test('a submitted question takes no edit', async () => {
    const { controller, sent, rows, pause, shown } = await openQueue()
    controller.loadRound(roundWith({}, { answers: [answer('S')] }))
    controller.edit('q1', answer('B'))
    await settle()
    pause()
    expect(shown()).toEqual({ form: 'S', notices: [] })
    expect(sent).toEqual([])
    expect(rows()).toEqual([])
  })

  test('"Retry" while the save is under way asks for no second one', async () => {
    const { controller, sent, pause, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    controller.retryServer()
    await sent[0]!.fail(UNAVAILABLE)
    expect(sent).toHaveLength(1)
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: true })
  })

  test('the reply says what a round has shown already: the page goes on believing the rounds that follow', async () => {
    const { controller, sent, pause, fetched, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    controller.loadRound(roundWith({ q1: draft('B', 2000, ME) }))
    await sent[0]!.confirm(2000)
    controller.loadRound(roundWith({}, { status: 'answered', answers: [answer('S')] }))
    expect(shown()).toEqual({ form: 'S', notices: [] })
    expect(fetched).toEqual([])
  })

  test('"use this answer" of a notice that is gone, or whose round is over by now, does nothing', async () => {
    const { controller, notice, shown, rows, sent } = await withNotice()
    controller.take('no such row')
    controller.loadRound(roundWith({ q1: draft('theirs', 2000) }, { status: 'canceled' }))
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['read-only', 'B']] })
    expect(texts(rows())).toEqual(['B (refused)'])
    expect(sent).toHaveLength(1)
  })
})

// Which of two is later is told by the time of the draft. A round of an early version of the product can lack it, and a
// round that a task repair has opened again can show the same one.
describe('RFC-750 Q — a round without the time, or with the same one', () => {
  const reopened = (updatedAt: number): ClarifyRound =>
    roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, updatedAt) })
  const untimed = (text: string): ClarifyRound => roundWith({ q1: draft(text, 0, null) })

  test.each([
    { knows: 'the draft and its time', first: roundWith({ q1: draft('A', 1000) }), form: 'A' },
    { knows: 'since when there is none', first: reopened(1000), form: '' },
  ])('the page knows $knows: a draft without its time does not count', async ({ first, form }) => {
    const { controller, fetched, shown } = await openQueue(first)
    controller.loadRound(untimed('?'))
    expect(shown()).toEqual({ form, notices: [] })
    expect(fetched).toEqual([])
  })

  test.each([
    { round: 'says since when there is none: it counts', then: reopened(1000), form: '', asks: 0 },
    { round: 'just lacks it: the page asks first', then: roundWith({}), form: 'A', asks: 1 },
  ])(
    'the page knows a draft without its time, and a round $round',
    async ({ then, form, asks }) => {
      const { controller, fetched, shown } = await openQueue(untimed('A'))
      controller.loadRound(then)
      expect(shown()).toEqual({ form, notices: [] })
      expect(fetched).toHaveLength(asks)
    },
  )

  test('the page is asking whether the draft is still there: an older round without it is no answer', async () => {
    const { controller, fetched, shown } = await openQueue()
    controller.loadRound(reopened(1000))
    expect(fetched).toHaveLength(1)
    controller.loadRound(roundWith({}))
    expect(shown().form).toBe('A')
    fetched[0]!.resolve(roundWith({ q1: draft('A', 1000) }))
    await settle()
    expect(shown().form).toBe('A')
    expect(fetched).toHaveLength(1)
  })

  test('a question left out of the submission: once the round is opened again, its draft can be changed', async () => {
    const drafts = { q1: draft('A', 1000) }
    const over: Partial<ClarifyRound> = {
      submittedByRole: 'user',
      answers: [answer('S', 'q2')],
    }
    const { controller, fetched, sent, pause, shown } = await openQueue(
      roundWith(drafts, { ...over, status: 'answered' }),
    )
    controller.edit('q1', answer('B'))
    expect(shown().form).toBe('A')
    // The same time as before: this round may as well be one from before the submission.
    controller.loadRound(roundWith(drafts, over))
    expect(fetched).toHaveLength(1)
    fetched[0]!.resolve(roundWith(drafts, over))
    await settle()
    controller.edit('q1', answer('B'))
    pause()
    expect(shown().form).toBe('B')
    expect(sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
  })
})

describe('RFC-750 Q — which edit is the latest, and which one this browser holds', () => {
  test('the clock was set back since: what is typed now is still the latest', async () => {
    const { controller, rows } = await openQueue(roundWith({ q1: draft('A', 1000) }), [
      unconfirmedRow('mine', answer('B'), { base: 1000, editedAt: 9_000_000 }),
    ])
    controller.edit('q1', answer('C'))
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('C') }])
    expect(rows()[0]!.editedAt).toBeGreaterThan(9_000_000)
  })

  test('the clock stands still: the later of two answers is the later one, for every tab', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues({ ...tab.options, now: () => 7 })
    const session = queues.open({
      round: roundWith({ q1: draft('A', 1000) }),
      userId: ME,
      fetchRound: never,
    })
    await settle()
    const seen: number[] = []
    for (const text of ['B', 'C', 'D']) {
      session.edit('q1', answer(text))
      await settle()
      seen.push(tab.rows()[0]!.editedAt)
    }
    expect(seen[1]!).toBeGreaterThan(seen[0]!)
    expect(seen[2]!).toBeGreaterThan(seen[1]!)
  })

  test('the save below it is confirmed while this browser is still writing: leaving goes on waiting', async () => {
    const { controller, store, sent, rows, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await settle()
    const held = store.holdNextWrite()
    controller.edit('q1', answer('C'))
    await settle()
    let left = false
    void controller.flushLocal().then(() => {
      left = true
    })
    await sent[0]!.confirm(2000)
    await settle()
    const state = controller.getState()
    expect(state.latestGeneration > state.localAckGeneration).toBe(true)
    expect(left).toBe(false)
    held.release()
    await settle()
    expect(left).toBe(true)
    expect(rows()).toMatchObject([{ answer: answer('C'), base: 2000 }])
  })

  test('"discard changes", and nothing waits any more', async () => {
    const { store, controller, shown, rows } = await openQueue()
    controller.edit('q1', answer('B'))
    await settle()
    const held = store.holdNextWrite()
    controller.edit('q1', answer('C'))
    const states: boolean[] = []
    controller.subscribe((state) => states.push(state.latestGeneration > state.localAckGeneration))
    expect(states.at(-1)).toBe(true)
    controller.discardUnwritten()
    expect(states.at(-1)).toBe(false)
    held.release()
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(texts(rows())).toEqual(['B'])
  })

  test('confirmed before this browser had written it: discarding does not come back to it', async () => {
    const { controller, store, sent, shown, pause, rows } = await openQueue()
    const held = store.holdNextWrite()
    controller.edit('q1', answer('B'))
    pause()
    controller.edit('q1', answer('C'))
    await sent[0]!.confirm(2000)
    await sent[1]!.fail(UNAVAILABLE)
    const again = store.holdNextWrite()
    held.release()
    await settle()
    controller.discardUnwritten()
    again.release()
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    // C may have reached the server all the same, so B waits to be stored once more.
    expect(sent.map(({ on }) => on)).toEqual([1000, 2000])
    expect(rows()).toMatchObject([{ answer: answer('B'), base: 2000, sent: [answer('C')] }])
  })

  test('a slow write of an earlier answer: discarding does not come back to that', async () => {
    const { controller, store, sent, shown, pause } = await openQueue()
    const first = store.holdNextWrite()
    controller.edit('q1', answer('B'))
    pause()
    controller.edit('q1', answer('C'))
    await sent[0]!.confirm(2000)
    controller.edit('q1', answer('D'))
    await sent[1]!.confirm(3000)
    const second = store.holdNextWrite()
    first.release()
    await settle()
    controller.discardUnwritten()
    expect(shown().form).toBe('C')
    second.release()
    await settle()
    expect(shown().form).toBe('C')
  })
})

describe('RFC-750 Q — the pages of a tab, submitting, and signing out', () => {
  test('in the dialog a submitted question has no notice of its own', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = page(queues, { questionIds: ['q1'] })
    await settle()
    session.edit('q1', answer('B'))
    tab.pause()
    await tab.sent[0]!.refuse({ state: 'submitted', answer: value('S') })
    expect(formOf(session)).toEqual({ form: 'S', notices: [] })
    expect(session.getView()).toMatchObject({ unusedAnswers: true, noticeQuestionIds: [] })
    session.close()
    const route = page(queues)
    await settle()
    expect(formOf(route)).toEqual({ form: 'S', notices: [['read-only', 'B']] })
  })

  test('as long as the question takes an answer, mine next to it is a notice, and none that was not used', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = page(queues, { questionIds: ['q1'] })
    await settle()
    session.edit('q1', answer('B'))
    expect(session.getView()).toMatchObject({ unusedAnswers: false, noticeQuestionIds: [] })
    tab.pause()
    await tab.sent[0]!.refuse(draft('theirs', 2000))
    expect(formOf(session)).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    expect(session.getView()).toMatchObject({ unusedAnswers: false, noticeQuestionIds: ['q1'] })
  })

  // Found by the second reading: the form was closed and showed an older draft, and nothing said that mine is kept.
  test.each<[held: string, drafts: Parameters<typeof roundWith>[0]]>([
    ['an older draft', { q1: draft('A', 1000) }],
    ['nothing', {}],
  ])(
    'in the dialog of a round that has ended with %s: my answer was not used',
    async (_, drafts) => {
      const tab = startTab()
      const queues = createClarifyRoundQueues(tab.options)
      const session = page(queues, { round: roundWith(drafts), questionIds: ['q1'] })
      await settle()
      expect(session.getView().unusedAnswers).toBe(false)
      session.edit('q1', answer('B'))
      tab.pause()
      await tab.sent[0]!.fail(UNAVAILABLE)
      session.loadRound(roundWith(drafts, { status: 'canceled' }))
      const { unusedAnswers, questions } = session.getView()
      expect([unusedAnswers, questions.q1!.editable]).toEqual([true, false])
      expect(formOf(session)).toEqual({ form: drafts.q1 ? 'A' : '', notices: [] })
    },
  )

  test('a question to answer again, of a round without the answer: the round is asked for at once', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const rounds: ((round: ClarifyRound) => void)[] = []
    const session = page(queues, {
      questionIds: [],
      reanswerIds: ['q1'],
      fetchRound: () => new Promise((resolve) => rounds.push(resolve)),
    })
    await settle()
    const closed = session.getView().questions['q1']!
    expect(closed.editable).toBe(false)
    expect(rounds).toHaveLength(1)
    rounds[0]!(roundWith({}, { answers: [answer('S')] }))
    await settle()
    const open = session.getView().questions['q1']!
    expect(open).toMatchObject({ editable: true, answer: answer('S') })
    expect(open.formKey).not.toBe(closed.formKey)
  })

  // The answer in it may be the submission before the last. Whoever started from that would put it back in the place of
  // the last one.
  describe('a question to answer again, and the round at hand has an answer already', () => {
    const answeredWith = (text: string) => roundWith({}, { answers: [answer(text)] })
    const again = { questionIds: ['q2'], reanswerIds: ['q1'] }

    async function openWith(over: Partial<ClarifyRoundOpenOptions>) {
      const queues = createClarifyRoundQueues(startTab().options)
      const asked: { answer: (round: ClarifyRound) => void; fail: () => void }[] = []
      const session = page(queues, {
        round: answeredWith('S'),
        ...over,
        fetchRound: () =>
          new Promise((resolve, reject) => {
            asked.push({ answer: resolve, fail: () => reject(new Error('offline')) })
          }),
      })
      await settle()
      const shown = () => {
        const { editable, answer: value } = session.getView().questions['q1']!
        return { editable, text: value.customText }
      }
      return { session, asked, shown }
    }

    test('fetched for this page: it is open at once, and nothing more is asked for', async () => {
      const { asked, shown } = await openWith({ ...again, isRoundFresh: true })
      expect(shown()).toEqual({ editable: true, text: 'S' })
      expect(asked).toHaveLength(0)
    })

    test.each([
      { from: 'from before the page opened', isBack: false },
      { from: 'from before the question was gone for a while', isBack: true },
    ])('$from: the form is closed until the last one is known', async ({ isBack }) => {
      const { session, asked, shown } = await openWith(
        isBack ? { ...again, isRoundFresh: true } : again,
      )
      if (isBack) {
        session.setScope({ questionIds: ['q2'] })
        session.setScope(again)
      }
      expect(asked).toHaveLength(1)
      expect(shown()).toEqual({ editable: false, text: 'S' })
      session.edit('q1', answer('S!'), session.getView().questions['q1'])
      // Somebody else had asked for this one, and nobody knows when.
      session.loadRound(answeredWith('S'))
      expect(shown()).toEqual({ editable: false, text: 'S' })

      asked[0]!.answer(answeredWith('T'))
      await settle()
      expect(shown()).toEqual({ editable: true, text: 'T' })
      expect(asked).toHaveLength(1)
    })

    test('it cannot be fetched: the next round that the page gets opens the form', async () => {
      const { session, asked, shown } = await openWith(again)
      asked[0]!.fail()
      await settle()
      expect(shown()).toEqual({ editable: false, text: 'S' })
      session.loadRound(answeredWith('T'))
      expect(shown()).toEqual({ editable: true, text: 'T' })
      expect(asked).toHaveLength(1)
    })

    test('the same, and nothing in it has changed: the very round that the page has opens the form, too', async () => {
      const round = answeredWith('S')
      const { session, asked, shown } = await openWith({ ...again, round })
      session.loadRound(round)
      expect(shown()).toEqual({ editable: false, text: 'S' })
      asked[0]!.fail()
      await settle()
      expect(shown()).toEqual({ editable: false, text: 'S' })
      session.loadRound(round)
      expect(shown()).toEqual({ editable: true, text: 'S' })
      expect(asked).toHaveLength(1)
    })
  })

  test('a submitted question is there to be answered again: a key for the form before is not taken', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = page(queues, {
      round: roundWith({ q1: draft('S', 1000) }),
      fetchRound: async () => roundWith({}, { answers: [answer('S')] }),
    })
    await settle()
    const before = session.getView().questions['q1']!
    session.setScope({ questionIds: ['q2'], reanswerIds: ['q1'] })
    await settle()
    session.edit('q1', answer('S!'), before)
    expect(formOf(session).form).toBe('S')
    session.edit('q1', answer('S!'), session.getView().questions['q1'])
    expect(formOf(session).form).toBe('S!')
  })

  test('answered again and submitted: the next answer starts from that one, and follows what comes after it', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = page(queues, {
      round: roundWith({}, { answers: [answer('S')] }),
      isRoundFresh: true,
      questionIds: [],
      reanswerIds: ['q1'],
    })
    await settle()
    session.edit('q1', answer('T'))
    await session.submitted([answer('T')])
    const before = session.getView().questions['q1']!
    expect(before.answer.customText).toBe('T')
    // One from before anything was submitted says nothing about that.
    session.loadRound(roundWith({}))
    expect(session.getView().questions['q1']!.answer.customText).toBe('T')
    // The same form, as for a first answer that nobody has touched: the focus stays where it is.
    session.loadRound(roundWith({}, { answers: [answer('U')] }))
    expect(session.getView().questions['q1']).toMatchObject({
      answer: answer('U'),
      formKey: before.formKey,
    })
  })

  test('answered again with just what this browser kept: the row goes', async () => {
    const tab = startTab()
    tab.store.addRow(ROUND, unconfirmedRow('mine', answer('X'), { base: 1000 }))
    const queues = createClarifyRoundQueues(tab.options)
    const session = queues.open({
      round: roundWith({}, { answers: [answer('S')] }),
      isRoundFresh: true,
      userId: ME,
      fetchRound: never,
      questionIds: [],
      reanswerIds: ['q1'],
    })
    await settle()
    session.edit('q1', answer('X'))
    await session.submitted([answer('X')])
    await settle()
    expect(tab.rows()).toEqual([])
    expect(session.getView().unusedAnswers).toBe(false)
  })

  test('two rounds are submitted, and one was stopped before: that one does not close the question about the other', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const other = clarifyRound({ id: 'round-2', intermediaryNodeRunId: 'run-2' })
    const one = page(queues, { round: roundWith({ q1: draft('A', 1000), q2: draft('A2', 1000) }) })
    const two = page(queues, { round: other })
    await settle()
    for (const [session, id] of [
      [one, 'q1'],
      [one, 'q2'],
      [two, 'q1'],
    ] as const) {
      session.edit(id, answer('B', id))
      tab.pause()
      await tab.sent.at(-1)!.fail(UNAVAILABLE)
    }
    const view = one.getView()
    const preparing = queues.prepareSubmit([
      { session: one, view, questionIds: ['q1', 'q2'] },
      { session: two, view: two.getView(), questionIds: ['q1'] },
    ])
    expect(tab.sent).toHaveLength(6)
    await tab.sent[3]!.refuse(draft('theirs', 2000))
    await tab.sent[5]!.fail(UNAVAILABLE)
    // The other save of the round that is stopped gets no reply before the question is there.
    tab.elapse(5000)
    const check = await preparing
    expect(one.replacedSince(view, ['q1', 'q2'])).toMatchObject([{ questionId: 'q1' }])
    expect(check.unsaved).toMatchObject([{ roundId: 'round-2', questionId: 'q1' }])
    let isTold = false
    const release = check.onStopped(() => {
      isTold = true
    })
    await tab.sent[4]!.refuse({ ...draft('theirs too', 2000) })
    expect(isTold).toBe(false)
    release()
  })

  test('the user is asked about two rounds, and one is refused: the question closes, whatever becomes of the other', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const other = clarifyRound({ id: 'round-2', intermediaryNodeRunId: 'run-2' })
    const rounds = [page(queues), page(queues, { round: other })]
    await settle()
    for (const session of rounds) {
      session.edit('q1', answer('B'))
      tab.pause()
      await tab.sent.at(-1)!.fail(UNAVAILABLE)
    }
    const preparing = queues.prepareSubmit(
      rounds.map((session) => ({ session, view: session.getView(), questionIds: ['q1'] })),
    )
    tab.elapse(5000)
    const check = await preparing
    expect(check.unsaved.map(({ roundId }) => roundId)).toEqual(['round-1', 'round-2'])
    let isTold = false
    const release = check.onStopped(() => {
      isTold = true
    })
    await tab.sent[2]!.refuse(draft('theirs', 2000))
    expect(isTold).toBe(true)
    release()
  })

  test('a refusal between the check and the question is told all the same', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = page(queues)
    await settle()
    session.edit('q1', answer('B'))
    tab.pause()
    await tab.sent[0]!.fail(UNAVAILABLE)
    const preparing = queues.prepareSubmit([
      { session, view: session.getView(), questionIds: ['q1'] },
    ])
    tab.elapse(5000)
    const check = await preparing
    expect(check).toMatchObject({ unsaved: [{ questionId: 'q1' }] })
    await tab.sent[1]!.refuse(draft('theirs', 2000))
    let isTold = false
    check.onStopped(() => {
      isTold = true
    })()
    expect(isTold).toBe(true)
  })

  test('signed out while a page is still reading this browser: nothing is sent any more', async () => {
    const tab = startTab()
    const { store } = tab
    store.addRow(ROUND, unconfirmedRow('mine', answer('B'), { base: 1000 }))
    const reading = deferred()
    const queues = createClarifyRoundQueues({
      ...tab.options,
      store: {
        read: async (key) => {
          const rows = await store.read(key)
          await reading.promise
          return rows
        },
        change: store.change,
      },
    })
    page(queues)
    await settle()
    await queues.signOut()
    store.removeRow(ROUND, 'mine')
    reading.resolve()
    await settle()
    expect(tab.sent).toEqual([])
    expect(tab.rows()).toEqual([])
  })

  test('signing out also waits for what the account before had still to write', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const mine = page(queues)
    await settle()
    const held = tab.store.holdNextWrite()
    mine.edit('q1', answer('B'))
    mine.close()
    page(queues, { userId: 'somebody-else' })
    await settle()
    let over = false
    void queues.signOut().then(() => {
      over = true
    })
    await settle()
    expect(over).toBe(false)
    held.release()
    await settle()
    expect(over).toBe(true)
  })

  test.each(['stored', 'refused'])(
    'signed out while a save is under way and typed on: its reply (%s) writes and sends nothing any more',
    async (how) => {
      const tab = startTab()
      const queues = createClarifyRoundQueues(tab.options)
      const session = page(queues)
      await settle()
      session.edit('q1', answer('B'))
      tab.pause()
      await settle()
      session.edit('q1', answer('C'))
      await settle()
      await queues.signOut()
      // What the menu does next.
      for (const { id } of tab.rows()) tab.store.removeRow(ROUND, id)
      if (how === 'stored') await tab.sent[0]!.confirm(2000)
      else await tab.sent[0]!.refuse(draft('theirs', 2000))
      await settle()
      tab.pause()
      await settle()
      expect(tab.rows()).toEqual([])
      expect(tab.sent).toHaveLength(1)
    },
  )
})
