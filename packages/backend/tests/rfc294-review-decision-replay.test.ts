// RFC-294 AC-16 (plan §7.1, row "rollback and replay") — a review decision that loses its first write race.
//
// Why this file exists: the 2026-12-22 review of RFC-294 (F58) found no test that makes a review decision meet a
// transaction conflict, and none that compares its result with a decision that succeeded at once: the review decision
// goldens (RFC-685) record undisturbed decisions and decisions that lost to a concurrent writer, never a replay.
//
// The entry is `POST /api/reviews/:nodeRunId/decision`. One retryable conflict is raised at a named write
// (`helpers/transactionFaults.ts`), so the first attempt is known to have reached it. What follows differs per engine,
// and both are locked here:
//   SQLite      the session replays the whole callback inside the same request.
//   PostgreSQL  an ordinary transaction is not replayed by the session: the request fails, nothing of it is left, and
//               the caller sends the same request again.
// Either way the end must be the end of a decision that never met a conflict: every row of the database, the lists a
// user reads, the frames and signals announced after the commit, and the receipt.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { comparableRows, comparableValue, databaseRows } from './helpers/comparableWorlds'
import { describeEachProvider } from './helpers/eachProvider'
import { openReviewDecisionWorld } from './helpers/reviewDecisionWorld'
import { openFaultedDatabase, refuseWrite, type WriteTarget } from './helpers/transactionFaults'

// A case takes seconds on PostgreSQL, and the push gate runs a file with Bun's default of five per test.
setDefaultTimeout(120_000)

const DECISIONS = {
  approved: { decision: 'approved' },
  rejected: { decision: 'rejected', rejectReason: 'start over' },
  iterated: {
    decision: 'iterated',
    comments: [{ commentText: 'tighten this', anchorRequest: { quote: 'body' } }],
  },
} as const

/** Where the first attempt is refused. */
const WRITE_POINTS = {
  'the operation record': { table: 'collaboration_gate_operations', verb: 'insert' },
  'the document archive': { table: 'doc_versions', verb: 'update' },
  // The deliveries of the decision's events: rows, rerun, receipt and events are all written by then.
  'the last write': { table: 'committed_event_deliveries', verb: 'insert' },
} as const satisfies Record<string, WriteTarget>
const CONFLICTS: readonly Readonly<{
  decision: keyof typeof DECISIONS
  point: keyof typeof WRITE_POINTS
  returnDecision?: true
}>[] = [
  { decision: 'approved', point: 'the last write' },
  { decision: 'rejected', point: 'the last write' },
  { decision: 'iterated', point: 'the last write' },
  { decision: 'iterated', point: 'the document archive' },
  { decision: 'approved', point: 'the operation record' },
  // A review that returns its decision writes one more output port, composed inside the transaction.
  { decision: 'approved', point: 'the last write', returnDecision: true },
]
type Ids = Readonly<{ taskId: string; docId: string }>

const INTERNAL_ERROR = { ok: false, code: 'internal-error', message: 'internal server error' }

describeEachProvider(
  'RFC-294 AC-16: a review decision that loses its first write race',
  (harness) => {
    const provider = () => harness.capabilities.provider

    for (const { decision, point, returnDecision } of CONFLICTS) {
      const body = DECISIONS[decision]
      const target = WRITE_POINTS[point]
      const mode = returnDecision === undefined ? '' : ' (returned to the workflow)'
      test(`${decision}${mode}, refused once at ${point}: ends exactly like a decision that succeeded at once`, async () => {
        const control = await openReviewDecisionWorld(harness.database(1), { returnDecision })
        const world = await openReviewDecisionWorld(harness, { returnDecision })
        const conflict = await refuseWrite(harness, target, 1)
        try {
          const undisturbed = await control.decide(body, 'decide-once')
          expect(undisturbed.status).toBe(200)

          const before = await databaseRows(harness)
          let reply = await world.decide(body, 'decide-once')
          if (provider() === 'postgresql') {
            // No session-level retry: the conflict reaches the caller, and nothing of the attempt is left or announced.
            expect(reply).toEqual({ status: 500, body: INTERNAL_ERROR })
            expect(await databaseRows(harness)).toEqual(before)
            expect(world.frames).toEqual([])
            expect(world.signals).toEqual([])
            reply = await world.decide(body, 'decide-once')
          }
          expect(await conflict.refusals()).toBe(1)

          expect(comparableValue(reply)).toEqual(comparableValue(undisturbed))
          expect(reply.body.receipt).toMatchObject({ replayed: false })
          expect(comparableRows(await databaseRows(harness))).toEqual(
            comparableRows(await databaseRows(harness.database(1))),
          )
          expect(comparableValue(await world.lists())).toEqual(
            comparableValue(await control.lists()),
          )
          expect(comparableValue(world.frames)).toEqual(comparableValue(control.frames))
          expect(world.frames.length).toBeGreaterThan(0)
          expect(comparableValue(world.signals)).toEqual(comparableValue(control.signals))
          expect(world.signals.length).toBeGreaterThan(0)
        } finally {
          await conflict.end()
          await world.close()
          await control.close()
        }
      })
    }

    // What the decision depends on moves after its first attempt was rolled back and before the next attempt begins.
    // SQLite replays the call with what its preparation captured, so the re-check in the transaction refuses it. On
    // PostgreSQL the caller sends the request again: it must be judged like a first request on the new state.
    for (const [change, { statement, replayRefusal }] of Object.entries({
      'the task was canceled': {
        statement: (ids: Ids) => `UPDATE tasks SET status = 'canceled' WHERE id = '${ids.taskId}'`,
        replayRefusal: 'task-terminal',
      },
      'the document was decided': {
        statement: (ids: Ids) =>
          `UPDATE doc_versions SET decision = 'approved' WHERE id = '${ids.docId}'`,
        replayRefusal: 'review-decision-conflict',
      },
      'the task revision moved': {
        statement: (ids: Ids) =>
          `UPDATE tasks SET lifecycle_event_revision = lifecycle_event_revision + 1 WHERE id = '${ids.taskId}'`,
        replayRefusal: 'concurrent-task-transition',
      },
    }))
      test(`${change} between the attempts: the next attempt is judged on the new state`, async () => {
        const control = await openReviewDecisionWorld(harness.database(1))
        const faulted = await openFaultedDatabase(harness)
        const world = await openReviewDecisionWorld(harness, { binding: faulted.binding })
        const conflict = await refuseWrite(harness, WRITE_POINTS['the last write'], 1)
        const changeIn = ({ round }: typeof world) =>
          statement({ taskId: round.taskId, docId: round.docVersionIds[0]! })
        try {
          await harness.database(1).executeFixtureDdl(changeIn(control))
          if (provider() === 'sqlite') {
            faulted.commitElsewhereBeforeReplay(changeIn(world))
            const reply = await world.decide(DECISIONS.iterated, 'decide-once')
            expect([reply.status, reply.body['code']]).toEqual([409, replayRefusal])
          } else {
            const refused = await world.decide(DECISIONS.iterated, 'decide-once')
            expect(refused).toEqual({ status: 500, body: INTERNAL_ERROR })
            await harness.executeFixtureDdl(changeIn(world))
            const reply = await world.decide(DECISIONS.iterated, 'decide-once')
            const first = await control.decide(DECISIONS.iterated, 'decide-once')
            expect(comparableValue(reply)).toEqual(comparableValue(first))
          }
          // The attempt that met the conflict reached its last write, and nothing of it is left.
          expect(await conflict.refusals()).toBe(1)
          expect(comparableRows(await databaseRows(harness))).toEqual(
            comparableRows(await databaseRows(harness.database(1))),
          )
          expect(comparableValue(world.frames)).toEqual(comparableValue(control.frames))
          expect(comparableValue(world.signals)).toEqual(comparableValue(control.signals))
        } finally {
          await conflict.end()
          await world.close()
          await faulted.close()
          await control.close()
        }
      })
  },
  { databaseCount: 2 },
)
