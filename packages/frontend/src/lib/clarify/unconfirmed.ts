// RFC-750 §4 — what becomes of an answer the server has not confirmed, once the page learns what
// the server holds: from a refused save, or from a round it loaded. One table for both, and for
// both pages. It reads no clock and no storage and sends nothing.

import type { ClarifyAnswer } from '@agent-workflow/shared'
import { answersEqual } from './answers'
import type { UnconfirmedRow } from './draftStore'

export type ServerHolds =
  /** updatedAt null: the loaded round did not say; a refusal always does. */
  | { state: 'draft'; answer: ClarifyAnswer; updatedAt: number | null; editorId: string | null }
  | { state: 'none' }
  /**
   * 'closed': the round takes no answers any more; `answer` is the submitted one, else its draft,
   * else null.
   */
  | { state: 'submitted' | 'closed'; answer: ClarifyAnswer | null }

export interface UnconfirmedInput {
  edit: Pick<UnconfirmedRow, 'answer' | 'base' | 'sent' | 'refused'>
  /**
   * Where `server` comes from: the server's refusal, or a round that was loaded (it may be older).
   */
  from: 'refusal' | 'round'
  server: ServerHolds
  currentUserId: string | null
}

export type UnconfirmedNext =
  /** Conditional on this version. */
  | { do: 'send'; on: number | null }
  /**
   * The form takes the server's answer, the user's own becomes a notice with two buttons; mark the
   * row.
   */
  | { do: 'ask' }
  /**
   * The form takes the submitted answer, the user's own becomes a notice that can only be
   * dismissed.
   */
  | { do: 'read-only' }
  /** The server holds this answer: remove the row, say saved. */
  | { do: 'settled' }
  /** Nothing worth keeping: remove the row. */
  | { do: 'forget' }

export function emptyClarifyAnswer(questionId: string): ClarifyAnswer {
  return { questionId, selectedOptionIndices: [], selectedOptionLabels: [], customText: '' }
}

/**
 * Nothing at all. A skip mark or a note alone is a complete answer in the mindmap, so
 * `isAnswerFilled` will not do.
 */
export function isEmptyClarifyAnswer(answer: ClarifyAnswer): boolean {
  return answersEqual(answer, emptyClarifyAnswer(answer.questionId))
}

function isNewer(server: ServerHolds, base: number | null): boolean {
  if (server.state !== 'draft' || server.updatedAt === null) return false
  return base === null || server.updatedAt > base
}

/** The table of design §4, first match wins; the numbers are its rows. */
export function decideUnconfirmed(input: UnconfirmedInput): UnconfirmedNext {
  const { edit, server, currentUserId } = input
  const empty = emptyClarifyAnswer(edit.answer.questionId)

  if (server.state === 'submitted' || server.state === 'closed') {
    const same = answersEqual(edit.answer, server.answer ?? empty)
    return same || isEmptyClarifyAnswer(edit.answer)
      ? { do: 'forget' } // 1
      : { do: 'read-only' } // 2
  }

  // 3: a loaded round may be old, so "not newer" says nothing and the server has to answer. "Newer"
  // is reliable: versions only grow, so a save on `base` would be refused, and the rows below can
  // act without asking.
  if (input.from === 'round' && !isNewer(server, edit.base)) {
    return edit.refused ? { do: 'ask' } : { do: 'send', on: edit.base }
  }

  const held = server.state === 'draft' ? server.answer : empty
  const version = server.state === 'draft' ? server.updatedAt : null
  if (answersEqual(edit.answer, held)) {
    if (edit.sent.length === 0) return { do: 'settled' } // 4
    // 5: another request of this edit is unanswered and may carry just this version. Writing the
    // same content once more moves the version on, and nothing older can land any more.
    return { do: 'send', on: version }
  }

  // 6: before the echo. What the user was asked about is never sent again without the user.
  if (edit.refused) return { do: 'ask' }

  const own =
    server.state === 'draft' && currentUserId !== null && server.editorId === currentUserId
  if (own && edit.sent.some((answer) => answersEqual(answer, held))) {
    return { do: 'send', on: version } // 7: this user's own earlier answer had arrived
  }
  return { do: 'ask' } // 8
}
