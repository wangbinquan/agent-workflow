// What this browser keeps of clarify answers.
//
// RFC-750 §3: every edit the server has not confirmed is one row of its own, under
// `clarify-unconfirmed:<task>:<node run>:<round>:<row>`. Rows are added and deleted, and can be
// marked once as refused; nothing in a row is ever rewritten otherwise. So two tabs, two accounts
// and a row that cannot be read never overwrite each other, and nobody has to check "is it still
// mine" before writing.
//
// RFC-023 PR-C T20 / RFC-058: one array of all answers per round, under
// `clarify-round:<task>:<node run>:<round>`. It is not written any more. RFC-750 reads it once, to
// turn what an older version left into rows, and deletes it (§3.3).
//
// Deliberately a separate object store from `review-drafts` so the two features can evolve
// independently. Same IDB facade for parity.

import type { ClarifyAnswer } from '@agent-workflow/shared'
import { withDraftTransaction } from '../draftDb'

// RFC-023/058 — clarify shares `agent-workflow-drafts` with review, through the
// single shared façade (withDraftTransaction) so the two can never diverge on version
// again (design/test-guard-audit-2026-07-21 F3).
const STORE = 'clarify-drafts'

export interface ClarifyDraftKey {
  taskId: string
  intermediaryNodeRunId: string
  roundId: string
}

export function clarifyDraftKey(k: ClarifyDraftKey): string {
  // 'clarify-round:' prefix matches the RFC-058 rename; legacy `clarify:`
  // entries from pre-PR-B builds are intentionally left in place (no
  // migration) because the draft store is best-effort and reset on the
  // next answer submit anyway.
  return `clarify-round:${k.taskId}:${k.intermediaryNodeRunId}:${k.roundId}`
}

/** One edit the server has not confirmed. Nothing in it changes but `refused`, once. */
export interface UnconfirmedRow {
  /** Random; the row's identity. */
  id: string
  questionId: string
  answer: ClarifyAnswer
  /** The stored version it was typed on; null: none was stored. Never changes within a row. */
  base: number | null
  /**
   * Answers of this user that may have been sent and were never confirmed: earlier ones of the same
   * chain, and one the user discarded while this edit was waiting (§5.4). No duplicates, at most 8.
   */
  sent: ClarifyAnswer[]
  /** null while the signed-in user is not known. */
  userId: string | null
  /** This device's clock; only orders rows of one browser. */
  editedAt: number
  /**
   * Shown as a notice from now on. Never sent by itself, except when the server holds the same
   * content (§4 row 5). Only ever turns true.
   */
  refused: boolean
}

function rowPrefix(k: ClarifyDraftKey): string {
  return `clarify-unconfirmed:${k.taskId}:${k.intermediaryNodeRunId}:${k.roundId}:`
}

export function unconfirmedRowKey(k: ClarifyDraftKey, rowId: string): string {
  return `${rowPrefix(k)}${rowId}`
}

/** What one read of a round found. A failed read rejects: "nothing there" is never a guess. */
export interface ClarifyRowsRead {
  rows: UnconfirmedRow[]
  /** Ids of rows that cannot be read; the others are not affected. */
  damaged: string[]
  /** The array an older version left; null: there is none, or it cannot be read. */
  draftArray: ClarifyAnswer[] | null
}

/** One transaction: all of it, or nothing. */
export interface ClarifyRowsChange {
  /** Do nothing at all unless this row is still there. */
  onlyWith?: string
  add?: readonly UnconfirmedRow[]
  remove?: readonly string[]
  /** Mark these rows as refused, where they are still there. */
  refuse?: readonly string[]
  removeDraftArray?: boolean
}

export interface ClarifyRowsChanged {
  /** false: the row named by `onlyWith` was gone, and nothing was written. */
  applied: boolean
  /** Rows to mark that were not there any more. They are not written again. */
  gone: string[]
}

/** The two operations of the save queues, so that a test can bring its own storage. */
export interface ClarifyRowStore {
  read: (k: ClarifyDraftKey) => Promise<ClarifyRowsRead>
  change: (k: ClarifyDraftKey, change: ClarifyRowsChange) => Promise<ClarifyRowsChanged>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

/**
 * Enough to be shown and sent. Limits are the server's to judge: an answer over one of them must
 * not vanish here.
 */
function isAnswer(value: unknown): value is ClarifyAnswer {
  return (
    isRecord(value) &&
    isString(value.questionId) &&
    Array.isArray(value.selectedOptionIndices) &&
    value.selectedOptionIndices.every(Number.isInteger) &&
    Array.isArray(value.selectedOptionLabels) &&
    value.selectedOptionLabels.every(isString) &&
    isString(value.customText) &&
    (value.confirmedBasis === undefined || isString(value.confirmedBasis)) &&
    (value.decision === undefined ||
      (isRecord(value.decision) && Object.values(value.decision).every(isString)))
  )
}

function parse(stored: unknown): unknown {
  if (!isString(stored)) return undefined
  try {
    return JSON.parse(stored) as unknown
  } catch {
    return undefined
  }
}

function readRow(id: string, stored: unknown): UnconfirmedRow | null {
  const row = parse(stored)
  const readable =
    isRecord(row) &&
    row.id === id &&
    isAnswer(row.answer) &&
    row.answer.questionId === row.questionId &&
    (row.base === null || Number.isInteger(row.base)) &&
    Array.isArray(row.sent) &&
    row.sent.every(isAnswer) &&
    (row.userId === null || isString(row.userId)) &&
    Number.isFinite(row.editedAt) &&
    typeof row.refused === 'boolean'
  return readable ? (row as unknown as UnconfirmedRow) : null
}

/** All rows of a round and the old array, in one read-only transaction. */
export async function readClarifyRows(k: ClarifyDraftKey): Promise<ClarifyRowsRead> {
  return withDraftTransaction<ClarifyRowsRead>(STORE, 'readonly', (tx) => {
    const found: ClarifyRowsRead = { rows: [], damaged: [], draftArray: null }
    if (tx === null) {
      // A browser without IndexedDB has never kept anything. One that has it and cannot open it may
      // well have.
      if (typeof indexedDB === 'undefined') return found
      throw new Error('clarify draft storage unavailable')
    }
    return new Promise((resolve, reject) => {
      const store = tx.objectStore(STORE)
      const array = store.get(clarifyDraftKey(k))
      array.onsuccess = () => {
        const answers = parse(array.result)
        if (Array.isArray(answers)) found.draftArray = answers.filter(isAnswer)
      }
      const prefix = rowPrefix(k)
      const cursors = store.openCursor()
      cursors.onsuccess = () => {
        const cursor = cursors.result
        if (cursor === null) return
        const key = String(cursor.key)
        if (key < prefix) {
          cursor.continue(prefix)
        } else if (key.startsWith(prefix)) {
          const id = key.slice(prefix.length)
          const row = readRow(id, cursor.value)
          if (row === null) found.damaged.push(id)
          else found.rows.push(row)
          cursor.continue()
        }
      }
      tx.oncomplete = () => resolve(found)
      tx.onerror = () => reject(tx.error ?? new Error('clarify draft read failed'))
      tx.onabort = () => reject(tx.error ?? new Error('clarify draft read aborted'))
    })
  })
}

/** Add, delete and mark rows, and delete the old array, in one transaction. */
export async function changeClarifyRows(
  k: ClarifyDraftKey,
  change: ClarifyRowsChange,
): Promise<ClarifyRowsChanged> {
  return withDraftTransaction<ClarifyRowsChanged>(STORE, 'readwrite', (tx) => {
    // RFC-250 T15: the page tells the user whether an answer is kept, and lets them leave when it
    // is. An unavailable or failed store must not look like a finished write.
    if (tx === null) throw new Error('clarify draft storage unavailable')
    return new Promise((resolve, reject) => {
      const store = tx.objectStore(STORE)
      const changed: ClarifyRowsChanged = { applied: true, gone: [] }
      const apply = (): void => {
        for (const row of change.add ?? []) {
          store.put(JSON.stringify(row), unconfirmedRowKey(k, row.id))
        }
        for (const id of change.remove ?? []) store.delete(unconfirmedRowKey(k, id))
        for (const id of change.refuse ?? []) {
          const key = unconfirmedRowKey(k, id)
          const stored = store.get(key)
          stored.onsuccess = () => {
            const row = readRow(id, stored.result)
            if (row === null) changed.gone.push(id)
            else store.put(JSON.stringify({ ...row, refused: true }), key)
          }
        }
        if (change.removeDraftArray === true) store.delete(clarifyDraftKey(k))
      }
      tx.oncomplete = () => resolve(changed)
      tx.onerror = () => reject(tx.error ?? new Error('clarify draft write failed'))
      tx.onabort = () => reject(tx.error ?? new Error('clarify draft write aborted'))
      try {
        if (change.onlyWith === undefined) {
          apply()
        } else {
          const named = store.get(unconfirmedRowKey(k, change.onlyWith))
          named.onsuccess = () => {
            if (isString(named.result)) apply()
            else changed.applied = false
          }
        }
      } catch (error) {
        // What was requested before the throw would still be committed.
        reject(error)
        tx.abort()
      }
    })
  })
}

export async function getClarifyDraft(k: ClarifyDraftKey): Promise<ClarifyAnswer[] | null> {
  return withDraftTransaction<ClarifyAnswer[] | null>(STORE, 'readonly', (tx) => {
    if (tx === null) return null
    return new Promise((resolve) => {
      const req = tx.objectStore(STORE).get(clarifyDraftKey(k))
      req.onsuccess = () => {
        const v = req.result
        if (typeof v !== 'string') {
          resolve(null)
          return
        }
        try {
          const parsed = JSON.parse(v) as unknown
          resolve(Array.isArray(parsed) ? (parsed as ClarifyAnswer[]) : null)
        } catch {
          resolve(null)
        }
      }
      req.onerror = () => resolve(null)
    })
  })
}

export async function deleteClarifyDraft(k: ClarifyDraftKey): Promise<void> {
  return withDraftTransaction<void>(STORE, 'readwrite', (tx) => {
    if (tx === null) return
    return new Promise((resolve) => {
      tx.objectStore(STORE).delete(clarifyDraftKey(k))
      // Request success precedes transaction commit. Submit cleanup must not
      // proceed while the delete can still be rolled back by a late abort.
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    })
  })
}

export async function listClarifyDrafts(
  filter: Partial<Pick<ClarifyDraftKey, 'taskId' | 'intermediaryNodeRunId'>> = {},
): Promise<{ key: string; answers: ClarifyAnswer[] }[]> {
  return withDraftTransaction<{ key: string; answers: ClarifyAnswer[] }[]>(
    STORE,
    'readonly',
    (tx) => {
      if (tx === null) return []
      // Keys are `clarify-round:<taskId>:<intermediaryNodeRunId>:<roundId>`.
      // Filter narrowed via prefix segments.
      const segments: string[] = ['clarify-round']
      if (filter.taskId !== undefined) segments.push(filter.taskId)
      if (filter.intermediaryNodeRunId !== undefined) segments.push(filter.intermediaryNodeRunId)
      const prefix = segments.join(':')
      return new Promise((resolve) => {
        const out: { key: string; answers: ClarifyAnswer[] }[] = []
        const req = tx.objectStore(STORE).openCursor()
        req.onsuccess = () => {
          const cursor = req.result
          if (cursor === null) {
            resolve(out)
            return
          }
          const k = String(cursor.key)
          if (k.startsWith(prefix)) {
            if (typeof cursor.value === 'string') {
              try {
                const parsed = JSON.parse(cursor.value) as unknown
                if (Array.isArray(parsed)) out.push({ key: k, answers: parsed as ClarifyAnswer[] })
              } catch {
                /* skip corrupt entry */
              }
            }
          }
          cursor.continue()
        }
        req.onerror = () => resolve(out)
      })
    },
  )
}

/** Clears the ENTIRE clarify draft store. Used on logout (wipe the prior
 *  account's private drafts on a shared browser — RFC-099 audit) and by test
 *  suites to avoid leaking between cases. */
export async function clearAllClarifyDrafts(): Promise<void> {
  return withDraftTransaction<void>(STORE, 'readwrite', (tx) => {
    if (tx === null) return
    return new Promise((resolve) => {
      const req = tx.objectStore(STORE).clear()
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
    })
  })
}
