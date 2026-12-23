// RFC-093 (audit S-10, WP-7) — a SQLite write transaction is atomic.
//
// What this locks in:
//   1. A business transaction (`databaseSessionFor(db).transaction`, RFC-359)
//      commits its body atomically and hands the body's value back.
//   2. A throw anywhere in the body rolls back EVERYTHING (the property the
//      old `db.transaction(async …)` form silently lacked — see the behavior
//      proof in scheduler-audit-s10-async-transaction-decorative.test.ts).
//   3. Red/green contrast for the review.ts three-step retire sequence
//      (delete comments → flip decision → stamp provenance): a step-3 failure
//      leaves steps 1-2 fully rolled back. The async-form half-commit
//      counterpart is locked in the S-10 behavior-proof file; the two files
//      cross-reference each other.
//   4. nativeTransactionSync, the synchronous transaction that installs a
//      SQLite baseline, refuses an asynchronous body: a smuggled promise
//      throws loudly AND rolls back, and the type system rejects async
//      callbacks outright (@ts-expect-error).
//
// Nesting, bystanders and queueing of the business transaction are in
// rfc359-database-transaction.test.ts.

import { inheritDatabaseHandle } from '@/platform/persistence/sessionTables'
import { schemaFixtureDb } from './helpers/schemaFixture'
import { insertOne } from '@/platform/persistence/singleInsert'
import { queryRows, rawExec } from '@/platform/persistence/queryHelpers'
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { eq, sql } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { databaseSessionFor } from '../src/platform/persistence/databaseTransaction'
import { nativeTransactionSync } from '../src/platform/persistence/sqlite/txSync'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'

const docs = sqliteTable('docs', {
  id: integer('id').primaryKey(),
  decision: text('decision').notNull(),
  consumed: text('consumed'),
})
const comments = sqliteTable('comments', {
  id: integer('id').primaryKey(),
  docId: integer('doc_id').notNull(),
  body: text('body').notNull(),
})

function makeDb(): { raw: Database; db: DbClient } {
  const raw = new Database(':memory:')
  raw.exec(
    'CREATE TABLE docs (id INTEGER PRIMARY KEY, decision TEXT NOT NULL, consumed TEXT);' +
      'CREATE TABLE comments (id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL, body TEXT NOT NULL);',
  )
  // The schemaless drizzle instance is structurally compatible with DbClient
  // for transaction purposes; the cast keeps the test self-contained instead
  // of dragging the full app schema in.
  return { raw, db: inheritDatabaseHandle(drizzle(raw), schemaFixtureDb()) as unknown as DbClient }
}

describe('RFC-093 — a business transaction on SQLite', () => {
  test('commits its body atomically and returns its value', async () => {
    const { db } = makeDb()
    const out = await databaseSessionFor(db).transaction(async (tx) => {
      await insertOne(tx, docs, { id: 1, decision: 'pending' })
      await insertOne(tx, comments, { id: 1, docId: 1, body: 'c1' })
      return (await tx.select().from(docs)).length
    })
    expect(out).toBe(1)
    expect(queryRows(db.select().from(comments))).toHaveLength(1)
  })

  test('a throw mid-body rolls back every prior statement', async () => {
    const { db } = makeDb()
    insertOne(db, docs, { id: 1, decision: 'pending' })
    await expect(
      databaseSessionFor(db).transaction(async (tx) => {
        await tx.update(docs).set({ decision: 'superseded' }).where(eq(docs.id, 1))
        await insertOne(tx, comments, { id: 9, docId: 1, body: 'orphan' })
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(queryRows(db.select().from(docs))[0]!.decision).toBe('pending')
    expect(queryRows(db.select().from(comments))).toHaveLength(0)
  })

  test('review.ts three-step retire sequence: step-3 failure rolls steps 1-2 back (green half of the S-10 contrast)', async () => {
    // Mirror of the review retire sequence (delete stale comments → flip pending
    // doc_versions to superseded → stamp consumed provenance). The RED half —
    // the async form COMMITting step 1-2 despite a step-3 throw — is locked in
    // scheduler-audit-s10-async-transaction-decorative.test.ts (behavior
    // proof layer).
    const { db } = makeDb()
    insertOne(db, docs, { id: 1, decision: 'pending', consumed: null })
    insertOne(db, comments, { id: 1, docId: 1, body: 'anchored' })

    await expect(
      databaseSessionFor(db).transaction(async (tx) => {
        const stale = await tx
          .select({ id: docs.id })
          .from(docs)
          .where(eq(docs.decision, 'pending'))
        for (const s of stale) {
          await tx.delete(comments).where(eq(comments.docId, s.id))
        }
        await tx.update(docs).set({ decision: 'superseded' }).where(eq(docs.decision, 'pending'))
        // Step 3 (provenance stamp) fails — e.g. malformed SQL / constraint.
        await rawExec(tx, sql`UPDATE no_such_table SET x = 1`)
      }),
    ).rejects.toThrow('no_such_table')

    // Atomicity: the anchored comment survives and the decision is untouched.
    expect(queryRows(db.select().from(comments))).toHaveLength(1)
    expect(queryRows(db.select().from(docs))[0]!.decision).toBe('pending')
  })
})

describe('native installation transaction primitive', () => {
  test('commits values, rolls back DDL and rejects a smuggled thenable before commit', () => {
    const raw = new Database(':memory:')
    try {
      expect(
        nativeTransactionSync(raw, () => {
          raw.exec('CREATE TABLE baseline_test(value INTEGER NOT NULL)')
          raw.exec('INSERT INTO baseline_test VALUES (7)')
          return 7
        }),
      ).toBe(7)
      expect(() =>
        nativeTransactionSync(raw, () => {
          raw.exec('UPDATE baseline_test SET value = 9')
          raw.exec('CREATE TABLE rolled_back(value TEXT)')
          throw new Error('installation failed')
        }),
      ).toThrow('installation failed')
      expect(raw.query('SELECT value FROM baseline_test').all()).toEqual([{ value: 7 }])
      expect(raw.query("SELECT name FROM sqlite_master WHERE name='rolled_back'").all()).toEqual([])
      const smuggled = (() => {
        raw.exec('UPDATE baseline_test SET value = 11')
        return Promise.resolve('too late')
      }) as unknown as () => never
      expect(() => nativeTransactionSync(raw, smuggled)).toThrow('callback returned a Promise')
      expect(raw.query('SELECT value FROM baseline_test').all()).toEqual([{ value: 7 }])
      expect(raw.inTransaction).toBe(false)
    } finally {
      raw.close()
    }
  })

  test('native callback type rejects asynchronous installation work', () => {
    const raw = new Database(':memory:')
    try {
      void (() => {
        // @ts-expect-error native installation requires a synchronous body.
        nativeTransactionSync(raw, async () => 1)
      })
    } finally {
      raw.close()
    }
  })
})
