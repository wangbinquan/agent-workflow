// RFC-186 (audit design/workgroup-e2e-audit.md §5 F4) — an answered workgroup
// clarify used to re-inject into EVERY future host round forever: a host run has
// no node_run_outputs once its turn has settled, but the derived-aging oracle
// (isTargetNodeConsumed) only ages an entry when the target node has a done run
// WITH an output row — so host nodes never aged. Fix: a DONE top-level host run
// at id ≥ trigger is itself the produced/consumed signal for host nodes.
//
// 2026-12-27: except a run that is done without an answer. The run of a confirmation is no turn, a turn that asked back
// goes on in the next one, and a refused reply is asked for once more. Taking those for the answer lost the question:
// each run starts a new conversation, and the one that really answered was not told what it had been sent.

import { describe, expect, test } from 'bun:test'
import { isTargetNodeConsumed } from '@/modules/collaboration/application/clarify/rerunLedger'
// RFC-395 II-a: exercise the surviving production builders and constant leaf.
import {
  WORKGROUP_TURN_LEADER_NODE_ID as WG_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID as WG_MEMBER_NODE_ID,
} from '@agent-workflow/shared'

type Row = Parameters<typeof isTargetNodeConsumed>[3][number]
function run(over: Partial<Row>): Row {
  return {
    seq: Number((over.id ?? 'r5').slice(1)),
    nodeId: 'n1',
    iteration: 0,
    parentNodeRunId: null,
    status: 'done',
    supersededByReview: null,
    id: 'r5',
    ...over,
  } as Row
}

describe('RFC-186 F4 — host clarify ages without node_run_outputs', () => {
  test('a DONE leader host run at id ≥ trigger consumes the clarify (empty outputRunIds)', async () => {
    const runs = [run({ nodeId: WG_LEADER_NODE_ID, id: 'r5' })]
    expect(await isTargetNodeConsumed(WG_LEADER_NODE_ID, 0, 'r1', runs, new Set())).toBe(true)
  })

  test('a DONE member host run too', async () => {
    const runs = [run({ nodeId: WG_MEMBER_NODE_ID, id: 'r5' })]
    expect(await isTargetNodeConsumed(WG_MEMBER_NODE_ID, 0, 'r1', runs, new Set())).toBe(true)
  })

  test('a normal node STILL requires an output row (host exception does not leak)', async () => {
    const runs = [run({ nodeId: 'n1', id: 'r5' })]
    expect(await isTargetNodeConsumed('n1', 0, 'r1', runs, new Set())).toBe(false)
    expect(await isTargetNodeConsumed('n1', 0, 'r1', runs, new Set(['r5']))).toBe(true)
  })

  test('a host run before a present trigger seq does not consume', async () => {
    const runs = [
      run({ nodeId: WG_LEADER_NODE_ID, id: 'r0' }),
      run({ nodeId: WG_LEADER_NODE_ID, id: 'r1', status: 'pending' }),
    ]
    expect(await isTargetNodeConsumed(WG_LEADER_NODE_ID, 0, 'r1', runs, new Set())).toBe(false)
  })

  test('an interrupted/pending host run does not consume (only done/review-canceled)', async () => {
    for (const status of ['interrupted', 'failed', 'pending', 'running'] as const) {
      const runs = [run({ nodeId: WG_LEADER_NODE_ID, id: 'r5', status })]
      expect(await isTargetNodeConsumed(WG_LEADER_NODE_ID, 0, 'r1', runs, new Set())).toBe(false)
    }
  })

  const consumed = (
    nodeId: string,
    runs: readonly Row[],
    askedRunIds: ReadonlySet<string> = new Set(),
  ) => isTargetNodeConsumed(nodeId, 0, 'r1', runs, new Set(), askedRunIds)
  const leader = (id: string, over: Partial<Row> = {}) =>
    run({ nodeId: WG_LEADER_NODE_ID, id, shardKey: null, rerunCause: 'wg-leader-round', ...over })
  const member = (id: string, shardKey: string, over: Partial<Row> = {}) =>
    run({ nodeId: WG_MEMBER_NODE_ID, id, shardKey, rerunCause: 'wg-assignment', ...over })

  test('the run of a confirmation consumes nothing, the turn after it does', async () => {
    const runs = [
      leader('r1', { status: 'failed', rerunCause: 'cross-clarify-answer' }),
      leader('r2', { rerunCause: 'wg-gate' }),
    ]
    expect(await consumed(WG_LEADER_NODE_ID, runs)).toBe(false)
    expect(await consumed(WG_LEADER_NODE_ID, [...runs, leader('r3')])).toBe(true)
  })

  test('a turn that asked back consumes nothing, the turn that gets the answer does', async () => {
    const runs = [leader('r1', { rerunCause: 'cross-clarify-answer' })]
    expect(await consumed(WG_LEADER_NODE_ID, runs, new Set(['r1']))).toBe(false)
    runs.push(leader('r2', { rerunCause: 'clarify-answer' }))
    expect(await consumed(WG_LEADER_NODE_ID, runs, new Set(['r1']))).toBe(true)
    expect(await consumed(WG_LEADER_NODE_ID, runs, new Set(['r1', 'r2']))).toBe(false)
  })

  test('a refused reply consumes nothing, the accepted one does; another member is no matter', async () => {
    const retry = { rerunCause: 'wg-protocol-retry' }
    const refused = [member('r1', 'a'), member('r2', 'b'), member('r3', 'a', retry)]
    const running = refused.map((row) => (row.id === 'r3' ? { ...row, status: 'running' } : row))
    const shard = (rows: readonly Row[], key: string) => rows.filter((row) => row.shardKey === key)
    expect(await consumed(WG_MEMBER_NODE_ID, shard(running as Row[], 'a'))).toBe(false)
    expect(await consumed(WG_MEMBER_NODE_ID, shard(refused, 'a'))).toBe(true)
    // Unfiltered: b's run lies between a's refused reply and the run that repeats it.
    expect(
      await consumed(WG_MEMBER_NODE_ID, [
        member('r1', 'a'),
        member('r2', 'b', { status: 'running' }),
        member('r3', 'a', { ...retry, status: 'running' }),
      ]),
    ).toBe(false)
  })

  test('the inline literals match the WG_*_NODE_ID constants (leaf module avoids the import)', () => {
    expect(WG_LEADER_NODE_ID).toBe('__wg_leader__')
    expect(WG_MEMBER_NODE_ID).toBe('__wg_member__')
  })
})
