// RFC-750 D — what becomes of an unconfirmed answer once the page learns what the server holds (design §4, §8.3).
//
// One table decides it for a refused save, for a page being opened and for a round fetched later. A mistake in it
// either replaces a colleague's answer without anybody being asked, or asks the user about their own echo, so every
// row, the order of neighbouring rows, and "nothing turns this into a send" have a case each.
import type { ClarifyAnswer } from '@agent-workflow/shared'
import { describe, expect, test } from 'vitest'
import {
  decideUnconfirmed,
  emptyClarifyAnswer,
  isEmptyClarifyAnswer,
  type ServerHolds,
  type UnconfirmedInput,
  type UnconfirmedNext,
} from '@/lib/clarify/unconfirmed'
import { clarifyAnswer } from './helpers/clarifyRowStore'

const ME = 'me'
const COLLEAGUE = 'colleague'

const mine = clarifyAnswer('q1', 'mine')
const earlier = clarifyAnswer('q1', 'what I had written before')
const theirs = clarifyAnswer('q1', 'theirs')
const nothing = emptyClarifyAnswer('q1')

type Draft = Extract<ServerHolds, { state: 'draft' }>
/** The version after the one the edits below were typed on, saved by a colleague. */
const draft = (answer: ClarifyAnswer, over: Partial<Draft> = {}): Draft => ({
  state: 'draft',
  answer,
  updatedAt: 2000,
  editorId: COLLEAGUE,
  ...over,
})
const none: ServerHolds = { state: 'none' }

/** `mine`, typed on version 1000, never sent before, and the server refused it. */
function decide(
  server: ServerHolds,
  edit: Partial<UnconfirmedInput['edit']> = {},
  over: Partial<Pick<UnconfirmedInput, 'from' | 'currentUserId'>> = {},
): UnconfirmedNext {
  return decideUnconfirmed({
    edit: { answer: mine, base: 1000, sent: [], refused: false, ...edit },
    from: 'refusal',
    server,
    currentUserId: ME,
    ...over,
  })
}
const FROM_A_ROUND = { from: 'round' } as const
const SOURCES = ['refusal', 'round'] as const

describe('RFC-750 D — an unconfirmed answer and what the server holds', () => {
  for (const state of ['submitted', 'closed'] as const) {
    for (const from of SOURCES) {
      describe(`the question is ${state}, learned from a ${from}`, () => {
        test('row 1: the same answer, or nothing of our own, is dropped', () => {
          const relabelled = { ...mine, selectedOptionLabels: ['a label only the server adds'] }
          expect(decide({ state, answer: relabelled }, {}, { from })).toEqual({ do: 'forget' })
          expect(decide({ state, answer: theirs }, { answer: nothing }, { from })).toEqual({
            do: 'forget',
          })
          expect(decide({ state, answer: null }, { answer: nothing }, { from })).toEqual({
            do: 'forget',
          })
        })

        test('row 2: another answer is shown and can only be dismissed', () => {
          for (const answer of [theirs, nothing, null]) {
            expect(decide({ state, answer }, {}, { from })).toEqual({ do: 'read-only' })
            // Neither an earlier question to the user nor an answer on its way changes that.
            expect(decide({ state, answer }, { refused: true, sent: [earlier] }, { from })).toEqual(
              { do: 'read-only' },
            )
          }
        })
      })
    }
  }

  describe('row 3: a loaded round that is not newer says nothing, so the server is asked', () => {
    const NOT_NEWER: [name: string, server: ServerHolds, base: number | null][] = [
      ['the version the answer was typed on', draft(theirs, { updatedAt: 1000 }), 1000],
      ['an older one', draft(theirs, { updatedAt: 999 }), 1000],
      ['no version at all', draft(theirs, { updatedAt: null }), 1000],
      [
        'no version, and nothing was there when it was typed',
        draft(theirs, { updatedAt: null }),
        null,
      ],
      ['no draft', none, 1000],
      ['no draft, as when it was typed', none, null],
    ]
    for (const [name, server, base] of NOT_NEWER) {
      test(`the round shows ${name}`, () => {
        expect(decide(server, { base }, FROM_A_ROUND)).toEqual({ do: 'send', on: base })
        // What was sent before makes no difference, and neither does whose the shown draft is.
        expect(decide(server, { base, sent: [earlier, theirs] }, FROM_A_ROUND)).toEqual({
          do: 'send',
          on: base,
        })
        expect(decide(server, { base, refused: true }, FROM_A_ROUND)).toEqual({ do: 'ask' })
      })
    }

    test('an old round with our own content does not count as delivered', () => {
      const same = draft(mine, { updatedAt: 1000, editorId: ME })
      expect(decide(same, {}, FROM_A_ROUND)).toEqual({ do: 'send', on: 1000 })
      expect(decide(none, { answer: nothing }, FROM_A_ROUND)).toEqual({ do: 'send', on: 1000 })
    })

    test('any draft is newer than none', () => {
      expect(decide(draft(theirs), { base: null }, FROM_A_ROUND)).toEqual({ do: 'ask' })
      expect(decide(draft(mine), { base: null }, FROM_A_ROUND)).toEqual({ do: 'settled' })
    })
  })

  for (const from of SOURCES) {
    describe(`the server holds another version, learned from a ${from}`, () => {
      test('row 4: the same answer has arrived, whoever wrote it', () => {
        for (const editorId of [ME, COLLEAGUE, null]) {
          expect(decide(draft(mine, { editorId }), {}, { from })).toEqual({ do: 'settled' })
        }
      })

      test('row 5: the same answer, but another request may still land: write it once more', () => {
        expect(decide(draft(mine), { sent: [earlier] }, { from })).toEqual({ do: 'send', on: 2000 })
      })

      test('row 6: the user has been asked and has not chosen', () => {
        expect(decide(draft(theirs), { refused: true }, { from })).toEqual({ do: 'ask' })
      })

      test('row 7: what is stored is our own earlier answer', () => {
        const echo = draft(earlier, { editorId: ME })
        expect(decide(echo, { sent: [earlier] }, { from })).toEqual({ do: 'send', on: 2000 })
        expect(decide(echo, { sent: [theirs, earlier] }, { from })).toEqual({
          do: 'send',
          on: 2000,
        })
      })

      test('row 8: anything else is for the user to decide', () => {
        expect(decide(draft(theirs), {}, { from })).toEqual({ do: 'ask' })
      })

      test('row 8: an echo needs the same account, a known one, and an answer we have sent', () => {
        const echo = draft(earlier, { editorId: ME })
        const sent = [earlier]
        // A colleague happens to have written what we had sent.
        expect(decide(draft(earlier), { sent }, { from })).toEqual({ do: 'ask' })
        // We do not know who we are; then "nobody is recorded for it" is not "us" either.
        expect(decide(echo, { sent }, { from, currentUserId: null })).toEqual({ do: 'ask' })
        expect(
          decide(draft(earlier, { editorId: null }), { sent }, { from, currentUserId: null }),
        ).toEqual({ do: 'ask' })
        // Written by us somewhere else, not on the way to this answer.
        expect(decide(draft(theirs, { editorId: ME }), { sent }, { from })).toEqual({ do: 'ask' })
      })

      test('the order of the rows where two of them fit', () => {
        const echo = draft(earlier, { editorId: ME })
        // 3 before 6 has no version of its own to go by: the mark keeps an old round from sending.
        expect(decide(draft(theirs, { updatedAt: 1000 }), { refused: true }, FROM_A_ROUND)).toEqual(
          { do: 'ask' },
        )
        // 4 and 5 before 6: the same content needs no decision any more.
        expect(decide(draft(mine), { refused: true }, { from })).toEqual({ do: 'settled' })
        expect(decide(draft(mine), { refused: true, sent: [earlier] }, { from })).toEqual({
          do: 'send',
          on: 2000,
        })
        // 6 before 7: after the question nothing is sent by itself, not even over our own echo.
        expect(decide(echo, { refused: true, sent: [earlier] }, { from })).toEqual({ do: 'ask' })
        // 7 before 8: over our own echo nobody is asked.
        expect(decide(echo, { sent: [earlier] }, { from })).toEqual({ do: 'send', on: 2000 })
      })
    })
  }

  test('there is no draft any more: compared with an empty answer', () => {
    expect(decide(none, { answer: nothing })).toEqual({ do: 'settled' })
    expect(decide(none, { answer: nothing, sent: [earlier] })).toEqual({ do: 'send', on: null })
    expect(decide(none)).toEqual({ do: 'ask' })
    expect(decide(none, { sent: [earlier] })).toEqual({ do: 'ask' })
    expect(decide(none, { refused: true, sent: [nothing] })).toEqual({ do: 'ask' })
  })

  test('a newer answer that is not ours is never sent over, whatever else is known', () => {
    const asked: unknown[] = []
    for (const from of SOURCES)
      for (const base of [null, 1000])
        for (const sent of [[], [earlier], [mine, earlier]])
          for (const refused of [false, true])
            for (const editorId of [null, ME, COLLEAGUE])
              for (const currentUserId of [null, ME]) {
                const server = draft(theirs, { editorId })
                const next = decide(server, { base, sent, refused }, { from, currentUserId })
                asked.push(next)
                expect(next, JSON.stringify({ from, base, sent, refused, editorId })).toEqual({
                  do: 'ask',
                })
              }
    expect(asked).toHaveLength(2 * 2 * 3 * 2 * 3 * 2)
  })

  test('a refusal counts whatever its version says', () => {
    for (const updatedAt of [1, 1000, 2000]) {
      expect(decide(draft(theirs, { updatedAt }))).toEqual({ do: 'ask' })
      expect(decide(draft(mine, { updatedAt }), { sent: [earlier] })).toEqual({
        do: 'send',
        on: updatedAt,
      })
    }
  })

  test('the same answer: options in any order, the notes and the confirmation count, labels do not', () => {
    const chosen = clarifyAnswer('q1', '', { selectedOptionIndices: [0, 1] })
    const same = { ...chosen, selectedOptionIndices: [1, 0], selectedOptionLabels: ['B', 'A'] }
    expect(decide(draft(same), { answer: chosen })).toEqual({ do: 'settled' })
    for (const other of [
      { ...chosen, selectedOptionIndices: [0] },
      { ...chosen, confirmedBasis: 'confirmed' },
      { ...chosen, decision: { rationale: 'because' } },
    ]) {
      expect(decide(draft(other), { answer: chosen })).toEqual({ do: 'ask' })
    }
  })
})

describe('RFC-750 D — nothing at all', () => {
  test('an answer without options, text, notes and confirmation is empty', () => {
    expect(isEmptyClarifyAnswer(nothing)).toBe(true)
    expect(isEmptyClarifyAnswer(clarifyAnswer('q1', ''))).toBe(true)
    // Notes without content are none.
    expect(isEmptyClarifyAnswer(clarifyAnswer('q1', '', { decision: { rationale: '' } }))).toBe(
      true,
    )
  })

  const ENTRIES: [name: string, over: Partial<ClarifyAnswer>][] = [
    ['a chosen option', { selectedOptionIndices: [0] }],
    ['text', { customText: ' ' }],
    ['a skip mark', { decision: { status: 'deferred' } }],
    ['a note', { decision: { rationale: 'to be settled with the customer' } }],
    ['a confirmation', { confirmedBasis: 'confirmed' }],
  ]
  for (const [name, over] of ENTRIES) {
    test(`${name} alone is a complete answer`, () => {
      const answer = clarifyAnswer('q1', '', over)
      expect(isEmptyClarifyAnswer(answer)).toBe(false)
      // So it is kept and shown when somebody else has submitted the question.
      expect(decide({ state: 'submitted', answer: theirs }, { answer })).toEqual({
        do: 'read-only',
      })
      expect(decide(none, { answer })).toEqual({ do: 'ask' })
    })
  }
})
