// RFC-250 T15-T17 — Clarify draft durability is generation-bound.
//
// These tests lock the failure modes that previously made the footer claim
// "saved" after a swallowed IDB error, dropped the last edit on unmount, or
// let an older server PUT completion bless a newer local answer.
//
// RFC-750 Q (design §5, §8.3) — an answer whose save failed was gone when the round was opened
// again, and a save could replace what a colleague had written meanwhile. So the queue outlives its
// page, this browser keeps one row per edit, and every save names the stored version it was typed
// on. The cases below walk through what may happen to such an answer until it is stored, replaced
// by the user, or shown next to the one the server holds.

import type { ClarifyRound } from '@agent-workflow/shared'
import { describe, expect, test } from 'vitest'
import { ApiError } from '../src/api/client'
import type { UnconfirmedRow } from '../src/lib/clarify/draftStore'
import {
  projectClarifyDraftStatus,
  type ClarifyDraftGenerationState,
} from '../src/lib/clarify/durability'
import {
  closedRoundView,
  createClarifyRoundQueues,
  type ClarifyRoundOpenOptions,
  type ClarifyRoundQueues,
  type ClarifyRoundSession,
} from '../src/lib/clarify/roundQueue'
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

function state(overrides: Partial<ClarifyDraftGenerationState>): ClarifyDraftGenerationState {
  return {
    latestGeneration: 0,
    localAckGeneration: 0,
    latestQuestionGeneration: { q1: 0 },
    serverAckGenerationByQuestion: { q1: 0 },
    localPending: false,
    serverPending: false,
    localError: null,
    serverError: null,
    serverRetryable: false,
    sealed: false,
    ...overrides,
  }
}

describe('projectClarifyDraftStatus', () => {
  test('never reports saved before the latest local and per-question server generations ack', () => {
    expect(projectClarifyDraftStatus(state({ latestGeneration: 1, localPending: true })).kind).toBe(
      'saving',
    )
    expect(
      projectClarifyDraftStatus(
        state({
          latestGeneration: 1,
          localAckGeneration: 1,
          latestQuestionGeneration: { q1: 1 },
          serverPending: true,
        }),
      ).kind,
    ).toBe('saving')
    expect(
      projectClarifyDraftStatus(
        state({
          latestGeneration: 1,
          localAckGeneration: 1,
          latestQuestionGeneration: { q1: 1 },
          serverAckGenerationByQuestion: { q1: 1 },
        }),
      ).kind,
    ).toBe('saved')
  })

  test('projects IDB failure, local-only server failure, and sealed state distinctly', () => {
    const localError = new Error('indexeddb aborted')
    expect(
      projectClarifyDraftStatus(state({ latestGeneration: 2, localAckGeneration: 1, localError })),
    ).toMatchObject({ kind: 'error', error: localError })

    const serverError = new Error('offline')
    expect(
      projectClarifyDraftStatus(
        state({
          latestGeneration: 2,
          localAckGeneration: 2,
          latestQuestionGeneration: { q1: 2 },
          serverError,
          serverRetryable: true,
        }),
      ),
    ).toMatchObject({ kind: 'local-only', error: serverError, canRetryServer: true })

    expect(projectClarifyDraftStatus(state({ sealed: true })).kind).toBe('sealed')
  })
})

describe('ClarifyDraftDurabilityController local writer', () => {
  test('opening a round writes nothing into this browser and sends nothing', async () => {
    const { changes, sent, pause, status } = await openQueue(
      roundWith({ q1: draft('server draft', 1000) }),
    )
    pause()
    await settle()
    expect(changes).toEqual([])
    expect(sent).toEqual([])
    expect(status().kind).toBe('saved')
  })

  test('serializes IDB writes, coalesces queued generations, and keeps running after UI unsubscribe', async () => {
    const { controller, store, changes, rows } = await openQueue()
    const held = store.holdNextWrite()
    const unsubscribe = controller.subscribe(() => {})

    controller.edit('q1', answer('B'))
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ add: [{ answer: answer('B') }], remove: [] })
    controller.edit('q1', answer('C'))
    controller.edit('q1', answer('D'))
    expect(changes).toHaveLength(1)

    // Unmount only removes React's listener. The already-enqueued local writer
    // remains alive and must persist the latest immutable snapshot.
    unsubscribe()
    const flushed = controller.flushLocal()
    held.release()
    await flushed
    expect(changes).toHaveLength(2)
    expect(changes[1]).toMatchObject({ add: [{ answer: answer('D') }], remove: ['row-1'] })
    expect(rows()).toMatchObject([{ answer: answer('D') }])
    expect(controller.getState().localAckGeneration).toBe(3)
  })

  test('surfaces a failed latest IDB write and explicit flush retries it', async () => {
    const { controller, store, changes, rows, status } = await openQueue()
    store.failNextWrite()
    controller.edit('q1', answer('B'))
    await expect(controller.flushLocal()).rejects.toThrow('clarify draft write failed')
    expect(status().kind).toBe('error')
    expect(rows()).toEqual([])

    await controller.flushLocal()
    expect(changes).toHaveLength(2)
    expect(rows()).toMatchObject([{ answer: answer('B') }])
    expect(controller.getState().localAckGeneration).toBe(1)
  })

  test('flushLocal resolves after IDB ack without waiting for a pending server PUT', async () => {
    const { controller, store, sent, pause, status } = await openQueue()
    const held = store.holdNextWrite()
    controller.edit('q1', answer('B'))
    pause()
    expect(sent).toHaveLength(1)
    const flushed = controller.flushLocal()
    held.release()
    await flushed

    expect(controller.getState().localAckGeneration).toBe(1)
    expect(status().kind).toBe('saving')
  })

  test('two questions edited while a write is under way are both written', async () => {
    const { controller, store, changes, rows } = await openQueue()
    const held = store.holdNextWrite()
    controller.edit('q1', answer('B'))
    controller.edit('q1', answer('C'))
    controller.edit('q2', answer('D', 'q2'))
    held.release()
    await settle()
    expect(rows().map((row) => row.answer)).toEqual([answer('C'), answer('D', 'q2')])
    expect(changes).toHaveLength(2)
  })

  test('an answer that this browser cannot keep is still sent', async () => {
    const { controller, store, sent, rows, pause, status } = await openQueue()
    store.failNextWrite()
    controller.edit('q1', answer('B'))
    await settle()
    expect(status().kind).toBe('error')
    pause()
    expect(sent).toHaveLength(1)
    await sent[0]!.confirm(2000)
    expect(status().kind).toBe('saved')
    expect(rows()).toEqual([])
  })

  test('confirmed before this browser had written it: no row is left', async () => {
    const { controller, store, sent, changes, rows, pause } = await openQueue()
    const held = store.holdNextWrite()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.confirm(2000)
    held.release()
    await settle()
    expect(changes).toHaveLength(2)
    expect(changes[1]).toMatchObject({ add: [], remove: ['row-1'] })
    expect(rows()).toEqual([])
  })

  test('a stopped queue still deletes what it was about to delete', async () => {
    const { controller, store, sent, rows, pause } = await openQueue()
    const held = store.holdNextWrite()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.confirm(2000)
    const stopped = controller.seal()
    held.release()
    await stopped
    expect(rows()).toEqual([])
    // And takes nothing any more.
    controller.edit('q1', answer('C'))
    pause()
    await settle()
    expect(sent).toHaveLength(1)
    expect(rows()).toEqual([])
  })

  test('discarding goes back to what this browser holds, else to what the server has', async () => {
    const { controller, store, sent, rows, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    await settle()
    store.failNextWrite()
    controller.edit('q1', answer('C'))
    store.failNextWrite()
    controller.edit('q2', answer('D', 'q2'))
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('B') }])

    controller.discardUnwritten()
    await settle()
    expect(shown('q1').form).toBe('B')
    expect(shown('q2').form).toBe('')
    expect(rows()).toMatchObject([{ answer: answer('B') }])
    pause()
    expect(sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
  })

  // The random walk found it: only a reload brought B back, and it went out then.
  describe('discarding after B was typed back to the start, and on from there', () => {
    /** B is in this browser. Neither going back to A nor C is, unless the first was `written`. */
    async function typedOn({ written = false, newer = false } = {}) {
      const queue = await openQueue()
      const { controller, store } = queue
      controller.edit('q1', answer('B'))
      await settle()
      if (!written) store.failNextWrite()
      controller.edit('q1', answer('A'))
      await settle()
      if (newer) controller.loadRound(roundWith({ q1: draft('N', 1500) }))
      store.failNextWrite()
      controller.edit('q1', answer('C'))
      await settle()
      expect(queue.status().kind).toBe('error')
      return queue
    }

    test('brings B back as it was', async () => {
      const { controller, sent, rows, pause, shown } = await typedOn()
      controller.discardUnwritten()
      await settle()
      expect(shown()).toEqual({ form: 'B', notices: [] })
      expect(rows()).toMatchObject([{ answer: answer('B'), base: 1000, sent: [] }])
      pause()
      expect(sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
    })

    test('and B remembers C if that has gone out', async () => {
      const { controller, sent, rows, pause } = await typedOn()
      pause()
      controller.discardUnwritten()
      await settle()
      expect(rows()).toMatchObject([{ answer: answer('B'), base: 1000, sent: [answer('C')] }])

      await sent[0]!.confirm(2000)
      await sent[1]!.refuse(draft('C', 2000, ME))
      expect(sent.map(({ answer: { customText }, on }) => [customText, on])).toEqual([
        ['C', 1000],
        ['B', 1000],
        ['B', 2000],
      ])
    })

    test('and B does not count as typed on what the server has shown since', async () => {
      const { controller, sent, pause, shown } = await typedOn({ newer: true })
      expect(shown().form).toBe('C')
      controller.discardUnwritten()
      await settle()
      pause()
      expect(sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
      await sent[0]!.refuse(draft('N', 1500))
      expect(shown()).toEqual({ form: 'N', notices: [['server-differs', 'B']] })
    })

    test('not if this browser does not hold it any more', async () => {
      const { controller, sent, rows, pause, shown, status } = await typedOn({ written: true })
      controller.discardUnwritten()
      await settle()
      pause()
      expect(shown()).toEqual({ form: 'A', notices: [] })
      expect(status().kind).toBe('saved')
      expect(rows()).toEqual([])
      expect(sent).toEqual([])
    })

    test('nor if the server has stored a later answer', async () => {
      const { controller, store, sent, rows, pause, shown } = await typedOn()
      pause()
      store.failNextWrite()
      controller.edit('q1', answer('D'))
      store.failNextWrite()
      await sent[0]!.confirm(2000)
      controller.discardUnwritten()
      await settle()
      expect(shown()).toEqual({ form: 'C', notices: [] })
      expect(rows()).toMatchObject([{ answer: answer('C') }])
    })
  })
})

describe('ClarifyDraftDurabilityController server queue', () => {
  test('keeps one PUT in flight per question and an older ack cannot bless a newer edit', async () => {
    const { controller, sent, pause, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    expect(sent).toHaveLength(1)
    controller.edit('q1', answer('C'))
    pause()
    expect(sent).toHaveLength(1)

    await sent[0]!.confirm(2000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ answer: answer('C') })
    expect(controller.getState()).toMatchObject({
      latestQuestionGeneration: { q1: 2 },
      serverAckGenerationByQuestion: { q1: 1 },
    })
    expect(status().kind).toBe('saving')

    await sent[1]!.confirm(3000)
    expect(controller.getState().serverAckGenerationByQuestion.q1).toBe(2)
    expect(status().kind).toBe('saved')
  })

  test('transient server failure becomes retryable local-only; retry sends the latest value', async () => {
    const { controller, sent, pause, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(OFFLINE)
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: true })

    controller.edit('q1', answer('C'))
    pause()
    expect(sent.at(-1)).toMatchObject({ answer: answer('C') })
    await sent.at(-1)!.confirm(2000)
    expect(status().kind).toBe('saved')
  })

  test('403/409 disables server sync without invalidating the durable local draft', async () => {
    for (const status of [403, 409]) {
      const queue = await openQueue()
      queue.controller.edit('q1', answer('B'))
      queue.pause()
      await queue.sent[0]!.fail(new ApiError(status, 'clarify-round-sealed', 'sealed'))
      expect(queue.status()).toMatchObject({ kind: 'local-only', canRetryServer: false })
      expect(queue.rows()).toMatchObject([{ answer: answer('B') }])
    }
  })

  // RFC-285 B1 回归锁：服务端把「存在但无权」改成与「不存在」同形的 404 后，
  // 被撤权协作者的草稿同步收到的是 404 而不再是 403。404 必须同样判终局停写
  //（草稿留本地、不无限重试）——B1 落地时若漏改这条判据，撤权场景会从「干净
  // 停写」退化成永久重试风暴。
  test('404 (B1: revoked ≡ missing) disables server sync like the old 403 did', async () => {
    const { controller, sent, pause, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(new ApiError(404, 'clarify-session-not-found', 'clarify session not found'))
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: false })
    controller.retryServer()
    pause()
    expect(sent).toHaveLength(1)
  })

  test('a retryable question remains retryable when a sibling has a definitive failure', async () => {
    const { controller, sent, pause, status } = await openQueue()
    controller.edit('q1', answer('q1 local'))
    controller.edit('q2', answer('q2 local', 'q2'))
    pause()
    expect(sent.map((save) => save.questionId)).toEqual(['q1', 'q2'])
    await sent[0]!.fail(new ApiError(409, 'clarify-round-sealed', 'sealed'))
    await sent[1]!.fail(OFFLINE)
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: true })

    controller.retryServer()
    expect(sent.slice(2).map((save) => save.questionId)).toEqual(['q2'])
    await sent[2]!.confirm(2000)
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: false })
  })

  test('remote merge adopts only while clean, writes nothing here, and never PUTs it back', async () => {
    const { controller, changes, sent, pause, shown, status } = await openQueue()
    controller.loadRound(roundWith({ q1: draft('A', 1000) }))
    expect(shown().form).toBe('A')
    controller.loadRound(roundWith({ q1: draft('remote', 2000) }))
    expect(shown().form).toBe('remote')
    pause()
    await settle()
    expect(changes).toEqual([])
    expect(sent).toEqual([])
    expect(status().kind).toBe('saved')

    controller.edit('q1', answer('local'))
    controller.loadRound(roundWith({ q1: draft('foreign', 3000) }))
    expect(shown().form).toBe('local')
  })
})

describe('RFC-750 Q — the version a save names', () => {
  test('first the one it was typed on, then the confirmed one, after an echo the returned one', async () => {
    const { controller, sent, rows, pause, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    expect(sent[0]).toMatchObject({ answer: answer('B'), on: 1000 })
    await sent[0]!.confirm(2000)

    controller.edit('q1', answer('C'))
    pause()
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: 2000 })
    await sent[1]!.fail(UNAVAILABLE)

    controller.edit('q1', answer('D'))
    pause()
    expect(sent[2]).toMatchObject({ answer: answer('D'), on: 2000 })
    // C had arrived after all: our own echo, so D goes out once more by itself.
    await sent[2]!.refuse(draft('C', 3000, ME))
    expect(sent[3]).toMatchObject({ answer: answer('D'), on: 3000 })
    await sent[3]!.fail(UNAVAILABLE)
    controller.retryServer()
    expect(sent[4]).toMatchObject({ answer: answer('D'), on: 3000 })
    await sent[4]!.confirm(4000)

    expect(sent).toHaveLength(5)
    expect(status().kind).toBe('saved')
    expect(rows()).toEqual([])
  })

  test('a refusal counts, also if the page has believed in an earlier answer of the user since', async () => {
    const round = roundWith({ q1: draft('A', 1000) })
    const { sent, rows, shown, open, controller } = await openQueue(round, [
      unconfirmedRow('row', answer('C'), { base: 1000, sent: [answer('B')] }),
    ])
    expect(sent).toMatchObject([{ answer: answer('C'), on: 1000 }])
    // B had arrived. Then someone submitted the round, and a repair opened it again.
    await open(roundWith({ q1: draft('B', 2000, ME) }))
    controller.loadRound(
      roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, 4000) }),
    )
    await sent[0]!.refuse(draft('theirs', 3000))
    expect(sent).toHaveLength(1)
    expect(shown()).toEqual({ form: '', notices: [['server-none', 'C']] })
    expect(rows()).toMatchObject([{ answer: answer('C'), refused: true }])
  })

  test.each([
    ['that there is no draft', { state: 'none' } as const],
    ['the draft from before that', draft('theirs', 3000)],
  ])('an answer typed on "no draft" goes out after a refusal that names %s', async (_, held) => {
    const { controller, store, sent, shown, pause, open } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    // The round was submitted and opened again. The user has typed on in another tab.
    store.addRow(ROUND, unconfirmedRow('other', answer('C'), { base: null, editedAt: 20 }))
    await open(
      roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, 4000) }),
    )
    await sent[0]!.refuse(held)
    expect(shown()).toEqual({ form: 'C', notices: [['earlier', 'B']] })
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: null })
  })

  test('without a draft that there is none, and after a reply without a version the same as before', async () => {
    const { controller, sent, pause } = await openQueue()
    controller.edit('q2', answer('B', 'q2'))
    controller.edit('q1', answer('C'))
    pause()
    expect(sent.map((save) => save.on)).toEqual([null, 1000])
    await sent[0]!.confirm()
    await sent[1]!.confirm()
    controller.edit('q2', answer('D', 'q2'))
    controller.edit('q1', answer('E'))
    pause()
    expect(sent.slice(2).map((save) => save.on)).toEqual([null, 1000])
  })

  test('typed on top of a save under way: the version that save gets', async () => {
    const { controller, sent, rows, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    controller.edit('q1', answer('C'))
    await settle()
    // The row says what it was typed on, for whoever opens the round after a reload.
    expect(rows()).toMatchObject([{ answer: answer('C'), base: 1000, sent: [answer('B')] }])
    await sent[0]!.confirm(2000)
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: 2000 })
    // Nothing sent before that can land any more. If B is there again, somebody has stored it since: the same user on
    // another computer, for example, who has not seen C.
    expect(rows()).toMatchObject([{ answer: answer('C'), base: 2000, sent: [] }])
    await sent[1]!.refuse(draft('B', 4000, ME))
    expect(sent).toHaveLength(2)
    expect(shown()).toEqual({ form: 'B', notices: [['server-differs', 'C']] })
  })
})

describe('RFC-750 Q — a refused save', () => {
  test('is not sent again: the form takes what the server holds, the own answer stays', async () => {
    const { controller, sent, changes, rows, pause, shown, formKey } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('B'), base: 1000, refused: false }])
    const before = formKey()

    await sent[0]!.refuse(draft('theirs', 2000))
    pause()
    controller.retryServer()
    await settle()
    expect(sent).toHaveLength(1)
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    expect(formKey()).not.toBe(before)
    expect(changes.at(-1)).toMatchObject({ add: [], remove: [], refuse: ['row-1'] })
    expect(rows()).toMatchObject([{ answer: answer('B'), base: 1000, refused: true }])
  })

  test('is no failure: nothing stops, nothing has to be saved first, typing goes on', async () => {
    const { controller, sent, rows, pause, shown, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))
    expect(controller.getState().serverError).toBeNull()
    expect(status().kind).toBe('saved')
    expect(controller.saveFirst(['q1'])).toEqual([])

    controller.edit('q1', answer('theirs, and mine'))
    expect(controller.saveFirst(['q1'])).toEqual([])
    pause()
    expect(sent[1]).toMatchObject({ answer: answer('theirs, and mine'), on: 2000 })
    await sent[1]!.confirm(3000)
    expect(status().kind).toBe('saved')
    // The confirmation is about that edit. The one the user has not decided on is still there.
    expect(shown()).toEqual({
      form: 'theirs, and mine',
      notices: [['server-differs', 'B']],
    })
    expect(rows()).toMatchObject([{ answer: answer('B') }])
  })

  test('with a newer edit behind it: only the newer one is judged', async () => {
    const { controller, sent, rows, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    controller.edit('q1', answer('C'))
    await sent[0]!.refuse(draft('theirs', 2000))
    pause()
    expect(sent).toHaveLength(1)
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'C']] })
    expect(rows()).toMatchObject([{ answer: answer('C'), refused: true }])
  })

  test('tells what the server holds: a round fetched before that does not bring its answer back', async () => {
    const { controller, sent, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse(draft('theirs', 3000))
    controller.loadRound(roundWith({ q1: draft('older', 2000) }))
    expect(shown().form).toBe('theirs')
    controller.edit('q1', answer('C'))
    pause()
    expect(sent[1]).toMatchObject({ on: 3000 })
  })

  test('"no draft" empties the question until a round asked for after that says otherwise', async () => {
    const { controller, sent, fetched, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse({ state: 'none' })
    expect(shown()).toEqual({ form: '', notices: [['server-none', 'B']] })
    expect(fetched).toHaveLength(1)
    // Asked for before the refusal.
    controller.loadRound(roundWith({ q1: draft('A', 1000) }))
    expect(shown().form).toBe('')

    fetched[0]!.resolve(roundWith({ q1: draft('theirs', 3000) }))
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    expect(sent).toHaveLength(1)
  })

  test('"no draft" is no longer true once a later save is refused because of one', async () => {
    const { controller, sent, pause, shown, notice } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    // Stored right after the server had looked at the save, so the page hears of it first.
    controller.loadRound(roundWith({ q1: draft('theirs', 2000) }))
    await sent[0]!.refuse({ state: 'none' })
    expect(shown()).toEqual({ form: '', notices: [['server-none', 'B']] })

    controller.take(notice().rowId)
    await settle()
    expect(sent[1]).toMatchObject({ answer: answer('B'), on: null })
    await sent[1]!.refuse(draft('theirs', 2000))
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
  })

  test('"no draft" is also the answer for a version the save did not name', async () => {
    const { controller, sent, pause, shown, open } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(UNAVAILABLE)
    controller.edit('q1', answer('C'))
    pause()
    // It has arrived, so the next save would name the new version.
    await open(roundWith({ q1: draft('C', 2000, ME) }))
    await sent[1]!.refuse({ state: 'none' })
    await settle()
    expect(sent).toHaveLength(2)
    expect(shown()).toEqual({ form: '', notices: [['server-none', 'C']] })
  })

  // Found by the second reading. A whole round looked right already, one question of an open round did not.
  test('submitted elsewhere while my save is under way: the closed form shows that at once, and mine next to it later', async () => {
    const { controller, sent, pause, shown } = await openQueue()
    controller.edit('q1', answer('mine'))
    pause()
    const before = controller.question('q1')!
    controller.loadRound(roundWith({}, { answers: [answer('theirs')] }))
    const closed = controller.question('q1')!
    expect([before.editable, closed.editable]).toEqual([true, false])
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(closed.formKey).not.toBe(before.formKey)

    await sent[0]!.refuse({ state: 'submitted', answer: value('theirs') })
    expect(shown()).toEqual({ form: 'theirs', notices: [['read-only', 'mine']] })
    // Nothing takes the place of anything any more.
    expect(controller.question('q1')!.formKey).toBe(closed.formKey)
  })

  test('ends the waiting for the server with the question it is about', async () => {
    const { controller, sent, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    const flushed = expect(controller.flushServer()).rejects.toMatchObject({
      name: 'ClarifyAnswerChangedError',
    })
    await sent[0]!.refuse(draft('theirs', 2000))
    await flushed
    // Nothing is under way any more.
    await controller.flushServer()
  })

  test('the server holds just that answer already: the waiting ends as if it had been stored', async () => {
    const { controller, sent, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    const flushed = expect(controller.flushServer()).resolves.toBeUndefined()
    await sent[0]!.refuse(draft('B', 2000))
    await flushed
    expect(shown()).toEqual({ form: 'B', notices: [] })
  })

  test.each([
    { stored: 'the same again', text: 'A', result: 'saved' },
    { stored: 'another answer', text: 'theirs', result: 'ClarifyAnswerChangedError' },
  ])(
    'a declined answer has to make way once more, somebody has stored $stored: the waiting ends with "$result"',
    async ({ text, result }) => {
      const drafts = { q1: draft('A', 1000), q2: draft('C', 1000) }
      const { controller, notice, sent, pause, shown } = await openQueue(roundWith(drafts), [
        unconfirmedRow('left', answer('B'), { base: 1000, refused: true }),
      ])
      controller.decline(notice().rowId)
      await settle()
      expect(sent).toMatchObject([{ answer: answer('A'), on: 1000 }])
      controller.edit('q2', answer('D', 'q2'))
      pause()
      let ended = 'waiting'
      controller.flushServer().then(
        () => {
          ended = 'saved'
        },
        (error: Error) => {
          ended = error.name
        },
      )
      await sent[0]!.refuse(draft(text, 2000))
      expect(shown()).toEqual({ form: text, notices: [] })
      expect(ended).toBe('waiting')
      await sent[1]!.confirm(3000)
      expect(ended).toBe(result)
    },
  )

  // Found by the second reading in a real browser: saves that go out together are refused some milliseconds apart, and
  // whoever waited named only the first question.
  test.each([
    'that one is refused too',
    'that one is stored',
    'that one fails',
    'five seconds are over',
    'the round is closed',
  ])('a save is refused while another one is under way: the waiting ends once %s', async (what) => {
    const { controller, sent, pause, elapse } = await openQueue()
    controller.edit('q1', answer('B'))
    controller.edit('q2', answer('C', 'q2'))
    pause()
    let ended = 'waiting'
    controller.flushServer().catch((error: Error) => {
      ended = error.name
    })
    await sent[0]!.refuse(draft('theirs', 2000))
    elapse(4999)
    await settle()
    expect(ended).toBe('waiting')
    if (what === 'that one is refused too') await sent[1]!.refuse(draft('theirs too', 2000))
    else if (what === 'that one is stored') await sent[1]!.confirm(2000)
    else if (what === 'that one fails') await sent[1]!.fail(UNAVAILABLE)
    else if (what === 'five seconds are over') elapse(5000)
    else controller.loadRound(roundWith({ q1: draft('theirs', 2000) }, { status: 'canceled' }))
    await settle()
    expect(ended).toBe('ClarifyAnswerChangedError')
  })

  // Nobody could say what it was that has changed: the forms show what they showed before.
  test('an answer that this browser finds only meanwhile becomes a notice: the waiting goes on', async () => {
    const drafts = { q1: draft('A', 1000), q2: draft('C', 1000) }
    const { controller, store, open, sent, pause, shown } = await openQueue(roundWith(drafts))
    controller.edit('q1', answer('B'))
    pause()
    let result = 'waiting'
    controller.flushServer().then(
      () => {
        result = 'saved'
      },
      (error: Error) => {
        result = error.name
      },
    )
    const row = { questionId: 'q2', base: 900, refused: true }
    store.addRow(ROUND, unconfirmedRow('found', answer('mine', 'q2'), row))
    await open(roundWith(drafts))
    expect(shown('q2')).toEqual({ form: 'C', notices: [['server-differs', 'mine']] })
    expect(result).toBe('waiting')
    await sent[0]!.confirm(2000)
    expect(result).toBe('saved')
  })

  test('nothing is refused, and the round is being fetched for another reason: that is not waited for', async () => {
    const { controller, sent, fetched, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    void controller.refresh()
    let isOver = false
    void controller.flushServer().then(() => {
      isOver = true
    })
    await sent[0]!.confirm(2000)
    expect([fetched.length, isOver]).toEqual([1, true])
  })

  // Whoever waited says what has changed, and that may be more than this one question.
  test.each(['is there', 'could not be fetched', 'is no longer waited for'])(
    'the round is fetched because of a refusal: that waiting ends once it %s',
    async (what) => {
      const { controller, sent, fetched, pause, shown } = await openQueue()
      controller.edit('q1', answer('B'))
      pause()
      let result: unknown = 'waiting'
      controller.flushServer().catch((error: Error) => {
        result = error.name
      })
      await sent[0]!.refuse({ state: 'submitted', answer: value('theirs') })
      expect([fetched.length, result]).toEqual([1, 'waiting'])

      const theirs = { q2: draft('theirs too', 2000) }
      if (what === 'is there') {
        fetched[0]!.resolve(roundWith(theirs, { answers: [answer('theirs')] }))
      } else if (what === 'could not be fetched') fetched[0]!.reject(UNAVAILABLE)
      else void controller.seal()
      await settle()
      expect(result).toBe('ClarifyAnswerChangedError')
      expect(shown('q2').form).toBe(what === 'is there' ? 'theirs too' : '')
    },
  )
})

// Found by the implementation gate, with real keys in a real browser: the page draws some milliseconds after the queue
// has a newer answer of a colleague. A key pressed in between replaced it, and so did "use this answer".
describe('RFC-750 Q — the user acts on an answer that has just made way for another one', () => {
  test("a colleague's newer answer stays, whether it was a key or a button", async () => {
    const { controller, sent, pause, shown, notice } = await openQueue()
    controller.edit('q1', answer('mine'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))
    const drawn = controller.question('q1')!
    controller.loadRound(roundWith({ q1: draft('theirs, newer', 3000) }))
    controller.edit('q1', answer('theirs!'), drawn)
    controller.take(notice().rowId, drawn)
    await settle()
    pause()
    expect(shown()).toEqual({ form: 'theirs, newer', notices: [['server-differs', 'mine']] })
    expect(sent).toHaveLength(1)

    // Now it has been seen.
    controller.take(notice().rowId, controller.question('q1')!)
    await settle()
    expect(sent[1]).toMatchObject({ answer: answer('mine'), on: 3000 })
  })

  test('the same where the answer that makes way is an unconfirmed one of the user', async () => {
    const { controller, sent, pause, shown } = await openQueue()
    controller.edit('q1', answer('first'))
    pause()
    controller.edit('q1', answer('second'))
    const drawn = controller.question('q1')!
    await sent[0]!.refuse(draft('theirs', 2000))
    controller.edit('q1', answer('second!'), drawn)
    const [kept] = controller.question('q1')!.notices
    controller.take(kept!.rowId, drawn)
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'second']] })
  })

  test('a key typed before the answer just chosen is on the screen', async () => {
    const { controller, sent, pause, shown, notice } = await openQueue()
    controller.edit('q1', answer('mine'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))
    const drawn = controller.question('q1')!
    controller.take(notice().rowId, drawn)
    await settle()
    controller.edit('q1', answer('theirs!'), drawn)
    expect(shown()).toEqual({ form: 'mine', notices: [] })
  })

  test("the user's own change, or a save that was confirmed, is no other answer", async () => {
    const { controller, sent, pause, shown } = await openQueue()
    const drawn = controller.question('q1')!
    // Two changes in one step.
    controller.edit('q1', answer('B'), drawn)
    controller.edit('q1', answer('B, C'), drawn)
    expect(shown().form).toBe('B, C')

    const before = controller.question('q1')!
    pause()
    await sent[0]!.confirm(2000)
    controller.edit('q1', answer('B, C, D'), before)
    pause()
    expect(sent[1]).toMatchObject({ answer: answer('B, C, D'), on: 2000 })
  })
})

describe('RFC-750 Q — what may still arrive', () => {
  const sentBefore = (row: UnconfirmedRow | undefined) =>
    row?.sent.map((earlier) => earlier.customText)

  test('an edit remembers the answers before it that got no reply, once each, the latest eight', async () => {
    const { controller, sent, rows, pause } = await openQueue()
    const typeAndFail = async (text: string): Promise<void> => {
      controller.edit('q1', answer(text))
      pause()
      await sent.at(-1)!.fail(UNAVAILABLE)
    }
    await typeAndFail('a1')
    expect(sentBefore(rows()[0])).toEqual([])
    await typeAndFail('a2')
    expect(sentBefore(rows()[0])).toEqual(['a1'])
    await typeAndFail('a1')
    expect(sentBefore(rows()[0])).toEqual(['a1', 'a2'])
    controller.edit('q1', answer('never sent'))
    controller.edit('q1', answer('a3'))
    await settle()
    expect(rows()).toHaveLength(1)
    expect(sentBefore(rows()[0])).toEqual(['a2', 'a1'])

    for (let index = 1; index <= 9; index += 1) await typeAndFail(`b${index}`)
    controller.edit('q1', answer('last'))
    await settle()
    expect(sentBefore(rows()[0])).toEqual(['b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9'])

    // One confirmation, and nothing sent before it can land any more.
    pause()
    await sent.at(-1)!.confirm(2000)
    controller.edit('q1', answer('after that'))
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('after that'), base: 2000, sent: [] }])
  })

  test('typed on top of a save, and in the other tab on something later: only that save is settled', async () => {
    const { store, controller, sent, rows, pause, open } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    controller.edit('q1', answer('C'))
    const inOtherTab = { base: 3000, sent: [answer('late')], editedAt: 99 }
    store.addRow(ROUND, unconfirmedRow('other', answer('C'), inOtherTab))
    await open(roundWith({ q1: draft('theirs', 3000) }))
    await sent[0]!.confirm(2000)
    await settle()
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: 3000 })
    expect(rows()).toMatchObject([{ base: 3000, sent: [answer('B'), answer('late')] }])
  })

  test('a refused answer did not arrive, so nothing has to remember it', async () => {
    const { controller, sent, rows, pause, notice } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))
    controller.take(notice().rowId)
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('B'), base: 2000, sent: [] }])
  })

  test('typed back to the start: nothing to save, unless an answer may still arrive', async () => {
    const quick = await openQueue()
    quick.controller.edit('q1', answer('B'))
    quick.controller.edit('q1', answer('A'))
    quick.pause()
    await settle()
    expect(quick.sent).toEqual([])
    expect(quick.rows()).toEqual([])
    expect(quick.status().kind).toBe('saved')

    const slow = await openQueue()
    slow.controller.edit('q1', answer('B'))
    slow.pause()
    await slow.sent[0]!.fail(UNAVAILABLE)
    slow.controller.edit('q1', answer('A'))
    slow.pause()
    expect(slow.sent[1]).toMatchObject({ answer: answer('A'), on: 1000 })
    await settle()
    expect(slow.rows()).toMatchObject([{ answer: answer('A'), sent: [answer('B')] }])
  })

  // Found by the random walk (195534): the user went back to what was saved. Then an answer that the other tab had sent
  // before arrived and took its place, without a word.
  test('typed back to the start, while the save of another tab may still arrive: saved, or the page asks', async () => {
    const byTheOtherTab = (base: number) =>
      unconfirmedRow('other', answer('other'), { base, refused: true })
    const { controller, sent, rows, pause, shown } = await openQueue(undefined, [
      byTheOtherTab(1000),
    ])
    expect(shown()).toEqual({ form: 'A', notices: [['server-differs', 'other']] })
    controller.edit('q1', answer('B'))
    controller.edit('q1', answer('A'))
    pause()
    await settle()
    expect(sent).toMatchObject([{ answer: answer('A'), on: 1000 }])
    expect(rows()).toMatchObject([{ answer: answer('other') }, { answer: answer('A'), sent: [] }])
    // That one got there first. It is not one that led to this, so nothing is written over it.
    await sent[0]!.refuse(draft('other', 2000, ME))
    expect(sent).toHaveLength(1)
    expect(shown()).toEqual({ form: 'other', notices: [['server-differs', 'A']] })

    // What was sent on an older version is refused when it arrives.
    const older = await openQueue(undefined, [byTheOtherTab(900)])
    older.controller.edit('q1', answer('B'))
    older.controller.edit('q1', answer('A'))
    older.pause()
    await settle()
    expect(older.sent).toEqual([])
    expect(older.status().kind).toBe('saved')
  })

  test('typed back to a draft that is gone: an answer like any other; emptied, nothing to save', async () => {
    const reopened = roundWith(
      {},
      { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, 5000) },
    )
    const { controller, sent, rows, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    controller.loadRound(reopened)
    controller.edit('q1', answer('A'))
    await settle()
    expect(shown()).toEqual({ form: 'A', notices: [] })
    expect(rows()).toMatchObject([{ answer: answer('A'), base: 1000 }])
    pause()
    await sent[0]!.refuse({ state: 'none' })
    expect(shown()).toEqual({ form: '', notices: [['server-none', 'A']] })

    const emptied = await openQueue()
    emptied.controller.edit('q1', answer('B'))
    emptied.controller.loadRound(reopened)
    emptied.controller.edit('q1', answer(''))
    emptied.pause()
    await settle()
    expect(emptied.sent).toEqual([])
    expect(emptied.rows()).toEqual([])
  })
})

describe('RFC-750 Q — what has to be saved before it is submitted', () => {
  test('an answer that failed, and edits on top of it, until one is stored; not one just typed', async () => {
    const { controller, sent, pause } = await openQueue()
    controller.edit('q1', answer('B'))
    expect(controller.saveFirst(['q1'])).toEqual([])
    expect(sent).toEqual([])
    pause()
    expect(controller.saveFirst(['q1'])).toEqual([])

    await sent[0]!.fail(UNAVAILABLE)
    expect(controller.saveResult('q1')).toBe('failed')
    // Asking sends it at once.
    expect(controller.saveFirst(['q1', 'q2'])).toEqual(['q1'])
    expect(sent).toHaveLength(2)
    await sent[1]!.fail(UNAVAILABLE)
    controller.edit('q1', answer('C'))
    expect(controller.saveFirst(['q1'])).toEqual(['q1'])
    expect(sent[2]).toMatchObject({ answer: answer('C') })
    expect(controller.saveResult('q1')).toBe('pending')
    await sent[2]!.confirm(2000)
    expect(controller.saveResult('q1')).toBe('done')

    controller.edit('q1', answer('D'))
    expect(controller.saveFirst(['q1'])).toEqual([])
    expect(sent).toHaveLength(3)
  })

  test('an answer that is used again while its earlier save is under way, which fails', async () => {
    const { controller, sent, pause, notice, open } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await open(roundWith({ q1: draft('theirs', 2000) }))
    controller.take(notice().rowId)
    await settle()
    expect(controller.saveFirst(['q1'])).toEqual([])
    await sent[0]!.fail(UNAVAILABLE)
    expect(sent[1]).toMatchObject({ answer: answer('B'), on: 2000 })
    // It is tried again, and whoever submits it now waits for that.
    expect(controller.saveFirst(['q1'])).toEqual(['q1'])
    expect(controller.saveResult('q1')).toBe('pending')
    await sent[1]!.confirm(3000)
    expect(controller.saveFirst(['q1'])).toEqual([])
    expect(controller.saveResult('q1')).toBe('done')
  })

  test('an answer that came while the round was closed, until the round says what it holds', async () => {
    const { controller, sent, pause, fetched, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    // A repair opened the round again, a colleague has answered, and only then the reply arrives.
    const reopened = roundWith({ q1: draft('theirs', 2000) })
    controller.loadRound(reopened)
    await sent[0]!.fail(new ApiError(409, 'clarify-round-not-awaiting', 'closed'))
    expect(shown()).toEqual({ form: 'B', notices: [] })
    // Whoever submits it now waits, and learns of the other answer.
    expect(controller.saveFirst(['q1'])).toEqual(['q1'])
    expect(controller.saveResult('q1')).toBe('pending')
    fetched[0]!.resolve(reopened)
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    expect(sent).toHaveLength(1)
  })

  test('an answer that was already here when the round was opened, and edits on top of it', async () => {
    const { controller, sent, pause } = await openQueue(roundWith({ q1: draft('A', 1000) }), [
      unconfirmedRow('left', answer('B'), { base: 1000 }),
    ])
    expect(sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
    expect(controller.saveFirst(['q1'])).toEqual(['q1'])
    controller.edit('q1', answer('C'))
    expect(controller.saveFirst(['q1'])).toEqual(['q1'])
    await sent[0]!.confirm(2000)
    // What was typed on top is an ordinary edit from now on.
    expect(controller.saveFirst(['q1'])).toEqual([])
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: 2000 })
    pause()
    expect(sent).toHaveLength(2)
  })
})

describe('RFC-750 Q — a later version of the round', () => {
  test('in the middle of a word the form stays; the save is about to ask', async () => {
    const { controller, sent, pause, shown, formKey } = await openQueue()
    controller.edit('q1', answer('B'))
    const before = formKey()
    controller.loadRound(roundWith({ q1: draft('theirs', 2000) }))
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(formKey()).toBe(before)

    pause()
    expect(sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
    await sent[0]!.refuse(draft('theirs', 2000))
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    expect(sent).toHaveLength(1)
  })

  test('that says the question is submitted does not wait for the end of the word', async () => {
    const { controller, sent, pause, shown, formKey } = await openQueue()
    controller.edit('q1', answer('B'))
    const before = formKey()
    controller.loadRound(roundWith({ q1: draft('A', 1000) }, { answers: [answer('theirs')] }))
    expect(shown()).toEqual({ form: 'theirs', notices: [['read-only', 'B']] })
    expect(controller.question('q1')!.editable).toBe(false)
    expect(formKey()).not.toBe(before)
    pause()
    expect(sent).toEqual([])
  })

  test('that says the question is submitted stays, also if the reply to a save comes after it', async () => {
    const { controller, sent, pause, shown } = await openQueue(roundWith({}))
    controller.edit('q1', answer('B'))
    pause()
    controller.loadRound(roundWith({ q1: draft('B', 2000, ME) }, { answers: [answer('B')] }))
    await sent[0]!.confirm(2000)
    expect(controller.question('q1')!.editable).toBe(false)
    expect(shown()).toEqual({ form: 'B', notices: [] })
  })

  test('changes nothing unless it is newer than what was confirmed', async () => {
    const { controller, sent, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.confirm(2000)
    // Fetched before the save, and cached since.
    controller.loadRound(roundWith({ q1: draft('A', 1000) }))
    expect(shown().form).toBe('B')
    controller.loadRound(roundWith({}))
    expect(shown().form).toBe('B')
    controller.loadRound(roundWith({ q1: draft('theirs', 3000) }))
    expect(shown().form).toBe('theirs')
  })

  test('comes into the form once the last unconfirmed edit is gone', async () => {
    const undone = await openQueue()
    undone.controller.edit('q1', answer('B'))
    undone.controller.loadRound(roundWith({ q1: draft('theirs', 2000) }))
    undone.controller.edit('q1', answer('A'))
    undone.pause()
    await settle()
    expect(undone.sent).toEqual([])
    expect(undone.shown()).toEqual({ form: 'theirs', notices: [] })
    expect(undone.rows()).toEqual([])

    const saved = await openQueue()
    saved.controller.edit('q1', answer('B'))
    saved.pause()
    saved.controller.loadRound(roundWith({ q1: draft('theirs', 3000) }))
    expect(saved.shown().form).toBe('B')
    await saved.sent[0]!.confirm(2000)
    expect(saved.shown()).toEqual({ form: 'theirs', notices: [] })
  })

  test('is looked at again when the save that was under way fails', async () => {
    const { controller, sent, pause, shown, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    controller.loadRound(roundWith({ q1: draft('theirs', 2000) }))
    expect(shown()).toEqual({ form: 'B', notices: [] })
    await sent[0]!.fail(UNAVAILABLE)
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    expect(status().kind).toBe('saved')
    expect(sent).toHaveLength(1)
  })

  test('that says nothing new does not send a failed answer again', async () => {
    const { controller, sent, pause, shown, status } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(UNAVAILABLE)
    for (let times = 0; times < 2; times += 1) {
      controller.loadRound(roundWith({ q1: draft('A', 1000) }))
      await settle()
    }
    pause()
    expect(sent).toHaveLength(1)
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(status()).toMatchObject({ kind: 'local-only', canRetryServer: true })
  })

  test('says that the round was submitted and opened again, or is just older than the save', async () => {
    const { controller, sent, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.confirm(2000)

    // No draft in any of these. Only a submission since that save explains it.
    for (const older of [
      { submittedByRole: 'user' as const },
      { submittedByRole: 'user' as const, answerAttributions: writtenBy(COLLEAGUE, 1999) },
      { answerAttributions: writtenBy(COLLEAGUE, 2000) },
    ]) {
      controller.loadRound(roundWith({}, older))
      expect(shown().form).toBe('B')
    }
    controller.loadRound(
      roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, 2001) }),
    )
    expect(shown().form).toBe('')
    controller.edit('q1', answer('C'))
    pause()
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: null })
  })

  test('says that a question of the reopened round was submitted once more, without a new time', async () => {
    const reopened = {
      submittedByRole: 'user' as const,
      answerAttributions: writtenBy(COLLEAGUE, 5000),
    }
    const { controller, shown, formKey, open } = await openQueue(roundWith({}, reopened))
    expect(shown().form).toBe('')
    const before = formKey()
    // The question had no draft, so nothing about it is newer than the first submission.
    controller.loadRound(roundWith({}, { ...reopened, answers: [answer('theirs')] }))
    expect(shown().form).toBe('theirs')
    expect(controller.question('q1')!.editable).toBe(false)
    expect(formKey()).not.toBe(before)
    await open(roundWith({}, { ...reopened, answers: [answer('theirs')] }))
    expect(controller.question('q1')!.editable).toBe(false)
  })

  test('says that the round was canceled: counts unless the draft just stored is not in it', async () => {
    const canceled = { status: 'canceled' as const }
    for (const meanwhile of [true, false]) {
      const { controller, sent, pause, shown } = await openQueue(roundWith({}))
      controller.edit('q1', answer('B'))
      pause()
      // Asked for before a repair opened the round again, and the save came after that.
      if (meanwhile) controller.loadRound(roundWith({}, canceled))
      await sent[0]!.confirm(2000)
      if (!meanwhile) controller.loadRound(roundWith({}, canceled))
      expect(shown()).toEqual({ form: 'B', notices: [] })
      expect(controller.question('q1')!.editable).toBe(true)

      controller.loadRound(roundWith({ q1: draft('B', 2000, ME) }, canceled))
      expect(shown()).toEqual({ form: 'B', notices: [] })
      expect(controller.question('q1')!.editable).toBe(false)
    }
  })

  test('that is open again lets the user choose what could only be dismissed before', async () => {
    const { controller, sent, rows, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(UNAVAILABLE)
    const submitted = {
      submittedByRole: 'user' as const,
      answerAttributions: writtenBy(COLLEAGUE, 5000),
    }
    controller.loadRound(
      roundWith(
        {},
        { ...submitted, status: 'answered', answers: [answer('theirs'), answer('', 'q2')] },
      ),
    )
    expect(shown()).toEqual({ form: 'theirs', notices: [['read-only', 'B']] })
    controller.loadRound(roundWith({}, submitted))
    expect(shown()).toEqual({ form: '', notices: [['server-none', 'B']] })
    expect(controller.question('q1')!.editable).toBe(true)
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('B'), refused: true }])
    pause()
    expect(sent).toHaveLength(1)
  })
})

// The drafts of a round are read before the times of its questions. In a round that was submitted and opened again, one
// that is stored in between leaves "no draft" with the time of just that draft. The pages took it for later news than the
// draft itself: the answer disappeared from the form, and "discard" sent the same refused request again without end.
describe('RFC-750 Q — a reopened round that was read while a draft was being stored', () => {
  const reopened = (updatedAt: number): ClarifyRound =>
    roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, updatedAt) })
  const reopenedWith = (text: string, updatedAt: number): ClarifyRound =>
    roundWith({ q1: draft(text, updatedAt) }, { submittedByRole: 'user' })

  test('the draft of a colleague: the next round shows it once the page has asked again', async () => {
    const { controller, fetched, shown } = await openQueue(reopened(3000))
    controller.loadRound(reopenedWith('theirs', 3000))
    expect(shown().form).toBe('')
    expect(fetched).toHaveLength(1)
    fetched[0]!.resolve(reopenedWith('theirs', 3000))
    await settle()
    expect(shown().form).toBe('theirs')
    // Known by now, and no reason to ask any more.
    controller.loadRound(reopenedWith('theirs', 3000))
    expect(fetched).toHaveLength(1)
  })

  test.each([
    { order: 'before', load: 0 },
    { order: 'after', load: 1 },
  ])('the own draft: it stays in the form, the round comes $order the reply', async ({ load }) => {
    const { controller, sent, pause, fetched, shown } = await openQueue(reopened(2000))
    controller.edit('q1', answer('B'))
    pause()
    const steps = [() => controller.loadRound(reopened(3000)), () => sent[0]!.confirm(3000)]
    if (load === 1) steps.reverse()
    for (const step of steps) await step()
    expect(shown().form).toBe('B')
    expect(fetched).toHaveLength(1)
    // It may as well have been submitted as it was, and the round opened again. One from before that does not tell.
    controller.loadRound(reopenedWith('B', 3000))
    fetched[0]!.resolve(reopened(3000))
    await settle()
    expect(shown().form).toBe('')
    expect(fetched).toHaveLength(1)
  })

  test('the reply to a save names the same draft meanwhile: the round asked for decides, and no other', async () => {
    const { controller, sent, pause, fetched, shown } = await openQueue(reopened(2000))
    controller.edit('q1', answer('B'))
    pause()
    controller.loadRound(reopenedWith('B', 3000))
    controller.loadRound(reopened(3000))
    expect(fetched).toHaveLength(1)
    await sent[0]!.confirm(3000)
    expect(shown().form).toBe('B')
    fetched[0]!.resolve(reopened(3000))
    await settle()
    expect(shown().form).toBe('')
    expect(fetched).toHaveLength(1)
  })

  test('meanwhile the page is opened again with the round that was wrong: the draft stays', async () => {
    const wrong = reopened(3000)
    const { controller, open, fetched, shown } = await openQueue(wrong)
    controller.loadRound(reopenedWith('theirs', 3000))
    fetched[0]!.resolve(reopenedWith('theirs', 3000))
    await settle()
    expect(shown().form).toBe('theirs')
    controller.loadRound(wrong)
    expect(fetched).toHaveLength(2)
    await open(wrong)
    expect(shown().form).toBe('theirs')
    // A later draft does not have to wait for the answer.
    controller.loadRound(reopenedWith('later', 4000))
    expect(shown().form).toBe('later')
  })

  test('an answer typed there is refused: both buttons end it, on the draft that the server named', async () => {
    const refused = async () => {
      const queue = await openQueue(reopened(3000))
      queue.controller.edit('q1', answer('B'))
      queue.pause()
      expect(queue.sent).toMatchObject([{ on: null }])
      await queue.sent[0]!.refuse(draft('theirs', 3000))
      expect(queue.shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
      return queue
    }
    const one = await refused()
    one.controller.decline(one.notice().rowId)
    await settle()
    expect([one.shown().notices, one.sent.length]).toEqual([[], 1])
    const other = await refused()
    other.controller.take(other.notice().rowId)
    await settle()
    expect(other.sent.slice(1)).toMatchObject([{ answer: answer('B'), on: 3000 }])
  })

  test('a later draft is stored meanwhile: the round asked for before that does not count against it', async () => {
    const { controller, sent, pause, fetched, shown } = await openQueue(reopened(2000))
    controller.loadRound(reopenedWith('theirs', 3000))
    controller.loadRound(reopened(3000))
    expect(fetched).toHaveLength(1)
    controller.edit('q1', answer('B'))
    pause()
    expect(sent).toMatchObject([{ on: 3000 }])
    await sent[0]!.confirm(4000)
    fetched[0]!.resolve(reopened(3000))
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(fetched).toHaveLength(1)
  })

  // Found by the random walk (194633): "back to the start", and then the draft it went back to turned out to be gone.
  test('typed back to the draft that the page is asking about: it is kept and goes out', async () => {
    const { controller, sent, pause, rows, fetched, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    controller.loadRound(reopened(1000))
    expect(fetched).toHaveLength(1)
    controller.edit('q1', answer('A'))
    fetched[0]!.resolve(reopened(1000))
    await settle()
    expect(shown().form).toBe('A')
    expect(rows()).toMatchObject([{ answer: answer('A') }])
    pause()
    expect(sent).toMatchObject([{ answer: answer('A') }])
  })

  test('typed back to nothing while the page is asking whether there is a draft: nothing is stored', async () => {
    const { controller, sent, pause, rows, fetched, shown } = await openQueue(reopened(3000))
    controller.edit('q1', answer('B'))
    controller.loadRound(reopenedWith('theirs', 3000))
    expect(fetched).toHaveLength(1)
    controller.edit('q1', answer(''))
    expect(rows()).toEqual([])
    fetched[0]!.resolve(reopenedWith('theirs', 3000))
    await settle()
    pause()
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(sent).toEqual([])
  })

  // Found by the random walk (192075): the page went on showing "no draft".
  test('an answer from before the submission is refused with that draft: the page asks once more', async () => {
    const { controller, sent, pause, fetched, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    expect(sent).toMatchObject([{ on: 1000 }])
    controller.loadRound(reopened(3000))
    await sent[0]!.refuse(draft('theirs', 3000))
    expect(fetched).toHaveLength(1)
    fetched[0]!.resolve(reopenedWith('theirs', 3000))
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
  })
})

// The clock of the server was set back while the round was closed and opened again (design §7). Its drafts then have
// earlier versions than the page knows, and what it says to a save still counts.
test.each([
  { knows: 'a draft', round: () => roundWith({ q1: draft('A', 5000) }), on: 5000 },
  {
    knows: 'that there is none',
    round: () =>
      roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, 5000) }),
    on: null,
  },
])(
  'RFC-750 Q — refused because of an earlier version than the page knows, which is $knows: it goes by that one',
  async ({ round, on }) => {
    const { controller, sent, pause, shown, notice } = await openQueue(round())
    controller.edit('q1', answer('B'))
    pause()
    expect(sent).toMatchObject([{ on }])
    await sent[0]!.refuse(draft('theirs', 2000))
    expect(shown()).toEqual({ form: 'theirs', notices: [['server-differs', 'B']] })
    controller.decline(notice().rowId)
    await settle()
    // Where the declined answer could still arrive, the present one is stored once more: on the version it has.
    expect(sent.slice(1).map((save) => save.on)).toEqual(on === null ? [] : [2000])
    await sent[1]?.confirm(2001)
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
  },
)

describe('RFC-750 Q — opening the round again', () => {
  test('sends a failed or stopped answer once more, and nothing that another tab has dealt with', async () => {
    const { controller, store, sent, open, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    await settle()
    // This one never gets into the browser, so its absence says nothing.
    store.failNextWrite()
    controller.edit('q2', answer('C', 'q2'))
    pause()
    await sent[0]!.fail(UNAVAILABLE)
    await sent[1]!.fail(new ApiError(403, 'forbidden', 'forbidden'))
    store.removeRow(ROUND, 'row-1')

    await open(roundWith({ q1: draft('A', 1000) }))
    expect(shown('q1')).toEqual({ form: 'A', notices: [] })
    expect(shown('q2')).toEqual({ form: 'C', notices: [] })
    expect(sent.slice(2)).toMatchObject([{ answer: answer('C', 'q2'), on: null }])
  })

  test('without being able to read this browser: the queue goes on with what it has', async () => {
    const { controller, sent, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(UNAVAILABLE)
    controller.attach(roundWith({ q1: draft('A', 1000) }), null, controller.storedRowIds())
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent[1]).toMatchObject({ answer: answer('B'), on: 1000 })
  })

  test('the latest edit goes on, whichever tab it was typed in; the earlier one is offered', async () => {
    const { controller, store, sent, rows, open, pause, shown } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.fail(UNAVAILABLE)
    store.addRow(ROUND, unconfirmedRow('other-tab', answer('later'), { base: 1000, editedAt: 99 }))
    await open(roundWith({ q1: draft('A', 1000) }))
    expect(shown()).toEqual({ form: 'later', notices: [['earlier', 'B']] })
    expect(sent.slice(1)).toMatchObject([{ answer: answer('later'), on: 1000 }])
    expect(rows()).toMatchObject([
      { id: 'other-tab', refused: false },
      { id: 'row-1', refused: true },
    ])
  })

  test('the same answer twice: one row, on the later version, with all that may still arrive', async () => {
    const { sent, rows, shown } = await openQueue(roundWith({ q1: draft('A', 1000) }), [
      unconfirmedRow('older', answer('B'), { base: 3000, sent: [answer('s1')], editedAt: 10 }),
      unconfirmedRow('newer', answer('B'), { base: 1000, sent: [answer('s2')], editedAt: 20 }),
    ])
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent).toMatchObject([{ answer: answer('B'), on: 3000 }])
    expect(rows()).toMatchObject([
      { answer: answer('B'), base: 3000, sent: [answer('s1'), answer('s2')], editedAt: 20 },
    ])
  })

  // Found by the random walk (204470): the reply to the first save counted for the second answer as well. It was never
  // sent, and the form went on with the answer of the colleague.
  test('the same answer again, in the other tab and over what a colleague has stored since: it goes out too', async () => {
    const { store, controller, sent, rows, pause, fetched, shown, open } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    // The save has arrived, its reply has not. The colleague saw B, and the user has seen theirs.
    store.addRow(ROUND, unconfirmedRow('again', answer('B'), { base: 3000, editedAt: 99 }))
    await open(roundWith({ q1: draft('theirs', 3000) }))
    expect(shown()).toEqual({ form: 'B', notices: [] })
    await sent[0]!.confirm(2000)
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent[1]).toMatchObject({ answer: answer('B'), on: 3000 })
    expect(rows()).toMatchObject([{ answer: answer('B'), base: 3000 }])
    await sent[1]!.confirm(4000)
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(rows()).toEqual([])
    expect(sent).toHaveLength(2)
    expect(fetched).toEqual([])
  })

  test('... and typed on from there before the reply to the first save: only that is left, and goes out', async () => {
    const { store, controller, sent, rows, pause, shown, open } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    store.addRow(ROUND, unconfirmedRow('again', answer('B'), { base: 3000, editedAt: 99 }))
    await open(roundWith({ q1: draft('theirs', 3000) }))
    controller.edit('q1', answer('C'))
    await sent[0]!.confirm(2000)
    await settle()
    expect(shown()).toEqual({ form: 'C', notices: [] })
    expect(rows()).toMatchObject([{ answer: answer('C'), base: 3000 }])
    expect(sent.slice(1)).toMatchObject([{ answer: answer('C'), on: 3000 }])
    await sent[1]!.confirm(4000)
    await settle()
    expect(rows()).toEqual([])
    expect(shown()).toEqual({ form: 'C', notices: [] })
  })

  test('the same answer again, in the other tab and over the first save: the reply counts for both', async () => {
    const { store, controller, sent, rows, pause, shown, open } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    store.addRow(ROUND, unconfirmedRow('again', answer('B'), { base: 2000, editedAt: 99 }))
    await open(roundWith({ q1: draft('A', 1000) }))
    await sent[0]!.confirm(2000)
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(rows()).toEqual([])
    expect(sent).toHaveLength(1)
  })

  test('the same answer from two tabs: refused in one of them, it is not sent, unless given again', async () => {
    const refused = unconfirmedRow('one', answer('B'), {
      base: 1000,
      editedAt: 20,
      refused: true,
    })
    const round = roundWith({ q1: draft('A', 1000) })
    // Both tabs have moved the edit to a row of their own, which does not make it a later one.
    const { sent, rows, shown } = await openQueue(round, [
      refused,
      { ...refused, id: 'other', refused: false },
    ])
    expect(shown()).toEqual({ form: 'A', notices: [['server-differs', 'B']] })
    expect(sent).toEqual([])
    expect(rows()).toMatchObject([{ answer: answer('B'), editedAt: 20, refused: true }])

    const again = await openQueue(round, [
      refused,
      { ...refused, id: 'again', refused: false, editedAt: 30 },
    ])
    expect(again.shown()).toEqual({ form: 'B', notices: [] })
    expect(again.sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
  })

  // Another tab judges by the row alone whether a discarded answer can still arrive (§5.4).
  test('an edit typed on what a colleague has stored as well goes by the version of that', async () => {
    const { controller, sent, rows, pause, open } = await openQueue(roundWith({}))
    controller.edit('q1', answer('B'))
    pause()
    controller.edit('q1', answer(''))
    const emptied = roundWith({ q1: draft('', 1000) })
    await open(emptied)
    controller.edit('q1', answer('C'))
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('C'), base: 1000, sent: [answer('B')] }])
    await sent[0]!.fail(UNAVAILABLE)
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: 1000 })

    const other = await openQueue(emptied, rows())
    expect(other.shown()).toEqual({ form: 'C', notices: [] })
    expect(other.sent).toMatchObject([{ answer: answer('C'), on: 1000 }])
  })

  test('an edit typed on what a colleague had written, once that was stored again, goes on', async () => {
    const tab = await openQueue()
    tab.controller.edit('q1', answer('B'))
    tab.pause()
    await tab.sent[0]!.fail(UNAVAILABLE)
    // B may still arrive, so his answer goes out as well. It stays his: the content is the same.
    tab.controller.edit('q1', answer('A'))
    tab.pause()
    tab.controller.edit('q1', answer('C'))
    await tab.sent[1]!.confirm(2000)

    const reloaded = await openQueue(roundWith({ q1: draft('A', 2000) }), tab.rows())
    expect(reloaded.shown()).toEqual({ form: 'C', notices: [] })
    expect(reloaded.sent[0]).toMatchObject({ answer: answer('C'), on: 2000 })
  })

  test('an answer that was only marked is offered, not sent; one that arrived is over', async () => {
    const { sent, rows, shown, status } = await openQueue(
      roundWith({ q1: draft('A', 1000), q2: draft('arrived', 2000, ME) }),
      [
        unconfirmedRow('asked', answer('B'), { base: 1000, refused: true }),
        unconfirmedRow('delivered', answer('arrived', 'q2'), { base: 1000 }),
      ],
    )
    expect(shown('q1')).toEqual({ form: 'A', notices: [['server-differs', 'B']] })
    expect(shown('q2')).toEqual({ form: 'arrived', notices: [] })
    expect(sent).toEqual([])
    expect(rows()).toMatchObject([{ id: 'asked' }])
    expect(status().kind).toBe('saved')
  })

  test('an answer another tab was refused with is offered, also under a row not written yet', async () => {
    const round = roundWith({ q1: draft('A', 1000) })
    const { controller, store, sent, rows, open, shown, notice } = await openQueue(round, [
      unconfirmedRow('older', answer('B'), { base: 1000, editedAt: 10 }),
      unconfirmedRow('newer', answer('C'), { base: 1000, editedAt: 20 }),
    ])
    // The edit in the form is to remember 'B' in a new row, and this browser does not take it.
    store.failNextWrite()
    controller.decline(notice().rowId)
    await settle()
    await sent[0]!.fail(UNAVAILABLE)
    const newer = rows().find(({ id }) => id === 'newer')!
    store.addRow(ROUND, { ...newer, refused: true })

    await open(round)
    expect(shown()).toEqual({
      form: 'A',
      notices: [
        ['server-differs', 'B'],
        ['server-differs', 'C'],
      ],
    })
    expect(sent).toHaveLength(1)
    expect(rows().map(({ answer: { customText }, refused }) => [customText, refused])).toEqual([
      ['B', true],
      ['C', true],
    ])
  })
})

describe('RFC-750 Q — the buttons of a notice', () => {
  test('"use this answer" is one save on the later of both versions', async () => {
    const refused = await openQueue()
    refused.controller.edit('q1', answer('B'))
    refused.pause()
    await refused.sent[0]!.refuse(draft('theirs', 2000))
    refused.controller.take(refused.notice().rowId)
    await settle()
    expect(refused.shown()).toEqual({ form: 'B', notices: [] })
    expect(refused.sent.slice(1)).toMatchObject([{ answer: answer('B'), on: 2000 }])
    expect(refused.rows()).toMatchObject([{ answer: answer('B'), base: 2000, refused: false }])

    // Typed in another tab on a version that this page has not seen yet.
    const { controller, sent, rows, shown, notice } = await openQueue(
      roundWith({ q1: draft('A', 1000) }),
      [
        unconfirmedRow('earlier', answer('B'), { base: 2000, editedAt: 10 }),
        unconfirmedRow('latest', answer('C'), { base: 1000, editedAt: 20 }),
      ],
    )
    expect(shown()).toEqual({ form: 'C', notices: [['earlier', 'B']] })
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'B', notices: [] })
    // C is on its way, so it is remembered.
    expect(rows()).toMatchObject([{ answer: answer('B'), base: 2000, sent: [answer('C')] }])
    await sent[0]!.refuse(draft('theirs', 2000))
    expect(sent.slice(1)).toMatchObject([{ answer: answer('B'), on: 2000 }])
  })

  test('"use this answer" where the server said that there is no draft', async () => {
    const { controller, sent, rows, pause, notice } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse({ state: 'none' })
    controller.take(notice().rowId)
    await settle()
    expect(rows()).toMatchObject([{ answer: answer('B'), base: null }])
    expect(sent.slice(1)).toMatchObject([{ answer: answer('B'), on: null }])
  })

  test('"use this answer" for one that another tab has dealt with only takes the notice away', async () => {
    const { controller, store, sent, rows, pause, shown, notice } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))
    store.removeRow(ROUND, 'row-1')
    controller.take(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(sent).toHaveLength(1)
    expect(rows()).toEqual([])
  })

  test('"discard" deletes at once what the server would refuse, without a request', async () => {
    const { controller, store, sent, changes, rows, pause, shown, notice } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))

    store.failNextWrite()
    controller.decline(notice().rowId)
    await settle()
    expect(notice()).toMatchObject({ busy: false, failed: true })
    expect(rows()).toHaveLength(1)

    controller.decline(notice().rowId)
    await settle()
    expect(changes.at(-1)).toMatchObject({ add: [], remove: ['row-1'], refuse: [] })
    expect(shown()).toEqual({ form: 'theirs', notices: [] })
    expect(rows()).toEqual([])
    expect(sent).toHaveLength(1)
  })

  test('"discard" deletes at once what was typed on a draft that is gone', async () => {
    const { controller, sent, rows, pause, shown, notice } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse({ state: 'none' })
    controller.decline(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: '', notices: [] })
    expect(rows()).toEqual([])
    expect(sent).toHaveLength(1)
  })

  test('"discard" of what was typed on no draft stores an empty answer when there is none again', async () => {
    const { controller, sent, rows, pause, notice, shown } = await openQueue(roundWith({}))
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))
    controller.loadRound(
      roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(COLLEAGUE, 2001) }),
    )
    controller.decline(notice().rowId)
    expect(sent[1]).toMatchObject({ answer: answer(''), on: null })
    await sent[1]!.confirm(3000)
    expect(shown()).toEqual({ form: '', notices: [] })
    expect(rows()).toEqual([])
  })

  /** Another tab typed B on the draft A that this page shows. The server never refused it. */
  async function openWithAnswerOfAnotherTab() {
    const queue = await openQueue(roundWith({ q1: draft('A', 2000) }), [
      unconfirmedRow('other-tab', answer('B'), { base: 2000, editedAt: 10 }),
      unconfirmedRow('delivered', answer('A'), { base: 1000, editedAt: 20 }),
    ])
    expect(queue.shown()).toEqual({ form: 'A', notices: [['server-differs', 'B']] })
    expect(queue.sent).toEqual([])
    queue.controller.decline('other-tab')
    return queue
  }

  test('"discard" of an answer that could still arrive stores the present one once more', async () => {
    const { sent, rows, shown, notice, status } = await openWithAnswerOfAnotherTab()
    expect(sent).toMatchObject([{ answer: answer('A'), on: 2000 }])
    expect(notice().busy).toBe(true)
    expect(status().kind).toBe('saving')
    // Not before that has been written: until then the answer could still arrive.
    await settle()
    expect(rows()).toMatchObject([{ id: 'other-tab' }])
    await sent[0]!.confirm(3000)
    expect(shown()).toEqual({ form: 'A', notices: [] })
    expect(rows()).toEqual([])
    expect(sent).toHaveLength(1)
  })

  test('"discard" when the answer has just arrived puts back what stood there', async () => {
    const { sent, rows, shown } = await openWithAnswerOfAnotherTab()
    await sent[0]!.refuse(draft('B', 2500, ME))
    expect(shown().form).toBe('A')
    expect(sent[1]).toMatchObject({ answer: answer('A'), on: 2500 })
    await sent[1]!.confirm(3000)
    expect(shown()).toEqual({ form: 'A', notices: [] })
    expect(rows()).toEqual([])
  })

  test('"discard" does not write over the same answer of a colleague', async () => {
    const { sent, rows, shown } = await openWithAnswerOfAnotherTab()
    await sent[0]!.refuse(draft('B', 2500, COLLEAGUE))
    expect(shown()).toEqual({ form: 'B', notices: [] })
    expect(sent).toHaveLength(1)
    expect(rows()).toEqual([])
  })

  test('"discard" that did not get through keeps the notice and says so', async () => {
    const { controller, sent, rows, notice, status } = await openWithAnswerOfAnotherTab()
    await sent[0]!.fail(UNAVAILABLE)
    expect(notice()).toMatchObject({ busy: false, failed: true })
    expect(status().kind).toBe('saved')
    expect(rows()).toMatchObject([{ id: 'other-tab' }])
    controller.decline('other-tab')
    expect(sent[1]).toMatchObject({ answer: answer('A'), on: 2000 })
    await sent[1]!.confirm(3000)
    expect(rows()).toEqual([])
  })

  test('an edit typed while the present answer is being stored once more moves on with it', async () => {
    const { controller, sent, rows, pause, shown, formKey } = await openWithAnswerOfAnotherTab()
    controller.edit('q1', answer('C'))
    const before = formKey()
    pause()
    expect(sent).toHaveLength(1)
    await sent[0]!.confirm(3000)
    expect(sent[1]).toMatchObject({ answer: answer('C'), on: 3000 })
    expect(shown()).toEqual({ form: 'C', notices: [] })
    expect(formKey()).toBe(before)
    expect(rows()).toMatchObject([{ answer: answer('C'), base: 3000 }])
    expect(rows()[0]!.id).not.toBe('row-1')
  })

  test('"discard" next to an unconfirmed edit: that one remembers the discarded answer', async () => {
    const { controller, sent, changes, rows, pause, shown, notice } = await openQueue()
    controller.edit('q1', answer('B'))
    pause()
    await sent[0]!.refuse(draft('theirs', 2000))
    controller.edit('q1', answer('C'))
    await settle()
    const writes = changes.length
    controller.decline(notice().rowId)
    await settle()
    expect(shown()).toEqual({ form: 'C', notices: [] })
    expect(rows()).toMatchObject([{ answer: answer('C'), base: 2000, sent: [answer('B')] }])
    // One step for both: the discarded one is never gone without being remembered.
    expect(changes.slice(writes)).toHaveLength(1)
    expect(sent).toHaveLength(1)
    pause()
    expect(sent.slice(1)).toMatchObject([{ answer: answer('C'), on: 2000 }])
  })

  test('"discard" of an answer typed on a later version than the edit in the form', async () => {
    const { controller, sent, rows, shown, notice } = await openQueue(
      roundWith({ q1: draft('A', 1000) }),
      [
        unconfirmedRow('earlier', answer('B'), { base: 2000, editedAt: 10 }),
        unconfirmedRow('latest', answer('C'), { base: 1000, editedAt: 20 }),
      ],
    )
    expect(sent).toMatchObject([{ answer: answer('C'), on: 1000 }])
    controller.decline(notice().rowId)
    await settle()
    // One request at a time, and the edit does not take it over: the server will refuse that one.
    expect(sent).toHaveLength(1)
    expect(rows()).toMatchObject([{ id: 'earlier' }, { id: 'latest', sent: [] }])
    await sent[0]!.fail(UNAVAILABLE)

    expect(sent[1]).toMatchObject({ answer: answer('A'), on: 1000 })
    // What this page held was old. The discarded answer could still replace the present one, so
    // that is the one to store once more.
    await sent[1]!.refuse(draft('theirs', 2000))
    expect(sent[2]).toMatchObject({ answer: answer('theirs'), on: 2000 })
    await sent[2]!.confirm(3000)
    expect(rows()).toMatchObject([{ id: 'latest', answer: answer('C') }])
    expect(shown()).toEqual({ form: 'C', notices: [] })
    expect(sent).toHaveLength(3)
  })
})

describe('RFC-750 Q — one queue per round and account', () => {
  async function openPage(
    queues: ClarifyRoundQueues,
    over: Partial<ClarifyRoundOpenOptions> = {},
  ): Promise<ClarifyRoundSession> {
    const session = queues.open({
      round: roundWith({ q1: draft('A', 1000) }),
      userId: ME,
      fetchRound: () => new Promise(() => undefined),
      ...over,
    })
    await settle()
    expect(session.getView().phase).toBe('ready')
    return session
  }
  const form = (session: ClarifyRoundSession, id = 'q1') =>
    session.getView().questions[id]!.answer.customText

  test('it goes on when the user becomes known', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = await openPage(queues, { userId: null })
    session.edit('q1', answer('B'))
    session.setUser(ME)
    session.edit('q1', answer('C'))
    await settle()
    expect(form(session)).toBe('C')
    expect(tab.rows()).toMatchObject([{ answer: answer('C'), userId: ME }])
    tab.pause()
    expect(tab.sent).toMatchObject([{ answer: answer('C'), on: 1000 }])
    await tab.sent[0]!.confirm(2000)
    expect(session.getView()).toMatchObject({ status: { kind: 'saved' }, readFailed: false })
    expect(tab.rows()).toEqual([])
  })

  test('it goes on when the page has left, and is the same one when it comes back', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = await openPage(queues)
    session.edit('q1', answer('B'))
    session.close()
    tab.pause()
    expect(tab.sent).toHaveLength(1)

    const again = await openPage(queues)
    expect(form(again)).toBe('B')
    again.edit('q1', answer('C'))
    tab.pause()
    // One request at a time, also across the visit.
    expect(tab.sent).toHaveLength(1)
    await tab.sent[0]!.confirm(2000)
    expect(tab.sent.slice(1)).toMatchObject([{ answer: answer('C'), on: 2000 }])
    await tab.sent[1]!.confirm(3000)
    // The round it was opened with is old by now.
    expect(form(again)).toBe('C')
    expect(again.getView().status.kind).toBe('saved')
  })

  // While the RFC was being written, "back" to a submitted round lost the place one was reading at: the router goes
  // there with the first commit, and by then the page had nothing but its loading state.
  test.each<{ name: string; over: Partial<ClarifyRound>; shows: string }>([
    {
      name: 'answered',
      over: { status: 'answered', answers: [answer('theirs'), answer('', 'q2')] },
      shows: 'theirs',
    },
    { name: 'canceled', over: { status: 'canceled', terminatedAs: 'canceled' }, shows: 'A' },
  ])(
    'a round that is $name is shown before this browser is read, in the forms that then stay',
    async ({ over, shows }) => {
      const round = roundWith({ q1: draft('A', 1000) }, over)
      const early = closedRoundView(round)!
      expect(early).toMatchObject({ phase: 'ready', status: { kind: 'sealed' }, readFailed: false })
      expect(early.questions.q1).toMatchObject({ editable: false, notices: [] })
      expect(early.questions.q1!.answer.customText).toBe(shows)

      const tab = startTab()
      tab.store.addRow(ROUND, unconfirmedRow('mine', answer('B'), { base: 1000, userId: ME }))
      const session = await openPage(createClarifyRoundQueues(tab.options), { round })
      const { q1, q2 } = session.getView().questions
      expect(q1!.notices).toMatchObject([{ kind: 'read-only', answer: answer('B') }])
      expect({ q1: { ...q1, notices: [] }, q2 }).toEqual(early.questions)
    },
  )

  test('so is one that this tab has submitted, and the page that submits keeps its forms', async () => {
    const queues = createClarifyRoundQueues(startTab().options)
    const session = await openPage(queues)
    session.edit('q1', answer('B'))
    const forms = () => Object.values(session.getView().questions).map(({ formKey }) => formKey)
    const before = forms()
    const answers = [answer('B'), answer('', 'q2')]
    await session.submitted(answers)
    expect(forms()).toEqual(before)
    session.close()

    const round = roundWith({}, { status: 'answered', answers })
    const again = await openPage(queues, { round })
    expect(again.getView().questions).toEqual(closedRoundView(round)!.questions)
  })

  test('one converted from old data has two answers to a question: the later one is shown', async () => {
    const answers = [answer('B'), answer('', 'q2'), answer('C')]
    const closed = closedRoundView(roundWith({}, { status: 'answered', answers }))!
    expect(closed.questions.q1!.answer.customText).toBe('C')

    // ... also where it can be answered again.
    const queues = createClarifyRoundQueues(startTab().options)
    const session = await openPage(queues, {
      round: roundWith({}, { answers }),
      isRoundFresh: true,
      questionIds: ['q2'],
      reanswerIds: ['q1'],
    })
    expect(form(session)).toBe('C')
  })

  test('answered again: a key for a form that somebody has submitted something else to since is not taken', async () => {
    const queues = createClarifyRoundQueues(startTab().options)
    const answeredWith = (text: string) => roundWith({}, { answers: [answer(text)] })
    const session = await openPage(queues, {
      round: answeredWith('B'),
      isRoundFresh: true,
      questionIds: ['q2'],
      reanswerIds: ['q1'],
    })
    const drawn = session.getView().questions.q1!
    session.loadRound(answeredWith('C'))
    session.edit('q1', answer('B!'), drawn)
    expect(form(session)).toBe('C')
    session.edit('q1', answer('C!'), session.getView().questions.q1)
    expect(form(session)).toBe('C!')
  })

  test('an open round is not shown early', () => {
    expect(closedRoundView(roundWith({ q1: draft('A', 1000) }))).toBeNull()
  })

  test('another account neither sees nor sends what is there, and finds its own again', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const mine = await openPage(queues)
    mine.edit('q1', answer('B'))
    await settle()
    mine.close()

    const theirs = await openPage(queues, { userId: COLLEAGUE })
    tab.pause()
    expect(form(theirs)).toBe('A')
    expect(theirs.getView().noticeQuestionIds).toEqual([])
    expect(tab.sent).toEqual([])
    theirs.close()

    const back = await openPage(queues)
    expect(form(back)).toBe('B')
    expect(tab.sent).toMatchObject([{ answer: answer('B'), on: 1000 }])
  })

  test('a submitted question leaves it, and can be edited again once a repair has opened the round', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = await openPage(queues)
    session.edit('q1', answer('B'))
    tab.pause()
    session.edit('q1', answer('C'))
    await session.submitted([answer('C'), answer('', 'q2')])
    expect(tab.rows()).toEqual([])
    expect(session.getView().questions.q1).toMatchObject({ editable: false, notices: [] })
    // The save that was under way comes too late to mean anything.
    await tab.sent[0]!.confirm(2000)
    expect(form(session)).toBe('C')
    expect(tab.sent).toHaveLength(1)

    session.loadRound(
      roundWith({}, { submittedByRole: 'owner', answerAttributions: writtenBy(ME, 5000) }),
    )
    expect(form(session)).toBe('')
    session.edit('q1', answer('D'))
    await settle()
    expect(tab.rows()).toMatchObject([{ answer: answer('D'), base: null }])
    tab.pause()
    expect(tab.sent.slice(1)).toMatchObject([{ answer: answer('D'), on: null }])
  })

  test('submitted: an open round counts only if it is certainly later than that', async () => {
    const reopened = (updatedAt: number) =>
      roundWith({}, { submittedByRole: 'user', answerAttributions: writtenBy(ME, updatedAt) })
    // The same time as the draft that was submitted, and one that nothing can be compared with.
    for (const round of [roundWith({ q1: draft('A', 1000) }), roundWith({})]) {
      const fetched = deferred<ClarifyRound>()
      let requests = 0
      const queues = createClarifyRoundQueues(startTab().options)
      const session = await openPage(queues, {
        round,
        fetchRound: () => {
          requests += 1
          return fetched.promise
        },
      })
      await session.submitted([answer('B'), answer('', 'q2')])
      session.loadRound(reopened(1000))
      expect(form(session)).toBe('B')
      expect(session.getView().questions.q1).toMatchObject({ editable: false })
      expect(requests).toBe(1)

      fetched.resolve(reopened(3000))
      await settle()
      expect(form(session)).toBe('')
      expect(session.getView().questions.q1).toMatchObject({ editable: true })
    }
  })

  test('submitted after a request for the round had failed: the next one may be from before that', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const requests: ReturnType<typeof deferred<ClarifyRound>>[] = []
    const session = await openPage(queues, {
      fetchRound: () => {
        const next = deferred<ClarifyRound>()
        requests.push(next)
        return next.promise
      },
    })
    session.edit('q1', answer('B'))
    tab.pause()
    await tab.sent[0]!.refuse({ state: 'none' })
    requests[0]!.reject(OFFLINE)
    await settle()
    await session.submitted([answer('C'), answer('', 'q2')])

    session.loadRound(roundWith({ q1: draft('theirs', 2000) }))
    expect(form(session)).toBe('C')
    expect(session.getView().questions.q1).toMatchObject({ editable: false })
    // So it asks for one itself.
    expect(requests).toHaveLength(2)
  })

  test('signing out leaves nothing of it, and nothing it still had to write', async () => {
    const tab = startTab()
    const queues = createClarifyRoundQueues(tab.options)
    const session = await openPage(queues)
    const held = tab.store.holdNextWrite()
    session.edit('q1', answer('B'))
    session.edit('q1', answer('C'))
    const signedOut = queues.signOut()
    held.release()
    await signedOut
    // What the pages do next.
    tab.store.contents.clear()
    await settle()
    expect(tab.rows()).toEqual([])

    const again = await openPage(queues)
    tab.pause()
    expect(form(again)).toBe('A')
    expect(tab.sent).toEqual([])
  })

  describe('submitting', () => {
    const IDS = ['q1', 'q2']

    /** The click: from the view of that moment on everything counts. */
    function submit(queues: ClarifyRoundQueues, session: ClarifyRoundSession) {
      const view = session.getView()
      const check = queues.prepareSubmit([{ session, view, questionIds: IDS }])
      return { check, stops: () => session.replacedSince(view, IDS) }
    }

    /** A round whose answer to q1 failed to be saved. */
    async function openAfterFailure(over?: Partial<ClarifyRoundOpenOptions>) {
      const tab = startTab()
      const queues = createClarifyRoundQueues(tab.options)
      const session = await openPage(queues, over)
      session.edit('q1', answer('B'))
      tab.pause()
      await tab.sent[0]!.fail(UNAVAILABLE)
      return { ...tab, session, queues }
    }

    test('does not wait for an answer just typed, and sends nothing for it', async () => {
      const tab = startTab()
      const queues = createClarifyRoundQueues(tab.options)
      const session = await openPage(queues)
      session.edit('q1', answer('B'))
      const { check, stops } = submit(queues, session)
      expect(await check).toMatchObject({ unsaved: [] })
      expect([stops(), tab.sent]).toEqual([[], []])
    })

    test('saves first what had failed, and stops when the server holds another answer', async () => {
      const stored = await openAfterFailure()
      const first = submit(stored.queues, stored.session)
      expect(stored.sent).toHaveLength(2)
      await stored.sent[1]!.confirm(2000)
      expect(await first.check).toMatchObject({ unsaved: [] })
      expect(first.stops()).toEqual([])

      const { queues, session, sent } = await openAfterFailure()
      const second = submit(queues, session)
      await sent[1]!.refuse(draft('theirs', 2000))
      expect(await second.check).toMatchObject({ unsaved: [] })
      expect(second.stops()).toEqual([{ questionId: 'q1', reason: 'changed' }])
    })

    // Whoever is told names everything that has changed, so it is told when nothing is under way any more.
    test.each([
      { refused: 'the one it waited for', first: 2, second: 1 },
      { refused: 'one just typed', first: 1, second: 2 },
    ])(
      'stops when $refused is refused, and says so once the other save is answered',
      async ({ first, second }) => {
        const after = async (how: 'saved' | 'refused' | 'never') => {
          const { queues, session, sent, pause, elapse } = await openAfterFailure()
          session.edit('q2', answer('just typed', 'q2'))
          pause()
          const { check, stops } = submit(queues, session)
          expect(sent.map((save) => save.questionId)).toEqual(['q1', 'q2', 'q1'])
          let isOver = false
          void check.then(() => {
            isOver = true
          })
          await sent[first]!.refuse(draft('theirs', 2000))
          const { questionId } = sent[first]!
          expect([isOver, stops()]).toEqual([false, [{ questionId, reason: 'changed' }]])
          if (how === 'saved') await sent[second]!.confirm(2000)
          else if (how === 'refused') await sent[second]!.refuse(draft('theirs too', 2000))
          else elapse(5000)
          await settle()
          expect(isOver).toBe(true)
          expect(await check).toMatchObject({ unsaved: [] })
          return stops().map((stop) => stop.questionId)
        }
        const named = first === 2 ? ['q1'] : ['q2']
        expect(await after('saved')).toEqual(named)
        expect(await after('refused')).toEqual(IDS)
        expect(await after('never')).toEqual(named)
      },
    )

    test('stops because one question is submitted already: the save of another one is waited for all the same', async () => {
      const fetchRound = () => Promise.reject(UNAVAILABLE)
      const { queues, session, sent, pause } = await openAfterFailure({ fetchRound })
      session.edit('q2', answer('just typed', 'q2'))
      pause()
      const { check, stops } = submit(queues, session)
      let isOver = false
      void check.then(() => {
        isOver = true
      })
      await sent[2]!.refuse({ state: 'submitted', answer: value('theirs') })
      await settle()
      const submitted = { questionId: 'q1', reason: 'submitted' }
      expect([isOver, stops()]).toEqual([false, [submitted]])
      await sent[1]!.refuse(draft('theirs too', 2000))
      await settle()
      expect([isOver, stops()]).toEqual([
        true,
        [submitted, { questionId: 'q2', reason: 'changed' }],
      ])
    })

    test('stops without waiting for the save of a question that is not submitted', async () => {
      const { queues, session, sent, pause } = await openAfterFailure()
      session.edit('q2', answer('just typed', 'q2'))
      pause()
      let isOver = false
      const round = { session, view: session.getView(), questionIds: ['q1'] }
      void queues.prepareSubmit([round]).then(() => {
        isOver = true
      })
      await sent[2]!.refuse(draft('theirs', 2000))
      await settle()
      expect(isOver).toBe(true)
    })

    describe('two saves have no reply yet, and the user is being asked', () => {
      async function ask() {
        const { queues, session, sent, pause, elapse } = await openAfterFailure()
        session.edit('q2', answer('C', 'q2'))
        pause()
        await sent[1]!.fail(UNAVAILABLE)
        const { check, stops } = submit(queues, session)
        elapse(5000)
        const { unsaved, onStopped } = await check
        expect(unsaved.map(({ questionId }) => questionId)).toEqual(IDS)
        const told = { times: 0 }
        const release = onStopped(() => {
          told.times += 1
        })
        const [ofQ1, ofQ2] = [sent[2]!, sent[3]!]
        await ofQ1.refuse(draft('theirs', 2000))
        expect([told.times, stops()]).toEqual([0, [{ questionId: 'q1', reason: 'changed' }]])
        return { ofQ2, told, stops, release, elapse }
      }

      test.each(['is refused, too', 'is stored', 'still has none after five seconds'])(
        'one is refused: the question closes once the other one %s',
        async (what) => {
          const { ofQ2, told, stops, release, elapse } = await ask()
          const isRefused = what.startsWith('is refused')
          if (isRefused) await ofQ2.refuse(draft('theirs too', 2000))
          else if (what === 'is stored') await ofQ2.confirm(2000)
          else elapse(5000)
          expect(told.times).toBe(1)
          expect(stops().map(({ questionId }) => questionId)).toEqual(isRefused ? IDS : ['q1'])
          release()
        },
      )

      test('the user chooses before that: nobody is told any more', async () => {
        const { ofQ2, told, release, elapse } = await ask()
        release()
        elapse(5000)
        await ofQ2.refuse(draft('theirs too', 2000))
        expect(told.times).toBe(0)
      })
    })

    // The refusal has the page fetch the round again, and that may bring more. The second reading found that only the
    // submitted one was named, and that the next click submitted the other one, which nobody had seen.
    test.each(['is there', 'cannot be fetched', 'takes too long'])(
      'stops when the question turns out to be submitted, as soon as the round %s',
      async (what) => {
        const round = deferred<ClarifyRound>()
        const tab = await openAfterFailure({ fetchRound: () => round.promise })
        const { queues, session, sent, elapse } = tab
        const { check, stops } = submit(queues, session)
        let isOver = false
        void check.then(() => {
          isOver = true
        })
        await sent[1]!.refuse({ state: 'submitted', answer: value('B') })
        const submitted = { questionId: 'q1', reason: 'submitted' }
        expect([isOver, stops()]).toEqual([false, [submitted]])

        const theirs = { q2: draft('theirs', 2000) }
        if (what === 'is there') round.resolve(roundWith(theirs, { answers: [answer('B')] }))
        else if (what === 'cannot be fetched') round.reject(UNAVAILABLE)
        else elapse(5000)
        await settle()
        expect(isOver).toBe(true)
        expect(await check).toMatchObject({ unsaved: [] })
        const changed = { questionId: 'q2', reason: 'changed' }
        expect(stops()).toEqual(what === 'is there' ? [submitted, changed] : [submitted])
      },
    )

    test('the same while the user is asked: the question closes with that round', async () => {
      const round = deferred<ClarifyRound>()
      const tab = await openAfterFailure({ fetchRound: () => round.promise })
      const { check, stops } = submit(tab.queues, tab.session)
      tab.elapse(5000)
      let isTold = false
      const release = (await check).onStopped(() => {
        isTold = true
      })
      await tab.sent[1]!.refuse({ state: 'submitted', answer: value('B') })
      expect(isTold).toBe(false)
      const theirs = { q2: draft('theirs', 2000) }
      round.resolve(roundWith(theirs, { answers: [answer('B')] }))
      await settle()
      expect(isTold).toBe(true)
      expect(stops()).toHaveLength(2)
      release()
    })

    // Found by the second reading: the page said that somebody had submitted it.
    test.each(['canceled', 'abandoned'] as const)(
      'stops when the round turns out to be %s, which nobody has submitted',
      async (status) => {
        const { queues, session } = await openAfterFailure()
        const { check, stops } = submit(queues, session)
        session.loadRound(roundWith({ q1: draft('A', 1000) }, { status }))
        expect(await check).toMatchObject({ unsaved: [] })
        expect(stops()).toEqual(IDS.map((questionId) => ({ questionId, reason: 'closed' })))
      },
    )

    // The answer dialog no longer shows a submitted question, or shows it to be answered again.
    test('a question submitted since the click is one that stops it, also where it is gone or open again', async () => {
      const submitted = roundWith({}, { answers: [answer('theirs')] })
      const stopAfter = async (happens: (session: ClarifyRoundSession) => void) => {
        const session = await openPage(createClarifyRoundQueues(startTab().options), {
          fetchRound: async () => submitted,
        })
        const clicked = session.getView()
        expect(session.replacedSince(clicked, IDS)).toEqual([])
        happens(session)
        await settle()
        const { editable } = session.getView().questions.q1 ?? {}
        return { editable, stops: session.replacedSince(clicked, IDS) }
      }
      const stops = [{ questionId: 'q1', reason: 'submitted' }]
      expect(await stopAfter((session) => session.loadRound(submitted))).toEqual({
        editable: false,
        stops,
      })
      expect(await stopAfter((session) => session.setScope({ questionIds: ['q2'] }))).toEqual({
        editable: undefined,
        stops,
      })
      const isAnsweredAgain = await stopAfter((session) =>
        session.setScope({ questionIds: ['q2'], reanswerIds: ['q1'] }),
      )
      expect(isAnsweredAgain).toEqual({ editable: true, stops })
    })

    test('says what could not be saved, and what a late reply says while the user is asked', async () => {
      const unsaved = [{ roundId: 'round-1', questionId: 'q1' }]
      const failed = await openAfterFailure()
      const first = submit(failed.queues, failed.session)
      await failed.sent[1]!.fail(UNAVAILABLE)
      expect(await first.check).toMatchObject({ unsaved })
      expect(first.stops()).toEqual([])

      const { queues, session, sent, elapse } = await openAfterFailure()
      const second = submit(queues, session)
      elapse(5000)
      const check = await second.check
      expect(check).toMatchObject({ unsaved })
      let isTold = false
      const release = check.onStopped(() => {
        isTold = true
      })
      expect(isTold).toBe(false)
      await sent[1]!.refuse(draft('theirs', 2000))
      expect(isTold).toBe(true)
      expect(second.stops()).toEqual([{ questionId: 'q1', reason: 'changed' }])
      release()
    })

    // The submission waits up to five seconds, and the user may leave the page and come back.
    test('after the page has gone: the round is compared as it is by then, answers included', async () => {
      const { queues, session, sent } = await openAfterFailure()
      const clicked = session.getView()
      session.close()
      expect(session.replacedSince(clicked, IDS)).toEqual([])

      const again = await openPage(queues)
      expect(session.replacedSince(clicked, IDS)).toEqual([])
      again.edit('q2', answer('typed since', 'q2'))
      const [ofQ1, ofQ2] = IDS.map((questionId) => ({ questionId, reason: 'changed' }))
      expect(session.replacedSince(clicked, IDS)).toEqual([ofQ2])
      expect(session.replacedSince(clicked, ['q1'])).toEqual([])
      await sent[1]!.refuse(draft('theirs', 2000))
      expect(session.replacedSince(clicked, IDS)).toEqual([ofQ1, ofQ2])
    })

    // Nobody can type while that lasts, but a form follows the server, and its user has not looked at it since.
    test('the form of another question follows a colleague meanwhile: that stops it as well', async () => {
      const { queues, session, sent, elapse } = await openAfterFailure()
      const clicked = session.getView()
      const { check, stops } = submit(queues, session)
      session.loadRound(roundWith({ q1: draft('A', 1000), q2: draft('', 1500) }))
      expect(stops()).toEqual([])
      session.loadRound(roundWith({ q1: draft('A', 1000), q2: draft('theirs', 2000) }))
      expect(session.getView().questions.q2).toMatchObject({
        answer: { customText: 'theirs' },
        formKey: clicked.questions.q2!.formKey,
      })
      expect(stops()).toEqual([{ questionId: 'q2', reason: 'changed' }])
      expect(session.replacedSince(clicked, ['q1'])).toEqual([])
      // The save of the first one gets no reply. Nobody is asked about it.
      expect(sent).toHaveLength(2)
      elapse(5000)
      expect(await check).toMatchObject({ unsaved: [] })
    })

    test('it does so while the user is being asked about the first one: the question closes', async () => {
      const { queues, session, sent, elapse } = await openAfterFailure()
      const { check } = submit(queues, session)
      elapse(5000)
      let isTold = false
      const release = (await check).onStopped(() => {
        isTold = true
      })
      session.loadRound(roundWith({ q1: draft('A', 1000), q2: draft('', 1500) }))
      await sent[1]!.confirm(1600)
      expect(isTold).toBe(false)
      session.loadRound(roundWith({ q1: draft('B', 1600), q2: draft('theirs', 2000) }))
      expect(isTold).toBe(true)
      release()
    })

    test('one question is submitted and another one changed: each with its own reason', async () => {
      const fetchRound = () => Promise.reject(UNAVAILABLE)
      const { queues, session, sent, pause } = await openAfterFailure({ fetchRound })
      session.edit('q2', answer('C', 'q2'))
      pause()
      await sent[1]!.fail(UNAVAILABLE)
      const { check, stops } = submit(queues, session)
      void sent[2]!.refuse({ state: 'submitted', answer: value('theirs') })
      void sent[3]!.refuse(draft('theirs too', 2000))
      await check
      expect(stops()).toEqual([
        { questionId: 'q1', reason: 'submitted' },
        { questionId: 'q2', reason: 'changed' },
      ])
    })

    test('does not ask about a question that cannot have a draft', async () => {
      const { queues, session, sent } = await openAfterFailure()
      const { check, stops } = submit(queues, session)
      await sent[1]!.fail(new ApiError(409, 'clarify-question-ambiguous', 'two of them'))
      expect(await check).toMatchObject({ unsaved: [] })
      expect(stops()).toEqual([])
    })
  })
})
