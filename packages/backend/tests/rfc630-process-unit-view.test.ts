// RFC-630 proposal §5.4 (design/RFC-630-observability-scope-aspect-navigation) — one
// task or case (`domain/process/unitView.ts`).
//
// Locks the row of a unit (its type, capability, waiting flag, calls and token
// classes; a capability whose source is gone is marked deleted), its whole course
// (a line per stage: executions with their cause, failure and agent, models and
// spend; a running one open-ended; a wrapper's own invocations; waits, those of the
// tasks it started marked inherited; the tasks a stage started), every gate round
// (inherited ones with the task they happened in; who decided hidden from viewers
// who may not see people) and what the tasks it started spent, apart from its own.
import { describe, expect, test } from 'bun:test'
import type { ObservationUnitRef } from '@agent-workflow/shared'
import { unitNumbers, NO_ROW_EXTRAS } from '@/modules/run-observability/domain/process/unitSummary'
import {
  observationUnitRowOf,
  unitGateRoundsOf,
  unitInvokedOf,
  unitTimelineOf,
} from '@/modules/run-observability/domain/process/unitView'
import {
  HOUR,
  MIN,
  NOW,
  callOf,
  factsOf,
  gateOf,
  invokedOf,
  modelOf,
  runOf,
  stageOf,
  tokens,
  unitOf,
  wrapperOf,
} from './helpers/rfc630ProcessBuilders'

const STAGES = [
  stageOf('design', { label: 'Design', order: 0 }),
  stageOf('review', { kind: 'review', label: 'Review', order: 1 }),
  stageOf('loop', { kind: 'wrapper-loop', order: 2 }),
  stageOf('code', { parentKey: 'loop', order: 3 }),
  stageOf('call', { kind: 'call-workflow', label: 'Sub flow', order: 4 }),
  stageOf('output', { kind: 'output', order: 5 }),
]

const child: ObservationUnitRef = { type: 'workflow', id: 'child', name: 'Child task' }
const childRef = (taskId: string) => (taskId === 'child' ? child : null)

function scenario() {
  return factsOf({
    unit: unitOf({ status: 'active', outcome: 'awaiting_review', endedAt: null, waiting: true }),
    runs: [
      runOf({ id: 'r1', stageKey: 'design', startedAt: 0, endedAt: 10 * MIN }),
      runOf({
        id: 'r2',
        stageKey: 'design',
        cause: 'review-rework',
        startedAt: 2 * HOUR,
        endedAt: null,
        status: 'running',
      }),
      runOf({
        id: 'r3',
        stageKey: 'code',
        cause: 'auto-retry',
        startedAt: 20 * MIN,
        endedAt: 30 * MIN,
        status: 'failed',
        failed: true,
        failureCode: 'timeout',
      }),
      runOf({ id: 'r4', stageKey: 'call', startedAt: 40 * MIN, endedAt: 90 * MIN }),
      // Pending: nothing to draw yet.
      runOf({ id: 'r5', stageKey: 'code', startedAt: null, endedAt: null, status: 'pending' }),
    ],
    usage: [
      callOf({
        stageKey: 'design',
        runId: 'r1',
        agentName: 'designer',
        tokenClasses: tokens(100),
        costNano: 10,
      }),
      callOf({
        stageKey: 'design',
        runId: 'r1',
        agentName: 'designer',
        tokenClasses: tokens(20),
        costNano: 2,
      }),
      callOf({
        stageKey: 'code',
        runId: 'r3',
        agentName: 'coder',
        tokenClasses: tokens(30),
        costNano: 3,
        // One of its calls has no price: the execution's cost is a lower bound.
        unpricedCalls: 1,
      }),
    ],
    models: [
      modelOf({ stageKey: 'design', runId: 'r1', model: 'sonnet' }),
      modelOf({ stageKey: 'design', runId: 'r1', model: 'haiku' }),
      modelOf({ stageKey: 'design', runId: 'r1', model: '' }),
    ],
    gates: [
      gateOf({
        instanceKey: 'rv',
        openedAt: 10 * MIN,
        closedAt: HOUR,
        outcome: 'iterated',
        measures: { comments: 3 },
      }),
      gateOf({ instanceKey: 'rv', ordinal: 2, openedAt: 3 * HOUR, closedAt: null, outcome: null }),
      gateOf({
        kind: 'clarify',
        stageKey: 'call',
        relatedStageKey: null,
        instanceKey: 'child\u001fask',
        inherited: true,
        childTaskId: 'child',
        openedAt: 50 * MIN,
        closedAt: 70 * MIN,
        outcome: 'continue',
        deciderUserId: 'carol',
        measures: { questions: 2 },
      }),
    ],
    wrappers: [
      wrapperOf({
        id: 'w1',
        stageKey: 'loop',
        cause: 'first',
        startedAt: 15 * MIN,
        finishedAt: 35 * MIN,
        durationMs: 20 * MIN,
      }),
    ],
    invoked: [
      invokedOf({ taskId: 'child', stageKey: 'call', tokens: 400, costNano: 40, calls: 2 }),
    ],
  })
}

describe('RFC-630 the row of a unit', () => {
  test('type, capability, waiting, calls and token classes', () => {
    const row = observationUnitRowOf(unitNumbers(scenario(), NOW), NO_ROW_EXTRAS)
    expect(row).toMatchObject({
      unitId: 'u1',
      status: 'active',
      outcome: 'awaiting_review',
      type: 'workflow',
      capability: { type: 'workflow', id: 'wf-1', name: 'Flow one', deleted: false },
      waiting: true,
      calls: 3,
      tokenClasses: tokens(150),
      tokens: 150,
      costNano: 15,
      // Its own rounds: the open one is not closed yet, the child's is not its own.
      interventions: 1,
    })
  })

  test('a capability whose source names nothing any more is a deleted one; no source is "-"', () => {
    const row = (over: Parameters<typeof unitOf>[0]) =>
      observationUnitRowOf(unitNumbers(factsOf({ unit: unitOf(over) }), NOW), NO_ROW_EXTRAS)
    expect(row({ subjectName: null }).capability).toEqual({
      type: 'workflow',
      id: 'wf-1',
      name: null,
      deleted: true,
    })
    expect(row({ subjectId: null, subjectName: null }).capability).toMatchObject({
      id: '-',
      deleted: false,
    })
    // An old agent task without an agent id is addressed by its frozen name.
    expect(row({ type: 'agent', subjectId: null, subjectName: 'Helper' }).capability).toEqual({
      type: 'agent',
      id: '~Helper',
      name: 'Helper',
      deleted: false,
    })
  })
})

describe('RFC-630 the whole course of a unit', () => {
  test('a line per stage with its executions, waits and the tasks it started', () => {
    const timeline = unitTimelineOf({ facts: scenario(), stages: STAGES, childRef })
    // Stages with nothing to draw (the output node) are left out.
    expect(timeline.map((line) => line.key)).toEqual(['design', 'review', 'loop', 'code', 'call'])
    const line = (key: string) => timeline.find((item) => item.key === key)!
    expect(line('design')).toMatchObject({ label: 'Design', kind: 'agent-single', parentKey: null })
    expect(line('design').runs).toEqual([
      {
        id: 'r1',
        cause: 'first',
        startedAt: 0,
        endedAt: 10 * MIN,
        failed: false,
        interrupted: false,
        failureCode: null,
        agentName: 'designer',
        // Distinct names, sorted; the part no model was attributed to is not a model.
        models: ['haiku', 'sonnet'],
        tokens: 120,
        costNano: 12,
        unpriced: false,
      },
      {
        id: 'r2',
        cause: 'review-rework',
        startedAt: 2 * HOUR,
        // Still running: open-ended.
        endedAt: null,
        failed: false,
        interrupted: false,
        failureCode: null,
        agentName: null,
        models: [],
        tokens: 0,
        costNano: 0,
        unpriced: false,
      },
    ])
    expect(line('code').runs).toMatchObject([
      {
        id: 'r3',
        cause: 'auto-retry',
        failed: true,
        failureCode: 'timeout',
        agentName: 'coder',
        // Implementation gate, round 2: tokens without a price never read as an exact amount.
        costNano: 3,
        unpriced: true,
      },
    ])
    // A wrapper's line holds its own invocations.
    expect(line('loop').runs).toMatchObject([
      { id: 'w1', cause: 'first', startedAt: 15 * MIN, endedAt: 35 * MIN },
    ])
    expect(line('review').waits).toEqual([
      {
        kind: 'review',
        ordinal: 1,
        startedAt: 10 * MIN,
        endedAt: HOUR,
        outcome: 'iterated',
        inherited: false,
      },
      {
        kind: 'review',
        ordinal: 2,
        startedAt: 3 * HOUR,
        endedAt: null,
        outcome: null,
        inherited: false,
      },
    ])
    expect(line('call')).toMatchObject({
      waits: [{ kind: 'clarify', inherited: true, startedAt: 50 * MIN, endedAt: 70 * MIN }],
      children: [child],
    })
  })

  test('every gate round, oldest first; the inherited ones name the task they happened in', () => {
    const rounds = unitGateRoundsOf({ facts: scenario(), stages: STAGES, childRef, people: true })
    expect(rounds.map((round) => [round.stageKey, round.kind, round.inherited])).toEqual([
      ['review', 'review', false],
      ['call', 'clarify', true],
      ['review', 'review', false],
    ])
    expect(rounds[0]).toEqual({
      stageKey: 'review',
      stageLabel: 'Review',
      kind: 'review',
      ordinal: 1,
      void: false,
      inherited: false,
      child: null,
      openedAt: 10 * MIN,
      closedAt: HOUR,
      outcome: 'iterated',
      comments: 3,
      questions: 0,
      deciderUserId: 'bob',
      // The builder's rounds are held on no node run.
      gateNodeRunId: null,
    })
    expect(rounds[1]).toMatchObject({
      stageLabel: 'Sub flow',
      child,
      questions: 2,
      deciderUserId: 'carol',
    })
    // Who decided is per-person detail.
    expect(
      unitGateRoundsOf({ facts: scenario(), stages: STAGES, childRef, people: false }).map(
        (round) => round.deciderUserId,
      ),
    ).toEqual([null, null, null])
  })

  test('what the tasks it started spent, with those tasks, apart from its own totals', () => {
    const invoked = unitInvokedOf(scenario(), (taskId) =>
      taskId === 'child' ? { ref: child, capabilityName: 'Flow two' } : null,
    )
    expect(invoked).toEqual({
      tasks: 1,
      tokens: 400,
      costNano: 40,
      unpriced: false,
      byStage: [{ stageKey: 'call', tasks: 1, tokens: 400, costNano: 40, unpriced: false }],
      units: [{ ...child, capabilityName: 'Flow two', tokens: 400, costNano: 40, unpriced: false }],
    })
    expect(unitInvokedOf(factsOf(), () => null)).toBeNull()
  })
})
