// What the cases of the clarify save queue (RFC-750, design §8.3) have in common: one tab whose saves, writes and pauses
// wait for the case, and the queue of a round that a page has opened.
import { expect } from 'vitest'
import type { ClarifyAnswer, ClarifyDraftValue, ClarifyRound } from '@agent-workflow/shared'
import { ApiError } from '../../src/api/client'
import type {
  ClarifyRowsChange,
  ClarifyRowStore,
  UnconfirmedRow,
} from '../../src/lib/clarify/draftStore'
import {
  createClarifyDraftDurabilityController,
  type ClarifyDraftSave,
} from '../../src/lib/clarify/durability'
import { clarifyRound } from './clarifyDraftServer'
import { CLARIFY_ROUND_KEY as ROUND, clarifyAnswer, createMemoryRowStore } from './clarifyRowStore'

export const ME = 'me'
export const COLLEAGUE = 'colleague'

export const OFFLINE = new ApiError(0, 'network-unreachable', 'offline')
export const UNAVAILABLE = new ApiError(503, 'http-503', 'unavailable')

export const answer = (text: string, questionId = 'q1'): ClarifyAnswer =>
  clarifyAnswer(questionId, text)
export const value = (text: string): ClarifyDraftValue => ({
  selectedOptionIndices: [],
  customText: text,
})

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Everything that does not wait for the case has happened. */
export async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

export type Draft = {
  state: 'draft'
  answer: ClarifyDraftValue
  updatedAt: number
  editor: { userId: string; role: 'user' } | null
}
export type Stored = Draft | { state: 'none' } | { state: 'submitted'; answer: ClarifyDraftValue }

/** A draft on the server, as a round shows it and a refusal returns it. */
export function draft(text: string, updatedAt: number, by: string | null = COLLEAGUE): Draft {
  const editor = by === null ? null : { userId: by, role: 'user' as const }
  return { state: 'draft', answer: value(text), updatedAt, editor }
}

export function roundWith(
  drafts: Record<string, Draft>,
  over: Partial<ClarifyRound> = {},
): ClarifyRound {
  const entries = Object.entries(drafts)
  return clarifyRound({
    draftAnswers: Object.fromEntries(entries.map(([id, stored]) => [id, stored.answer])),
    answerAttributions: Object.fromEntries(
      entries.flatMap(([id, { editor, updatedAt }]) =>
        editor === null ? [] : [[id, { ...editor, updatedAt }]],
      ),
    ),
    ...over,
  })
}
export const writtenBy = (userId: string, updatedAt: number) => ({
  q1: { userId, role: 'user' as const, updatedAt },
})

export interface SentSave extends ClarifyDraftSave {
  confirm: (updatedAt?: number) => Promise<void>
  refuse: (stored: Stored) => Promise<void>
  fail: (error: ApiError) => Promise<void>
}

/** One tab: its saves wait for the case, and so does the time a save waits for the next key. */
export function startTab(store = createMemoryRowStore()) {
  const sent: SentSave[] = []
  const changes: ClarifyRowsChange[] = []
  const timers = new Set<{ run: () => void; delayMs: number }>()
  let time = 0
  let ids = 0

  const send = (save: ClarifyDraftSave): Promise<unknown> => {
    const reply = deferred<unknown>()
    const fail = (error: ApiError): Promise<void> => {
      reply.reject(error)
      return settle()
    }
    sent.push({
      ...save,
      confirm: (updatedAt) => {
        reply.resolve({ ok: true, updatedAt })
        return settle()
      },
      refuse: (stored) => {
        const details = { resource: 'clarify-draft', questionId: save.questionId, ...stored }
        return fail(new ApiError(409, 'resource-operation-stale', 'changed', details))
      },
      fail,
    })
    return reply.promise
  }
  const browser: ClarifyRowStore = {
    read: store.read,
    change: (key, change) => {
      changes.push(change)
      return store.change(key, change)
    },
  }
  const elapse = (delayMs: number): void => {
    for (const timer of [...timers].filter((waiting) => waiting.delayMs <= delayMs)) {
      timers.delete(timer)
      timer.run()
    }
  }
  return {
    store,
    sent,
    changes,
    rows: (): UnconfirmedRow[] => store.rows(ROUND),
    elapse,
    /** The user pauses for as long as a save waits. */
    pause: () => elapse(500),
    options: {
      now: () => (time += 1),
      newId: () => `row-${(ids += 1)}`,
      schedule: (run: () => void, delayMs: number) => {
        const timer = { run, delayMs }
        timers.add(timer)
        return () => void timers.delete(timer)
      },
      send,
      store: browser,
    },
  }
}

/** The queue of a round that a page has opened. */
export async function openQueue(
  round: ClarifyRound = roundWith({ q1: draft('A', 1000) }),
  found: readonly UnconfirmedRow[] = [],
) {
  const tab = startTab()
  for (const row of found) tab.store.addRow(ROUND, row)
  const { store, ...options } = tab.options
  const fetched: ReturnType<typeof deferred<ClarifyRound>>[] = []
  const controller = createClarifyDraftDurabilityController({
    ...options,
    key: ROUND,
    userId: ME,
    read: () => store.read(ROUND),
    change: (change) => store.change(ROUND, change),
    fetchRound: () => {
      const next = deferred<ClarifyRound>()
      fetched.push(next)
      return next.promise
    },
  })
  const open = async (again: ClarifyRound): Promise<void> => {
    const stored = controller.storedRowIds()
    controller.attach(again, await store.read(ROUND), stored)
    await settle()
  }
  await open(round)
  return {
    ...tab,
    controller,
    /** The requests for the round. */
    fetched,
    /** A page opens it once more. */
    open,
    /** The form of a question and the notices next to it. */
    shown: (id = 'q1') => {
      const question = controller.question(id)!
      return {
        form: question.answer.customText,
        notices: question.notices.map(({ kind, answer: kept }) => [kind, kept.customText]),
      }
    },
    formKey: (id = 'q1') => controller.question(id)!.formKey,
    /** The row of the only notice. */
    notice: (id = 'q1') => {
      const { notices } = controller.question(id)!
      expect(notices).toHaveLength(1)
      return notices[0]!
    },
    status: () => controller.getStatus(),
  }
}
