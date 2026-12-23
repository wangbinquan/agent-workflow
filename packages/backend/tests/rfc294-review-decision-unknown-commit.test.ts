// RFC-294 AC-16 (plan §7.1, row "unknown commit outcome") — a review decision whose COMMIT was never acknowledged.
//
// Why this file exists: the suites replay an idempotency key after a decision that answered normally; the 2026-12-22
// review of RFC-294 (F58) found none that loses the acknowledgement, and none for the moment in which the outcome cannot
// be looked up. The entry is `POST /api/reviews/:nodeRunId/decision`; the loss is made at the engine boundary
// (`helpers/transactionFaults.ts`): on PostgreSQL a proxy lets the server commit and drops its answer, on SQLite the
// driver raises an I/O error after the COMMIT it ran.
//
// What the caller sees when the commit happened and when it did not is the same internal error. So the reply may claim
// neither, and only the same key can settle it: it returns the original receipt when the decision is on record, decides
// when it is not, and writes nothing while the record cannot be read.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { asc, eq } from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { drainCommittedEventDeliveriesForTests } from './helpers/committedEventHarness'
import { comparableRows, comparableValue, databaseRows } from './helpers/comparableWorlds'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { openReviewDecisionWorld } from './helpers/reviewDecisionWorld'
import { openFaultedDatabase, type LostCommit } from './helpers/transactionFaults'

// A case takes seconds on PostgreSQL, and the push gate runs a file with Bun's default of five per test.
setDefaultTimeout(120_000)

const DECISION = {
  decision: 'iterated',
  comments: [{ commentText: 'tighten this', anchorRequest: { quote: 'body' } }],
}
const KEY = 'decide-once'
/** The record a decision is recognized by: its transaction is the one that inserts it. */
const DECISION_RECORD = { table: 'collaboration_gate_operations', verb: 'insert' } as const
/** Neither "decided" nor "rolled back". */
const UNKNOWN = {
  status: 500,
  body: { ok: false, code: 'internal-error', message: 'internal server error' },
}

async function decisionRecords(harness: ProviderDatabaseHarness, taskId: string) {
  const { collaborationGateOperations } = tablesOf(harness.db)
  const rows = await harness.db
    .select()
    .from(collaborationGateOperations)
    .where(eq(collaborationGateOperations.taskId, taskId))
    .orderBy(asc(collaborationGateOperations.id))
  return rows.filter((row) => row.operationKind === 'decide')
}
async function deliveryStates(harness: ProviderDatabaseHarness): Promise<Record<string, number>> {
  const { committedEventDeliveries } = tablesOf(harness.db)
  const counts: Record<string, number> = {}
  for (const { state } of await harness.db
    .select({ state: committedEventDeliveries.state })
    .from(committedEventDeliveries))
    counts[state] = (counts[state] ?? 0) + 1
  return counts
}

describeEachProvider(
  'RFC-294 AC-16: a review decision whose commit outcome is unknown',
  (harness) => {
    async function worlds(how: LostCommit) {
      const control = await openReviewDecisionWorld(harness.database(1))
      const undisturbed = await control.decide(DECISION, KEY)
      expect(undisturbed.status).toBe(200)
      const faulted = await openFaultedDatabase(harness)
      const world = await openReviewDecisionWorld(harness, { binding: faulted.binding })
      const before = await databaseRows(harness)
      faulted.loseCommitOf(DECISION_RECORD, how)
      return {
        control,
        undisturbed,
        faulted,
        world,
        before,
        async close() {
          await world.close()
          await faulted.close()
          await control.close()
        },
      }
    }

    test('committed, acknowledgement lost: the same key returns the original receipt, and there is one decision', async () => {
      const w = await worlds('committed, acknowledgement lost')
      try {
        expect(await w.world.decide(DECISION, KEY)).toEqual(UNKNOWN)
        expect(w.faulted.lost()).toBe(1)
        // The decision is on record, and nobody was told: the frames are a hint that may be lost.
        const [record, ...others] = await decisionRecords(harness, w.world.round.taskId)
        expect(others).toEqual([])
        expect(record).toMatchObject({ idempotencyKey: KEY, state: 'completed' })
        expect(w.world.frames).toEqual([])
        expect(w.world.signals).toEqual([])
        const committed = await databaseRows(harness)
        expect(comparableRows(committed)).toEqual(
          comparableRows(await databaseRows(harness.database(1))),
        )

        const replay = await w.world.decide(DECISION, KEY)
        expect(replay.status).toBe(200)
        expect(replay.body.receipt).toMatchObject({ operationId: record!.id, replayed: true })
        const { receipt: original, ...rest } = w.undisturbed.body
        expect(comparableValue(replay.body)).toEqual(
          comparableValue({ ...rest, receipt: { ...original, replayed: true } }),
        )
        // The same key does not carry another decision either.
        const other = await w.world.decide({ decision: 'approved' }, KEY)
        expect([other.status, other.body['code']]).toEqual([409, 'human-gate-idempotency-conflict'])
        expect(await databaseRows(harness)).toEqual(committed)

        // What the decision owes its durable consumers is delivered once, as after an acknowledged commit.
        for (const database of [harness, harness.database(1)])
          await drainCommittedEventDeliveriesForTests(database.db)
        expect(Object.keys(await deliveryStates(harness))).toEqual(['accepted'])
        expect(comparableRows(await databaseRows(harness))).toEqual(
          comparableRows(await databaseRows(harness.database(1))),
        )
      } finally {
        await w.close()
      }
    })

    test('the record cannot be read for the moment: no success, no "rolled back", no second write', async () => {
      const w = await worlds('committed, acknowledgement lost')
      try {
        expect(await w.world.decide(DECISION, KEY)).toEqual(UNKNOWN)
        const [record] = await decisionRecords(harness, w.world.round.taskId)
        const committed = await databaseRows(harness)

        const readableAgain = w.faulted.failReadsOf(DECISION_RECORD.table)
        const sent = w.faulted.dispatched.length
        expect(await w.world.decide(DECISION, KEY)).toEqual(UNKNOWN)
        const statements = w.faulted.dispatched.slice(sent)
        // The lookup was tried and failed; a write was possible and none was sent.
        expect(statements.some((statement) => statement.failedWith !== undefined)).toBe(true)
        expect(statements.filter(({ sql }) => /^\s*(?:insert|update|delete)\b/i.test(sql))).toEqual(
          [],
        )
        expect(await databaseRows(harness)).toEqual(committed)

        readableAgain()
        const replay = await w.world.decide(DECISION, KEY)
        expect(replay.status).toBe(200)
        expect(replay.body.receipt).toMatchObject({ operationId: record!.id, replayed: true })
        expect(await databaseRows(harness)).toEqual(committed)
      } finally {
        await w.close()
      }
    })

    test('the connection was lost before COMMIT: the caller sees the same error, and the same key decides once', async () => {
      const w = await worlds('connection lost before COMMIT')
      try {
        expect(await w.world.decide(DECISION, KEY)).toEqual(UNKNOWN)
        expect(w.faulted.lost()).toBe(1)
        expect(await databaseRows(harness)).toEqual(w.before)
        expect(w.world.frames).toEqual([])
        expect(w.world.signals).toEqual([])

        const reply = await w.world.decide(DECISION, KEY)
        expect(reply.body.receipt).toMatchObject({ replayed: false })
        expect(comparableValue(reply)).toEqual(comparableValue(w.undisturbed))
        expect(comparableRows(await databaseRows(harness))).toEqual(
          comparableRows(await databaseRows(harness.database(1))),
        )
        expect(comparableValue(w.world.frames)).toEqual(comparableValue(w.control.frames))
      } finally {
        await w.close()
      }
    })
  },
  { databaseCount: 2 },
)
