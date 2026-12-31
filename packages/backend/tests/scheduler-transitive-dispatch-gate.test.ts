// RFC-074 follow-up — transitive dispatch gate (fix A).
//
// WHY THIS FILE EXISTS (regression intent):
//   Incident task 01KT1HDYV6RA8EJGY5BSE20MH9 (same graph shape as
//   01KS86DPCSERV7S41GQA5Y81RN): in → designer → rev1 → questioner → rev2 → out,
//   plus a cross-clarify cycle letting the downstream questioner ask the upstream
//   designer back. A cross-clarify answer re-ran the GRANDPARENT designer
//   out-of-band. runScope's per-batch ready computation gated on DIRECT upstreams
//   only (`ups.every((u) => completed.has(u))`). The intermediate review rev1
//   still showed its STALE `done` row (one-hop-fresh, not yet demoted), so
//   `completed.has(rev1)` was true and the questioner dispatched in the SAME
//   batch — 198ms after the designer rerun finished — consuming an approved_doc
//   that no longer matched the revised design. rev1 was only demoted to
//   awaiting_review AFTER the questioner had already burned a full run. i.e. the
//   re-review the rerun should have FORCED was skipped, and the downstream ran on
//   a stale approval.
//
//   Fix A makes the dispatch gate transitive: a node dispatches only once its
//   WHOLE structural ancestor chain is `completed`. The questioner now waits
//   until designer re-settles AND rev1 is re-approved (the A→R→C cascade).
//
// `oneHopReady` is the OLD gate; `deriveFrontier` is the production frontier with
// the fix. Both judge the IDENTICAL bug-window state (the node_runs the incident
// left behind); the divergence on `questioner` is exactly the bug this file
// locks. If the frontier ever regresses to one-hop, the first test goes red.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { NodeRunStatus, WorkflowDefinition } from '@agent-workflow/shared'
import { areTransitiveUpstreamsCompleted } from '../src/modules/task-execution/application/runProvenance'
import { deriveFrontier, type FrontierRunRow } from './helpers/frontierSelection'

// Structural upstreams for the incident graph, exactly as buildScopeUpstreams
// would yield them: the cross-clarify back-edges (to_designer / to_questioner →
// __external_feedback__ / __clarify_response__) are DROPPED, so the dispatch DAG
// is the clean chain in → designer → rev1 → questioner → rev2 → out, with cross1
// depending on the questioner (questioner.__clarify__ → cross1.questions, kept).
function incidentUpstreams(): Map<string, string[]> {
  return new Map<string, string[]>([
    ['in', []],
    ['designer', ['in']],
    ['rev1', ['designer']],
    ['questioner', ['rev1']],
    ['rev2', ['questioner']],
    ['out', ['rev2']],
    ['cross1', ['questioner']],
  ])
}

const INCIDENT_NODES = [
  { id: 'in', kind: 'input' },
  { id: 'designer', kind: 'agent-single' },
  { id: 'rev1', kind: 'review' },
  { id: 'questioner', kind: 'agent-single' },
  { id: 'rev2', kind: 'review' },
  { id: 'out', kind: 'output' },
  { id: 'cross1', kind: 'clarify-cross-agent' },
] as unknown as WorkflowDefinition['nodes']

/** One top-level node_run; `consumed` = the upstream runs it read. Later in the list = minted later. */
function run(
  id: string,
  nodeId: string,
  status: NodeRunStatus,
  consumed: Record<string, string> = {},
): Omit<FrontierRunRow, 'seq'> {
  return {
    id,
    nodeId,
    status,
    iteration: 0,
    parentNodeRunId: null,
    containerRunId: null,
    mergeState: null,
    shardKey: null,
    consumedUpstreamRunsJson: JSON.stringify(consumed),
    supersededByReview: null,
    rerunCause: null,
    wrapperProgressJson: null,
  }
}

const none: ReadonlySet<string> = new Set()
const frontierOf = (runs: ReturnType<typeof run>[]) =>
  deriveFrontier(
    runs.map((row, index) => ({ ...row, seq: index + 1 })),
    { nodes: INCIDENT_NODES, edges: [] } as unknown as WorkflowDefinition,
    INCIDENT_NODES,
    new Set(INCIDENT_NODES.map((node) => node.id)),
    { containerRunId: null, iteration: 0 },
    incidentUpstreams(),
    none,
    none,
    none,
  )

// The OLD one-hop gate, re-implemented here so the test pins the exact behavior
// the fix replaces (and proves the bug-window state genuinely reproduces it).
const oneHopReady = (completed: ReadonlySet<string>): string[] =>
  [...incidentUpstreams()]
    .filter(([id, ups]) => !completed.has(id) && ups.every((u) => completed.has(u)))
    .map(([id]) => id)
    .sort()

describe('RFC-074 follow-up — transitive dispatch gate (incident 01KT1HDYV6RA8EJGY5BSE20MH9)', () => {
  // The first pass of the incident graph, up to the question the questioner asked back.
  const firstPass = [
    run('in-1', 'in', 'done'),
    run('designer-1', 'designer', 'done', { in: 'in-1' }),
    run('rev1-1', 'rev1', 'done', { designer: 'designer-1' }),
    run('questioner-1', 'questioner', 'done', { rev1: 'rev1-1' }),
    run('cross1-1', 'cross1', 'done', { questioner: 'questioner-1' }),
  ]

  test('bug window: grandchild questioner is held while grandparent designer re-runs (one-hop would dispatch it)', async () => {
    // Cross-clarify answer just landed:
    //   - designer re-minted as a fresh pending row → NOT in completed
    //   - rev1 still carries its stale `done` (one-hop-fresh, not yet demoted)
    //   - questioner re-minted pending (to_questioner back-channel) → not completed
    //   - cross1 already done (it produced the answer)
    const { completed, ready } = await frontierOf([
      ...firstPass,
      run('designer-2', 'designer', 'pending'),
      run('questioner-2', 'questioner', 'pending'),
    ])
    expect([...completed].sort()).toEqual(['cross1', 'in', 'rev1'])

    // The OLD gate dispatches BOTH designer AND the questioner — the questioner
    // riding rev1's stale approval. THIS is the incident.
    expect(oneHopReady(completed)).toEqual(['designer', 'questioner'])

    // The fix: only designer is ready. The questioner waits because its
    // transitive ancestor `designer` is not yet settled, so rev1's approval is
    // about to be invalidated and must be re-reviewed first.
    expect(ready).toEqual(['designer'])
  })

  test('cascade order A→R→C: questioner only dispatches after designer re-settles AND rev1 is re-approved', async () => {
    // Step 1 — designer rerun finished: the designer run rev1 consumed is no
    // longer the freshest → rev1 is no longer completed.
    const designerSettled = [
      ...firstPass,
      run('designer-2', 'designer', 'done', { in: 'in-1' }),
      run('questioner-2', 'questioner', 'pending'),
    ]
    // Only the re-review is ready; the questioner is still gated on rev1.
    expect((await frontierOf(designerSettled)).ready).toEqual(['rev1'])

    // Step 2 — rev1 is re-dispatched and parks awaiting_review (not done → not
    // in completed). Nothing downstream is ready: the task correctly bubbles
    // awaiting_review to the human instead of running the questioner.
    const reviewing = await frontierOf([
      ...designerSettled,
      run('rev1-2', 'rev1', 'awaiting_review', { designer: 'designer-2' }),
    ])
    expect(reviewing.ready).toEqual([])
    expect(reviewing.awaitingReview).toEqual(['rev1'])

    // Step 3 — human re-approves rev1 → rev1 done again, in completed. NOW the
    // questioner dispatches, consuming the re-reviewed approval. Correct order.
    const approved = await frontierOf([
      ...designerSettled,
      run('rev1-2', 'rev1', 'done', { designer: 'designer-2' }),
    ])
    expect(approved.ready).toEqual(['questioner'])
  })

  test('steady state is unchanged: transitive gate equals one-hop when the chain is fully settled', async () => {
    // No mid-run rerun → both gates agree (the fix only diverges in the bug
    // window, so existing happy-path scheduler behavior is preserved).
    const { completed, ready } = await frontierOf(firstPass.slice(0, 3))
    expect(ready).toEqual(oneHopReady(completed))
    expect(ready).toEqual(['questioner'])
  })
})

describe('areTransitiveUpstreamsCompleted — pure semantics', () => {
  test('node with no upstreams is always ready (input node)', () => {
    expect(areTransitiveUpstreamsCompleted('in', incidentUpstreams(), new Set())).toBe(true)
  })

  test('direct upstream missing → not ready', () => {
    const ups = new Map<string, string[]>([['b', ['a']]])
    expect(areTransitiveUpstreamsCompleted('b', ups, new Set())).toBe(false)
    expect(areTransitiveUpstreamsCompleted('b', ups, new Set(['a']))).toBe(true)
  })

  test('full chain completed → ready; a gap anywhere in the chain → not ready', () => {
    const ups = new Map<string, string[]>([
      ['a', []],
      ['b', ['a']],
      ['c', ['b']],
      ['d', ['c']],
    ])
    expect(areTransitiveUpstreamsCompleted('d', ups, new Set(['a', 'b', 'c']))).toBe(true)
    // 'b' completed but its ancestor 'a' is not — the exact transitive hole the
    // one-hop gate misses.
    expect(areTransitiveUpstreamsCompleted('d', ups, new Set(['b', 'c']))).toBe(false)
    expect(areTransitiveUpstreamsCompleted('c', ups, new Set(['b']))).toBe(false)
  })

  test('diamond: a node ready via two paths is evaluated once and correctly', () => {
    // a → b, a → c, b → d, c → d
    const ups = new Map<string, string[]>([
      ['a', []],
      ['b', ['a']],
      ['c', ['a']],
      ['d', ['b', 'c']],
    ])
    expect(areTransitiveUpstreamsCompleted('d', ups, new Set(['a', 'b', 'c']))).toBe(true)
    // Drop 'a' (shared grandparent): both paths fail → not ready.
    expect(areTransitiveUpstreamsCompleted('d', ups, new Set(['b', 'c']))).toBe(false)
  })

  test('cycle in the upstream map does not loop forever (defensive)', () => {
    // Should never happen (back-edges are dropped) but the seen-set must guard.
    const ups = new Map<string, string[]>([
      ['x', ['y']],
      ['y', ['x']],
    ])
    // Completes (no infinite recursion); with both present it resolves true.
    expect(areTransitiveUpstreamsCompleted('x', ups, new Set(['x', 'y']))).toBe(true)
    expect(areTransitiveUpstreamsCompleted('x', ups, new Set(['y']))).toBe(false)
  })
})

describe('source guard — runScope wires the transitive gate', () => {
  const DAG_FRONTIER_SRC = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      // RFC-409: the frontier moved into the scope interpreter layer.
      'engine',
      'scope',
      'dagFrontier.ts',
    ),
    'utf8',
  )
  const DAG_SCOPE_SRC = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      // RFC-409: the scope loop moved into the scope interpreter layer.
      'engine',
      'scope',
      'runScope.ts',
    ),
    'utf8',
  )

  // RFC-076 PR-B moved dispatch off the batch model: runScope no longer
  // hand-rolls a ready loop. It re-derives the
  // frontier each tick via `deriveFrontier`, which is where the transitive gate
  // (`areTransitiveUpstreamsCompleted`) now lives — so the incident-01KT1HDYV6
  // grandchild-races-stale-review fix is preserved structurally. These guards
  // lock that wiring; the pure-semantics blocks above lock the gate's logic.
  test('the transitive gate predicate is still the dispatch readiness check', () => {
    // areTransitiveUpstreamsCompleted — the fix-A transitive closure — must
    // remain the gate. A re-inlined one-hop `ups.every((u) => completed.has(u))`
    // dispatch loop (the OLD bug shape, ending in `ready.push(n)`) must NOT
    // reappear (the prose comments quote the one-hop EXPRESSION but never the
    // code-only token `ready.push`).
    expect(DAG_FRONTIER_SRC).toContain('areTransitiveUpstreamsCompleted(')
    expect(DAG_FRONTIER_SRC).not.toContain('ready.push(n)')
  })

  test('runScope is completion-driven (deriveFrontier + Promise.race, no batch barrier)', () => {
    // deriveFrontier is the dispatch brain; Promise.race makes a finished node's
    // downstream dispatch the instant its last upstream settles. The old batch
    // barrier (`Promise.all(ready.map((node) => runOneNode...))`) is gone,
    // replaced by per-tick re-derivation.
    expect(DAG_SCOPE_SRC).toContain('deriveFrontier(')
    expect(DAG_SCOPE_SRC).toContain('Promise.race(')
    expect(DAG_SCOPE_SRC).not.toContain('ready.map((node) => runOneNode')
  })

  test('RFC-076 T5 — the batch-model reconcile passes are deleted', () => {
    // The completion-driven loop re-derives from node_runs every tick, so the
    // two batch-boundary reconcile functions are no longer needed and must not
    // creep back: rescanScopeForNewPendingRows (out-of-band clarify mints) and
    // recomputeFreshnessAndDemote (RFC-074 multi-hop staleness) are both
    // subsumed by deriveFrontier. Their reappearance would mean the mutable
    // completed/remaining snapshot drift the rewrite eliminated has returned.
    // (We match the `function` DEFINITION form — the runScope comment quotes the
    // historical names in prose to explain what they replaced, which is fine.)
    expect(DAG_SCOPE_SRC).not.toContain('function rescanScopeForNewPendingRows')
    expect(DAG_SCOPE_SRC).not.toContain('function recomputeFreshnessAndDemote')
  })
})
