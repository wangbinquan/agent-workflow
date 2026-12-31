// Locks the regression fix for the "运行历史 / Run history" panel inside
// the NodeDetailDrawer Stats tab. Two earlier bug rounds shaped this:
//
//   1. Lumping loop / review / clarify iterations under "retries" made
//      every row label as `第 0 次` while clicking each showed wildly
//      different prompts / outputs — fix was the split helper.
//   2. Filtering the current anchor out of the iteration list made the
//      clicked row vanish and the rest re-flow, so the user lost their
//      place — fix was to keep the current run and highlight it.
//   3. The dedicated "retry list" was redundant once retries appeared
//      inline in iteration history with a `· 重试#N` suffix, so the two
//      sections collapsed into one unified `运行历史`.
//
// See node-history.ts for the helper that backs this; the original bug
// repro was agent_p69bj1 where clarifyIteration went 0→1→2→3 but
// retryIndex stayed 0.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import type { NodeRun } from '@agent-workflow/shared'
import {
  clarifyRoundForRun,
  displayRetryForRun,
  formatIterationLabel,
  nodeRunHistory,
} from '../src/lib/node-history'
import { seqFromId } from './node-run-seq.helpers'

function makeRun(partial: Partial<NodeRun> & { id: string }): NodeRun {
  return {
    seq: partial.seq ?? seqFromId(partial.id),
    id: partial.id,
    taskId: 't1',
    nodeId: partial.nodeId ?? 'n1',
    parentNodeRunId: partial.parentNodeRunId ?? null,
    iteration: partial.iteration ?? 0,
    shardKey: partial.shardKey ?? null,
    retryIndex: partial.retryIndex ?? 0,
    wgRound: null,
    rerunCause: partial.rerunCause ?? null,
    containerRunId: partial.containerRunId ?? null,
    scopePath: partial.scopePath ?? '',
    reviewIteration: partial.reviewIteration ?? 0,
    status: partial.status ?? 'done',
    startedAt: partial.startedAt ?? null,
    finishedAt: partial.finishedAt ?? null,
    pid: partial.pid ?? null,
    exitCode: partial.exitCode ?? null,
    errorMessage: partial.errorMessage ?? null,
    supersededByReview: partial.supersededByReview ?? null,
    rolledBack: partial.rolledBack ?? null,
    promptText: partial.promptText ?? null,
    tokInput: partial.tokInput ?? null,
    tokOutput: partial.tokOutput ?? null,
    tokTotal: partial.tokTotal ?? null,
    tokCacheCreate: partial.tokCacheCreate ?? null,
    tokCacheRead: partial.tokCacheRead ?? null,
    opencodeSessionId: partial.opencodeSessionId ?? null,
  }
}

// i18n stub: prints the key + the {{n}} interpolation so assertions stay
// readable without booting the i18next runtime.
const t = (key: string, vars?: Record<string, string | number>): string =>
  vars && 'n' in vars ? `${key}=${vars.n}` : key

describe('nodeRunHistory', () => {
  test('siblings on a different nodeId are ignored entirely', () => {
    const current = makeRun({ id: 'cur', nodeId: 'A' })
    const other = makeRun({ id: 'other', nodeId: 'B' })
    expect(nodeRunHistory(current, [current, other]).map((r) => r.id)).toEqual(['cur'])
  })

  test('fan-out shard children (parentNodeRunId != null) are excluded', () => {
    const current = makeRun({ id: 'cur' })
    const shard = makeRun({ id: 'shard', parentNodeRunId: 'cur' })
    expect(nodeRunHistory(current, [current, shard]).map((r) => r.id)).toEqual(['cur'])
  })

  test('always includes current run so the active row can be highlighted', () => {
    const current = makeRun({ id: 'cur' })
    expect(nodeRunHistory(current, [current]).map((r) => r.id)).toEqual(['cur'])
  })

  test('pure-retry history (no iteration variety) renders as a single list', () => {
    // The previous split returned `iterations=[]` here and relied on a
    // separate retry box — that box no longer exists, so the helper must
    // return every retry interleaved with current.
    // RFC-074 PR-C: sorted by id (creation order); causal ids r0<r1<cur.
    const current = makeRun({ id: '03cur', retryIndex: 2 })
    const r0 = makeRun({ id: '01r0', retryIndex: 0 })
    const r1 = makeRun({ id: '02r1', retryIndex: 1 })
    expect(nodeRunHistory(current, [current, r1, r0]).map((r) => r.id)).toEqual([
      '01r0',
      '02r1',
      '03cur',
    ])
  })

  test('clarify-loop case: agent_p69bj1 4-row timeline preserved end-to-end', () => {
    // RFC-074 PR-C: clarify generations are id-ordered (each rerun minted later
    // carries a larger ULID). Causal ids c0<c1<c2<cur reproduce the timeline.
    const c0 = makeRun({ id: '01c0', retryIndex: 0, startedAt: 100 })
    const c1 = makeRun({ id: '01c1', retryIndex: 0, startedAt: 200 })
    const c2 = makeRun({ id: '01c2', retryIndex: 0, startedAt: 300 })
    const cur = makeRun({ id: '01cur', retryIndex: 0, startedAt: 400, status: 'running' })
    expect(nodeRunHistory(cur, [c0, c1, c2, cur]).map((r) => r.id)).toEqual([
      '01c0',
      '01c1',
      '01c2',
      '01cur',
    ])
  })

  test('sort order is (iteration, reviewIteration, id)', () => {
    const a = makeRun({ id: '01a', iteration: 0, reviewIteration: 0 })
    const b = makeRun({ id: '01b', iteration: 0, reviewIteration: 1 })
    const c = makeRun({ id: '01c', iteration: 1, reviewIteration: 0 })
    const cur = makeRun({ id: '01cur', iteration: 2 })
    expect(nodeRunHistory(cur, [c, b, a, cur]).map((r) => r.id)).toEqual([
      '01a',
      '01b',
      '01c',
      '01cur',
    ])
  })

  // RFC-074 PR-C: a clarify-driven rerun is minted later than the done row it
  // supersedes, so its id is larger and it sorts AFTER. Causal ids reproduce
  // the "old round then this round" timeline without the retired cci key.
  test('clarify rerun: later-minted row (larger id) sorts after the prior done row', () => {
    const oldDone = makeRun({ id: '01old', retryIndex: 0, startedAt: 100 })
    const newPending = makeRun({ id: '02new', retryIndex: 0, status: 'pending', startedAt: 200 })
    expect(nodeRunHistory(newPending, [newPending, oldDone]).map((r) => r.id)).toEqual([
      '01old',
      '02new',
    ])
  })

  test('mixed: cross-iteration siblings + same-tuple retries interleave by id', () => {
    // Causal ids reflect creation order: gen1, gen1-retry, gen2, gen2-retry(cur).
    const earlierIter = makeRun({ id: '01pi', retryIndex: 0 })
    const earlierIterRetry = makeRun({ id: '02pi-rt', retryIndex: 1 })
    const sameTupleRetry = makeRun({ id: '03rt', retryIndex: 0 })
    const cur = makeRun({ id: '04cur', retryIndex: 1 })
    expect(
      nodeRunHistory(cur, [cur, sameTupleRetry, earlierIter, earlierIterRetry]).map((r) => r.id),
    ).toEqual(['01pi', '02pi-rt', '03rt', '04cur'])
  })
})

describe('clarifyRoundForRun (RFC-074 PR-C — id-order generation derivation)', () => {
  test('first generation (only retry=0 row) → round 0', () => {
    const r0 = makeRun({ id: '01a', retryIndex: 0 })
    expect(clarifyRoundForRun(r0, [r0])).toBe(0)
  })

  test('each later done generation row is the next round', () => {
    const g0 = makeRun({ id: '01g0', status: 'done' })
    const g1 = makeRun({ id: '02g1', status: 'done' })
    const g2 = makeRun({ id: '03g2', status: 'done' })
    const runs = [g0, g1, g2]
    expect(clarifyRoundForRun(g0, runs)).toBe(0)
    expect(clarifyRoundForRun(g1, runs)).toBe(1)
    expect(clarifyRoundForRun(g2, runs)).toBe(2)
  })

  test('a process retry (its predecessor failed) stays in its generation', () => {
    // RFC-074 PR-C (corrected): a process / envelope-followup retry fires only
    // AFTER a `failed` attempt (scheduler decideEnvelopeFollowup requires
    // prev.status === 'failed'), so it follows a non-`done` row and belongs to
    // the SAME generation. The round counts prior COMPLETED (done) generations,
    // retry-agnostic — NOT retry=0 rows.
    const g0 = makeRun({ id: '01g0', retryIndex: 0, status: 'done' }) // gen 0, done
    const g1fail = makeRun({ id: '02g1', retryIndex: 0, status: 'failed' }) // gen 1, attempt 1 crashed
    const g1retry = makeRun({ id: '03g1r', retryIndex: 1, status: 'done' }) // gen 1, retry succeeded
    const runs = [g0, g1fail, g1retry]
    expect(clarifyRoundForRun(g1fail, runs)).toBe(1) // one prior done generation (g0)
    expect(clarifyRoundForRun(g1retry, runs)).toBe(1) // same gen 1 — g1fail (failed) not counted
  })

  test('cross-clarify designer rerun (retryIndex = max+1) is a NEW round — RFC-074 regression fix', () => {
    // Regression repro: triggerDesignerRerun mints the cross-clarify rerun at
    // retryIndex = max+1 (NOT 0) to keep the scheduler isClarifyRerun gate
    // false. The retired `retryIndex === 0` anchor therefore collapsed every
    // designer generation to round 0 (under-count). The prior-done id-order
    // derivation counts it correctly (pre-migration cci=1). This assertion is
    // RED under the old retry=0 filter and GREEN under the corrected helper.
    const d0 = makeRun({ id: '01d0', retryIndex: 0, status: 'done' }) // first design, done
    const dRerun = makeRun({ id: '02d1', retryIndex: 5, status: 'done' }) // cross-clarify rerun @ retry max+1
    expect(clarifyRoundForRun(dRerun, [d0, dRerun])).toBe(1)
  })

  test('round is scoped per (iteration, reviewIteration)', () => {
    const i0 = makeRun({ id: '01i0', iteration: 0, status: 'done' })
    const i1 = makeRun({ id: '02i1', iteration: 1, status: 'done' })
    // i1 is the first generation within its own iteration → round 0.
    expect(clarifyRoundForRun(i1, [i0, i1])).toBe(0)
  })

  test('US-2 re-review: a second done top-level row counts as a round (unchanged by the fix)', () => {
    // A review node's RFC-005 US-2 re-review mints a second done top-level row
    // at the SAME reviewIteration. Both the old retry=0 filter and the new
    // prior-done derivation count it as round 1 for review nodes — documenting
    // that this fix does NOT change review-node round display (the separate
    // "review nodes should not show a clarify chip at all" concern is tracked
    // independently and is out of scope for the designer regression).
    const r0 = makeRun({ id: '01r0', retryIndex: 0, status: 'done' })
    const r1 = makeRun({ id: '02r1', retryIndex: 0, status: 'done' })
    expect(clarifyRoundForRun(r1, [r0, r1])).toBe(1)
  })

  // Workgroup regression (task 01KXFYSZ7GQW8GW191VM1GWAWY): all member runs
  // share the `__wg_member__` node and are top-level, distinguished ONLY by
  // shardKey (assignment id / `msg:*`). The pre-fix derivation ignored
  // shardKey, so three PARALLEL assignments counted each other as prior
  // clarify generations and rendered 初次 / 反问#1 / 反问#2. The fix mirrors
  // the backend's canonical `priorDoneGenerationsForRun` shardKey scope.
  describe('workgroup host runs (shard-scoped lineages)', () => {
    test('parallel member assignments are independent lineages — all round 0', () => {
      const alpha = makeRun({ id: '01a', nodeId: '__wg_member__', shardKey: 'asg1' })
      const gamma = makeRun({ id: '02g', nodeId: '__wg_member__', shardKey: 'asg3' })
      const beta = makeRun({
        id: '03b',
        nodeId: '__wg_member__',
        shardKey: 'asg2',
        status: 'failed',
      })
      const betaRetry = makeRun({
        id: '04br',
        nodeId: '__wg_member__',
        shardKey: 'asg2',
        retryIndex: 1,
      })
      const runs = [alpha, gamma, beta, betaRetry]
      expect(clarifyRoundForRun(alpha, runs)).toBe(0)
      expect(clarifyRoundForRun(gamma, runs)).toBe(0)
      expect(clarifyRoundForRun(beta, runs)).toBe(0)
      expect(clarifyRoundForRun(betaRetry, runs)).toBe(0)
    })

    test('clarify-answer rerun of the SAME assignment (same shardKey) is round 1', () => {
      // RFC-182 design-gate P1: a clarify-answer host rerun keeps its shard
      // lineage — the prior done row of the SAME shardKey is a real prior
      // generation and must still count.
      const asked = makeRun({ id: '01q', nodeId: '__wg_member__', shardKey: 'asg1' })
      const other = makeRun({ id: '02o', nodeId: '__wg_member__', shardKey: 'asg2' })
      const resumed = makeRun({ id: '03r', nodeId: '__wg_member__', shardKey: 'asg1' })
      expect(clarifyRoundForRun(resumed, [asked, other, resumed])).toBe(1)
    })

    test('leader rounds never derive a clarify round', () => {
      // Successive `__wg_leader__` done rows are LEADER ROUNDS minted by the
      // turn machinery (wg-leader-round), all on the same null-shard lineage
      // — id-order cannot separate them from clarify generations, so the
      // derivation is suppressed outright for the leader host node.
      const round1 = makeRun({ id: '01l1', nodeId: '__wg_leader__' })
      const round2 = makeRun({ id: '02l2', nodeId: '__wg_leader__', retryIndex: 1 })
      const runs = [round1, round2]
      expect(clarifyRoundForRun(round1, runs)).toBe(0)
      expect(clarifyRoundForRun(round2, runs)).toBe(0)
    })
  })
})

describe('formatIterationLabel', () => {
  test('all counters zero → "initial"', () => {
    expect(formatIterationLabel(makeRun({ id: 'x' }), { t })).toBe('nodeDrawer.iterInitial')
  })

  test('only clarify non-zero → single chunk, no retry suffix', () => {
    // RFC-074 PR-C: the clarify round is the derived 3rd arg, not a row field.
    expect(formatIterationLabel(makeRun({ id: 'x' }), { t }, 2)).toBe('nodeDrawer.iterClarify=2')
  })

  test('loop + review + clarify joined with " · " in canonical order', () => {
    const run = makeRun({ id: 'x', iteration: 3, reviewIteration: 1 })
    expect(formatIterationLabel(run, { t }, 2)).toBe(
      'nodeDrawer.iterLoop=3 · nodeDrawer.iterReview=1 · nodeDrawer.iterClarify=2',
    )
  })

  test('retryIndex > 0 appends a retry chunk — covers the unified list', () => {
    // Pure retry of clarify round 1: rendered inline as the iteration label.
    const run = makeRun({ id: 'x', retryIndex: 2 })
    expect(formatIterationLabel(run, { t }, 1)).toBe(
      'nodeDrawer.iterClarify=1 · nodeDrawer.iterRetry=2',
    )
  })

  test('all counters zero but retryIndex > 0 → "initial · retry#N"', () => {
    // Edge case: a retry of the initial attempt shouldn't drop the
    // "initial" anchor or we'd render a bare "retry#1" with no context.
    const run = makeRun({ id: 'x', retryIndex: 1 })
    expect(formatIterationLabel(run, { t })).toBe('nodeDrawer.iterInitial · nodeDrawer.iterRetry=1')
  })

  // RFC-064: previously this section had 3 cases pinning a separate
  // `crossClarifyIteration` chip / fallthrough. Under the unified
  // clarifyIteration counter, mintQuestionerRerun / triggerDesignerRerun
  // now bump the single field on the same axis as self-clarify (design.md
  // §10.5 option D1), so the cross-specific label branch was deleted along
  // with its tests. The "clarify counter > 0 wins over initial" semantics
  // is now covered uniformly by the existing clarifyIteration cases above
  // — equally valid for both self and cross flows.

  // RFC-182 P1-3 turn-kind prefixes for workgroup host runs. Paired with the
  // shard-scoped clarifyRoundForRun above, a parallel assignment run renders
  // as a bare "派发轮" — never "派发轮 · 反问#N".
  test('workgroup member assignment run leads with the assignment turn kind, no initial chunk', () => {
    const run = makeRun({ id: 'x', nodeId: '__wg_member__', shardKey: '01ASG' })
    expect(formatIterationLabel(run, { t })).toBe('workgroups.room.turnKindAssignment')
  })

  test('workgroup member msg:* run leads with the mention turn kind', () => {
    const run = makeRun({ id: 'x', nodeId: '__wg_member__', shardKey: 'msg:m1:5' })
    expect(formatIterationLabel(run, { t })).toBe('workgroups.room.turnKindMessage')
  })

  test('workgroup leader run leads with the leader turn kind; the ordinal retryIndex is NOT a retry', () => {
    // driveLeaderTurn mints retryIndex = prior-leader-run-count, so a normal
    // second round carries retryIndex=1 with zero retries. Without an
    // explicit retryOrdinal the label must suppress the suffix rather than
    // render a lying "重试#1" (Codex impl-gate P2 on this fix).
    const run = makeRun({ id: 'x', nodeId: '__wg_leader__', retryIndex: 1 })
    expect(formatIterationLabel(run, { t })).toBe('workgroups.room.turnKindLeader')
  })

  test('workgroup run with a derived retryOrdinal appends the real retry suffix', () => {
    const run = makeRun({ id: 'x', nodeId: '__wg_member__', shardKey: '01ASG', retryIndex: 3 })
    expect(formatIterationLabel(run, { t }, 0, 1)).toBe(
      'workgroups.room.turnKindAssignment · nodeDrawer.iterRetry=1',
    )
  })

  test('regular node keeps raw retryIndex when no retryOrdinal is passed', () => {
    const run = makeRun({ id: 'x', retryIndex: 2 })
    expect(formatIterationLabel(run, { t })).toBe('nodeDrawer.iterInitial · nodeDrawer.iterRetry=2')
  })

  // RFC-630 local check (2026-11-28, real data): RFC-630 renamed the suffix "重试#N" to
  // "失败重试 #N", and a reviewer's rerun after answers (attempt counter 1, nothing failed) read
  // "反问后续跑 #1 · 失败重试 #1". The suffix now follows the run's cause, as the observation page
  // names it; the count comes from the lineage.
  test('a rerun after answers is not a failure retry, whatever the attempt counter says', () => {
    const initial = makeRun({ id: '01i', rerunCause: 'initial' })
    const rerun = makeRun({ id: '02r', rerunCause: 'clarify-answer', retryIndex: 1 })
    const runs = [initial, rerun]
    expect(displayRetryForRun(rerun, runs)).toBe(0)
    expect(
      formatIterationLabel(
        rerun,
        { t },
        clarifyRoundForRun(rerun, runs),
        displayRetryForRun(rerun, runs),
      ),
    ).toBe('nodeDrawer.iterClarify=1')
    // A cross-clarify designer rerun moves the counter to max+1: still no retry.
    const designer = makeRun({ id: '02d', rerunCause: 'cross-clarify-answer', retryIndex: 5 })
    expect(
      formatIterationLabel(designer, { t }, 1, displayRetryForRun(designer, [initial, designer])),
    ).toBe('nodeDrawer.iterClarify=1')
  })

  // What the drawer and the session picker render: the label with the derived clarify round and
  // retry count, as both callers pass them.
  const label = (run: NodeRun, runs: readonly NodeRun[]) =>
    formatIterationLabel(run, { t }, clarifyRoundForRun(run, runs), displayRetryForRun(run, runs))

  test('a failure retry is named so, counted from the failure retries before it', () => {
    const initial = makeRun({ id: '01i', rerunCause: 'initial', status: 'failed' })
    const retry1 = makeRun({
      id: '02r',
      rerunCause: 'process-retry',
      retryIndex: 1,
      status: 'failed',
    })
    const retry2 = makeRun({ id: '03r', rerunCause: 'process-retry', retryIndex: 2 })
    const runs = [initial, retry1, retry2]
    expect(label(retry1, runs)).toBe('nodeDrawer.iterInitial · nodeDrawer.iterRetry=1')
    expect(label(retry2, runs)).toBe('nodeDrawer.iterInitial · nodeDrawer.iterRetry=2')
    expect(displayRetryForRun(retry2, runs)).toBe(2)
  })

  // Implementation gate of the local-check fixes (P2): a workgroup turn re-run because its output
  // broke the protocol follows a FINISHED turn of the same shard, and read "反问后续跑 #1".
  test('a protocol retry of a workgroup turn is a failure retry, never a rerun after answers', () => {
    const member = { nodeId: '__wg_member__', shardKey: 'asg1' } as const
    const turn = makeRun({ id: '01t', ...member, rerunCause: 'wg-assignment' })
    const protocol1 = makeRun({
      id: '02p',
      ...member,
      rerunCause: 'wg-protocol-retry',
      retryIndex: 1,
    })
    const protocol2 = makeRun({
      id: '03p',
      ...member,
      rerunCause: 'wg-protocol-retry',
      retryIndex: 2,
    })
    const runs = [turn, protocol1, protocol2]
    expect(clarifyRoundForRun(protocol1, runs)).toBe(0)
    expect(label(protocol1, runs)).toBe(
      'workgroups.room.turnKindAssignment · nodeDrawer.iterRetry=1',
    )
    // Consecutive protocol retries count on, though each turn before them finished.
    expect(label(protocol2, runs)).toBe(
      'workgroups.room.turnKindAssignment · nodeDrawer.iterRetry=2',
    )
  })

  // Same gate (P2): a re-dispatch after a finished run starts a new logical round; it read
  // "反问后续跑 #1 · 其它重跑". The scheduler's `continuesClarifyLineage` does not carry a clarify
  // lineage over it, nor over a manual retry; it does over a crash retry or a revival.
  test('a clarify round only where the run carries on an answer, as the scheduler decides', () => {
    const initial = makeRun({ id: '01i', rerunCause: 'initial' })
    const redispatch = makeRun({ id: '02s', rerunCause: 'stale-redispatch' })
    expect(label(redispatch, [initial, redispatch])).toBe('nodeDrawer.iterOtherRerun')
    // A crash retry of a rerun after answers keeps its round.
    const answer = makeRun({ id: '02a', rerunCause: 'clarify-answer', status: 'failed' })
    const crash = makeRun({ id: '03c', rerunCause: 'process-retry' })
    expect(label(crash, [initial, answer, crash])).toBe(
      'nodeDrawer.iterClarify=1 · nodeDrawer.iterRetry=1',
    )
    // A revival after a restart interrupted a rerun after answers keeps it too.
    const interrupted = makeRun({ id: '02a', rerunCause: 'clarify-answer', status: 'interrupted' })
    const revived = makeRun({ id: '03v', rerunCause: 'revival' })
    expect(label(revived, [initial, interrupted, revived])).toBe(
      'nodeDrawer.iterClarify=1 · nodeDrawer.iterOtherRerun',
    )
  })

  test('a manual retry: its placeholder is the user’s retry, the run after it "other rerun"', () => {
    const failed = makeRun({ id: '01f', rerunCause: 'initial', status: 'failed' })
    const placeholder = makeRun({ id: '02p', rerunCause: 'retry-node', status: 'failed' })
    const revival = makeRun({ id: '03v', rerunCause: 'revival', retryIndex: 2 })
    const runs = [failed, placeholder, revival]
    expect(label(placeholder, runs)).toBe('nodeDrawer.iterManualRetry')
    expect(displayRetryForRun(revival, runs)).toBe(0)
    expect(label(revival, runs)).toBe('nodeDrawer.iterOtherRerun')
  })

  // Same gate (P1): a fan-out shard and the aggregator hang off the wrapper's run. Their lineage
  // required a top-level parent and was always empty, so a retried shard showed 0 retries and
  // every later retry read "#1".
  test('a retried fan-out shard counts the retries of the same shard under the same run', () => {
    const shard = { nodeId: 'audit', parentNodeRunId: 'wrapper-1', shardKey: 'src/a.ts' } as const
    const first = makeRun({ id: '01s', ...shard, rerunCause: 'fanout-shard', status: 'failed' })
    const retry1 = makeRun({
      id: '02s',
      ...shard,
      rerunCause: 'process-retry',
      retryIndex: 1,
      status: 'failed',
    })
    const retry2 = makeRun({ id: '03s', ...shard, rerunCause: 'process-retry', retryIndex: 2 })
    // Another shard and another wrapper run do not count.
    const other = makeRun({
      id: '01o',
      ...shard,
      shardKey: 'src/b.ts',
      rerunCause: 'fanout-shard',
      status: 'failed',
    })
    const elsewhere = makeRun({
      id: '01e',
      ...shard,
      parentNodeRunId: 'wrapper-0',
      rerunCause: 'process-retry',
      status: 'failed',
    })
    const runs = [elsewhere, other, first, retry1, retry2]
    expect(displayRetryForRun(retry1, runs)).toBe(1)
    expect(displayRetryForRun(retry2, runs)).toBe(2)
    expect(label(retry2, runs)).toBe('nodeDrawer.iterInitial · nodeDrawer.iterRetry=2')
    // Legacy rows without a cause: the failed attempts before it under the same run.
    const legacy = (run: NodeRun) => ({ ...run, rerunCause: null })
    expect(displayRetryForRun(legacy(retry2), runs.map(legacy))).toBe(2)
  })
})

// Implementation gate of the RFC-630 local-check fixes, round 2.
describe('run labels across crash retries, workgroup answers and old workgroup turns', () => {
  const label = (run: NodeRun, runs: readonly NodeRun[]) =>
    formatIterationLabel(
      run,
      { t },
      clarifyRoundForRun(run, runs),
      displayRetryForRun(run, runs),
      runs,
    )

  // (P3) A crash retry of a revival or a re-dispatch read "首次执行 · 失败重试 #1", while a crash
  // retry of a rerun after answers kept its "反问后续跑 #n".
  test('a crash retry of a revival or a re-dispatch is still "other rerun"', () => {
    const failed = makeRun({ id: '01f', rerunCause: 'initial', status: 'failed' })
    const placeholder = makeRun({ id: '02p', rerunCause: 'retry-node', status: 'failed' })
    const revival = makeRun({ id: '03v', rerunCause: 'revival', status: 'failed' })
    const crash = makeRun({ id: '04c', rerunCause: 'process-retry' })
    expect(label(crash, [failed, placeholder, revival, crash])).toBe(
      'nodeDrawer.iterOtherRerun · nodeDrawer.iterRetry=1',
    )
    const initial = makeRun({ id: '01i', rerunCause: 'initial' })
    const redispatch = makeRun({ id: '02s', rerunCause: 'stale-redispatch', status: 'failed' })
    const retry = makeRun({ id: '03r', rerunCause: 'process-retry' })
    expect(label(retry, [initial, redispatch, retry])).toBe(
      'nodeDrawer.iterOtherRerun · nodeDrawer.iterRetry=1',
    )
  })

  // (P3) The retries of a workgroup member's answer turn are protocol retries: they carry the
  // answer on, and the turn whose output they replace is not a finished generation.
  test('a protocol retry of a member’s answer turn keeps its rerun after answers', () => {
    const member = { nodeId: '__wg_member__', shardKey: 'asg1' } as const
    const turn = makeRun({ id: '01t', ...member, rerunCause: 'wg-assignment' })
    const answer = makeRun({ id: '02a', ...member, rerunCause: 'clarify-answer' })
    const protocol = makeRun({ id: '03p', ...member, rerunCause: 'wg-protocol-retry' })
    const runs = [turn, answer, protocol]
    expect(clarifyRoundForRun(protocol, runs)).toBe(1)
    expect(label(protocol, runs)).toBe(
      'workgroups.room.turnKindAssignment · nodeDrawer.iterClarify=1 · nodeDrawer.iterRetry=1',
    )
    // The turn that broke the protocol is not counted as a finished round: an answer after its
    // retry is the first.
    const broken = makeRun({ id: '01b', ...member, rerunCause: 'wg-assignment' })
    const retried = makeRun({ id: '02r', ...member, rerunCause: 'wg-protocol-retry' })
    const answered = makeRun({ id: '03a', ...member, rerunCause: 'clarify-answer' })
    expect(clarifyRoundForRun(answered, [broken, retried, answered])).toBe(1)
  })

  // (P3) Before RFC-187 (2026-07) a workgroup turn that re-ran a failed one carried the turn's
  // own cause; the drawer counted it a retry then and still does.
  test('an old workgroup turn after a failed one is still a failure retry', () => {
    const member = { nodeId: '__wg_member__', shardKey: 'asg1' } as const
    const failed = makeRun({ id: '01f', ...member, rerunCause: 'wg-assignment', status: 'failed' })
    const rerun = makeRun({ id: '02r', ...member, rerunCause: 'wg-assignment', retryIndex: 1 })
    expect(displayRetryForRun(rerun, [failed, rerun])).toBe(1)
    expect(label(rerun, [failed, rerun])).toBe(
      'workgroups.room.turnKindAssignment · nodeDrawer.iterRetry=1',
    )
  })

  // Round 3 (P3): such an old retry of a member’s answer turn carries the answer on.
  test('an old workgroup retry of an answer turn keeps its rerun after answers', () => {
    const member = { nodeId: '__wg_member__', shardKey: 'asg1' } as const
    const turn = makeRun({ id: '01t', ...member, rerunCause: 'wg-assignment' })
    const answer = makeRun({ id: '02a', ...member, rerunCause: 'clarify-answer', status: 'failed' })
    const retry = makeRun({ id: '03r', ...member, rerunCause: 'wg-assignment' })
    expect(label(retry, [turn, answer, retry])).toBe(
      'workgroups.room.turnKindAssignment · nodeDrawer.iterClarify=1 · nodeDrawer.iterRetry=1',
    )
  })

  test('cross-clarify designer and questioner reruns are reruns after answers', () => {
    const initial = makeRun({ id: '01i', rerunCause: 'initial' })
    for (const cause of ['cross-clarify-answer', 'cross-clarify-questioner-rerun']) {
      const rerun = makeRun({ id: '02r', rerunCause: cause, retryIndex: 3 })
      expect(label(rerun, [initial, rerun]), cause).toBe('nodeDrawer.iterClarify=1')
    }
  })

  // (P1) The drawer's statistics took the retry count from `nodeRunHistory`, which keeps
  // top-level rows only: a fan-out shard found no siblings and every retry read 1.
  test('the drawer derives the retry count and clarify round from every run of the task', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '..', 'src/components/NodeDetailDrawer.tsx'),
      'utf8',
    )
    expect(src).toContain('displayRetryForRun(run, runs)')
    expect(src).toContain('clarifyRoundForRun(run, runs)')
    expect(src).toContain('displayRetryForRun(r, runs)')
    expect(src).not.toMatch(/(displayRetryForRun|clarifyRoundForRun)\([a-z]+, history\)/)
  })
})

describe('displayRetryForRun (retryIndex is an attempt counter, not a retry count)', () => {
  test('regular node: the failed executions before it in its generation, not the counter', () => {
    const run = makeRun({ id: '03x', retryIndex: 2 })
    const fail1 = makeRun({ id: '01f', status: 'failed' })
    const fail2 = makeRun({ id: '02f', retryIndex: 1, status: 'failed' })
    expect(displayRetryForRun(run, [fail1, fail2, run])).toBe(2)
    // Alone in the list, nothing before it failed.
    expect(displayRetryForRun(run, [run])).toBe(0)
  })

  test('leader round 2 (retryIndex=1, prior round done) → 0 retries', () => {
    const round1 = makeRun({ id: '01l1', nodeId: '__wg_leader__' })
    const round2 = makeRun({ id: '02l2', nodeId: '__wg_leader__', retryIndex: 1 })
    expect(displayRetryForRun(round2, [round1, round2])).toBe(0)
  })

  test('assignment failed → rerun counts as retry#1', () => {
    const fail = makeRun({ id: '01f', nodeId: '__wg_member__', shardKey: 'asg1', status: 'failed' })
    const retry = makeRun({ id: '02r', nodeId: '__wg_member__', shardKey: 'asg1', retryIndex: 1 })
    expect(displayRetryForRun(retry, [fail, retry])).toBe(1)
  })

  test('clarify-answer resume after a done row is NOT a retry', () => {
    // Lineage: [failed, done(retry that asked), clarify-resume]. The failure
    // belongs to the generation it crashed in — the resume after the done row
    // starts fresh at 0 retries.
    const fail = makeRun({ id: '01f', nodeId: '__wg_member__', shardKey: 'asg1', status: 'failed' })
    const asked = makeRun({ id: '02d', nodeId: '__wg_member__', shardKey: 'asg1', retryIndex: 1 })
    const resume = makeRun({ id: '03c', nodeId: '__wg_member__', shardKey: 'asg1', retryIndex: 2 })
    expect(displayRetryForRun(resume, [fail, asked, resume])).toBe(0)
  })

  test('other assignments (different shardKey) never bleed into the count', () => {
    const otherFail = makeRun({
      id: '01of',
      nodeId: '__wg_member__',
      shardKey: 'asg9',
      status: 'failed',
    })
    const mine = makeRun({ id: '02m', nodeId: '__wg_member__', shardKey: 'asg1', retryIndex: 4 })
    expect(displayRetryForRun(mine, [otherFail, mine])).toBe(0)
  })
})

// A question given to a node in a finished wrapper makes the wrapper go on, which is a run of its own, and a wrapper that
// is entered again starts over with one. They read "其它重跑" and "首次执行": two first executions in one history, and
// nothing to tell which run kept what the wrapper had done.
describe('the runs of a wrapper itself', () => {
  const labels = (runs: readonly NodeRun[]) =>
    runs.map((run) =>
      formatIterationLabel(
        run,
        { t },
        clarifyRoundForRun(run, runs),
        displayRetryForRun(run, runs),
        runs,
      ),
    )
  const box = (id: string, rerunCause: NodeRun['rerunCause'], over: Partial<NodeRun> = {}) =>
    makeRun({ id, nodeId: 'box', rerunCause, ...over })

  test('the first is a first execution, one goes on, one starts over: three names', () => {
    expect(
      labels([
        box('01', 'wrapper-init'),
        box('02', 'wrapper-goes-on'),
        box('03', 'wrapper-init'),
        box('04', 'wrapper-goes-on'),
      ]),
    ).toEqual([
      'nodeDrawer.iterInitial',
      'nodeDrawer.iterWentOn',
      'nodeDrawer.iterStartedOver',
      'nodeDrawer.iterWentOn',
    ])
  })

  test('in a loop the name stands behind the round, and every round has its own first', () => {
    const inLoop = { containerRunId: 'loop-1' }
    expect(
      labels([
        box('01', 'wrapper-init', { ...inLoop, iteration: 0, scopePath: 'loop:0' }),
        box('02', 'wrapper-init', { ...inLoop, iteration: 1, scopePath: 'loop:1' }),
        box('03', 'wrapper-goes-on', { ...inLoop, iteration: 1, scopePath: 'loop:1' }),
        box('04', 'wrapper-init', { ...inLoop, iteration: 1, scopePath: 'loop:1' }),
      ]),
    ).toEqual([
      'loop#0',
      'loop#1',
      'loop#1 · nodeDrawer.iterWentOn',
      'loop#1 · nodeDrawer.iterStartedOver',
    ])
  })

  test('a retry by hand leaves its placeholder; the run after it starts over or goes on', () => {
    const failed = box('01', 'wrapper-init', { status: 'failed' })
    const placeholder = box('02', 'retry-node', { status: 'failed' })
    expect(labels([failed, placeholder, box('03', 'wrapper-init')])).toEqual([
      'nodeDrawer.iterInitial',
      'nodeDrawer.iterManualRetry',
      'nodeDrawer.iterStartedOver',
    ])
    expect(labels([failed, placeholder, box('03', 'wrapper-goes-on')])).toEqual([
      'nodeDrawer.iterInitial',
      'nodeDrawer.iterManualRetry',
      'nodeDrawer.iterWentOn',
    ])
  })

  test('a placeholder is no execution: the first run after it is a first execution', () => {
    expect(
      labels([box('01', 'retry-node-cascade', { status: 'failed' }), box('02', 'wrapper-init')]),
    ).toEqual(['nodeDrawer.iterManualRetry', 'nodeDrawer.iterInitial'])
  })
})

describe('NodeDetailDrawer run-history list', () => {
  // Source-level lock for the unified Stats history section:
  //   - single list, no separate retries box
  //   - active row highlighted + aria-current + disabled (no self-click)
  // If anyone reintroduces statRetries or removes the active affordances
  // this test goes red.
  const src = readFileSync(
    resolve(import.meta.dirname, '..', 'src/components/NodeDetailDrawer.tsx'),
    'utf8',
  )

  test('uses the single unified history list, not the old two-section layout', () => {
    expect(src).toContain('stats-history-list')
    expect(src).toContain("t('nodeDrawer.statHistory')")
    expect(src).not.toContain('stats-retries-list')
    expect(src).not.toContain('stats-iterations-list')
    expect(src).not.toContain("t('nodeDrawer.statRetries')")
    expect(src).not.toContain("t('nodeDrawer.statIterations')")
  })

  test('history list applies the --active class when row.id === run.id', () => {
    expect(src).toContain('retries-history__item--active')
    expect(src).toMatch(/const isActive\s*=\s*r\.id\s*===\s*run\.id/)
  })

  test('active row sets aria-current and disables click', () => {
    expect(src).toMatch(/aria-current=\{isActive \? 'true' : undefined\}/)
    expect(src).toMatch(/disabled=\{isActive\}/)
  })
})

// Implementation gate of the RFC-630 local-check fixes (P3): the task page's node-runs table
// printed the row's attempt counter, so a rerun after answers read 1 there and 0 in the drawer.
describe('the task page node-runs table counts retries as the drawer does', () => {
  const src = readFileSync(
    resolve(import.meta.dirname, '..', 'src/routes/tasks.detail.tsx'),
    'utf8',
  )

  test('the retry cell goes through displayRetryForRun, never the raw attempt counter', () => {
    expect(src).toContain('{displayRetryForRun(r, runs)}')
    expect(src).not.toContain('{r.retryIndex}')
  })
})
