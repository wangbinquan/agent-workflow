// RFC-023 PR-C T20 — clarify draftStore IDB facade.
//
// RFC-058 update: key shape renamed from (taskId, clarifyNodeRunId, sessionId)
// → (taskId, intermediaryNodeRunId, roundId) and prefix bumped to
// `clarify-round:` to match the unified ClarifyRound model.
//
// RFC-750 update: an answer the server has not confirmed is a row of its own now
// (rfc750-clarify-rows.test.ts), and nothing writes the array of a whole round
// any more. What an older version left under `clarify-round:` must still be
// found, listed and deleted, so these locks stay.
//
// Three locks:
//   1. clarifyDraftKey composes the four-segment 'clarify-round:' prefix so
//      listClarifyDrafts can scope by partial key cheaply.
//   2. a ClarifyAnswer[] round-trips through JSON (the IDB store holds
//      strings, not the raw shape, since shape changes survive schema bumps
//      that way).
//   3. delete is idempotent and listClarifyDrafts narrows by both taskId
//      and intermediaryNodeRunId filters.
//
// happy-dom has no IndexedDB. The cases bring the in-memory one, and one of them
// takes it away again: there reads find nothing, and writes must fail visibly.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClarifyAnswer } from '@agent-workflow/shared'
import {
  changeClarifyRows,
  clarifyDraftKey,
  deleteClarifyDraft,
  getClarifyDraft,
  listClarifyDrafts,
  readClarifyRows,
  type ClarifyDraftKey,
} from '../src/lib/clarify/draftStore'
import { resetDraftDbForTest } from '../src/lib/draftDb'
import { unconfirmedRow } from './helpers/clarifyRowStore'
import { installMemoryIndexedDb, type MemoryIndexedDb } from './helpers/memoryIndexedDb'

const KEY = {
  taskId: 'task_abc',
  intermediaryNodeRunId: 'nr_123',
  roundId: 'sess_x',
}

const SAMPLE: ClarifyAnswer[] = [
  {
    questionId: 'q1',
    selectedOptionIndices: [0],
    selectedOptionLabels: ['Postgres'],
    customText: '',
  },
]

let db: MemoryIndexedDb

beforeEach(() => {
  db = installMemoryIndexedDb()
})

/** As an older version stored it. */
function leaveArray(key: ClarifyDraftKey): void {
  db.put(clarifyDraftKey(key), JSON.stringify(SAMPLE))
}

describe('clarifyDraftKey', () => {
  it('serialises (taskId, intermediaryNodeRunId, roundId) under a stable clarify-round: prefix', () => {
    expect(clarifyDraftKey(KEY)).toBe('clarify-round:task_abc:nr_123:sess_x')
  })
})

describe('write / get / delete round-trip', () => {
  it('reads back the same ClarifyAnswer[] shape', async () => {
    leaveArray(KEY)
    expect(await getClarifyDraft(KEY)).toEqual(SAMPLE)
    expect(await readClarifyRows(KEY)).toEqual({ rows: [], damaged: [], draftArray: SAMPLE })
  })

  it('persists then reads back the same answer', async () => {
    const row = unconfirmedRow('row-1', SAMPLE[0]!)
    await changeClarifyRows(KEY, { add: [row] })
    expect(await readClarifyRows(KEY)).toEqual({ rows: [row], damaged: [], draftArray: null })
  })

  it('rejects when IndexedDB is unavailable so durability status can fail visibly', async () => {
    vi.stubGlobal('indexedDB', undefined)
    resetDraftDbForTest()
    // RFC-250: the caller must be able to distinguish "not persisted" from
    // success; silently resolving here made the footer lie.
    await expect(
      changeClarifyRows(KEY, { add: [unconfirmedRow('row-1', SAMPLE[0]!)] }),
    ).rejects.toThrow('clarify draft storage unavailable')
    await deleteClarifyDraft(KEY)
    expect(await getClarifyDraft(KEY)).toBeNull()
    expect(await listClarifyDrafts({ taskId: 'task_abc' })).toEqual([])
  })

  it('delete then get returns null', async () => {
    leaveArray(KEY)
    await deleteClarifyDraft(KEY)
    expect(await getClarifyDraft(KEY)).toBeNull()
    await deleteClarifyDraft(KEY)
    expect(await getClarifyDraft(KEY)).toBeNull()
  })
})

describe('listClarifyDrafts', () => {
  it('returns only entries that match the prefix filter', async () => {
    leaveArray(KEY)
    leaveArray({ taskId: 'task_other', intermediaryNodeRunId: 'x', roundId: 'y' })
    const onlyA = await listClarifyDrafts({ taskId: 'task_abc' })
    expect(onlyA.length).toBe(1)
    expect(onlyA[0]?.answers).toEqual(SAMPLE)
    expect(
      await listClarifyDrafts({ taskId: 'task_abc', intermediaryNodeRunId: 'nr_other' }),
    ).toEqual([])
    const noFilter = await listClarifyDrafts()
    expect(noFilter.length).toBe(2)
  })
})
