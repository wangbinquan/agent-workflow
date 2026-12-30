import type { projectNodeRunReadFacts } from '@/modules/task-execution/infrastructure/nodeRunSnapshot'
// Target fixture mint order; missing seq is covered only by conversion/rejection tests.
let fixtureRunSequence = 0
// RFC-133 (design/RFC-133-dispatch-queued-run-obligation) — the QUEUED-entry「run 义务」matrix.
//
// Live deadlock (2026-07-02, task 01KWFZRQFPZFQQEM8JTCHQMGP5 "QMGP5"): the in-flight gate judged a
// dispatched-but-unbound entry (`trigger_run_id NULL`, reassigned to the never-run downstream node
// agent_1k2ftd) unconditionally OPEN, so every later batch dispatch touching that node 409'd with
// task-question-node-dispatch-in-flight. The node could only ever run AFTER the asking node got
// those very answers → circular wait; the gate's "dispatch after done+output" exit was unsatisfiable.
//
// New contract (isDispatchedEntryConsumed, in-flight, trigger NULL):
//   open ⟺ (a) the effective target has a RUN OBLIGATION — a top-level run with status !== 'done'
//            (same bar as openImmediateRounds' in-flight scan), OR
//          (b) the caller mints an ALIEN cause class there (`mintCause` given and ≠ the entry's own
//            causeClassForEntry — Codex design-gate P2: releasing it would bind the entry into that
//            alien-cause rerun, collapsing the §5.2.12 cause serialization).
//   'revivable' (borrow oracle) is UNCHANGED: queued → open, unconditionally.
//
// These are pure unit tests on the exported oracle; the gate integration (dispatchTaskQuestions /
// quick-finalize) is covered in rfc133-dispatch-queued-deadlock.test.ts.

import type { PersistenceTables } from '@/platform/persistence/sessionTables'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'bun:test'

import {
  causeClassForEntry,
  isDispatchedEntryConsumed,
} from '@/modules/collaboration/application/clarify/rerunLedger'
import {
  buildBatchShardKey,
  buildMsgShardKey,
  type NodeRunStatus,
  type RunLineageView,
} from '@agent-workflow/shared'

type NodeRunRow = ReturnType<typeof projectNodeRunReadFacts>
type TaskQuestionRow = PersistenceTables['taskQuestions']['$inferSelect']

const TARGET = 'agent_target'

function mkRun(over: Partial<NodeRunRow>): NodeRunRow {
  return {
    containerRunId: null,
    shardKey: null,
    consumedUpstreamRunsJson: null,
    supersededByReview: null,
    wrapperProgressJson: null,
    mergeState: null,

    seq: ++fixtureRunSequence,
    id: 'run',
    nodeId: TARGET,
    iteration: 0,
    parentNodeRunId: null,
    rerunCause: null,
    status: 'done',
    ...over,
  } as NodeRunRow
}

function mkLineage(over: Partial<RunLineageView>): RunLineageView {
  return {
    seq: ++fixtureRunSequence,
    id: 'h1',
    nodeId: TARGET,
    iteration: 0,
    loopIter: 0,
    rerunCause: 'clarify-answer',
    status: 'done',
    hasOutput: false,
    startedAt: 1,
    parentNodeRunId: null,
    shardKey: null, // RFC-172b T1
    ...over,
  }
}

type EntryPick = Pick<
  TaskQuestionRow,
  'triggerRunId' | 'defaultTargetNodeId' | 'overrideTargetNodeId' | 'roleKind' | 'sourceKind'
>

function queued(over: Partial<EntryPick> = {}): EntryPick {
  return {
    triggerRunId: null,
    defaultTargetNodeId: TARGET,
    overrideTargetNodeId: null,
    roleKind: 'self',
    sourceKind: 'self',
    ...over,
  }
}

const NO_LINEAGE: RunLineageView[] = []

describe('RFC-133 queued run-obligation matrix — isDispatchedEntryConsumed (in-flight)', () => {
  test('case 1: target has ZERO runs (never-run downstream) → consumed (released); revivable stays open', async () => {
    expect(await isDispatchedEntryConsumed(queued(), [], NO_LINEAGE, 'in-flight')).toBe(true)
    expect(await isDispatchedEntryConsumed(queued(), [], NO_LINEAGE, 'revivable')).toBe(false)
  })

  test('case 2: target all top-level runs done (with and without output) → released', async () => {
    const doneNoOutput = [mkRun({ id: 'r1', status: 'done' })]
    expect(await isDispatchedEntryConsumed(queued(), doneNoOutput, NO_LINEAGE, 'in-flight')).toBe(
      true,
    )
    // output presence is irrelevant to the queued branch (it keys on run STATUS only) — the
    // done-run case releases either way; multi-done history too.
    const multiDone = [mkRun({ id: 'r1' }), mkRun({ id: 'r2' })]
    expect(await isDispatchedEntryConsumed(queued(), multiDone, NO_LINEAGE, 'in-flight')).toBe(true)
  })

  test('case 3: target has a pending / running top-level run → still open (double-mint guard)', async () => {
    for (const status of ['pending', 'running'] as const) {
      const runs = [mkRun({ id: 'r1', status: 'done' }), mkRun({ id: 'r2', status })]
      expect(await isDispatchedEntryConsumed(queued(), runs, NO_LINEAGE, 'in-flight')).toBe(false)
    }
  })

  test('case 4: target has a failed / canceled / interrupted run → still open (revivable rerun)', async () => {
    for (const status of ['failed', 'canceled', 'interrupted'] as const) {
      const runs = [mkRun({ id: 'r1', status })]
      expect(await isDispatchedEntryConsumed(queued(), runs, NO_LINEAGE, 'in-flight')).toBe(false)
    }
  })

  test('case 5: only a WRAPPER CHILD run (parentNodeRunId set) is non-done → released (top-level only)', async () => {
    const runs = [
      mkRun({ id: 'parent', status: 'done' }),
      mkRun({ id: 'child', status: 'running', parentNodeRunId: 'parent' }),
    ]
    expect(await isDispatchedEntryConsumed(queued(), runs, NO_LINEAGE, 'in-flight')).toBe(true)
  })

  test('case 5b: a non-done run on ANOTHER node does not block this target', async () => {
    const runs = [mkRun({ id: 'other', nodeId: 'agent_other', status: 'running' })]
    expect(await isDispatchedEntryConsumed(queued(), runs, NO_LINEAGE, 'in-flight')).toBe(true)
  })

  // RFC-172 (route 2, S1): the optional shardKey scopes the run-obligation scan. Concurrent
  // workgroup members share the one __wg_member__ node (TARGET), separated only by
  // node_runs.shard_key — a SIBLING shard's in-flight run must not keep THIS shard's queued entry
  // open (P1-2). The param MUST default to undefined = node-wide (golden-lock; cases 1–5b above
  // call without it and stay green).
  test('RFC-172 case 6: shardKey scopes run-obligation — sibling shard does not obligate, same shard does', async () => {
    const siblingRunning = [mkRun({ id: 'r-b', status: 'running', shardKey: 'shard-B' })]
    // node-wide (no shardKey arg): the running run obligates → open (today's behavior)
    expect(await isDispatchedEntryConsumed(queued(), siblingRunning, NO_LINEAGE, 'in-flight')).toBe(
      false,
    )
    // scoped to shard-A: the sibling shard-B run is filtered out → no obligation → consumed
    expect(
      await isDispatchedEntryConsumed(
        queued(),
        siblingRunning,
        NO_LINEAGE,
        'in-flight',
        undefined,
        'shard-A',
      ),
    ).toBe(true)
    // scoped to shard-A: a SAME-shard running run still obligates → open
    const sameRunning = [mkRun({ id: 'r-a', status: 'running', shardKey: 'shard-A' })]
    expect(
      await isDispatchedEntryConsumed(
        queued(),
        sameRunning,
        NO_LINEAGE,
        'in-flight',
        undefined,
        'shard-A',
      ),
    ).toBe(false)
  })

  test('case 6: effective target NULL (data anomaly) → conservative open', async () => {
    const e = queued({ defaultTargetNodeId: null, overrideTargetNodeId: null })
    expect(await isDispatchedEntryConsumed(e, [], NO_LINEAGE, 'in-flight')).toBe(false)
  })

  test('case 6b: override target wins — obligation is scanned on the OVERRIDE node', async () => {
    const e = queued({ defaultTargetNodeId: 'agent_origin', overrideTargetNodeId: TARGET })
    const busyOverride = [mkRun({ id: 'r1', status: 'running' })]
    expect(await isDispatchedEntryConsumed(e, busyOverride, NO_LINEAGE, 'in-flight')).toBe(false)
    const busyOriginOnly = [mkRun({ id: 'r1', nodeId: 'agent_origin', status: 'running' })]
    expect(await isDispatchedEntryConsumed(e, busyOriginOnly, NO_LINEAGE, 'in-flight')).toBe(true)
  })

  test('case 7 (Codex P2): alien mintCause blocks a queued entry even with no run obligation; same cause rides', async () => {
    // designer entry, caller mints 'clarify-answer' → alien → open.
    const designer = queued({ roleKind: 'designer' })
    expect(
      await isDispatchedEntryConsumed(designer, [], NO_LINEAGE, 'in-flight', 'clarify-answer'),
    ).toBe(false)
    // self entry, caller mints 'clarify-answer' → same cause → released (rides the mint).
    expect(
      await isDispatchedEntryConsumed(queued(), [], NO_LINEAGE, 'in-flight', 'clarify-answer'),
    ).toBe(true)
    // questioner entry vs designer mint → alien → open.
    const questioner = queued({ roleKind: 'questioner' })
    expect(
      await isDispatchedEntryConsumed(
        questioner,
        [],
        NO_LINEAGE,
        'in-flight',
        'cross-clarify-answer',
      ),
    ).toBe(false)
    // revivable ignores mintCause entirely (borrow unchanged).
    expect(
      await isDispatchedEntryConsumed(designer, [], NO_LINEAGE, 'revivable', 'clarify-answer'),
    ).toBe(false)
  })

  test('case 8: bound branches — done±output consumed in BOTH modes (RFC-139) / failed handler / GC anchor ignore mintCause', async () => {
    const bound: EntryPick = { ...queued(), triggerRunId: 'h1' }
    const doneRuns = [mkRun({ id: 'h1', rerunCause: 'clarify-answer', status: 'done' })]
    const doneNoOut = [mkLineage({ id: 'h1', hasOutput: false })]
    expect(
      await isDispatchedEntryConsumed(
        bound,
        doneRuns,
        doneNoOut,
        'in-flight',
        'cross-clarify-answer',
      ),
    ).toBe(true)
    // RFC-139 flip: done-no-output = consumed in 'revivable' too. The old `false` locked the
    // RFC-127 "keeps borrowing the same handler" relic — consumerless since RFC-131 T4 de-borrow;
    // keeping it open made the ledger permanent (a clarify-ask never becomes done+output) and
    // deterministically killed the next round's rerun on task-question-borrow-ledger-conflict
    // (task QMGP5). Full matrix: rfc139-clarify-ask-closes-ledger.test.ts.
    expect(await isDispatchedEntryConsumed(bound, doneRuns, doneNoOut, 'revivable')).toBe(true)
    const doneOut = [mkLineage({ id: 'h1', hasOutput: true })]
    expect(await isDispatchedEntryConsumed(bound, doneRuns, doneOut, 'revivable')).toBe(true)
    const failedRuns = [mkRun({ id: 'h1', rerunCause: 'clarify-answer', status: 'failed' })]
    const failedLineage = [mkLineage({ id: 'h1', status: 'failed' })]
    expect(await isDispatchedEntryConsumed(bound, failedRuns, failedLineage, 'in-flight')).toBe(
      false,
    )
    const gone: EntryPick = { ...queued(), triggerRunId: 'gone' }
    expect(await isDispatchedEntryConsumed(gone, doneRuns, doneNoOut, 'in-flight')).toBe(false)
  })
})

// 2026-12-30: a member of a workgroup asks two questions in a turn on a message, the first one is answered and sent, and
// the turn that goes on with it fails. Nothing runs such a turn again (it holds no card), so waiting for it refused the
// second answer for good, while the group waited for just that answer.
describe('a failed turn of a workgroup member on a message owes no rerun', () => {
  const MEMBER = '__wg_member__'
  const ON_A_MESSAGE = buildMsgShardKey('anna', '01M')

  /** Whether the next answer for the same asker may be sent, after a turn that got the first one has come to this. */
  const nextMayBeSent = async (
    turn: { nodeId?: string; shardKey?: string | null; status: NodeRunStatus },
    { bound, scoped = true }: { bound: boolean; scoped?: boolean },
  ): Promise<boolean> => {
    const { nodeId = MEMBER, shardKey = ON_A_MESSAGE, status } = turn
    const run = { id: 'h1', nodeId, shardKey, status, rerunCause: 'clarify-answer' }
    return await isDispatchedEntryConsumed(
      queued({ defaultTargetNodeId: nodeId, triggerRunId: bound ? 'h1' : null }),
      [mkRun(run)],
      [mkLineage(run)],
      'in-flight',
      'clarify-answer',
      scoped ? shardKey : undefined,
    )
  }

  // The turn takes the answer when it starts: one that has not come that far leaves the answer unbound.
  for (const bound of [true, false]) {
    const taken = bound ? 'the turn had taken the answer' : 'the turn had not taken the answer yet'

    test(`it has failed: the next answer may be sent (${taken})`, async () => {
      expect(await nextMayBeSent({ status: 'failed' }, { bound })).toBe(true)
    })

    test(`in any other state but done it keeps the next answer waiting (${taken})`, async () => {
      for (const status of ['pending', 'running', 'interrupted', 'canceled'] as const)
        expect([status, await nextMayBeSent({ status }, { bound })]).toEqual([status, false])
    })

    test(`any other failed run keeps the next answer waiting, as before (${taken})`, async () => {
      for (const other of [
        { shardKey: 'one-card' },
        { shardKey: buildBatchShardKey('anna', ['one', 'two']) },
        { nodeId: '__wg_leader__', shardKey: null },
        // Only by its name like a turn on a message.
        { nodeId: TARGET, shardKey: ON_A_MESSAGE },
      ])
        expect([other, await nextMayBeSent({ ...other, status: 'failed' }, { bound })]).toEqual([
          other,
          false,
        ])
    })
  }

  test('the engine repeats it by itself: the next answer waits for the repeat, not for the first try', async () => {
    const first = { id: 'h1', nodeId: MEMBER, shardKey: ON_A_MESSAGE, status: 'failed' } as const
    for (const bound of [true, false])
      for (const status of ['running', 'interrupted', 'failed', 'done'] as const) {
        const runs = [
          { ...first, rerunCause: 'clarify-answer' },
          { ...first, id: 'h2', status, rerunCause: 'wg-protocol-retry' },
        ]
        const mayBeSent = await isDispatchedEntryConsumed(
          queued({ defaultTargetNodeId: MEMBER, triggerRunId: bound ? 'h1' : null }),
          runs.map(mkRun),
          runs.map(mkLineage),
          'in-flight',
          'clarify-answer',
          ON_A_MESSAGE,
        )
        const over = status === 'failed' || status === 'done'
        expect([bound, status, mayBeSent]).toEqual([bound, status, over])
      }
  })

  test('it was cut short, and the run that took its place has failed: the next answer may be sent', async () => {
    const turn = { nodeId: MEMBER, shardKey: ON_A_MESSAGE, rerunCause: 'clarify-answer' } as const
    const [cutShort, failed] = [
      { ...turn, id: 'h1', status: 'interrupted' },
      { ...turn, id: 'h2', status: 'failed' },
    ] as const
    const ofAnother = { ...failed, shardKey: buildMsgShardKey('bob', '01M') }
    for (const triggerRunId of ['h1', null])
      for (const [next, over] of [
        [failed, true],
        [ofAnother, false],
      ] as const) {
        const runs = [cutShort, next]
        const mayBeSent = await isDispatchedEntryConsumed(
          queued({ defaultTargetNodeId: MEMBER, triggerRunId }),
          runs.map(mkRun),
          runs.map(mkLineage),
          'in-flight',
          'clarify-answer',
          ON_A_MESSAGE,
        )
        expect([triggerRunId, next.shardKey, mayBeSent]).toEqual([
          triggerRunId,
          next.shardKey,
          over,
        ])
      }
  })

  test('asked about the whole node, it counts as open: the newest run there may be the one of another member', async () => {
    expect(await nextMayBeSent({ status: 'failed' }, { bound: true, scoped: false })).toBe(false)
  })

  test('the borrow side still counts it as open', async () => {
    const run = { id: 'h1', nodeId: MEMBER, shardKey: ON_A_MESSAGE, status: 'failed' } as const
    const entry = queued({ defaultTargetNodeId: MEMBER, triggerRunId: 'h1' })
    expect(
      await isDispatchedEntryConsumed(
        entry,
        [mkRun(run)],
        [mkLineage(run)],
        'revivable',
        undefined,
        ON_A_MESSAGE,
      ),
    ).toBe(false)
  })
})

describe('RFC-133 causeClassForEntry — single shared definition', () => {
  test('role → cause class mapping', () => {
    expect(causeClassForEntry({ roleKind: 'self', sourceKind: 'self' })).toBe('clarify-answer')
    expect(causeClassForEntry({ roleKind: 'questioner', sourceKind: 'cross' })).toBe(
      'cross-clarify-questioner-rerun',
    )
    expect(causeClassForEntry({ roleKind: 'designer', sourceKind: 'cross' })).toBe(
      'cross-clarify-answer',
    )
  })

  test('grep guard: taskQuestionDispatch has NO private causeClassForEntry definition left', async () => {
    const src = await Bun.file(
      fileURLToPath(
        new URL(
          // RFC-689: the question dispatch moved to collaboration's application layer.
          '../src/modules/collaboration/application/questions/questionDispatch.ts',
          import.meta.url,
        ),
      ),
    ).text()
    expect(src).not.toMatch(/function causeClassForEntry/)
    expect(src).toContain('causeClassForEntry,')
  })
})
