// RFC-683 (RFC-294 S15 batch 5a) — the durable clarify dispatch merge, as a pure domain rule.
//
// Why this file exists: RFC-683 moved `mergeDurableDispatchResult` verbatim from HEAD da32c89e7's
// `infrastructure/clarify/autoDispatch.ts` into `domain/clarifyDispatchMerge.ts`. The design gate's mutation sweep found
// that reversing its output order (M17) was caught only by the boundary guard's source text: no behaviour scenario
// replays a decision with two or more reruns. The merge is now a pure function, so its contract is asserted here
// directly: reruns merged by node run and ordered by node run id, every id list sorted, a durable event's question that
// is stamped dispatched moves out of the deferred list, an unstamped one is deferred once with its effective home, and
// events of other types are ignored.
import { describe, expect, test } from 'bun:test'
import {
  mergeDurableDispatchResult,
  type ClarifyDispatchEntryState,
  type ClarifyDispatchResult,
} from '@/modules/collaboration/domain/clarifyDispatchMerge'
import type { CollaborationCommittedV1 } from '@/modules/collaboration/domain/collaborationCommittedEvent'

const DEFERRED_REASON = 'durable clarify dispatch remains deferred and will be retried'

/** The merge reads only an event's type, its question ids and its reruns; the rest of the envelope is not needed. */
function dispatchEvent(
  questionIds: readonly string[],
  reruns: readonly { nodeRunId: string; nodeId: string; entryIds: readonly string[] }[],
): CollaborationCommittedV1 {
  return {
    type: 'collaboration.question-dispatch-committed.v1',
    payload: { questionIds, reruns },
  } as unknown as CollaborationCommittedV1
}

function entry(
  id: string,
  dispatchedAt: number | null,
  homes: { defaultTargetNodeId?: string | null; overrideTargetNodeId?: string | null } = {},
): ClarifyDispatchEntryState {
  return {
    id,
    defaultTargetNodeId: homes.defaultTargetNodeId ?? null,
    overrideTargetNodeId: homes.overrideTargetNodeId ?? null,
    dispatchedAt,
  }
}

const EMPTY: ClarifyDispatchResult = { reruns: [], dispatchedEntryIds: [], deferred: [] }

describe('RFC-683 durable clarify dispatch merge (domain/clarifyDispatchMerge.ts)', () => {
  test('reruns are merged by node run and ordered by node run id; entry ids are sorted inside each rerun', () => {
    const local: ClarifyDispatchResult = {
      reruns: [
        { targetNodeId: 'designer', nodeRunId: 'RUN-C', entryIds: ['E9', 'E3'] },
        { targetNodeId: 'asker', nodeRunId: 'RUN-A', entryIds: ['E5'] },
      ],
      dispatchedEntryIds: [],
      deferred: [],
    }
    const merged = mergeDurableDispatchResult(
      local,
      [
        dispatchEvent(
          [],
          [
            { nodeRunId: 'RUN-B', nodeId: 'reviewer', entryIds: ['E7', 'E1'] },
            { nodeRunId: 'RUN-C', nodeId: 'designer', entryIds: ['E3', 'E2'] },
          ],
        ),
      ],
      [],
    )
    expect(merged.reruns).toEqual([
      { targetNodeId: 'asker', nodeRunId: 'RUN-A', entryIds: ['E5'] },
      { targetNodeId: 'reviewer', nodeRunId: 'RUN-B', entryIds: ['E1', 'E7'] },
      { targetNodeId: 'designer', nodeRunId: 'RUN-C', entryIds: ['E2', 'E3', 'E9'] },
    ])
  })

  test('a durable question stamped dispatched leaves the deferred list; the lists come back sorted', () => {
    const local: ClarifyDispatchResult = {
      reruns: [],
      dispatchedEntryIds: ['Q3', 'Q1'],
      deferred: [
        { entryId: 'Q4', homeNodeId: 'home-4', reason: 'local' },
        { entryId: 'Q2', homeNodeId: 'home-2', reason: 'local' },
      ],
    }
    const merged = mergeDurableDispatchResult(
      local,
      [dispatchEvent(['Q2'], [])],
      [entry('Q2', 1_000, { defaultTargetNodeId: 'home-2' })],
    )
    expect(merged.dispatchedEntryIds).toEqual(['Q1', 'Q2', 'Q3'])
    expect(merged.deferred).toEqual([{ entryId: 'Q4', homeNodeId: 'home-4', reason: 'local' }])
  })

  test('an unstamped durable question is deferred once, at its effective home (override, then default, then none)', () => {
    const merged = mergeDurableDispatchResult(
      {
        reruns: [],
        dispatchedEntryIds: [],
        deferred: [{ entryId: 'Q1', homeNodeId: 'kept', reason: 'local' }],
      },
      [dispatchEvent(['Q3', 'Q1', 'Q2', 'Q4', 'Q-unknown'], [])],
      [
        entry('Q1', null, { defaultTargetNodeId: 'other' }),
        entry('Q2', null, { defaultTargetNodeId: 'graph', overrideTargetNodeId: 'override' }),
        entry('Q3', null, { defaultTargetNodeId: 'graph' }),
        entry('Q4', null),
      ],
    )
    expect(merged.deferred).toEqual([
      { entryId: 'Q1', homeNodeId: 'kept', reason: 'local' },
      { entryId: 'Q2', homeNodeId: 'override', reason: DEFERRED_REASON },
      { entryId: 'Q3', homeNodeId: 'graph', reason: DEFERRED_REASON },
      { entryId: 'Q4', homeNodeId: '', reason: DEFERRED_REASON },
    ])
    expect(merged.dispatchedEntryIds).toEqual([])
  })

  test('events of other types are ignored; nothing durable leaves the local result as it was, sorted', () => {
    const other = {
      type: 'collaboration.human-gate-decision-committed.v1',
      payload: {
        questionIds: ['Q9'],
        reruns: [{ nodeRunId: 'RUN-Z', nodeId: 'z', entryIds: ['Q9'] }],
      },
    } as unknown as CollaborationCommittedV1
    expect(mergeDurableDispatchResult(EMPTY, [other], [entry('Q9', null)])).toEqual(EMPTY)
    expect(
      mergeDurableDispatchResult(
        {
          reruns: [{ targetNodeId: 't', nodeRunId: 'RUN-A', entryIds: ['E2', 'E1'] }],
          dispatchedEntryIds: ['E2', 'E1'],
          deferred: [],
        },
        [],
        [],
      ),
    ).toEqual({
      reruns: [{ targetNodeId: 't', nodeRunId: 'RUN-A', entryIds: ['E1', 'E2'] }],
      dispatchedEntryIds: ['E1', 'E2'],
      deferred: [],
    })
  })
})
