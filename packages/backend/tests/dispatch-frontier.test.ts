import type { projectNodeRunReadFacts } from '@/modules/task-execution/infrastructure/nodeRunSnapshot'
// Target fixture mint order; missing seq is covered only by conversion/rejection tests.
let fixtureRunSequence = 0
// RFC-076 PR-A — trim-B dispatch predicates (isDispatchable / wrapperHasFreshInnerWork).
//
// These lock the much-reviewed (3 adversarial rounds) corrections to the
// original full-B sketch. Pure-function locks in the style of freshness.test.ts.
// If any goes red, re-read design/RFC-076-…/design.md §3 + the round-2/3 reports.
//
// RFC-095 (audit S-22) flipped the `canceled` half of the old combined
// "canceled / running → NOT dispatchable" case: a plain canceled row is now a
// REVIVAL signal (same N1 class as failed/interrupted — task-cancel keeps the
// worktree; retryNode on a canceled task is a designed UI flow). Only a
// review-supersede row (superseded_by_review column non-null, RFC-145)
// stays parked — see design/RFC-095-scope-outcome-exhaustive/design.md §1.

import { describe, expect, test } from 'bun:test'
import type { NodeKind, WorkflowDefinition } from '@agent-workflow/shared'
// RFC-409: the frontier rules moved to engine/scope/frontierRules.ts; the definition-only wrapper
// graph to domain/wrapperGraph.ts.
import {
  isDispatchable,
  leavesHalfAChange,
  waitForFollowers,
  waitsForNoAnswer,
  wrapperHasFreshInnerWork,
  wrapperRevivalEvidence,
} from '../src/modules/task-execution/engine/scope/frontierRules'
import {
  wrapperExternalUpstreamSources,
  wrapperInnerDescendants,
} from '../src/modules/task-execution/domain/wrapperGraph'
import { runsByPlace } from '../src/modules/task-execution/domain/runsByPlace'
import { encodeWrapperProgress } from '../src/modules/task-execution/domain/wrapperProgress'

type Row = ReturnType<typeof projectNodeRunReadFacts>

function run(over: Partial<Row>): Row {
  return {
    seq: ++fixtureRunSequence,
    parentNodeRunId: null,
    shardKey: null,
    supersededByReview: null,
    mergeState: null,

    id: '01R',
    nodeId: 'n',
    iteration: 0,
    status: 'done',
    // RFC-095: the canceled branch reads errorMessage (supersede-marker guard);
    // default to the DB's null so helper-built rows behave like real rows.
    errorMessage: null,
    consumedUpstreamRunsJson: null,
    wrapperProgressJson: null,
    // RFC-354: top scope unless a fixture places the row in a generation's frame.
    containerRunId: null,
    ...over,
  } as unknown as Row
}
function doneRow(id: string): Row {
  return {
    seq: ++fixtureRunSequence,
    parentNodeRunId: null,
    containerRunId: null,
    shardKey: null,
    consumedUpstreamRunsJson: null,
    supersededByReview: null,
    wrapperProgressJson: null,
    mergeState: null,
    id,
    status: 'done',
  } as unknown as Row
}
const NO_FRESH = new Map<string, Row>()
// A row whose consumed map is empty is ALWAYS fresh (isNodeRunFresh B1).
const FRESH_DONE = run({ status: 'done', consumedUpstreamRunsJson: null })
// done but stale: consumed an OLD upstream run while the upstream advanced.
const STALE_DONE = run({
  status: 'done',
  consumedUpstreamRunsJson: JSON.stringify({ up: '01OLD' }),
})
const STALE_FRESHEST = new Map<string, Row>([['up', doneRow('01NEW')]])

// Minimal WorkflowDefinition: only .nodes (id/kind/nodeIds) is read.
function def(nodes: Array<{ id: string; kind: NodeKind; nodeIds?: string[] }>): WorkflowDefinition {
  return { nodes, edges: [] } as unknown as WorkflowDefinition
}

describe('RFC-076 PR-A — isDispatchable (trim-B status gate)', () => {
  const emptyDef = def([{ id: 'n', kind: 'agent-single' }])

  test('never-ran (undefined) → dispatchable', async () => {
    expect(await isDispatchable(undefined, 'agent-single', NO_FRESH, [], emptyDef)).toBe(true)
  })
  test('pending → dispatchable (out-of-band mint / placeholder)', async () => {
    expect(
      await isDispatchable(run({ status: 'pending' }), 'agent-single', NO_FRESH, [], emptyDef),
    ).toBe(true)
  })
  test('done ∧ fresh → NOT dispatchable', async () => {
    expect(await isDispatchable(FRESH_DONE, 'agent-single', NO_FRESH, [], emptyDef)).toBe(false)
  })
  test('done ∧ stale → dispatchable (stale-done re-run)', async () => {
    expect(await isDispatchable(STALE_DONE, 'agent-single', STALE_FRESHEST, [], emptyDef)).toBe(
      true,
    )
  })

  // N1 — the critical reversal: failed/interrupted are the resume/retry signal.
  test('failed → dispatchable (resume/retry re-mint signal, N1)', async () => {
    expect(
      await isDispatchable(run({ status: 'failed' }), 'agent-single', NO_FRESH, [], emptyDef),
    ).toBe(true)
  })
  test('interrupted → dispatchable (daemon-restart resume, N1)', async () => {
    expect(
      await isDispatchable(run({ status: 'interrupted' }), 'agent-single', NO_FRESH, [], emptyDef),
    ).toBe(true)
  })

  // HIGH-2 — exhausted (loop-max) is a true terminal, NOT dispatchable.
  test('exhausted → NOT dispatchable (loop-max true terminal, HIGH-2)', async () => {
    expect(
      await isDispatchable(run({ status: 'exhausted' }), 'wrapper-loop', NO_FRESH, [], emptyDef),
    ).toBe(false)
  })
  // RFC-095 (audit S-22) — the canceled flip: a plain canceled row joins the
  // N1 revival class (failed/interrupted). Execution was externally cut short;
  // retryNode→runTask on a canceled task must be able to re-mint the sibling
  // canceled rows instead of stranding them in the S-12 no-bucket black hole.
  test('canceled WITHOUT supersede marker → dispatchable (revival signal, RFC-095 S-22)', async () => {
    expect(
      await isDispatchable(
        run({ status: 'canceled', errorMessage: null }),
        'agent-single',
        NO_FRESH,
        [],
        emptyDef,
      ),
    ).toBe(true)
    // 'aborted by signal' is what the runner stamps on a task-cancel kill —
    // an ordinary cancellation, NOT a supersede marker.
    expect(
      await isDispatchable(
        run({ status: 'canceled', errorMessage: 'aborted by signal' }),
        'agent-single',
        NO_FRESH,
        [],
        emptyDef,
      ),
    ).toBe(true)
  })
  // EXCEPT inside the review-supersede await window: submitReviewDecision flips
  // the old author row to canceled (errorMessage = marker) BEFORE minting the
  // pending rerun — dispatching the marker row there would run the agent
  // without its review context. The marker row stays parked forever; the rerun
  // row (fresh ULID) carries the revival.
  test('canceled WITH review-supersede marker → NOT dispatchable (supersede window stays parked)', async () => {
    expect(
      await isDispatchable(
        run({
          status: 'canceled',
          supersededByReview: 'iterated',
          errorMessage: 'superseded-by-review-iterated: superseded by review decision',
        }),
        'agent-single',
        NO_FRESH,
        [],
        emptyDef,
      ),
    ).toBe(false)
  })
  test('running → NOT dispatchable (in flight)', async () => {
    expect(
      await isDispatchable(run({ status: 'running' }), 'agent-single', NO_FRESH, [], emptyDef),
    ).toBe(false)
  })

  // C2 — a FRESH leaf parked node never re-dispatches (the round-1 busy-loop
  // fix); the `run` helper defaults consumed=null ⇒ always fresh.
  test('FRESH leaf awaiting_human (clarify) → NOT dispatchable (C2)', async () => {
    expect(
      await isDispatchable(run({ status: 'awaiting_human' }), 'clarify', NO_FRESH, [], emptyDef),
    ).toBe(false)
  })
  test('FRESH leaf awaiting_review (review) → NOT dispatchable (C2)', async () => {
    expect(
      await isDispatchable(run({ status: 'awaiting_review' }), 'review', NO_FRESH, [], emptyDef),
    ).toBe(false)
  })

  // RFC-076 S8/S11 fix — a STALE parked leaf (consumed an upstream run that has
  // since advanced) MUST re-dispatch, symmetric with stale `done`. Otherwise
  // approving a review built on an obsolete upstream re-reviews on next entry.
  // `dispatchedThisInvocation` (N3, in deriveFrontier) bounds the re-run to once.
  test('STALE leaf awaiting_review → dispatchable (re-park against fresh upstream, S8/S11)', async () => {
    const staleParked = run({
      status: 'awaiting_review',
      consumedUpstreamRunsJson: JSON.stringify({ up: '01OLD' }),
    })
    expect(await isDispatchable(staleParked, 'review', STALE_FRESHEST, [], emptyDef)).toBe(true)
  })
  test('STALE leaf awaiting_human → dispatchable (symmetry with stale done)', async () => {
    const staleParked = run({
      status: 'awaiting_human',
      consumedUpstreamRunsJson: JSON.stringify({ up: '01OLD' }),
    })
    expect(await isDispatchable(staleParked, 'clarify', STALE_FRESHEST, [], emptyDef)).toBe(true)
  })

  // N2 — wrapper awaiting_* is a resume anchor, dispatchable iff inner has fresh work.
  test('wrapper-loop awaiting_human WITH fresh inner pending → dispatchable (N2)', async () => {
    const wrapDef = def([
      { id: 'lw', kind: 'wrapper-loop', nodeIds: ['inner_agent'] },
      { id: 'inner_agent', kind: 'agent-single' },
    ])
    const wrapperRow = run({
      nodeId: 'lw',
      status: 'awaiting_human',
      iteration: 0,
      wrapperProgressJson: encodeWrapperProgress({ kind: 'loop', iteration: 2, phase: 'awaiting' }),
    })
    // RFC-354: the inner rerun is a MEMBER of the wrapper generation (its
    // frame is the wrapper row), at whatever round the loop is on.
    const rows = [
      wrapperRow,
      run({
        id: '01P',
        nodeId: 'inner_agent',
        status: 'pending',
        iteration: 2,
        containerRunId: wrapperRow.id,
      }),
    ]
    expect(await isDispatchable(wrapperRow, 'wrapper-loop', NO_FRESH, rows, wrapDef)).toBe(true)
  })
  test('wrapper-loop awaiting_human WITHOUT fresh inner → NOT dispatchable (stay parked)', async () => {
    const wrapDef = def([
      { id: 'lw', kind: 'wrapper-loop', nodeIds: ['inner_agent'] },
      { id: 'inner_agent', kind: 'agent-single' },
    ])
    const wrapperRow = run({
      nodeId: 'lw',
      status: 'awaiting_human',
      iteration: 0,
      wrapperProgressJson: encodeWrapperProgress({ kind: 'loop', iteration: 2, phase: 'awaiting' }),
    })
    // inner only has a DONE row at iter 2 — no pending → user hasn't answered.
    const rows = [
      wrapperRow,
      run({
        id: '01D',
        nodeId: 'inner_agent',
        status: 'done',
        iteration: 2,
        containerRunId: wrapperRow.id,
      }),
    ]
    expect(await isDispatchable(wrapperRow, 'wrapper-loop', NO_FRESH, rows, wrapDef)).toBe(false)
  })
})

// RFC-354 — the revival scan is the wrapper generation's MEMBERSHIP: rows
// whose frame chain passes through the wrapper row, at any round and any
// nesting depth. The old "iteration window read off the progress payload"
// (HIGH-1) is gone with the depth-1 blind spot it carried.
describe('RFC-076 PR-A / RFC-354 — wrapperHasFreshInnerWork (generation membership, parked round)', () => {
  const loopDef = def([
    { id: 'lw', kind: 'wrapper-loop', nodeIds: ['a', 'c'] },
    { id: 'a', kind: 'agent-single' },
    { id: 'c', kind: 'clarify' },
  ])
  const parkedLoop = () =>
    run({
      nodeId: 'lw',
      iteration: 0, // the round of the ENCLOSING frame, not of the body
      status: 'awaiting_human',
      wrapperProgressJson: encodeWrapperProgress({ kind: 'loop', iteration: 2, phase: 'awaiting' }),
    })

  test('loop: an inner pending counts only in the round the loop parked on (progress.iteration)', async () => {
    // Rounds 0 / 1 are settled history of this generation: on revival the
    // loop re-drives round 2 only, so evidence there would park it forever
    // (audit S-3 runaway). The S-3 lock lives in
    // scheduler-audit-s03-wrapper-approve-stuck.test.ts (窗口取值规则).
    const wrapperRow = parkedLoop()
    for (const iteration of [0, 1, 2]) {
      const rows = [
        wrapperRow,
        run({
          id: '01P',
          nodeId: 'a',
          status: 'pending',
          iteration,
          containerRunId: wrapperRow.id,
        }),
      ]
      expect(await wrapperHasFreshInnerWork(wrapperRow, rows, loopDef)).toBe(iteration === 2)
    }
  })

  test('loop: an inner pending that belongs to ANOTHER generation of the same wrapper → false', async () => {
    const wrapperRow = parkedLoop()
    const rows = [
      wrapperRow,
      run({ id: '01P', nodeId: 'a', status: 'pending', iteration: 2, containerRunId: 'OTHER_GEN' }),
    ]
    expect(await wrapperHasFreshInnerWork(wrapperRow, rows, loopDef)).toBe(false)
  })

  test('loop: no inner pending anywhere → false', async () => {
    const wrapperRow = parkedLoop()
    const rows = [
      wrapperRow,
      run({ id: '01D', nodeId: 'a', status: 'done', iteration: 2, containerRunId: wrapperRow.id }),
    ]
    expect(await wrapperHasFreshInnerWork(wrapperRow, rows, loopDef)).toBe(false)
  })

  test('loop: absent / malformed progress means round 0', async () => {
    const wrapperRow = run({
      nodeId: 'lw',
      iteration: 0,
      status: 'awaiting_human',
      wrapperProgressJson: null,
    })
    const pendingAt = (iteration: number) => [
      wrapperRow,
      run({
        id: '01P',
        nodeId: 'a',
        status: 'pending',
        iteration,
        containerRunId: wrapperRow.id,
      }),
    ]
    expect(await wrapperHasFreshInnerWork(wrapperRow, pendingAt(0), loopDef)).toBe(true)
    expect(await wrapperHasFreshInnerWork(wrapperRow, pendingAt(2), loopDef)).toBe(false)
  })

  test("git: the body runs at the wrapper row's own iteration — a pending there → true; another round or generation → false", async () => {
    const gitDef = def([
      { id: 'gw', kind: 'wrapper-git', nodeIds: ['a'] },
      { id: 'a', kind: 'agent-single' },
    ])
    const wrapperRow = run({ nodeId: 'gw', iteration: 3, status: 'awaiting_review' })
    const rows = [
      wrapperRow,
      run({
        id: '01P',
        nodeId: 'a',
        status: 'pending',
        iteration: 3,
        containerRunId: wrapperRow.id,
      }),
    ]
    expect(await wrapperHasFreshInnerWork(wrapperRow, rows, gitDef)).toBe(true)
    const wrongRound = [
      wrapperRow,
      run({
        id: '01P',
        nodeId: 'a',
        status: 'pending',
        iteration: 0,
        containerRunId: wrapperRow.id,
      }),
    ]
    expect(await wrapperHasFreshInnerWork(wrapperRow, wrongRound, gitDef)).toBe(false)
    const wrong = [
      wrapperRow,
      run({ id: '01P', nodeId: 'a', status: 'pending', iteration: 3, containerRunId: 'OTHER_GEN' }),
    ]
    expect(await wrapperHasFreshInnerWork(wrapperRow, wrong, gitDef)).toBe(false)
  })

  // The depth-1 blind spot (RFC-098 §B3 revision #8) is closed: evidence born
  // inside a NESTED loop's own generation still releases the outer wrapper.
  test('nested: a pending inside the inner loop generation releases the OUTER wrapper', async () => {
    const nestedDef = def([
      { id: 'outer', kind: 'wrapper-loop', nodeIds: ['inner'] },
      { id: 'inner', kind: 'wrapper-loop', nodeIds: ['a'] },
      { id: 'a', kind: 'agent-single' },
    ])
    // outer parked on round 1 (progress); the inner generation opened in that
    // round carries its whole subtree along — the deep row's own round (3)
    // is the INNER loop's business.
    const outerRow = run({
      id: '01OUT',
      nodeId: 'outer',
      iteration: 0,
      status: 'awaiting_human',
      wrapperProgressJson: encodeWrapperProgress({ kind: 'loop', iteration: 1, phase: 'awaiting' }),
    })
    const innerGen = run({
      id: '01IN',
      nodeId: 'inner',
      iteration: 1,
      status: 'awaiting_human',
      containerRunId: '01OUT',
      wrapperProgressJson: encodeWrapperProgress({ kind: 'loop', iteration: 3, phase: 'awaiting' }),
    })
    const deepPending = run({
      id: '01P',
      nodeId: 'a',
      iteration: 3,
      status: 'pending',
      containerRunId: '01IN',
    })
    expect(
      await wrapperHasFreshInnerWork(outerRow, [outerRow, innerGen, deepPending], nestedDef),
    ).toBe(true)
    expect(
      await wrapperHasFreshInnerWork(innerGen, [outerRow, innerGen, deepPending], nestedDef),
    ).toBe(true)
    // An inner generation opened in an EARLIER outer round is settled history.
    const staleInnerGen = { ...innerGen, iteration: 0 }
    expect(
      await wrapperHasFreshInnerWork(outerRow, [outerRow, staleInnerGen, deepPending], nestedDef),
    ).toBe(false)
  })
})

// RFC-098 B3 (audit S-3) — wrapperRevivalEvidence: the review-done evidence
// extension. An approve flips the inner review row done WITHOUT minting any
// pending row, so a done∧fresh REVIEW row inside the window is now revival
// evidence. The review-kind restriction is load-bearing: an ordinary inner
// agent's done row must NOT unlock (the N2 cases above lock that with an
// agent-done fixture — both stay green by construction). The deep S-3 lock
// (post-approve loop/git shapes, max-id selection, revision-#8 fresh
// contract) lives in scheduler-audit-s03-wrapper-approve-stuck.test.ts.
describe('RFC-098 B3 — wrapperRevivalEvidence (review done∧fresh extension)', () => {
  const loopDef = def([
    { id: 'lw', kind: 'wrapper-loop', nodeIds: ['worker', 'rev'] },
    { id: 'worker', kind: 'agent-single' },
    { id: 'rev', kind: 'review' },
  ])
  const parked = run({
    id: '01W',
    nodeId: 'lw',
    iteration: 0,
    status: 'awaiting_review',
    wrapperProgressJson: encodeWrapperProgress({ kind: 'loop', iteration: 1, phase: 'awaiting' }),
  })
  // Helper rows must be TOP-LEVEL (parentNodeRunId null) so the per-frame
  // freshest-settled map sees them, and MEMBERS of the parked generation
  // (RFC-354: their frame is the wrapper row).
  function top(over: Partial<Row>): Row {
    return run({ parentNodeRunId: null, containerRunId: '01W', ...over } as Partial<Row>)
  }

  test('正例：窗口内 review done∧fresh 行即证据 → 谓词放行（approve 形态）', async () => {
    const rows = [
      parked,
      top({ id: '01A', nodeId: 'worker', status: 'done', iteration: 1 }),
      top({ id: '01B', nodeId: 'rev', status: 'done', iteration: 1 }),
    ]
    expect(await wrapperRevivalEvidence(parked, rows, loopDef)).toMatchObject({
      id: '01B',
      nodeId: 'rev',
    })
    expect(await wrapperHasFreshInnerWork(parked, rows, loopDef)).toBe(true)
    expect(await isDispatchable(parked, 'wrapper-loop', NO_FRESH, rows, loopDef)).toBe(true)
  })

  test('负例：非 review 的 inner done（agent）不是证据 → 不解锁（clarify park 不受影响）', async () => {
    const rows = [parked, top({ id: '01A', nodeId: 'worker', status: 'done', iteration: 1 })]
    expect(await wrapperRevivalEvidence(parked, rows, loopDef)).toBeNull()
    expect(await wrapperHasFreshInnerWork(parked, rows, loopDef)).toBe(false)
    expect(await isDispatchable(parked, 'wrapper-loop', NO_FRESH, rows, loopDef)).toBe(false)
  })

  test('负例：review done 但 stale（消费的 inner 上游已推进）→ 不是证据', async () => {
    const rows = [
      parked,
      top({ id: '01A', nodeId: 'worker', status: 'done', iteration: 1 }),
      top({
        id: '019',
        nodeId: 'rev',
        status: 'done',
        iteration: 1,
        consumedUpstreamRunsJson: JSON.stringify({ worker: '01OLD' }),
      }),
    ]
    expect(await wrapperRevivalEvidence(parked, rows, loopDef)).toBeNull()
  })

  test('成员规则对 review done 同样生效：属于另一代际的 review done 不解锁', async () => {
    const rows = [
      parked,
      // review done inside ANOTHER generation of the same wrapper — not a member.
      top({ id: '01B', nodeId: 'rev', status: 'done', iteration: 1, containerRunId: 'OTHER_GEN' }),
    ]
    expect(await wrapperRevivalEvidence(parked, rows, loopDef)).toBeNull()
  })

  test('证据选取 max-id：pending 与 review-done 并存时取 id 最大的行', async () => {
    const rows = [
      parked,
      top({ id: '01B', nodeId: 'rev', status: 'done', iteration: 1 }),
      top({ id: '01C', nodeId: 'worker', status: 'pending', iteration: 1 }),
    ]
    expect(await wrapperRevivalEvidence(parked, rows, loopDef)).toMatchObject({
      id: '01C',
      nodeId: 'worker',
    })
  })
})

describe('RFC-076 PR-A — wrapperInnerDescendants (G6 recursive expansion)', () => {
  test('nested git ∋ loop ∋ {agent,clarify} → all descendants collected', () => {
    const nested = def([
      { id: 'gw', kind: 'wrapper-git', nodeIds: ['lw'] },
      { id: 'lw', kind: 'wrapper-loop', nodeIds: ['a', 'c'] },
      { id: 'a', kind: 'agent-single' },
      { id: 'c', kind: 'clarify' },
    ])
    const d = wrapperInnerDescendants('gw', nested)
    expect([...d].sort()).toEqual(['a', 'c', 'lw'])
  })

  test('non-wrapper / unknown id → empty set; cycle-safe', () => {
    const d = def([{ id: 'a', kind: 'agent-single' }])
    expect(wrapperInnerDescendants('a', d).size).toBe(0)
    expect(wrapperInnerDescendants('ghost', d).size).toBe(0)
    // defensive cycle: gw contains itself
    const cyclic = def([
      { id: 'gw', kind: 'wrapper-git', nodeIds: ['gw', 'x'] },
      { id: 'x', kind: 'agent-single' },
    ])
    expect([...wrapperInnerDescendants('gw', cyclic)].sort()).toEqual(['gw', 'x'])
  })
})

// RFC-098 B3 (audit S-7) — wrapperExternalUpstreamSources: the provenance key
// set computeWrapperConsumed stamps onto loop/git wrapper rows at fresh-mint.
// Locks the membership rule (external → inner-descendant ∪ wrapper-self) and
// the channel-edge filtering, which MUST stay in lockstep with
// buildScopeUpstreams (scheduler.ts) — see the function doc.
describe('RFC-098 B3 — wrapperExternalUpstreamSources', () => {
  type EdgeSpec = {
    id: string
    s: [string, string]
    t: [string, string]
    b?: 'wrapper-input' | 'wrapper-output'
  }
  function defWithEdges(
    nodes: Array<Record<string, unknown> & { id: string; kind: NodeKind }>,
    edges: EdgeSpec[],
  ): WorkflowDefinition {
    return {
      nodes,
      edges: edges.map((e) => ({
        id: e.id,
        source: { nodeId: e.s[0], portName: e.s[1] },
        target: { nodeId: e.t[0], portName: e.t[1] },
        ...(e.b === undefined ? {} : { boundary: e.b }),
      })),
    } as unknown as WorkflowDefinition
  }

  test('external → inner edge AND external → wrapper-self (ordering) edge both count; intra-wrapper edges do not', () => {
    const d = defWithEdges(
      [
        { id: 'up', kind: 'agent-single' },
        { id: 'order-src', kind: 'wrapper-git', nodeIds: ['x'] },
        { id: 'x', kind: 'agent-single' },
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['a', 'b'] },
        { id: 'a', kind: 'agent-single' },
        { id: 'b', kind: 'agent-single' },
      ],
      [
        { id: 'e1', s: ['up', 'doc'], t: ['a', 'doc'] }, // external → inner
        { id: 'e2', s: ['order-src', 'git_diff'], t: ['lw', 'dep'] }, // external → wrapper self (s04-style sequencing edge)
        { id: 'e3', s: ['a', 'out'], t: ['b', 'in'] }, // intra-wrapper — NOT a source
      ],
    )
    expect([...wrapperExternalUpstreamSources('lw', d)].sort()).toEqual(['order-src', 'up'])
  })

  test('nested wrappers: sources of deep inner descendants are collected once', () => {
    const d = defWithEdges(
      [
        { id: 'up', kind: 'agent-single' },
        { id: 'gw', kind: 'wrapper-git', nodeIds: ['lw'] },
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['a'] },
        { id: 'a', kind: 'agent-single' },
      ],
      [
        { id: 'e1', s: ['up', 'doc'], t: ['a', 'doc'] },
        { id: 'e2', s: ['up', 'doc'], t: ['lw', 'dep'] },
      ],
    )
    expect([...wrapperExternalUpstreamSources('gw', d)]).toEqual(['up'])
    // From the INNER loop's perspective `up` is also external.
    expect([...wrapperExternalUpstreamSources('lw', d)]).toEqual(['up'])
  })

  test('a source leaving another loop is attributed to that wrapper generation', () => {
    const d = defWithEdges(
      [
        { id: 'producer-loop', kind: 'wrapper-loop', nodeIds: ['producer'] },
        { id: 'producer', kind: 'agent-single' },
        { id: 'consumer-loop', kind: 'wrapper-loop', nodeIds: ['consumer'] },
        { id: 'consumer', kind: 'agent-single' },
      ],
      [
        // RFC-354: the producer loop returns `doc` through a wrapper-output edge.
        { id: 'ret', s: ['producer', 'doc'], t: ['producer-loop', 'final'], b: 'wrapper-output' },
        { id: 'e1', s: ['producer', 'doc'], t: ['consumer', 'doc'] },
      ],
    )

    expect([...wrapperExternalUpstreamSources('consumer-loop', d)]).toEqual(['producer-loop'])
  })

  test('channel edges are filtered exactly like buildScopeUpstreams', () => {
    const d = defWithEdges(
      [
        { id: 'helper', kind: 'agent-single' },
        { id: 'cc', kind: 'clarify-cross-agent' },
        { id: 'questioner', kind: 'agent-single' },
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['ag', 'cl', 'inner-cc'] },
        { id: 'ag', kind: 'agent-single' },
        { id: 'cl', kind: 'clarify' },
        { id: 'inner-cc', kind: 'clarify-cross-agent' },
      ],
      [
        // answer / feedback back-channels into the inner agent → filtered.
        { id: 'e1', s: ['cl', 'answers'], t: ['ag', '__clarify_response__'] },
        { id: 'e2', s: ['cc', 'to_designer'], t: ['ag', '__external_feedback__'] },
        { id: 'e3', s: ['cc', 'to_questioner'], t: ['ag', '__clarify_response__'] },
        // external agent.__clarify__ → inner clarify node → KEPT (RFC-354 D7:
        // the gate is a row-backed node and its asker is a real dependency —
        // v5 filtered this one because the gate was dispatched out-of-band).
        { id: 'e4', s: ['helper', '__clarify__'], t: ['cl', 'questions'] },
        // external questioner.__clarify__ → inner clarify-cross-agent → KEPT
        // (real dataflow dep, as it always was).
        { id: 'e5', s: ['questioner', '__clarify__'], t: ['inner-cc', 'questions'] },
      ],
    )
    expect([...wrapperExternalUpstreamSources('lw', d)]).toEqual(['helper', 'questioner'])
  })

  test('review input edge: an external source counts; an in-scope one does not', () => {
    // RFC-354: the review's input is its `__review_input__` edge (the v5
    // `inputSource` mirror is gone), so it is just another dataflow edge here.
    const d = defWithEdges(
      [
        { id: 'designer', kind: 'agent-single' },
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['rev', 'author'] },
        { id: 'author', kind: 'agent-single' },
        { id: 'rev', kind: 'review' },
      ],
      [{ id: 'r1', s: ['designer', 'doc'], t: ['rev', '__review_input__'] }],
    )
    expect([...wrapperExternalUpstreamSources('lw', d)]).toEqual(['designer'])
    // Same review fed by an in-scope sibling → intra-wrapper dataflow, not
    // provenance.
    const d2 = defWithEdges(
      [
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['rev', 'author'] },
        { id: 'author', kind: 'agent-single' },
        { id: 'rev', kind: 'review' },
      ],
      [{ id: 'r1', s: ['author', 'doc'], t: ['rev', '__review_input__'] }],
    )
    expect(wrapperExternalUpstreamSources('lw', d2).size).toBe(0)
  })

  test('output port edge: an external source is wrapper provenance too', () => {
    // RFC-354: an output node's ports are its inbound edges.
    const d = defWithEdges(
      [
        { id: 'producer', kind: 'agent-single' },
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['capture'] },
        { id: 'capture', kind: 'output' },
      ],
      [{ id: 'o1', s: ['producer', 'doc'], t: ['capture', 'snapshot'] }],
    )

    expect([...wrapperExternalUpstreamSources('lw', d)]).toEqual(['producer'])
  })

  test('no external edges → empty set (consumed degrades to {})', () => {
    const d = defWithEdges(
      [
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['a'] },
        { id: 'a', kind: 'agent-single' },
      ],
      [],
    )
    expect(wrapperExternalUpstreamSources('lw', d).size).toBe(0)
  })
})

// RFC-370: what a drive finds unpublished it commits, unless a part of it is the clean half of a conflict (until 2026-12
// that half was published under the name of another node, while the person had the node in conflict repeated).
// 2026-12-31: a question that is not sent yet holds its node back, and the wrapper around that node stops with it. Given to
// a node outside and sent there, it left nothing in the body of the wrapper, which then waited for nobody and for good.
// open-wrapper-waits-for-nobody.test.ts has the tasks.
describe('an open wrapper that waits for an answer, and nothing in it does', () => {
  const definition = def([
    { id: 'desk', kind: 'wrapper-git', nodeIds: ['asker', 'gate', 'call', 'check', 'rounds'] },
    { id: 'asker', kind: 'agent-single' },
    { id: 'gate', kind: 'clarify' },
    { id: 'call', kind: 'call-workflow' },
    { id: 'check', kind: 'review' },
    { id: 'rounds', kind: 'wrapper-loop', nodeIds: ['judge'] },
    { id: 'judge', kind: 'agent-single' },
    { id: 'other', kind: 'agent-single' },
  ])
  const desk = (over: Partial<Row> = {}) =>
    run({ id: '01DESK', nodeId: 'desk', status: 'awaiting_human', ...over })
  const inDesk = (id: string, nodeId: string, over: Partial<Row> = {}) =>
    run({ id, nodeId, containerRunId: '01DESK', ...over })
  const ask = (
    wrapper: Row,
    body: readonly Row[],
    waiting: { asking?: string; heldBack?: string } = {},
  ) =>
    waitsForNoAnswer(
      wrapper,
      definition,
      runsByPlace([run({ id: '01BEFORE', nodeId: 'desk' }), wrapper, ...body]),
      {
        askingRunIds: new Set(waiting.asking === undefined ? [] : [waiting.asking]),
        heldBack: new Set(waiting.heldBack === undefined ? [] : [waiting.heldBack]),
      },
    )
  const ASKED = [inDesk('01ASKER', 'asker'), inDesk('01GATE', 'gate')]

  test('is to go on', () => {
    expect(ask(desk(), ASKED)).toBe(true)
  })

  test('not while a question for a node in it is not sent yet; one for a node elsewhere is no matter of it', () => {
    expect(ask(desk(), ASKED, { heldBack: 'asker' })).toBe(false)
    expect(ask(desk(), ASKED, { heldBack: 'judge' })).toBe(false)
    expect(ask(desk(), ASKED, { heldBack: 'other' })).toBe(true)
  })

  test('not while a run in it asks; what a run of the wrapper before this one still asks is no matter of it', () => {
    expect(ask(desk(), ASKED, { asking: '01ASKER' })).toBe(false)
    const before = run({ id: '01OLD', nodeId: 'asker', containerRunId: '01BEFORE' })
    expect(ask(desk(), [...ASKED, before], { asking: '01OLD' })).toBe(true)
  })

  test('not while something in it waits for an answer elsewhere, as a task that it has called does', () => {
    const called = inDesk('01CALL', 'call', { status: 'awaiting_human' })
    expect(ask(desk(), [...ASKED, called])).toBe(false)
  })

  test('but if only a wrapper in it says so: that one is asked the same', () => {
    const rounds = inDesk('01ROUNDS', 'rounds', { status: 'awaiting_human' })
    expect(ask(desk(), [...ASKED, rounds])).toBe(true)
    const judge = run({ id: '01JUDGE', nodeId: 'judge', containerRunId: '01ROUNDS' })
    expect(ask(desk(), [...ASKED, rounds, judge], { asking: '01JUDGE' })).toBe(false)
  })

  test('and if a document in it waits: it is to wait for that instead', () => {
    const review = inDesk('01CHECK', 'check', { status: 'awaiting_review' })
    expect(ask(desk(), [...ASKED, review])).toBe(true)
  })

  test('not while a person settles its own merge, nor when it does not wait for an answer', () => {
    expect(ask(desk({ mergeState: 'conflict-human' }), ASKED)).toBe(false)
    for (const status of ['awaiting_review', 'running', 'done', 'failed', 'pending'] as const)
      expect(ask(desk({ status }), ASKED)).toBe(false)
  })
})

// A person cuts an edge and brings the task up to date with that. The node that has read over it does not wait for the other
// one any more, but still runs again behind it. Whoever was behind the node started at once and then should have started again,
// which nothing does in one drive: "scheduler stalled … stale-done-in-invocation-dedup", and the task failed (2026-12-30).
describe('waitForFollowers: what is ready waits for a node before it that is about to run again', () => {
  /** `edges`: 'maker>test maker>note', all that is in the workflow now; `read`: the same for what the last runs have read. */
  const waiting = (
    edges: string,
    read: string,
    now: { ready: string; atWork?: string; stillToRun?: string; wrappers?: string },
  ) => {
    const list = (names = '') => names.split(' ').filter((name) => name !== '')
    const pairs = (text: string) => list(text).map((edge) => edge.split('>') as [string, string])
    const all = new Set([...pairs(edges), ...pairs(read)].flat())
    const notComplete = new Set([...list(now.ready), ...list(now.atWork), ...list(now.stillToRun)])
    const waits = waitForFollowers(list(now.ready), {
      atWork: new Set(list(now.atWork)),
      completed: new Set([...all].filter((id) => !notComplete.has(id))),
      upstreamsOf: new Map(
        [...all].map((id) => [
          id,
          pairs(edges).flatMap(([from, to]) => (to === id && all.has(from) ? [from] : [])),
        ]),
      ),
      wrappers: new Set(list(now.wrappers)),
      readBy: (id) => pairs(read).flatMap(([from, to]) => (to === id ? [from] : [])),
    })
    return [...waits].sort().join(' ')
  }
  const READ = 'plan>list plan>code code>test list>report test>report'
  const CUT = 'plan>list plan>code list>report test>report'

  test('it has read one that starts now, or is at work', () => {
    expect(waiting(CUT, READ, { ready: 'code report' })).toBe('report')
    expect(waiting(CUT, READ, { ready: 'report', atWork: 'code' })).toBe('report')
  })

  test('nobody waits when that one does nothing', () => {
    expect(waiting(CUT, READ, { ready: 'report' })).toBe('')
    expect(waiting(CUT, READ, { ready: 'report', stillToRun: 'code' })).toBe('')
    expect(waiting(CUT, READ, { ready: 'report', atWork: 'other' })).toBe('')
    // A commit is at work, and no node.
    expect(waiting(CUT, READ, { ready: 'report', atWork: 'commitpush:code:0:1' })).toBe('')
  })

  test('nor who is behind other nodes only, nor the one that nobody follows', () => {
    expect(waiting(`${CUT} plan>other`, READ, { ready: 'code other' })).toBe('')
    expect(waiting(CUT, READ, { ready: 'code' })).toBe('')
  })

  test('the node before it has read somebody who follows', () => {
    const read = 'plan>code code>test test>check check>report'
    expect(waiting('plan>code test>check check>report', read, { ready: 'code report' })).toBe(
      'report',
    )
    expect(waiting('plan>code check>report', read, { ready: 'code report' })).toBe('report')
  })

  test('it has read one that is still to run behind what is at work', () => {
    expect(waiting(CUT, READ, { ready: 'report', stillToRun: 'code', atWork: 'plan' })).toBe(
      'report',
    )
    // The sync has put a node before that one, which it has not read.
    expect(
      waiting(`plan>new new>code ${CUT.replace('plan>code ', '')}`, READ, {
        ready: 'report',
        stillToRun: 'code',
        atWork: 'new',
      }),
    ).toBe('report')
    // That one is what follows: it is not complete, and has read something else.
    expect(
      waiting('plan>code code>test check>report', 'plan>code code>test test>check check>report', {
        ready: 'report',
        stillToRun: 'test',
        atWork: 'code',
      }),
    ).toBe('report')
  })

  test('it has read one that is still to run behind what is at work, over a complete one that does not follow', () => {
    // The sync has put `new` before the plan, which has not read it.
    const [now, read] = ['new>plan plan>code test>report', 'plan>code code>test test>report']
    expect(waiting(now, read, { ready: 'new report', stillToRun: 'code' })).toBe('report')
    expect(waiting(now, read, { ready: 'report', stillToRun: 'code', atWork: 'new' })).toBe(
      'report',
    )
    expect(waiting(now, read, { ready: 'report', stillToRun: 'code', atWork: 'other' })).toBe('')
  })

  // The check waits for a person's answer, and is started again as soon as what it has read has run again.
  test('it has read one that is not complete, and runs again for what that had read', () => {
    const [now, read] = ['plan>code test>report', 'plan>code code>check check>test test>report']
    expect(waiting(now, read, { ready: 'code report', stillToRun: 'check' })).toBe('report')
    expect(waiting(now, read, { ready: 'report', stillToRun: 'check' })).toBe('')
  })

  test('it is behind the one that follows, over a node that has not read that one', () => {
    const [now, read] = ['plan>code test>check check>report', 'plan>code code>test check>report']
    expect(waiting(now, read, { ready: 'code report' })).toBe('report')
  })

  test('nobody waits for who follows only after it has run itself: the edge has been turned round', () => {
    const [now, read] = ['plan>test test>code plan>other', 'plan>code code>test']
    expect(waiting(now, read, { ready: 'code' })).toBe('')
    expect(waiting(now, read, { ready: 'code', atWork: 'other' })).toBe('')
    // It has read the one at work as well. But it runs anew now, and not behind that one.
    expect(waiting(now, `${read} other>code`, { ready: 'code', atWork: 'other' })).toBe('')
  })

  // It goes on with a run that has read that one, and would be out of date as soon as that one has run.
  test('a wrapper waits for what it has read itself, or somebody who follows; any other node runs anew', () => {
    const [now, read] = ['plan>list', 'plan>list code>box']
    for (const kinds of [{ wrappers: 'box' }, {}]) {
      const itself = kinds.wrappers === undefined ? '' : 'box'
      expect(waiting(now, read, { ready: 'box code', ...kinds })).toBe(itself)
      expect(waiting(now, read, { ready: 'box', atWork: 'code', ...kinds })).toBe(itself)
      expect(waiting(now, 'code>test test>box', { ready: 'box code', ...kinds })).toBe(itself)
      expect(waiting(now, read, { ready: 'box list', ...kinds })).toBe('')
    }
    // Two that have read each other: with nothing else at work, both start.
    const both = { ready: 'box desk', wrappers: 'box desk' }
    expect(waiting(now, 'desk>box box>desk', { ...both, atWork: 'plan' })).toBe('box desk')
    expect(waiting(now, 'desk>box box>desk', both)).toBe('')
  })

  test('each of two waits for a follower of the other: they do as long as something else is at work, and then both start', () => {
    const now = 'plan>b b>c plan>d d>a plan>other'
    const read = 'plan>a a>b plan>c c>d'
    expect(waiting(now, read, { ready: 'a c', atWork: 'other' })).toBe('a c')
    expect(waiting(now, read, { ready: 'a c' })).toBe('')
    expect(waiting(now, read, { ready: 'a c', atWork: 'commitpush:other:0:1' })).toBe('')
  })
})

describe('leavesHalfAChange', () => {
  test('a conflict does while it waits for a person, a merge that is settled or never began does not', async () => {
    for (const [mergeState, half] of [
      ['conflict-human', true],
      ['merged', false],
      ['pending-merge', false],
      ['isolating', false],
      [null, false],
    ] as const) {
      const row = run({ mergeState })
      expect([mergeState, await leavesHalfAChange(row, [row])]).toEqual([mergeState, half])
    }
  })

  test('one that was given up does until a later run of its node has been merged', async () => {
    const before = run({ id: 'before', mergeState: 'merged' })
    const givenUp = run({ id: 'given-up', mergeState: 'abandoned' })
    const other = run({ id: 'other', nodeId: 'm', mergeState: 'merged' })
    for (const [again, half] of [
      [[], true],
      [[run({ id: 'again', status: 'running', mergeState: 'isolating' })], true],
      [[run({ id: 'again', status: 'failed' })], true],
      [[run({ id: 'again', mergeState: 'conflict-human' })], true],
      [[run({ id: 'again', mergeState: 'merged' })], false],
      [[run({ id: 'again' })], false],
    ] as const)
      expect(await leavesHalfAChange(givenUp, [before, givenUp, other, ...again])).toBe(half)
  })
})
