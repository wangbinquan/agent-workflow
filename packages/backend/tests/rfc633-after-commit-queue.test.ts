// RFC-633 D8 (design/RFC-633-observability-complete-live-statistics/design.md §2.3, §15 D8) —
// the per-transaction after-commit queue of `platform/persistence/databaseTransaction.ts`.
//
// Why this test exists: the write sites that tell the statistics projection "these facts changed"
// (`platform/contracts/processFactChanges.ts`) sit inside transactions their callers own — a node
// run minted, a node-run status CAS, a clarify round reopened. Announcing the change at the write
// would let the projection read a state that is still uncommitted (it reads on another
// connection) or that is about to roll back, and then clear its mark on stale facts. So the
// announcement is queued on the transaction: it runs once the OUTERMOST transaction commits, and
// it is dropped when the transaction rolls back or an attempt is replayed (SQLite writer
// contention, PostgreSQL serialization failure). These cases lock exactly that, on both engines.
import { expect, test } from 'bun:test'

import {
  databaseTransactionIsActive,
  queueAfterCommit,
} from '@/platform/persistence/databaseTransaction'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'

/** A failure each engine's own transaction primitive replays (SQLite BUSY / PostgreSQL 40001). */
function replayableFailure(exclusive: boolean): Error {
  return exclusive
    ? Object.assign(new Error('database is locked'), { name: 'SQLiteError', code: 'SQLITE_BUSY' })
    : Object.assign(new Error('could not serialize access'), { code: '40001' })
}

describeEachProvider('RFC-633 D8 after-commit queue', (harness) => {
  test('outside a transaction the callback runs right away', () => {
    const log: string[] = []
    queueAfterCommit(harness.db, () => log.push('ran'))
    expect(log).toEqual(['ran'])
  })

  test('inside a transaction it runs once, after the commit, before the transaction call returns', async () => {
    const log: string[] = []
    const result = await harness.session.transaction(async (tx) => {
      queueAfterCommit(tx, () => log.push('after-commit'))
      log.push('body')
      // Not yet: the transaction is still open.
      expect(log).toEqual(['body'])
      return 'ok'
    })
    log.push('returned')
    expect(result).toBe('ok')
    expect(log).toEqual(['body', 'after-commit', 'returned'])
  })

  test('the callback runs outside the transaction it was queued on', async () => {
    const seen: boolean[] = []
    await harness.session.transaction(async (tx) => {
      queueAfterCommit(tx, () => seen.push(databaseTransactionIsActive(tx)))
      seen.push(databaseTransactionIsActive(tx))
    })
    expect(seen).toEqual([true, false])
  })

  test('a rolled-back transaction drops its queue', async () => {
    const log: string[] = []
    await expect(
      harness.session.transaction(async (tx) => {
        queueAfterCommit(tx, () => log.push('must not run'))
        throw new Error('roll back')
      }),
    ).rejects.toThrow('roll back')
    expect(log).toEqual([])
    // The next transaction starts with an empty queue of its own.
    await harness.session.transaction(async (tx) => {
      queueAfterCommit(tx, () => log.push('second'))
    })
    expect(log).toEqual(['second'])
  })

  test('a nested transaction joins the outermost: its callbacks wait for the outer commit', async () => {
    const log: string[] = []
    await harness.session.transaction(async (outer) => {
      await harness.session.transaction(async (inner) => {
        queueAfterCommit(inner, () => log.push('inner'))
      })
      // The inner call returned, but nothing committed yet.
      expect(log).toEqual([])
      queueAfterCommit(outer, () => log.push('outer'))
    })
    expect(log).toEqual(['inner', 'outer'])
  })

  test('a nested transaction rolled back with its outer one drops everything', async () => {
    const log: string[] = []
    await expect(
      harness.session.transaction(async () => {
        await harness.session.transaction(async (inner) => {
          queueAfterCommit(inner, () => log.push('inner'))
        })
        throw new Error('outer fails')
      }),
    ).rejects.toThrow('outer fails')
    expect(log).toEqual([])
  })

  test('the client handle inside the transaction queues on that transaction too', async () => {
    const log: string[] = []
    await harness.session.transaction(async () => {
      queueAfterCommit(harness.db, () => log.push('by client'))
      expect(log).toEqual([])
    })
    expect(log).toEqual(['by client'])
  })

  test('callbacks run in order; one that throws neither fails the commit nor stops the rest', async () => {
    const log: string[] = []
    const result = await harness.session.transaction(async (tx) => {
      queueAfterCommit(tx, () => log.push('first'))
      queueAfterCommit(tx, () => {
        throw new Error('callback fails')
      })
      queueAfterCommit(tx, () => log.push('third'))
      return 'committed'
    })
    expect(result).toBe('committed')
    expect(log).toEqual(['first', 'third'])
  })

  test('serializable and snapshotRead transactions run their queues after commit too', async () => {
    const log: string[] = []
    await harness.session.serializable(async (tx) => {
      queueAfterCommit(tx, () => log.push('serializable'))
      expect(log).toEqual([])
    })
    await harness.session.snapshotRead(async (tx) => {
      queueAfterCommit(tx, () => log.push('snapshot'))
      expect(log).toEqual(['serializable'])
    })
    expect(log).toEqual(['serializable', 'snapshot'])
  })

  test('a replayed attempt drops its own queue: only the committed attempt is announced', async () => {
    const exclusive = harness.capabilities.isolation === 'exclusive'
    const log: string[] = []
    let attempts = 0
    const body = async (tx: PersistenceTx): Promise<void> => {
      attempts += 1
      const attempt = attempts
      queueAfterCommit(tx, () => log.push(`attempt-${attempt}`))
      if (attempt === 1) throw replayableFailure(exclusive)
    }
    // SQLite replays a writer-contention failure of the whole transaction; PostgreSQL replays a
    // serialization failure of a serializable one. Each engine is driven through its own replay.
    if (exclusive) await harness.session.transaction(body)
    else await harness.session.serializable(body)
    expect(attempts).toBe(2)
    expect(log).toEqual(['attempt-2'])
  })

  test('a callback queued from a callback runs right away (the transaction is gone)', async () => {
    const log: string[] = []
    await harness.session.transaction(async (tx) => {
      queueAfterCommit(tx, () => {
        log.push('outer callback')
        queueAfterCommit(tx, () => log.push('nested callback'))
      })
    })
    expect(log).toEqual(['outer callback', 'nested callback'])
  })

  test('an object no provider constructed has no transaction: the callback runs right away', () => {
    const log: string[] = []
    queueAfterCommit({}, () => log.push('ran'))
    expect(log).toEqual(['ran'])
  })
})
