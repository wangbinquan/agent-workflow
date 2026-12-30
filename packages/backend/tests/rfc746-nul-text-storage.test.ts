// RFC-746 D — what a database holds after a statement was given a text with the NUL character (U+0000).
//
// PostgreSQL refuses the character in every text parameter, so the statement that records a failed script used to fail
// itself and the task stayed "running". SQLite kept it, and the text could never be moved to PostgreSQL. Both engines
// now store `�` in its place, on every way a statement can take: through the query builder and as raw SQL, on its own,
// inside a transaction, and as the single insert that goes past the ordinary PostgreSQL client. What is stored as bytes
// stays exact.

import { expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { rawExec } from '@/platform/persistence/queryHelpers'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { inlineContentColumns } from './helpers/inlineContentColumns'

const GIVEN = '\0first\0\0second\0'
const STORED = '\ufffdfirst\ufffd\ufffdsecond\ufffd'

const event = (id: string, text = GIVEN) => ({
  id,
  actor: 'user' as const,
  kind: text,
  reason: text,
  createdAt: 1,
})

describeEachProvider('RFC-746: a text parameter with a NUL', (harness) => {
  async function stored(id: string, db: PersistenceDb | PersistenceTx = harness.db) {
    const { recoveryEvents } = tablesOf(db)
    const [row] = await db
      .select({ kind: recoveryEvents.kind, reason: recoveryEvents.reason })
      .from(recoveryEvents)
      .where(eq(recoveryEvents.id, id))
    return row
  }

  test('an insert, an update and an upsert store the replacement character', async () => {
    const { recoveryEvents } = tablesOf(harness.db)
    await harness.db.insert(recoveryEvents).values([event('one'), event('two', 'plain')])
    expect(await stored('one')).toEqual({ kind: STORED, reason: STORED })
    expect(await stored('two')).toEqual({ kind: 'plain', reason: 'plain' })

    await harness.db
      .update(recoveryEvents)
      .set({ reason: GIVEN })
      .where(eq(recoveryEvents.id, 'two'))
    expect(await stored('two')).toEqual({ kind: 'plain', reason: STORED })

    await harness.db
      .insert(recoveryEvents)
      .values(event('two', 'other'))
      .onConflictDoUpdate({ target: recoveryEvents.id, set: { kind: GIVEN } })
    expect(await stored('two')).toEqual({ kind: STORED, reason: STORED })
  })

  test('the single insert that goes past the ordinary client stores it as well', async () => {
    const { recoveryEvents } = tablesOf(harness.db)
    // PostgreSQL takes that way only after this process has written to the generation once.
    await insertOne(harness.db, recoveryEvents, event('first write', 'plain'))
    const recording = harness.recordStatements()
    await insertOne(harness.db, recoveryEvents, event('single'))
    recording.stop()
    const sent = recording.statements.map((statement) => statement.sql)
    expect(sent).toHaveLength(1)
    if (harness.capabilities.provider === 'postgresql') {
      expect(sent[0]).toContain('"agent_workflow_meta"."generations"')
    }
    expect(await stored('single')).toEqual({ kind: STORED, reason: STORED })
  })

  test('a transaction stores it, reads it back, and commits', async () => {
    await harness.session.transaction(async (tx) => {
      const { recoveryEvents } = tablesOf(tx)
      await tx.insert(recoveryEvents).values(event('in a transaction'))
      expect(await stored('in a transaction', tx)).toEqual({ kind: STORED, reason: STORED })
      // Raw SQL is a second way into the same connection.
      await rawExec(
        tx,
        sql`update recovery_events set reason = ${`raw${GIVEN}`} where id = ${'in a transaction'}`,
      )
    })
    expect(await stored('in a transaction')).toEqual({ kind: STORED, reason: `raw${STORED}` })
  })

  test('a row is found again by the text it was written with', async () => {
    // Program-written names are written and looked up in the same words; both sides are cleaned alike.
    const { recoveryEvents } = tablesOf(harness.db)
    await harness.db.insert(recoveryEvents).values(event('named'))
    const found = (text: string) =>
      harness.db
        .select({ id: recoveryEvents.id })
        .from(recoveryEvents)
        .where(eq(recoveryEvents.kind, text))
    expect(await found(GIVEN)).toEqual([{ id: 'named' }])
    expect(await found(STORED)).toEqual([{ id: 'named' }])
    expect(await found('firstsecond')).toEqual([])
  })

  test('half a character is replaced as well, and the letters beside it stay', async () => {
    // A text cut by its length can begin or end with half an emoji. PostgreSQL's driver made a replacement character of
    // it; SQLite joined it to the next character, so that a letter was lost and a wrong one stood in its place.
    const { recoveryEvents } = tablesOf(harness.db)
    const [high, low] = ['\ud83d', '\ude00']
    for (const [id, given, expected] of [
      ['at the end', `cut ${high}`, 'cut \ufffd'],
      ['at the start', `${low}abc`, '\ufffdabc'],
      ['in the middle', `a${high}b${low}c`, 'a\ufffdb\ufffdc'],
      ['the wrong way round', `${low}${high}x`, '\ufffd\ufffdx'],
      ['a whole one', `${high}${low}x`, '\u{1f600}x'],
    ] as const) {
      await harness.db.insert(recoveryEvents).values(event(id, given))
      expect([id, await stored(id)]).toEqual([id, { kind: expected, reason: expected }])
    }
  })

  test('a JSON text that nothing parses keeps the character as an escape', async () => {
    // The six characters are ordinary text. Whoever reads the value back gets what was put in.
    const { recoveryEvents } = tablesOf(harness.db)
    const beforeJson = JSON.stringify({ text: GIVEN })
    await harness.db.insert(recoveryEvents).values({ ...event('escaped', 'plain'), beforeJson })
    const [row] = await harness.db
      .select({ beforeJson: recoveryEvents.beforeJson })
      .from(recoveryEvents)
      .where(eq(recoveryEvents.id, 'escaped'))
    expect(row!.beforeJson).toBe(beforeJson)
    expect((JSON.parse(row!.beforeJson!) as { text: string }).text).toBe(GIVEN)
  })

  test('bytes with a zero in them are stored exactly', async () => {
    const { codeHistoryArchives } = tablesOf(harness.db)
    const bytes = Buffer.from(GIVEN)
    await harness.db.insert(codeHistoryArchives).values({
      id: 'bytes',
      formatVersion: 1,
      sourceContract: 'c',
      sourceGeneration: 'g',
      sourceTable: 't',
      rowCount: 1,
      rootDigest: 'd',
      createdAt: 1,
      ...inlineContentColumns(bytes, 'application/octet-stream'),
    })
    const [row] = await harness.db
      .select({ bytes: codeHistoryArchives.contentInlineBytes })
      .from(codeHistoryArchives)
      .where(eq(codeHistoryArchives.id, 'bytes'))
    expect(Buffer.from(row!.bytes!)).toEqual(bytes)
  })
})
