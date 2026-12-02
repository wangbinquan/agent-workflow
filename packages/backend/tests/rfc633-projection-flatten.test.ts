// RFC-633 §14 item 2 (design/RFC-633-observability-complete-live-statistics/design.md §3.1, §3.2,
// §4 step 3, §2.2 #7) — one unit flattened into the rows of the statistics projection, and what a
// re-projection writes.
//
// Why this test exists: every page number is aggregated in SQL from these rows, so a fact the
// flattening drops, double counts or keys differently is a wrong number on every page, with no
// in-memory engine left to notice. This file locks, on hand-made facts of the four unit types:
//   - every kind of fact row a unit has, keyed by kind and natural key, with the unit's filter
//     columns copied onto each row;
//   - rows that share a key add their counts up; a kind without counts refuses a repeated key;
//   - the unit row's columns (names, the time split only for an ended unit, usage and execution
//     totals, interventions), and the rows of a task that belongs to no unit or is gone;
//   - design §2.2 #7: a workgroup's rows as the two kinds of viewers read them — a row both views
//     have alike is written once (variant ''), any other once per view ('raw' / 'folded');
//   - the identity of a row is (kind, row key, variant), and a re-projection writes only the rows
//     whose values changed (design §3.7 "只写变了的行");
//   - the mark reasons' priority (design §5.1) and the scope keys of a unit (design §8.10).
import { describe, expect, test } from 'bun:test'

import { scopesOfUnit } from '@/modules/run-observability/application/projection/ports'
import type { ProcessUnitFacts } from '@/modules/run-observability/domain/process/model'
import { unitNumbers } from '@/modules/run-observability/domain/process/unitSummary'
import {
  flattenUnit,
  nonUnitRow,
  tombstoneRow,
  withMemberVariants,
  type FlattenInput,
} from '@/modules/run-observability/domain/projection/flatten'
import {
  diffFactRows,
  diffViewers,
  isEmptyDiff,
  sameRow,
  stableJson,
} from '@/modules/run-observability/domain/projection/rowDiff'
import {
  SHARED_VARIANT,
  factIdentity,
  rowKeyOf,
  type ProjectedFactRow,
} from '@/modules/run-observability/domain/projection/rows'
import {
  PROJECTION_BACKGROUND_REASONS,
  PROJECTION_LIVE_REASONS,
  PROJECTION_MARK_PRIORITY,
  PROJECTION_MARK_REASONS,
  nextMarkReason,
} from '@/modules/run-observability/domain/projection/vocabulary'
import {
  HOUR,
  MIN,
  NOW,
  callOf,
  execOf,
  factsOf,
  gateOf,
  invokedOf,
  modelOf,
  runOf,
  tokens,
  unitOf,
  wrapperOf,
} from './helpers/rfc630ProcessBuilders'

function inputOf(facts: ProcessUnitFacts, over: Partial<FlattenInput> = {}): FlattenInput {
  return {
    unitKind: facts.unit.taskId === null ? 'case' : 'task',
    facts,
    numbers: unitNumbers(facts, NOW),
    terminalAt: facts.unit.endedAt,
    viewers: [],
    workgroupMode: null,
    typeJson: null,
    hostTaskIds: [],
    callPlaces: [],
    followups: [],
    alerts: [],
    kindFacts: [],
    definitions: [],
    now: NOW,
    ...over,
  }
}

const identities = (rows: readonly ProjectedFactRow[]) =>
  rows.map((row) => `${row.kind}/${row.rowKey}${row.kVariant ? `@${row.kVariant}` : ''}`).sort()

const rowOf = (rows: readonly ProjectedFactRow[], kind: string, rowKey: string, variant = '') => {
  const row = rows.find(
    (item) => item.kind === kind && item.rowKey === rowKey && (item.kVariant ?? '') === variant,
  )
  if (row === undefined) throw new Error(`no ${kind}/${rowKey}@${variant}`)
  return row
}

/** A succeeded workflow unit with something of every fact a task unit has. */
function richFacts(): ProcessUnitFacts {
  const reviewSubject = { kind: 'node-run' as const, id: 'gate-1' }
  return factsOf({
    unit: unitOf({
      id: 'u1',
      taskId: 'u1',
      name: 'Écrit RAPIDE',
      startedAt: 0,
      endedAt: 10 * HOUR,
    }),
    executions: [
      execOf({ stageKey: 'design', runs: 2, endedRuns: 2, failedRuns: 1, activeMs: 20 * MIN }),
      execOf({ stageKey: 'design', cause: 'auto-retry', runs: 1, activeMs: 5 * MIN }),
    ],
    runs: [
      runOf({ id: 'nr-1', status: 'failed', failed: true, failureCode: 'E1' }),
      runOf({ id: 'nr-2' }),
      runOf({ id: 'nr-3', cause: 'auto-retry' }),
    ],
    failureCodes: [{ stageKey: 'design', code: 'E1', runs: 1 }],
    usage: [
      callOf({ runId: 'nr-1', nodeRunId: 'nr-1', tokenClasses: tokens(100, 50), costNano: 1_000 }),
      callOf({
        stageKey: 'system:other',
        cause: 'system',
        systemKind: 'commit',
        agentKey: '~system',
        agentName: 'system',
        tokenClasses: tokens(10),
        withoutRun: { taskId: 'u1', purpose: 'system', systemKind: 'commit' },
      }),
    ],
    models: [
      modelOf({
        model: 'model-a',
        runId: 'nr-1',
        nodeRunId: 'nr-1',
        tokenClasses: tokens(100, 50),
        costNano: 1_000,
      }),
    ],
    attributedCalls: [{ callId: 'call-followup', stageKey: 'review' }],
    wrappers: [
      wrapperOf({
        id: 'w-1',
        stageKey: 'loop',
        rounds: 3,
        startedAt: HOUR,
        finishedAt: HOUR + 30 * MIN,
        durationMs: 30 * MIN,
      }),
    ],
    gates: [
      gateOf({
        instanceKey: 'review-1',
        ordinal: 1,
        outcome: 'iterated',
        subject: reviewSubject,
        openedAt: HOUR,
        closedAt: 2 * HOUR,
        deciderUserId: 'bob',
        people: [{ userId: 'carol', comments: 2, answers: 0 }],
        measures: { comments: 2 },
      }),
      gateOf({
        instanceKey: 'review-1',
        ordinal: 2,
        outcome: 'approved',
        openedAt: 3 * HOUR,
        closedAt: 4 * HOUR,
        deciderUserId: 'bob',
      }),
      gateOf({
        kind: 'clarify',
        stageKey: 'design',
        relatedStageKey: 'design',
        instanceKey: 'clarify-1',
        outcome: 'answered',
        openedAt: 5 * HOUR,
        closedAt: 5 * HOUR + 30 * MIN,
        deciderUserId: null,
        people: [{ userId: 'dave', comments: 0, answers: 3 }],
      }),
      gateOf({
        instanceKey: 'review-child',
        stageKey: 'call',
        inherited: true,
        childTaskId: 'child-1',
        openedAt: 6 * HOUR,
        closedAt: 7 * HOUR,
      }),
      gateOf({
        instanceKey: 'review-void',
        void: true,
        ordinal: 0,
        openedAt: 8 * HOUR,
        closedAt: 8 * HOUR + MIN,
      }),
    ],
    invoked: [invokedOf({ taskId: 'child-1', stageKey: 'call' })],
    operations: [
      {
        action: 'review.view',
        subjectKind: 'node-run',
        subjectId: 'gate-1',
        actorUserId: 'bob',
        firstAt: HOUR + 10 * MIN,
        lastAt: HOUR + 20 * MIN,
      },
      {
        action: 'task.resume',
        subjectKind: 'task',
        subjectId: 'u1',
        actorUserId: 'alice',
        firstAt: 9 * HOUR,
        lastAt: 9 * HOUR,
      },
    ],
  })
}

function richInput(facts: ProcessUnitFacts = richFacts()): FlattenInput {
  return inputOf(facts, {
    terminalAt: 10 * HOUR,
    viewers: [
      { userId: 'alice', role: 'owner' },
      { userId: 'carol', role: 'collaborator' },
      { userId: 'alice', role: 'owner' },
    ],
    hostTaskIds: ['host-1', 'host-1', 'host-2'],
    callPlaces: [
      {
        callId: 'call-1',
        taskId: 'u1',
        stageKey: 'design',
        cause: 'first',
        systemKind: null,
        runId: 'nr-1',
        nodeRunId: 'nr-1',
        nodeId: null,
      },
    ],
    followups: [{ callId: 'call-followup', durationMs: 2_000, tokens: 30 }],
    alerts: [
      {
        id: 'alert-open',
        taskId: 'u1',
        openedAt: 2 * HOUR,
        resolvedAt: null,
        payload: { rule: 'stuck' },
      },
      {
        id: 'alert-done',
        taskId: 'u1',
        openedAt: HOUR,
        resolvedAt: 90 * MIN,
        payload: { rule: 'slow' },
      },
    ],
    kindFacts: [
      { kind: 'wg-round', rowKey: 'round:1', values: { kRound: 1, nValue: 2 } },
      { kind: 'wg-member', rowKey: 'm-1', values: { kMember: 'm-1', kMemberType: 'agent' } },
      { kind: 'wg-roster', rowKey: 'member:m-1', values: { kMember: 'm-1', nOrdinal: 0 } },
      { kind: 'de-round', rowKey: 'r-1', values: { kItem: 'item-1' } },
      { kind: 'de-block', rowKey: 'b-1', values: { tStart: HOUR } },
      { kind: 'de-approval', rowKey: 'a-1', values: { tStart: HOUR } },
    ],
  })
}

const reviewKey = (ordinal: number, openedAt: number) =>
  rowKeyOf(['review', 'review-1', ordinal, openedAt, null, 'review'])

describe('RFC-633 flattening a unit into projection rows', () => {
  test('every fact of a unit becomes its own row, keyed by kind and natural key', () => {
    const { facts: rows } = flattenUnit(richInput())
    expect(identities(rows)).toEqual(
      [
        `execution/${rowKeyOf(['design', 'first', null, null])}`,
        `execution/${rowKeyOf(['design', 'auto-retry', null, null])}`,
        'run/nr-1',
        'run/nr-2',
        'run/nr-3',
        `failure-code/${rowKeyOf(['design', 'E1'])}`,
        `call-slice/${rowKeyOf(['design', 'first', null, 'nr-1', 'nr-1', 'agent-1', 'builtin:opencode', null, null, null])}`,
        `call-slice/${rowKeyOf(['system:other', 'system', 'commit', null, null, '~system', 'builtin:opencode', 'u1', 'system', 'commit'])}`,
        `model-slice/${rowKeyOf(['design', 'first', null, 'nr-1', 'nr-1', 'agent-1', 'builtin:opencode', null, null, null, 'model-a'])}`,
        'call-place/call-1',
        'attributed-call/call-followup',
        'wrapper/w-1',
        `gate-round/${reviewKey(1, HOUR)}`,
        `gate-round/${reviewKey(2, 3 * HOUR)}`,
        `gate-round/${rowKeyOf(['clarify', 'clarify-1', 1, 5 * HOUR, null, 'design'])}`,
        `gate-round/${rowKeyOf(['review', 'review-child', 1, 6 * HOUR, 'child-1', 'call'])}`,
        `gate-round/${rowKeyOf(['review', 'review-void', 0, 8 * HOUR, null, 'review'])}`,
        // Each person of each counted round: the decider and every commenter; not the inherited
        // or the void round.
        `gate-person/${rowKeyOf([reviewKey(1, HOUR), 'bob'])}`,
        `gate-person/${rowKeyOf([reviewKey(1, HOUR), 'carol'])}`,
        `gate-person/${rowKeyOf([reviewKey(2, 3 * HOUR), 'bob'])}`,
        `gate-person/${rowKeyOf([rowKeyOf(['clarify', 'clarify-1', 1, 5 * HOUR, null, 'design']), 'dave'])}`,
        'stage-wait/review',
        'stage-wait/design',
        'stage-wait/call',
        ...unitNumbers(richFacts(), NOW).time.waits.map((wait) => `unit-wait/${wait.kind}`),
        'invoked/child-1',
        // A host listed twice is one row.
        'host-ref/host-1',
        'host-ref/host-2',
        'mindmap-call/call-followup',
        'alert/alert-open',
        'alert/alert-done',
        'wg-round/round:1',
        'wg-member/m-1',
        'wg-roster/member:m-1',
        'de-round/r-1',
        'de-block/b-1',
        'de-approval/a-1',
      ].sort(),
    )
    // Every row carries the unit's filter columns and is read by every viewer.
    for (const row of rows) {
      expect({
        unitId: row.unitId,
        startedAt: row.startedAt,
        type: row.type,
        capability: row.capability,
        unitStatus: row.unitStatus,
        kVariant: row.kVariant,
      }).toEqual({
        unitId: 'u1',
        startedAt: 0,
        type: 'workflow',
        capability: 'wf-1',
        unitStatus: 'succeeded',
        kVariant: SHARED_VARIANT,
      })
    }
    // Per-kind assembly order is kept without shifting unrelated kinds' `seq` (design §2.2 #12, #13, §3.7).
    expect(new Set(rows.map((row) => `${row.kind}/${row.seq}`)).size).toBe(rows.length)
  })

  test('the values of each kind of row', () => {
    const { facts: rows } = flattenUnit(richInput())
    expect(rowOf(rows, 'execution', rowKeyOf(['design', 'first', null, null]))).toMatchObject({
      kStage: 'design',
      kCause: 'first',
      nRuns: 2,
      nEndedRuns: 2,
      nFailedRuns: 1,
      nInterruptedRuns: 0,
      nActiveMs: 20 * MIN,
    })
    expect(rowOf(rows, 'run', 'nr-1')).toMatchObject({
      kRun: 'nr-1',
      kStage: 'design',
      kStatus: 'failed',
      kCode: 'E1',
      bFailed: true,
      bInterrupted: false,
      tStart: 0,
      tEnd: 10 * MIN,
    })
    const ownCall = rows.find((row) => row.kind === 'call-slice' && row.kRun === 'nr-1')!
    expect(ownCall).toMatchObject({
      kStage: 'design',
      kAgent: 'agent-1',
      kAgentName: 'coder',
      kRuntime: 'builtin:opencode',
      kNodeRun: 'nr-1',
      nCalls: 1,
      nEnded: 1,
      nTokInput: 100,
      nTokOutput: 50,
      nTokens: 150,
      nCostNano: 1_000,
      jExtra: null,
    })
    // A slice placed without a run says which calls it is.
    const systemCall = rows.find((row) => row.kind === 'call-slice' && row.kCause === 'system')!
    expect(systemCall.kSystem).toBe('commit')
    expect(systemCall.jExtra).toEqual({
      withoutRun: { taskId: 'u1', purpose: 'system', systemKind: 'commit' },
    })
    expect(rows.find((row) => row.kind === 'model-slice')).toMatchObject({
      kModel: 'model-a',
      kRuntimeName: 'OpenCode',
      kProtocol: 'opencode',
      nTokens: 150,
    })
    expect(rowOf(rows, 'call-place', 'call-1')).toMatchObject({
      kRef: 'call-1',
      kSourceTask: 'u1',
      kStage: 'design',
      kCause: 'first',
      kRun: 'nr-1',
      kNodeRun: 'nr-1',
    })
    expect(rowOf(rows, 'wrapper', 'w-1')).toMatchObject({
      kStage: 'loop',
      nRounds: 3,
      nDurationMs: 30 * MIN,
      tStart: HOUR,
      tEnd: HOUR + 30 * MIN,
    })
    // The first review round: sent back, so decided and rejected; reworked for the hour until the
    // next round; opened by its decider ten minutes in.
    expect(rowOf(rows, 'gate-round', reviewKey(1, HOUR))).toMatchObject({
      kGateKind: 'review',
      kInstance: 'review-1',
      kOutcome: 'iterated',
      kUser: 'bob',
      nOrdinal: 1,
      bVoid: false,
      bInherited: false,
      bClosed: true,
      bDecided: true,
      bRejected: true,
      bFirstReview: true,
      bFirstApproved: false,
      nWaitMs: HOUR,
      nReworkMs: HOUR,
      tFirstOpen: HOUR + 10 * MIN,
      nResponseMs: 10 * MIN,
      nHandlingMs: 50 * MIN,
      mComments: 2,
    })
    expect(rowOf(rows, 'gate-round', reviewKey(2, 3 * HOUR))).toMatchObject({
      bFirstReview: false,
      bRejected: false,
      nReworkMs: null,
      tFirstOpen: null,
    })
    expect(
      rowOf(
        rows,
        'gate-round',
        rowKeyOf(['review', 'review-child', 1, 6 * HOUR, 'child-1', 'call']),
      ),
    ).toMatchObject({ bInherited: true, kRef: 'child-1', bFirstReview: false })
    expect(
      rowOf(rows, 'gate-round', rowKeyOf(['review', 'review-void', 0, 8 * HOUR, null, 'review'])),
    ).toMatchObject({ bVoid: true, bFirstReview: false })
    expect(rowOf(rows, 'gate-person', rowKeyOf([reviewKey(1, HOUR), 'bob']))).toMatchObject({
      kUser: 'bob',
      kRef: reviewKey(1, HOUR),
      bDecided: true,
      nValue: 0,
      tFirstOpen: HOUR + 10 * MIN,
      nResponseMs: 10 * MIN,
    })
    expect(rowOf(rows, 'gate-person', rowKeyOf([reviewKey(1, HOUR), 'carol']))).toMatchObject({
      bDecided: false,
      nValue: 2,
      tFirstOpen: null,
    })
    // Waiting per stage: the union of its rounds' spans, void ones included; counted rounds only.
    expect(rowOf(rows, 'stage-wait', 'review')).toMatchObject({
      nRounds: 2,
      nWaitMs: 2 * HOUR + MIN,
    })
    expect(rowOf(rows, 'stage-wait', 'call')).toMatchObject({ nRounds: 0, nWaitMs: HOUR })
    for (const wait of unitNumbers(richFacts(), NOW).time.waits)
      expect(rowOf(rows, 'unit-wait', wait.kind)).toMatchObject({
        kGateKind: wait.kind,
        nWaitMs: wait.ms,
      })
    expect(rowOf(rows, 'invoked', 'child-1')).toMatchObject({ kRef: 'child-1', kStage: 'call' })
    expect(rowOf(rows, 'host-ref', 'host-1')).toMatchObject({ kRef: 'host-1', kStatus: 'present' })
    expect(rowOf(rows, 'mindmap-call', 'call-followup')).toMatchObject({
      kRef: 'call-followup',
      nDurationMs: 2_000,
      nTokens: 30,
    })
    expect(rowOf(rows, 'alert', 'alert-open')).toMatchObject({
      kRef: 'alert-open',
      kSourceTask: 'u1',
      kStatus: 'open',
      tStart: 2 * HOUR,
      tEnd: null,
      jExtra: { rule: 'stuck' },
    })
    expect(rowOf(rows, 'alert', 'alert-done')).toMatchObject({
      kStatus: 'resolved',
      tEnd: 90 * MIN,
    })
    expect(rowOf(rows, 'wg-roster', 'member:m-1')).toMatchObject({ kMember: 'm-1', nOrdinal: 0 })
  })

  test('the unit row: its names, its time split, its usage and execution totals, its interventions', () => {
    const facts = richFacts()
    const numbers = unitNumbers(facts, NOW)
    const projected = flattenUnit(richInput(facts))
    expect(projected.unit).toEqual({
      unitId: 'u1',
      rowState: 'projected',
      unitKind: 'task',
      type: 'workflow',
      subjectId: 'wf-1',
      subjectRevision: 1,
      // A workflow is named by its live name when read; only workgroups and agents freeze theirs.
      subjectNameFrozen: null,
      capability: 'wf-1',
      name: 'Écrit RAPIDE',
      nameFolded: 'Écrit RAPIDE'.toLocaleLowerCase(),
      origin: 'manual',
      ownerUserId: 'alice',
      status: 'succeeded',
      outcome: 'done',
      terminalAt: 10 * HOUR,
      startedAt: 0,
      endedAt: 10 * HOUR,
      limitCanceled: false,
      waiting: false,
      leadMs: numbers.time.leadMs,
      autoMs: numbers.time.autoMs,
      waitMs: numbers.time.waitMs,
      otherMs: numbers.time.otherMs,
      autoRecordMs: 4 * HOUR,
      hasUsageRecord: true,
      tokenSample: true,
      calls: 2,
      callsEnded: 2,
      callsFailed: 0,
      callsIncomplete: 0,
      callsUnpriced: 0,
      tokInput: 110,
      tokCacheRead: 0,
      tokCacheWrite: 0,
      tokOutput: 50,
      costNano: 1_000,
      runs: 3,
      endedRuns: 3,
      failedRuns: 1,
      interruptedRuns: 0,
      retryRuns: 1,
      activeMs: 25 * MIN,
      manualRetries: 0,
      failedWrappers: 0,
      runsWithoutCause: 0,
      recoveries: 0,
      // `task.resume` is an intervention and a recovery.
      interventionOps: 1,
      repairOps: 1,
      // Own, closed, valid rounds: two reviews and the clarify round.
      ownGateRounds: 3,
      interventions: 4,
      firstPass: false,
      workgroupMode: null,
      typeJson: null,
    })
    expect(numbers.time.leadMs).toBe(10 * HOUR)
    // Viewers: one row per (account, role).
    expect(projected.viewers).toEqual([
      { unitId: 'u1', userId: 'alice', role: 'owner' },
      { unitId: 'u1', userId: 'carol', role: 'collaborator' },
    ])
  })

  test('the four unit types: frozen names, capability keys, the kind’s own columns', () => {
    const agent = flattenUnit(
      inputOf(
        factsOf({
          unit: unitOf({
            id: 'a1',
            taskId: 'a1',
            type: 'agent',
            subjectId: null,
            subjectName: 'Coder',
          }),
        }),
      ),
    ).unit
    expect({ capability: agent.capability, frozen: agent.subjectNameFrozen }).toEqual({
      capability: '~Coder',
      frozen: 'Coder',
    })
    const workgroup = flattenUnit(
      inputOf(
        factsOf({
          unit: unitOf({
            id: 'g1',
            taskId: 'g1',
            type: 'workgroup',
            subjectId: 'wg-1',
            subjectName: 'Team',
          }),
        }),
        { workgroupMode: 'round-robin', typeJson: { rounds: 3 } },
      ),
    ).unit
    expect({
      capability: workgroup.capability,
      frozen: workgroup.subjectNameFrozen,
      mode: workgroup.workgroupMode,
      typeJson: workgroup.typeJson,
    }).toEqual({ capability: 'wg-1', frozen: 'Team', mode: 'round-robin', typeJson: { rounds: 3 } })
    const employeeFacts = factsOf({
      unit: unitOf({
        id: 'case-1',
        taskId: null,
        type: 'digital-employee',
        subjectId: 'emp-1',
        subjectName: 'Reviewer',
      }),
      usageTaskIds: ['host-1'],
    })
    const employee = flattenUnit(
      inputOf(employeeFacts, {
        hostTaskIds: ['host-1', 'tool-1'],
        typeJson: { workItems: 2 },
        kindFacts: [{ kind: 'de-round', rowKey: 'round-1', values: { kItem: 'item-1' } }],
      }),
    )
    expect({
      unitKind: employee.unit.unitKind,
      capability: employee.unit.capability,
      frozen: employee.unit.subjectNameFrozen,
      typeJson: employee.unit.typeJson,
    }).toEqual({ unitKind: 'case', capability: 'emp-1', frozen: null, typeJson: { workItems: 2 } })
    expect(identities(employee.facts)).toEqual([
      'de-round/round-1',
      'host-ref/host-1',
      'host-ref/tool-1',
    ])
    expect(
      employee.facts.every((row) => row.unitId === 'case-1' && row.type === 'digital-employee'),
    ).toBe(true)
  })

  test('a unit that has not ended leaves out what depends on the present', () => {
    for (const status of ['active', 'interrupted'] as const) {
      const facts = factsOf({
        unit: unitOf({ id: 'run', taskId: 'run', status, endedAt: null, autoMs: HOUR }),
        gates: [gateOf({ openedAt: HOUR, closedAt: 2 * HOUR })],
      })
      const projected = flattenUnit(
        inputOf(facts, { terminalAt: status === 'interrupted' ? 3 * HOUR : null }),
      )
      expect({
        leadMs: projected.unit.leadMs,
        autoMs: projected.unit.autoMs,
        waitMs: projected.unit.waitMs,
        otherMs: projected.unit.otherMs,
        autoRecordMs: projected.unit.autoRecordMs,
        tokenSample: projected.unit.tokenSample,
        terminalAt: projected.unit.terminalAt,
      }).toEqual({
        leadMs: null,
        autoMs: null,
        waitMs: null,
        otherMs: null,
        autoRecordMs: HOUR,
        tokenSample: false,
        // task-execution's terminal moment: an interrupted task has one, it has not ended.
        terminalAt: status === 'interrupted' ? 3 * HOUR : null,
      })
      // Its stage waiting runs to now: counted rounds yes, the length only once it has ended.
      expect(rowOf(projected.facts, 'stage-wait', 'review')).toMatchObject({
        nRounds: 1,
        nWaitMs: null,
      })
      expect(projected.facts.some((row) => row.kind === 'unit-wait')).toBe(false)
    }
  })

  test('rows that share a key add their counts up; a kind without counts refuses a repeated key', () => {
    const split = factsOf({
      executions: [
        execOf({ runs: 1, endedRuns: 1, activeMs: MIN }),
        execOf({ runs: 2, endedRuns: 1, failedRuns: 1, activeMs: 2 * MIN }),
      ],
      failureCodes: [
        { stageKey: 'design', code: 'E1', runs: 1 },
        { stageKey: 'design', code: 'E1', runs: 2 },
      ],
      usage: [
        callOf({ calls: 1, endedCalls: 1, tokenClasses: tokens(10), costNano: 5, durationMs: 100 }),
        callOf({
          agentName: 'other name',
          calls: 2,
          endedCalls: 1,
          incompleteCalls: 1,
          tokenClasses: tokens(20, 5),
          costNano: 7,
          durationMs: 50,
        }),
      ],
      models: [
        modelOf({ model: 'm', calls: 1, tokenClasses: tokens(10), costNano: 5 }),
        modelOf({ model: 'm', calls: 2, tokenClasses: tokens(20, 5), costNano: 7 }),
      ],
    })
    const rows = flattenUnit(inputOf(split)).facts
    expect(rows.filter((row) => row.kind === 'execution')).toHaveLength(1)
    expect(rows.find((row) => row.kind === 'execution')).toMatchObject({
      nRuns: 3,
      nEndedRuns: 2,
      nFailedRuns: 1,
      nActiveMs: 3 * MIN,
    })
    expect(rows.find((row) => row.kind === 'failure-code')).toMatchObject({ nRuns: 3 })
    const slices = rows.filter((row) => row.kind === 'call-slice')
    expect(slices).toHaveLength(1)
    // Counts add up; what names the place is the first slice's.
    expect(slices[0]).toMatchObject({
      kAgentName: 'coder',
      nCalls: 3,
      nEnded: 2,
      nIncomplete: 1,
      nDurationMs: 150,
      nTokInput: 30,
      nTokOutput: 5,
      nTokens: 35,
      nCostNano: 12,
    })
    const models = rows.filter((row) => row.kind === 'model-slice')
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ nCalls: 3, nTokens: 35, nCostNano: 12 })
    expect(models[0]!.nIncomplete ?? null).toBeNull()

    expect(() =>
      flattenUnit(inputOf(factsOf({ runs: [runOf({ id: 'same' }), runOf({ id: 'same' })] }))),
    ).toThrow(/produced twice/)
    expect(() =>
      flattenUnit(
        inputOf(factsOf(), {
          kindFacts: [
            { kind: 'de-round', rowKey: 'r', values: {} },
            { kind: 'de-round', rowKey: 'r', values: {} },
          ],
        }),
      ),
    ).toThrow(/produced twice/)
  })

  test('a task that belongs to no unit, and a task that is gone', () => {
    const marker = nonUnitRow({
      taskId: 'host-1',
      ownerUserId: 'alice',
      startedAt: 5,
      terminalAt: 9,
    })
    expect(marker).toMatchObject({
      unitId: 'host-1',
      rowState: 'non-unit',
      unitKind: 'task',
      ownerUserId: 'alice',
      startedAt: 5,
      terminalAt: 9,
      type: null,
      capability: null,
      status: null,
      calls: 0,
      costNano: 0,
    })
    expect(tombstoneRow('gone')).toMatchObject({
      unitId: 'gone',
      rowState: 'tombstone',
      unitKind: 'task',
    })
    expect(tombstoneRow('case-gone', 'case')).toMatchObject({
      rowState: 'tombstone',
      unitKind: 'case',
    })
    // Neither is in any scope but everything.
    expect(scopesOfUnit(marker)).toEqual(['all'])
  })
})

describe('RFC-633 design §2.2 #7 — a workgroup’s rows in two views', () => {
  const workgroupUnit = unitOf({
    id: 'wg-task',
    taskId: 'wg-task',
    type: 'workgroup',
    subjectId: 'wg-1',
    subjectName: 'Team',
  })
  const leader = execOf({ stageKey: 'leader', runs: 1 })

  function twoViews() {
    const raw = factsOf({ unit: workgroupUnit, executions: [leader] })
    return inputOf(raw, {
      kindFacts: [
        { kind: 'wg-member', rowKey: 'alice', values: { kMember: 'alice', nValue: 1 } },
        { kind: 'wg-member', rowKey: 'bob', values: { kMember: 'bob', nValue: 2 } },
        { kind: 'wg-round', rowKey: '1', values: { kRound: 1, nValue: 5 } },
      ],
      folded: {
        facts: raw,
        numbers: unitNumbers(raw, NOW),
        callPlaces: [],
        kindFacts: [
          {
            kind: 'wg-member',
            rowKey: 'member-human',
            values: { kMember: 'member-human', nValue: 3 },
          },
          // The same round is another number when the people are one member.
          { kind: 'wg-round', rowKey: '1', values: { kRound: 1, nValue: 4 } },
        ],
      },
    })
  }

  test('a row both views have alike is written once; any other once per view', () => {
    const rows = flattenUnit(twoViews()).facts
    expect(identities(rows)).toEqual(
      [
        `execution/${rowKeyOf(['leader', 'first', null, null])}`,
        'wg-member/alice@raw',
        'wg-member/bob@raw',
        'wg-member/member-human@folded',
        'wg-round/1@folded',
        'wg-round/1@raw',
      ].sort(),
    )
    expect(rowOf(rows, 'wg-round', '1', 'raw').nValue).toBe(5)
    expect(rowOf(rows, 'wg-round', '1', 'folded').nValue).toBe(4)
    // The two rows of one round are two identities: neither replaces the other.
    expect(factIdentity(rowOf(rows, 'wg-round', '1', 'raw'))).not.toBe(
      factIdentity(rowOf(rows, 'wg-round', '1', 'folded')),
    )
    expect(isEmptyDiff(diffFactRows(rows, flattenUnit(twoViews()).facts))).toBe(true)
  })

  test('twins that differ only in their assembly order are one shared row', () => {
    const base = flattenUnit(inputOf(factsOf({ unit: workgroupUnit, executions: [leader] }))).facts
    const reordered = base.map((row) => ({ ...row, seq: row.seq + 10 }))
    const out = withMemberVariants(base, reordered)
    expect(out.map((row) => row.kVariant)).toEqual(base.map(() => SHARED_VARIANT))
  })

  test('without a folded view every row is shared', () => {
    const rows = flattenUnit(inputOf(factsOf({ unit: workgroupUnit, executions: [leader] }))).facts
    expect(rows.every((row) => row.kVariant === SHARED_VARIANT)).toBe(true)
  })
})

describe('RFC-633 §4 step 3 — what a re-projection writes', () => {
  test('a row’s identity is its kind, its key and its variant; no variant is the shared one', () => {
    const row = { kind: 'run', rowKey: 'nr-1' } as const
    expect(factIdentity({ ...row, kVariant: undefined })).toBe(
      factIdentity({ ...row, kVariant: '' }),
    )
    expect(factIdentity({ ...row, kVariant: null })).toBe(factIdentity({ ...row, kVariant: '' }))
    expect(factIdentity({ ...row, kVariant: 'raw' })).not.toBe(
      factIdentity({ ...row, kVariant: '' }),
    )
    expect(factIdentity({ ...row, kVariant: 'raw' })).not.toBe(
      factIdentity({ ...row, kVariant: 'folded' }),
    )
    expect(factIdentity({ kind: 'invoked', rowKey: 'nr-1', kVariant: '' })).not.toBe(
      factIdentity({ ...row, kVariant: '' }),
    )
    expect(rowKeyOf(['a', null, undefined, 3])).toBe('a\u001f\u001f\u001f3')
  })

  test('nothing changed: nothing to write', () => {
    const before = flattenUnit(richInput()).facts
    expect(isEmptyDiff(diffFactRows(before, flattenUnit(richInput()).facts))).toBe(true)
  })

  test('a value that changed rewrites that row alone', () => {
    const facts = richFacts()
    const before = flattenUnit(richInput(facts)).facts
    const grown = { ...facts, wrappers: [wrapperOf({ ...facts.wrappers[0]!, rounds: 4 })] }
    const diff = diffFactRows(before, flattenUnit(richInput(grown)).facts)
    expect(diff.insert).toEqual([])
    expect(diff.remove).toEqual([])
    expect(diff.update.map((row) => `${row.kind}/${row.rowKey}`)).toEqual(['wrapper/w-1'])
    expect(diff.update[0]!.nRounds).toBe(4)
  })

  // Design §3.7 / §4 step 3: "a unit that ran one more node writes the rows of that node and
  // nothing else" (rowDiff.ts). The rows of the other runs, calls and gates are the same rows.
  test('one more node run writes that run’s row and nothing else', () => {
    const facts = richFacts()
    const before = flattenUnit(richInput(facts)).facts
    const more = {
      ...facts,
      runs: [...facts.runs, runOf({ id: 'nr-4', startedAt: 9 * HOUR, endedAt: 9 * HOUR + MIN })],
    }
    const diff = diffFactRows(before, flattenUnit(richInput(more)).facts)
    expect(diff.insert.map((row) => `${row.kind}/${row.rowKey}`)).toEqual(['run/nr-4'])
    expect(diff.update.map((row) => `${row.kind}/${row.rowKey}`)).toEqual([])
    expect(diff.remove).toEqual([])
  })

  test('a row that is gone is removed by its identity', () => {
    const input = richInput()
    const before = flattenUnit(input).facts
    const fewer = flattenUnit({ ...input, kindFacts: input.kindFacts.slice(0, -1) }).facts
    const diff = diffFactRows(before, fewer)
    expect(diff.insert).toEqual([])
    expect(diff.update).toEqual([])
    expect(diff.remove).toEqual([{ kind: 'de-approval', rowKey: 'a-1', kVariant: '' }])
  })

  test('values compare as stored: missing equals null, JSON by content', () => {
    expect(sameRow({ a: 1, b: undefined }, { a: 1, b: null })).toBe(true)
    expect(sameRow({ a: 1 }, { a: 1, b: null })).toBe(true)
    expect(sameRow({ j: { x: 1, y: [1, 2] } }, { j: { y: [1, 2], x: 1 } })).toBe(true)
    expect(sameRow({ j: { x: 1 } }, { j: { x: 2 } })).toBe(false)
    expect(sameRow({ a: 0 }, { a: null })).toBe(false)
    expect(stableJson({ b: 1, a: { d: 2, c: undefined } })).toBe('{"a":{"d":2},"b":1}')
  })

  test('the same identity twice in one projection is a bug, not a row', () => {
    const rows = flattenUnit(richInput()).facts
    expect(() => diffFactRows([], [...rows, rows[0]!])).toThrow(/duplicate projection row/)
  })

  test('viewers: added and gone by (account, role)', () => {
    const alice = { unitId: 'u', userId: 'alice', role: 'owner' as const }
    const bobCollaborator = { unitId: 'u', userId: 'bob', role: 'collaborator' as const }
    const bobObserver = { unitId: 'u', userId: 'bob', role: 'observer' as const }
    expect(diffViewers([alice, bobCollaborator], [alice, bobCollaborator])).toEqual({
      insert: [],
      remove: [],
    })
    expect(diffViewers([alice, bobCollaborator], [alice, bobObserver])).toEqual({
      insert: [bobObserver],
      remove: [bobCollaborator],
    })
  })
})

describe('RFC-633 §5.1 / §8.10 — mark reasons and scope keys', () => {
  test('transition > live > sweep > review > backfill = archive', () => {
    const order = [...PROJECTION_MARK_REASONS].sort(
      (a, b) => PROJECTION_MARK_PRIORITY[a] - PROJECTION_MARK_PRIORITY[b],
    )
    expect(order.slice(0, 4)).toEqual(['transition', 'live', 'sweep', 'review'])
    expect(PROJECTION_MARK_PRIORITY.backfill).toBe(PROJECTION_MARK_PRIORITY.archive)
    expect(PROJECTION_MARK_PRIORITY.review).toBeLessThan(PROJECTION_MARK_PRIORITY.backfill)
    // Only the live part counts toward "统计延迟"; backfill and archive get the guaranteed share.
    expect([...PROJECTION_LIVE_REASONS]).toEqual(['transition', 'live'])
    expect([...PROJECTION_BACKGROUND_REASONS].sort()).toEqual(['archive', 'backfill'])
  })

  test('a clean row takes the new reason; a waiting row keeps the more urgent one', () => {
    expect(nextMarkReason('transition', 'backfill', true)).toBe('backfill')
    expect(nextMarkReason(null, 'review', false)).toBe('review')
    expect(nextMarkReason('review', 'live', false)).toBe('live')
    expect(nextMarkReason('live', 'review', false)).toBe('live')
    expect(nextMarkReason('backfill', 'archive', false)).toBe('backfill')
  })

  test('a unit’s numbers move everything, its type and its capability', () => {
    expect(scopesOfUnit({ type: 'workflow', capability: 'wf-1' })).toEqual([
      'all',
      'type:workflow',
      'capability:workflow:wf-1',
    ])
    expect(scopesOfUnit({ type: 'agent', capability: null })).toEqual(['all', 'type:agent'])
    expect(scopesOfUnit({ type: null, capability: null })).toEqual(['all'])
  })
})
