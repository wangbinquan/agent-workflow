// Replay regression (2026-12-11): a runner replays a whole transaction callback — SQLite on writer
// contention (`retrySqliteWrite` in `platform/persistence/databaseTransaction.ts`, at most three attempts),
// PostgreSQL's `serializable` on 40001 / 40P01 — and a rolled-back attempt must leave nothing behind.
// RFC-693's design gate (observation O1) found the terminal gate sweep counting into variables declared
// outside its callback: a replayed sweep reported its rounds twice and committed a node-status event that
// listed every canceled run twice (golden S05 recorded it on SQLite). A scan of every callback found the
// same shape in the content GC tally, the CrewStation boot recovery's handed-off effects and the review
// decision's meta port.
//
// This file drives the sweep through a runner that replays its callback once. The structural judgement for
// every callback in the backend is the `outerAccumulations` ledger (`tests/architecture/transactionEffects.ts`,
// controls in `rfc653-transaction-effects.test.ts`, live scan in `rfc629-shared-program-guards.test.ts`).
import { describe, expect, test } from 'bun:test'
import { sweepTerminalHumanGates } from '@/modules/collaboration/application/humanGateTerminalSweep'
import type {
  HumanGateTerminalSweepDependencies,
  HumanGateTerminalSweepSession,
} from '@/modules/collaboration/application/ports/humanGateTerminalSweep'
import type { HumanGateTaskNodeStatusesRequest } from '@/modules/task-execution/public/participants'

const eventRef = (id: string) =>
  ({
    eventId: id,
    payloadDigest: `digest-${id}`,
    producer: 'task-execution',
    family: 'task-lifecycle',
    aggregate: { kind: 'task', id: 'task-1', seq: 1 },
    eventGroupId: `group-${id}`,
    eventGroupOrdinal: 0,
    deliveryMode: 'dispatchable',
    producerEpoch: 1,
  }) as const

/**
 * The sweep over two self rounds and one cross round (each round's clarify run cancels) plus one task gate run,
 * on a runner that replays the callback once: the first attempt runs to its end and is rolled back (its value
 * discarded), the second commits.
 */
function replayedSweep(attemptsPerTransaction: number) {
  const appended: HumanGateTaskNodeStatusesRequest[] = []
  const published: (readonly unknown[])[] = []
  let attempts = 0
  const session = (): HumanGateTerminalSweepSession => ({
    openRounds: async () => [
      { id: 'round-1', kind: 'self', intermediaryNodeId: 'n1', intermediaryNodeRunId: 'run-1' },
      { id: 'round-2', kind: 'cross', intermediaryNodeId: 'n2', intermediaryNodeRunId: 'run-2' },
      { id: 'round-3', kind: 'self', intermediaryNodeId: 'n3', intermediaryNodeRunId: 'run-3' },
    ],
    humanGate: () => ({
      cancelClarifyRun: async () => true,
      cancelTaskGateRuns: async () => [{ nodeRunId: 'gate-run', nodeId: 'gate' }],
    }),
    transitionRound: async () => true,
    appendNodeStatusEvent: async (input) => {
      appended.push(input)
      return eventRef(`event-${appended.length}`)
    },
  })
  const dependencies: HumanGateTerminalSweepDependencies = {
    async transaction(body) {
      for (let attempt = 1; attempt < attemptsPerTransaction; attempt += 1) {
        attempts += 1
        await body(session()) // rolled back: nothing it returned or wrote survives
      }
      attempts += 1
      return await body(session())
    },
    publishAfterCommit: async (refs) => {
      published.push([...refs])
      return true
    },
  }
  return { dependencies, appended, published, attempts: () => attempts }
}

const EXPECTED = {
  sealedSelfRounds: 2,
  abandonedCrossRounds: 1,
  canceledRuns: [
    { nodeRunId: 'run-1', nodeId: 'n1' },
    { nodeRunId: 'run-2', nodeId: 'n2' },
    { nodeRunId: 'run-3', nodeId: 'n3' },
    { nodeRunId: 'gate-run', nodeId: 'gate' },
  ],
}

describe('a replayed transaction callback counts only the committed attempt (terminal gate sweep)', () => {
  test.each([1, 2, 3])(
    'with %i attempt(s) the result and the committed event list every round and run once',
    async (attemptsPerTransaction) => {
      const sweep = replayedSweep(attemptsPerTransaction)
      const result = await sweepTerminalHumanGates(sweep.dependencies, {
        taskId: 'task-1',
        cause: 'task-canceled',
        now: 1_780_000_000_000,
      })
      expect(sweep.attempts()).toBe(attemptsPerTransaction)
      expect(result).toEqual(EXPECTED)
      // Every attempt appended its event (the rolled-back ones were discarded with their transaction); the
      // committed one is the last and names each canceled run once.
      expect(sweep.appended).toHaveLength(attemptsPerTransaction)
      expect(sweep.appended.at(-1)!.nodeChanges.map((change) => change.nodeRunId)).toEqual([
        'run-1',
        'run-2',
        'run-3',
        'gate-run',
      ])
      // Only the committed attempt's event is published, once, after the runner returns.
      expect(sweep.published).toEqual([[eventRef(`event-${attemptsPerTransaction}`)]])
    },
  )
})
