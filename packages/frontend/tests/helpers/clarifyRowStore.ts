// RFC-750 — this browser's clarify rows on a plain map, for the save queue's cases and the random walk.
//
// It does what `readClarifyRows` and `changeClarifyRows` do in the database, without installing anything global: both
// files run with the source guards, where that is not allowed, and the walk copies what the browser holds
// thousands of times. `rfc750-clarify-rows.test.ts` runs the same cases against this and against the real store.
//
// Rows are kept as JSON under the real keys, so nothing here shares an object with the queue.
import type { ClarifyAnswer } from '@agent-workflow/shared'
import {
  clarifyDraftKey,
  unconfirmedRowKey,
  type ClarifyDraftKey,
  type ClarifyRowStore,
  type UnconfirmedRow,
} from '@/lib/clarify/draftStore'

/** A change that waits for the case. */
export interface HeldWrite {
  release(): void
  fail(): void
}

export interface MemoryRowStore extends ClarifyRowStore {
  /** What is stored, as JSON under the keys of the real store. */
  readonly contents: Map<string, string>
  rows(k: ClarifyDraftKey): UnconfirmedRow[]
  addRow(k: ClarifyDraftKey, row: UnconfirmedRow): void
  removeRow(k: ClarifyDraftKey, rowId: string): void
  draftArray(k: ClarifyDraftKey): ClarifyAnswer[] | null
  setDraftArray(k: ClarifyDraftKey, answers: readonly ClarifyAnswer[]): void
  failNextRead(): void
  failNextWrite(): void
  /** The next change is made, and reported, once it is released. */
  holdNextWrite(): HeldWrite
  clone(): MemoryRowStore
}

class Hold implements HeldWrite {
  private decide!: (goesOn: boolean) => void
  readonly goesOn = new Promise<boolean>((resolve) => {
    this.decide = resolve
  })
  release(): void {
    this.decide(true)
  }
  fail(): void {
    this.decide(false)
  }
}

export function createMemoryRowStore(contents = new Map<string, string>()): MemoryRowStore {
  const heldWrites: Hold[] = []
  let failingReads = 0
  let failingWrites = 0

  const rows = (k: ClarifyDraftKey): UnconfirmedRow[] => {
    const prefix = unconfirmedRowKey(k, '')
    return [...contents.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort((a, b) => (a < b ? -1 : 1))
      .map((key) => JSON.parse(contents.get(key)!) as UnconfirmedRow)
  }
  const draftArray = (k: ClarifyDraftKey): ClarifyAnswer[] | null => {
    const stored = contents.get(clarifyDraftKey(k))
    return stored === undefined ? null : (JSON.parse(stored) as ClarifyAnswer[])
  }
  const addRow = (k: ClarifyDraftKey, row: UnconfirmedRow): void => {
    contents.set(unconfirmedRowKey(k, row.id), JSON.stringify(row))
  }
  const removeRow = (k: ClarifyDraftKey, rowId: string): void => {
    contents.delete(unconfirmedRowKey(k, rowId))
  }

  return {
    contents,
    rows,
    addRow,
    removeRow,
    draftArray,
    setDraftArray: (k, answers) => {
      contents.set(clarifyDraftKey(k), JSON.stringify(answers))
    },
    failNextRead: () => {
      failingReads += 1
    },
    failNextWrite: () => {
      failingWrites += 1
    },
    holdNextWrite: () => {
      const hold = new Hold()
      heldWrites.push(hold)
      return hold
    },
    clone: () => createMemoryRowStore(new Map(contents)),

    async read(k) {
      if (failingReads > 0) {
        failingReads -= 1
        throw new Error('clarify draft read failed')
      }
      return { rows: rows(k), damaged: [], draftArray: draftArray(k) }
    },

    async change(k, change) {
      const goesOn = (await heldWrites.shift()?.goesOn) ?? true
      if (!goesOn || failingWrites > 0) {
        if (goesOn) failingWrites -= 1
        throw new Error('clarify draft write failed')
      }
      // From here on nothing waits: all of it is made in one step.
      if (change.onlyWith !== undefined && !contents.has(unconfirmedRowKey(k, change.onlyWith))) {
        return { applied: false, gone: [] }
      }
      const gone: string[] = []
      for (const row of change.add ?? []) addRow(k, row)
      for (const id of change.remove ?? []) removeRow(k, id)
      for (const id of change.refuse ?? []) {
        const stored = contents.get(unconfirmedRowKey(k, id))
        if (stored === undefined) gone.push(id)
        else addRow(k, { ...(JSON.parse(stored) as UnconfirmedRow), refused: true })
      }
      if (change.removeDraftArray === true) contents.delete(clarifyDraftKey(k))
      return { applied: true, gone }
    },
  }
}

export const CLARIFY_ROUND_KEY: ClarifyDraftKey = {
  taskId: 'task-1',
  intermediaryNodeRunId: 'run-clarify',
  roundId: 'round-1',
}

/** An answer written into the text field, unless told otherwise. */
export function clarifyAnswer(
  questionId: string,
  text = '',
  over: Partial<ClarifyAnswer> = {},
): ClarifyAnswer {
  return {
    questionId,
    selectedOptionIndices: [],
    selectedOptionLabels: [],
    customText: text,
    ...over,
  }
}

/** A row as an edit of `answer` on top of `base` leaves it. */
export function unconfirmedRow(
  id: string,
  answer: ClarifyAnswer,
  over: Partial<UnconfirmedRow> = {},
): UnconfirmedRow {
  return {
    id,
    questionId: answer.questionId,
    answer,
    base: null,
    sent: [],
    userId: 'me',
    editedAt: 1,
    refused: false,
    ...over,
  }
}
