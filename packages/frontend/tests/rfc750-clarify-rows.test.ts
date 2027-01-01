// RFC-750 T — how this browser keeps clarify answers the server has not confirmed (design §3, §8.3).
//
// They used to be one array for the whole round, which every tab and every account overwrote as a whole: an answer
// typed in one tab was gone once the other wrote. Now each edit is a row of its own. The cases hold what the save
// queues rely on: rows of others are never touched, a change is made whole or not at all, and "cannot be read" is
// never taken for "nothing there".
//
// The store's own cases run twice: against the real store on the in-memory IndexedDB, and against the map that stands in
// for it in the queue cases and the random walk. The in-memory IndexedDB has cases of its own at the end.
import { describe, expect, test, vi } from 'vitest'
import {
  changeClarifyRows,
  clarifyDraftKey,
  clearAllClarifyDrafts,
  getClarifyDraft,
  listClarifyDrafts,
  readClarifyRows,
  unconfirmedRowKey,
  type ClarifyDraftKey,
  type ClarifyRowStore,
} from '@/lib/clarify/draftStore'
import { openDraftDb, resetDraftDbForTest } from '@/lib/draftDb'
import {
  CLARIFY_ROUND_KEY as ROUND,
  clarifyAnswer,
  createMemoryRowStore,
  unconfirmedRow,
} from './helpers/clarifyRowStore'
import { installMemoryIndexedDb, type MemoryIndexedDb } from './helpers/memoryIndexedDb'

const STORE = 'clarify-drafts'
const NOTHING = { rows: [], damaged: [], draftArray: null }

const first = unconfirmedRow('row-a', clarifyAnswer('q1', 'typed in the first tab'), { base: 1000 })
const second = unconfirmedRow('row-b', clarifyAnswer('q1', 'typed in the second tab'), {
  base: 2000,
  sent: [clarifyAnswer('q1', 'sent before')],
  userId: null,
  editedAt: 2,
})

interface Browser {
  store: ClarifyRowStore
  entries(): [key: string, value: unknown][]
  put(key: string, value: string): void
  failNextRead(): void
  failNextWrite(): void
}

function database(db: MemoryIndexedDb): Browser {
  return {
    store: { read: readClarifyRows, change: changeClarifyRows },
    entries: () => db.entries(),
    put: (key, value) => db.put(key, value),
    failNextRead: () => void db.failReads(() => true),
    failNextWrite: () => db.failNextWrite(),
  }
}

function map(): Browser {
  const store = createMemoryRowStore()
  return {
    store,
    entries: () => [...store.contents].sort(([a], [b]) => (a < b ? -1 : 1)),
    put: (key, value) => void store.contents.set(key, value),
    failNextRead: () => store.failNextRead(),
    failNextWrite: () => store.failNextWrite(),
  }
}

const BROWSERS: [name: string, open: () => Browser][] = [
  ['the drafts database', () => database(installMemoryIndexedDb())],
  ['the map in its place', map],
]

for (const [name, open] of BROWSERS) {
  describe(`RFC-750 T — the rows of a round in ${name}`, () => {
    test('two tabs write a row each, and both are there', async () => {
      const { store } = open()
      await Promise.all([
        store.change(ROUND, { add: [second] }),
        store.change(ROUND, { add: [first] }),
      ])
      expect(await store.read(ROUND)).toEqual({ ...NOTHING, rows: [first, second] })
    })

    test('a round has its own rows, also next to one whose id begins the same', async () => {
      const { store, entries } = open()
      const others: ClarifyDraftKey[] = [
        { ...ROUND, roundId: 'round-10' },
        { ...ROUND, roundId: 'round-0' },
        { ...ROUND, intermediaryNodeRunId: 'run-other' },
        { ...ROUND, taskId: 'task-0' },
      ]
      for (const [index, other] of others.entries()) {
        const row = unconfirmedRow(`other-${index}`, clarifyAnswer('q1', `in round ${index}`))
        await store.change(other, { add: [row] })
        await store.change(ROUND, { remove: [row.id], refuse: [row.id] })
      }
      expect(await store.read(ROUND)).toEqual(NOTHING)
      await store.change(ROUND, { add: [first] })
      expect((await store.read(ROUND)).rows).toEqual([first])
      for (const other of others) expect((await store.read(other)).rows).toHaveLength(1)
      expect(entries()).toHaveLength(others.length + 1)
    })

    test('an edit replaces the one before it in one step; when that fails the old one stays', async () => {
      const { store, failNextWrite } = open()
      await store.change(ROUND, { add: [first] })
      const newer = unconfirmedRow('row-c', clarifyAnswer('q1', 'typed on top'), {
        base: 1000,
        sent: [first.answer],
      })

      failNextWrite()
      await expect(store.change(ROUND, { add: [newer], remove: [first.id] })).rejects.toThrow()
      expect((await store.read(ROUND)).rows).toEqual([first])

      await store.change(ROUND, { add: [newer], remove: [first.id] })
      expect((await store.read(ROUND)).rows).toEqual([newer])
    })

    test('marking a row as refused changes nothing else in it', async () => {
      const { store } = open()
      await store.change(ROUND, { add: [first, second] })
      expect(await store.change(ROUND, { refuse: [second.id] })).toEqual({
        applied: true,
        gone: [],
      })
      expect((await store.read(ROUND)).rows).toEqual([first, { ...second, refused: true }])
      await store.change(ROUND, { refuse: [second.id] })
      expect((await store.read(ROUND)).rows).toEqual([first, { ...second, refused: true }])
    })

    test('a row that is gone is not brought back by marking it', async () => {
      const { store } = open()
      await store.change(ROUND, { add: [first] })
      expect(await store.change(ROUND, { refuse: [second.id, first.id] })).toEqual({
        applied: true,
        gone: [second.id],
      })
      expect((await store.read(ROUND)).rows).toEqual([{ ...first, refused: true }])
    })

    test('a change that depends on a row is not made at all once the row is gone', async () => {
      const { store } = open()
      await store.change(ROUND, { add: [first] })
      const taken = unconfirmedRow('row-c', second.answer, { base: 2000 })
      expect(
        await store.change(ROUND, {
          onlyWith: second.id,
          add: [taken],
          remove: [first.id],
          refuse: [first.id],
        }),
      ).toEqual({ applied: false, gone: [] })
      expect((await store.read(ROUND)).rows).toEqual([first])

      expect(
        await store.change(ROUND, { onlyWith: first.id, add: [taken], remove: [first.id] }),
      ).toEqual({ applied: true, gone: [] })
      expect((await store.read(ROUND)).rows).toEqual([taken])
    })

    test('what an older version left becomes rows in the step that deletes it', async () => {
      const { store, put, failNextWrite } = open()
      const left = [clarifyAnswer('q1', 'one'), clarifyAnswer('q2', 'two')]
      put(clarifyDraftKey(ROUND), JSON.stringify(left))
      expect(await store.read(ROUND)).toEqual({ ...NOTHING, draftArray: left })

      const rows = left.map((answer, index) => unconfirmedRow(`from-array-${index}`, answer))
      failNextWrite()
      await expect(store.change(ROUND, { add: rows, removeDraftArray: true })).rejects.toThrow()
      expect(await store.read(ROUND)).toEqual({ ...NOTHING, draftArray: left })

      await store.change(ROUND, { add: rows, removeDraftArray: true })
      expect(await store.read(ROUND)).toEqual({ ...NOTHING, rows })
    })

    test('a failed read rejects; it does not say that nothing is there', async () => {
      const { store, failNextRead } = open()
      expect(await store.read(ROUND)).toEqual(NOTHING)
      await store.change(ROUND, { add: [first] })
      failNextRead()
      await expect(store.read(ROUND)).rejects.toThrow()
    })

    test('what is stored shares nothing with the row that was handed over', async () => {
      const { store } = open()
      const row = structuredClone(first)
      await store.change(ROUND, { add: [row] })
      row.answer.customText = 'typed afterwards'
      const [read] = (await store.read(ROUND)).rows
      read!.sent.push(clarifyAnswer('q1', 'added by a reader'))
      expect((await store.read(ROUND)).rows).toEqual([first])
    })
  })
}

describe('RFC-750 T — the rows in the drafts database', () => {
  test('every change and every read is one transaction', async () => {
    const db = installMemoryIndexedDb()
    db.put(clarifyDraftKey(ROUND), JSON.stringify([clarifyAnswer('q2', 'left')]))
    await changeClarifyRows(ROUND, { add: [first, second] })
    await changeClarifyRows(ROUND, {
      onlyWith: first.id,
      add: [unconfirmedRow('row-c', first.answer)],
      remove: [first.id],
      refuse: [second.id],
      removeDraftArray: true,
    })
    await readClarifyRows(ROUND)
    expect(db.finished).toEqual([
      { mode: 'readwrite', outcome: 'complete' },
      { mode: 'readwrite', outcome: 'complete' },
      { mode: 'readonly', outcome: 'complete' },
    ])
    expect(db.entries().map(([key]) => key)).toEqual([
      unconfirmedRowKey(ROUND, second.id),
      unconfirmedRowKey(ROUND, 'row-c'),
    ])
  })

  test('a row that cannot be read is named and does not hide the others', async () => {
    const db = installMemoryIndexedDb()
    const good = JSON.stringify(first)
    const broken: Record<string, unknown> = {
      'not-text': { ...second, id: 'not-text' },
      'not-json': '{"id":"not-json",',
      'not-an-object': '[]',
      'another-id': good,
      'no-answer': JSON.stringify({ ...second, id: 'no-answer', answer: undefined }),
      'answer-of-another-question': JSON.stringify({
        ...second,
        id: 'answer-of-another-question',
        questionId: 'q2',
      }),
      'version-as-text': JSON.stringify({ ...second, id: 'version-as-text', base: '2000' }),
      'no-list-of-sent': JSON.stringify({ ...second, id: 'no-list-of-sent', sent: undefined }),
      'account-as-number': JSON.stringify({ ...second, id: 'account-as-number', userId: 7 }),
      'no-time': JSON.stringify({ ...second, id: 'no-time', editedAt: null }),
      'no-mark': JSON.stringify({ ...second, id: 'no-mark', refused: undefined }),
    }
    db.put(unconfirmedRowKey(ROUND, first.id), good)
    for (const [id, stored] of Object.entries(broken)) db.put(unconfirmedRowKey(ROUND, id), stored)

    const read = await readClarifyRows(ROUND)
    expect(read.rows).toEqual([first])
    expect(read.damaged).toEqual(Object.keys(broken).sort())

    // Marking one does not repair it, and it can be deleted by its id.
    expect(await changeClarifyRows(ROUND, { refuse: ['not-json'] })).toEqual({
      applied: true,
      gone: ['not-json'],
    })
    await changeClarifyRows(ROUND, { remove: read.damaged })
    expect(await readClarifyRows(ROUND)).toEqual({ ...NOTHING, rows: [first] })
  })

  test('an answer beyond a limit of the server is still ours to show', async () => {
    installMemoryIndexedDb()
    const long = unconfirmedRow('row-long', clarifyAnswer('q1', 'x'.repeat(70_000)))
    await changeClarifyRows(ROUND, { add: [long] })
    expect(await readClarifyRows(ROUND)).toEqual({ ...NOTHING, rows: [long] })
  })

  test('an array that cannot be read is nothing, its readable answers are kept', async () => {
    const db = installMemoryIndexedDb()
    const answer = clarifyAnswer('q1', 'readable')
    db.put(clarifyDraftKey(ROUND), 'not json')
    expect((await readClarifyRows(ROUND)).draftArray).toBeNull()
    db.put(clarifyDraftKey(ROUND), JSON.stringify([{ questionId: 'q2' }, answer]))
    expect((await readClarifyRows(ROUND)).draftArray).toEqual([answer])
  })

  test('a browser without IndexedDB never kept anything; one that cannot open it may have', async () => {
    const db = installMemoryIndexedDb()
    const opensAgain = db.failOpening()
    await expect(readClarifyRows(ROUND)).rejects.toThrow('clarify draft storage unavailable')
    await expect(changeClarifyRows(ROUND, { add: [first] })).rejects.toThrow(
      'clarify draft storage unavailable',
    )
    opensAgain()
    expect(await readClarifyRows(ROUND)).toEqual(NOTHING)

    vi.stubGlobal('indexedDB', undefined)
    resetDraftDbForTest()
    expect(await readClarifyRows(ROUND)).toEqual(NOTHING)
    await expect(changeClarifyRows(ROUND, { add: [first] })).rejects.toThrow(
      'clarify draft storage unavailable',
    )
  })

  test('reads and writes that fail in the middle reject', async () => {
    const db = installMemoryIndexedDb()
    await changeClarifyRows(ROUND, { add: [first] })
    for (const key of [clarifyDraftKey(ROUND), unconfirmedRowKey(ROUND, first.id)]) {
      const readable = db.failReads(key)
      await expect(readClarifyRows(ROUND), key).rejects.toThrow()
      readable()
    }
    const readable = db.failReads(unconfirmedRowKey(ROUND, first.id))
    await expect(changeClarifyRows(ROUND, { add: [second], refuse: [first.id] })).rejects.toThrow()
    readable()
    expect(await readClarifyRows(ROUND)).toEqual({ ...NOTHING, rows: [first] })
  })

  test('the list of what an older version left does not contain rows', async () => {
    const db = installMemoryIndexedDb()
    const left = [clarifyAnswer('q1', 'left')]
    db.put(clarifyDraftKey(ROUND), JSON.stringify(left))
    await changeClarifyRows(ROUND, { add: [first] })
    expect(await listClarifyDrafts()).toEqual([{ key: clarifyDraftKey(ROUND), answers: left }])
    expect(await getClarifyDraft(ROUND)).toEqual(left)
  })

  test('clearing everything clears the rows as well', async () => {
    const db = installMemoryIndexedDb()
    db.put(clarifyDraftKey(ROUND), JSON.stringify([first.answer]))
    db.put('review:somebody', 'a review comment', 'review-drafts')
    await changeClarifyRows(ROUND, { add: [first, second] })
    expect(db.entries()).toHaveLength(3)
    await clearAllClarifyDrafts()
    await db.settled()
    expect(db.entries()).toEqual([])
    expect(db.entries('review-drafts')).toHaveLength(1)
  })
})

describe('RFC-750 T — the in-memory IndexedDB these cases stand on', () => {
  type Outcome = 'complete' | 'abort'

  /** A transaction whose requests are asked for at once, as the stores do it. */
  async function transact(
    mode: IDBTransactionMode,
    ask: (store: IDBObjectStore, tx: IDBTransaction) => void,
  ): Promise<{ outcome: Outcome; error: DOMException | null }> {
    const db = await openDraftDb()
    if (db === null) throw new Error('the database did not open')
    return new Promise((resolve) => {
      const tx = db.transaction(STORE, mode)
      tx.oncomplete = () => resolve({ outcome: 'complete', error: tx.error })
      tx.onabort = () => resolve({ outcome: 'abort', error: tx.error })
      ask(tx.objectStore(STORE), tx)
    })
  }
  const write = (key: string, value: string) =>
    transact('readwrite', (store) => void store.put(value, key))

  test('its contents outlive the connection', async () => {
    const db = installMemoryIndexedDb()
    await write('a', '1')
    const before = await openDraftDb()
    resetDraftDbForTest()
    const after = await openDraftDb()
    expect(after).not.toBe(before)
    expect(db.entries()).toEqual([['a', '1']])
    const read: unknown[] = []
    await transact('readonly', (store) => {
      const request = store.get('a')
      request.onsuccess = () => read.push(request.result)
    })
    expect(read).toEqual(['1'])
  })

  test('a transaction sees its own changes, others see them once it has completed', async () => {
    const db = installMemoryIndexedDb()
    db.put('a', 'old')
    const seen: unknown[] = []
    const held = db.holdNextWrite()
    const writing = transact('readwrite', (store) => {
      store.put('new', 'a')
      store.delete('b')
      const request = store.get('a')
      request.onsuccess = () => seen.push(request.result, db.get('a'))
    })
    await db.settled()
    expect(seen).toEqual(['new', 'old'])
    expect(db.finished).toEqual([])
    held.release()
    expect(await writing).toEqual({ outcome: 'complete', error: null })
    expect(db.entries()).toEqual([['a', 'new']])
  })

  test('writes wait for each other, and a read waits for the write before it', async () => {
    const db = installMemoryIndexedDb()
    const held = db.holdNextWrite()
    const read: unknown[] = []
    const all = [
      write('a', '1'),
      transact('readonly', (store) => {
        const request = store.get('a')
        request.onsuccess = () => read.push(request.result)
      }),
      write('a', '2'),
    ]
    await db.settled()
    expect(read).toEqual([])
    expect(db.finished).toEqual([])
    held.release()
    await Promise.all(all)
    expect(read).toEqual(['1'])
    expect(db.finished.map(({ mode }) => mode)).toEqual(['readwrite', 'readonly', 'readwrite'])
    expect(db.get('a')).toBe('2')
  })

  test('a write that fails leaves nothing behind and tells the transaction only', async () => {
    const db = installMemoryIndexedDb()
    db.put('a', 'old')
    const errors: string[] = []
    const twoWrites = (store: IDBObjectStore, tx: IDBTransaction) => {
      for (const key of ['a', 'b']) {
        const request = store.put('new', key)
        request.onerror = () => errors.push('request')
      }
      tx.onerror = () => errors.push('transaction')
    }
    db.failNextWrite()
    const failed = await transact('readwrite', twoWrites)
    expect(failed.outcome).toBe('abort')
    expect(failed.error?.name).toBe('QuotaExceededError')
    expect(errors).toEqual([])
    expect(db.entries()).toEqual([['a', 'old']])

    // Only that one.
    expect((await transact('readwrite', twoWrites)).outcome).toBe('complete')

    const worksAgain = db.failWrites()
    expect((await write('c', '1')).outcome).toBe('abort')
    expect((await write('c', '1')).outcome).toBe('abort')
    worksAgain()
    expect((await write('c', '1')).outcome).toBe('complete')

    const held = db.holdNextWrite()
    const writing = write('d', '1')
    held.fail()
    expect((await writing).outcome).toBe('abort')
    expect(db.get('d')).toBeUndefined()
  })

  test('a read that fails tells its request, then the transaction, and then aborts it', async () => {
    const db = installMemoryIndexedDb()
    db.put('a', '1')
    db.put('b', '2')
    const heard: string[] = []
    const readBoth = (store: IDBObjectStore, tx: IDBTransaction) => {
      for (const key of ['a', 'b']) {
        const request = store.get(key)
        request.onsuccess = () => heard.push(`${key}: ${String(request.result)}`)
        request.onerror = () => heard.push(`${key}: ${request.error?.name}`)
      }
      tx.onerror = () => heard.push(`transaction, its own error: ${tx.error?.name}`)
    }
    const readable = db.failReads('a')
    const failed = await transact('readonly', readBoth)
    expect(failed.outcome).toBe('abort')
    expect(heard).toEqual([
      'a: UnknownError',
      'transaction, its own error: undefined',
      'b: AbortError',
      'transaction, its own error: UnknownError',
    ])
    readable()
    heard.length = 0
    expect((await transact('readonly', readBoth)).outcome).toBe('complete')
    expect(heard).toEqual(['a: 1', 'b: 2'])
  })

  test('a held read lets later writes go on and does not see them', async () => {
    const db = installMemoryIndexedDb()
    db.put('a', 'before')
    const held = db.holdNextRead()
    const seen: unknown[] = []
    const reading = transact('readonly', (store) => {
      const request = store.get('a')
      request.onsuccess = () => seen.push(request.result)
    })
    await write('a', 'after')
    expect(db.get('a')).toBe('after')
    expect(seen).toEqual([])
    held.release()
    await reading
    expect(seen).toEqual(['before'])

    const never = db.holdNextRead()
    const failing = transact('readonly', (store) => void store.get('a'))
    never.fail()
    expect((await failing).outcome).toBe('abort')
  })

  test('a cursor goes through the keys in order and only forward', async () => {
    const db = installMemoryIndexedDb()
    for (const key of ['b', 'd', 'a', 'c']) db.put(key, key.toUpperCase())
    const seen: string[] = []
    const errors: unknown[] = []
    await transact('readonly', (store) => {
      const request = store.openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (cursor === null) return
        seen.push(`${String(cursor.key)}=${String(cursor.value)}`)
        if (cursor.key === 'a') {
          try {
            cursor.continue('a')
          } catch (error) {
            errors.push((error as DOMException).name)
          }
          cursor.continue('bb')
        } else {
          cursor.continue()
        }
      }
    })
    expect(seen).toEqual(['a=A', 'c=C', 'd=D'])
    expect(errors).toEqual(['DataError'])
  })

  test('a finished transaction takes no more requests, a closed connection no more transactions', async () => {
    installMemoryIndexedDb()
    let kept: { tx: IDBTransaction; store: IDBObjectStore } | undefined
    await transact('readwrite', (store, tx) => {
      kept = { tx, store }
      store.put('1', 'a')
    })
    expect(() => kept!.store.get('a')).toThrow(DOMException)
    expect(() => kept!.tx.objectStore(STORE)).toThrow(DOMException)
    const db = await openDraftDb()
    db!.close()
    expect(() => db!.transaction(STORE, 'readonly')).toThrow(DOMException)
    // The stores notice and open another one.
    await changeClarifyRows(ROUND, { add: [first] })
    expect((await readClarifyRows(ROUND)).rows).toEqual([first])
  })
})
