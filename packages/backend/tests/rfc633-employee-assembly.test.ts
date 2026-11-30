// RFC-633 design §2.2 #1, #2a, #2b, #14, §4 step 2–4, §7.3, §3.2 (`de-round` / `de-block` /
// `de-approval`) — the digital-employee assembler and what the projector flattens from it,
// without a database.
//
// Locks:
//   - every case is judged by its own type revision (#1): first pass, rework and the boundary
//     point of an older case follow the manifest it ran under, not the newest case's, which is what
//     the in-memory engine does when it loads the cases of an employee together;
//   - one definition per type revision of the batch, holding that revision's manifest (#2, #2b);
//   - a case's host and tool tasks with what they started are its `host-ref` rows (#14), the calls
//     of each internal host are placed on its round (`hostPlaces`), and every row built from a host
//     or tool task names it (`k_source_task`, §4 step 4, §7.3); the case's own rows name none;
//   - the `de-*` rows carry what the summary adds up, in the layout of `employeeQueriesPort.ts`;
//   - the host tasks' calls are read as they had ended at the snapshot (`endedAtOrBefore`).
import { describe, expect, test } from 'bun:test'
import type {
  ProcessEmployeeCaseRow,
  ProcessEmployeeManifest,
  ProcessEmployeeRoundRow,
} from '@/platform/contracts/processFacts'
import {
  employeeAssembler,
  employeeDefinitionOf,
  employeeTypeKeyOf,
} from '@/modules/run-observability/application/projection/employeeAssembly'
import type {
  ProjectionOutcome,
  ProjectionStore,
} from '@/modules/run-observability/application/projection/ports'
import { createProjector } from '@/modules/run-observability/application/projection/projector'
import { workflowAssembler } from '@/modules/run-observability/application/projection/workflowAssembly'
import { workgroupAssembler } from '@/modules/run-observability/application/projection/workgroupAssembly'
import { loadEmployeeUnits } from '@/modules/run-observability/application/process/kinds/employee'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import { DE_CASE_ROW } from '@/modules/run-observability/application/statistics/employeeQueriesPort'
import type { ProjectedFactRow } from '@/modules/run-observability/domain/projection/rows'
import {
  callSlice,
  fakeProcessSources,
  gateRound,
  taskUnit,
  type FakeProcessData,
} from './helpers/processMetricsFakes'

const H = 3_600_000
const SNAPSHOT = 200 * H

const label = (text: string) => ({ 'zh-CN': text, 'en-US': text })

/** Revision 11: rework is fixing review feedback; the spine ends with opening the MR. */
const REVISION_11: ProcessEmployeeManifest = {
  typeId: 'development',
  typeRevision: 11,
  regions: [
    {
      regionId: 'delivery',
      label: label('Deliver'),
      order: 0,
      lanes: [{ laneId: 'main', label: label('Main'), order: 0, kind: 'spine' }],
    },
    {
      regionId: 'care',
      label: label('Care'),
      order: 1,
      lanes: [{ laneId: 'review', label: label('Review'), order: 0, kind: 'branch' }],
    },
  ],
  workItems: [
    {
      workItemRef: 'implement',
      regionId: 'delivery',
      laneId: 'main',
      order: 0,
      label: label('Implement'),
      nodeKind: 'business-tool',
    },
    {
      workItemRef: 'plan-review',
      regionId: 'delivery',
      laneId: 'main',
      order: 1,
      label: label('Plan review'),
      nodeKind: 'collaboration',
    },
    {
      workItemRef: 'open-mr',
      regionId: 'delivery',
      laneId: 'main',
      order: 2,
      label: label('Open MR'),
      nodeKind: 'system',
    },
    {
      workItemRef: 'repair-feedback',
      regionId: 'care',
      laneId: 'review',
      order: 0,
      label: label('Fix review issues'),
      nodeKind: 'business-tool',
    },
  ],
  reworkWorkItemRefs: ['repair-feedback'],
}

/** Revision 12: no rework declared; opening the MR moved off the spine, which ends at the plan review. */
const REVISION_12: ProcessEmployeeManifest = {
  ...REVISION_11,
  typeRevision: 12,
  regions: [
    {
      regionId: 'delivery',
      label: label('Deliver'),
      order: 0,
      lanes: [
        { laneId: 'main', label: label('Main'), order: 0, kind: 'spine' },
        { laneId: 'side', label: label('Side'), order: 1, kind: 'branch' },
      ],
    },
  ],
  workItems: [
    {
      workItemRef: 'implement',
      regionId: 'delivery',
      laneId: 'main',
      order: 0,
      label: label('Implement'),
      nodeKind: 'business-tool',
    },
    {
      workItemRef: 'plan-review',
      regionId: 'delivery',
      laneId: 'main',
      order: 1,
      label: label('Plan review'),
      nodeKind: 'collaboration',
    },
    {
      workItemRef: 'open-mr',
      regionId: 'delivery',
      laneId: 'side',
      order: 0,
      label: label('Open MR'),
      nodeKind: 'system',
    },
  ],
  reworkWorkItemRefs: null,
}

function caseRow(
  over: Partial<ProcessEmployeeCaseRow> & { caseId: string },
): ProcessEmployeeCaseRow {
  return {
    name: `case ${over.caseId}`,
    employeeId: 'emp-1',
    employeeName: 'Java backend',
    employeeTypeId: 'development',
    employeeTypeRevision: 12,
    employeeRevision: 3,
    typeId: 'development',
    typeRevision: 11,
    origin: 'manual',
    ownerUserId: 'alice',
    state: 'terminal',
    terminalKind: 'merged',
    blockReason: null,
    createdAt: 0,
    terminalAt: 0,
    ...over,
  }
}

function round(
  over: Partial<ProcessEmployeeRoundRow> & { caseId: string; roundId: string; workItemRef: string },
): ProcessEmployeeRoundRow {
  return { state: 'completed', attemptOrdinal: 0, createdAt: 0, settledAt: 0, ...over }
}

const lifecycle = (caseId: string, at: number, previousState: string | null, state: string) => ({
  subjectRef: caseId,
  occurredAt: at,
  eventTypeId: 'platform.employee-case.state-changed',
  summaryJson: JSON.stringify({ previousState, state }),
})

function scenario(): Partial<FakeProcessData> {
  return {
    usageSince: 0,
    manifests: new Map([
      ['development@11', REVISION_11],
      ['development@12', REVISION_12],
    ]),
    cases: [
      // Ran under revision 11: reworked once, blocked once, merged.
      { row: caseRow({ caseId: 'c-old', createdAt: 10 * H, terminalAt: 20 * H }) },
      // The newest case, under revision 12.
      {
        row: caseRow({
          caseId: 'c-new',
          typeRevision: 12,
          state: 'active',
          terminalKind: null,
          createdAt: 30 * H,
          terminalAt: null,
        }),
      },
      // Blocked right now, under a revision nobody can read any more.
      {
        row: caseRow({
          caseId: 'c-blocked',
          typeRevision: 13,
          state: 'blocked',
          terminalKind: null,
          blockReason: 'waiting for credentials',
          createdAt: 25 * H,
          terminalAt: null,
        }),
      },
    ],
    rounds: [
      round({
        caseId: 'c-old',
        roundId: 'r-i',
        workItemRef: 'implement',
        attemptOrdinal: 1,
        createdAt: 10 * H,
        settledAt: 12 * H,
      }),
      round({
        caseId: 'c-old',
        roundId: 'r-p',
        workItemRef: 'plan-review',
        createdAt: 12 * H,
        settledAt: 13 * H,
      }),
      round({
        caseId: 'c-old',
        roundId: 'r-m',
        workItemRef: 'open-mr',
        createdAt: 13 * H,
        settledAt: 14 * H,
      }),
      round({
        caseId: 'c-old',
        roundId: 'r-f',
        workItemRef: 'repair-feedback',
        createdAt: 14 * H,
        settledAt: 15 * H,
      }),
      round({
        caseId: 'c-old',
        roundId: 'r-x',
        workItemRef: 'repair-feedback',
        state: 'obsolete',
        createdAt: 15 * H,
        settledAt: null,
      }),
      round({
        caseId: 'c-new',
        roundId: 'n-i',
        workItemRef: 'implement',
        createdAt: 30 * H,
        settledAt: 31 * H,
      }),
      round({
        caseId: 'c-new',
        roundId: 'n-p',
        workItemRef: 'plan-review',
        state: 'running',
        createdAt: 31 * H,
        settledAt: null,
      }),
    ],
    tasks: [
      // A workflow the employee ran as a tool: a unit of its own, listed by the case.
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 'wf-tool',
          subjectId: 'wf-9',
          startedAt: 13 * H,
          finishedAt: 14 * H,
        }),
      },
    ],
    hostTasks: [
      // Two attempts of the implement round: the first execution, then a retry.
      { roundId: 'r-i', taskId: 'h-1', startedAt: 10 * H },
      { roundId: 'r-i', taskId: 'h-2', startedAt: 11 * H },
      { roundId: 'r-p', taskId: 'h-p', startedAt: 12 * H },
      { roundId: 'r-m', taskId: 'wf-tool', subjectKind: 'workflow' },
      { roundId: 'n-i', taskId: 'h-n', startedAt: 30 * H },
    ],
    descendants: [
      { unitTaskId: 'h-1', taskId: 'child-1', callNodeId: 'call', callNodeRunId: 'nr-1' },
      { unitTaskId: 'wf-tool', taskId: 'wf-child', callNodeId: 'call', callNodeRunId: 'nr-w' },
    ],
    callSlices: [
      callSlice({ taskId: 'h-1', nodeRunId: 'nr-1', input: 100, costNano: 1_000 }),
      // A platform call of the retry beside the graph: no node run names its task.
      callSlice({
        taskId: 'h-2',
        nodeRunId: null,
        purpose: 'system',
        systemKind: 'memory-distiller',
        input: 40,
        costNano: 400,
      }),
      callSlice({ taskId: 'h-p', nodeRunId: 'nr-p', input: 60, costNano: 600 }),
      callSlice({ taskId: 'h-n', nodeRunId: 'nr-n', input: 10, costNano: 100 }),
      callSlice({ taskId: 'wf-tool', nodeRunId: 'nr-w', input: 900, costNano: 9_000 }),
    ],
    gateRounds: [
      // The plan review happened in the host of the plan-review round.
      gateRound({
        taskId: 'h-p',
        gateNodeRunId: 'plan-run',
        openedAt: 12 * H,
        closedAt: 13 * H,
        outcome: 'approved',
        deciderUserId: 'bob',
        measures: { comments: 2, commenters: 1 },
        people: [{ userId: 'bob', comments: 2, answers: 0 }],
      }),
      // A review inside the tool workflow: the case waits on it, the workflow owns it.
      gateRound({
        taskId: 'wf-tool',
        gateNodeRunId: 'tool-review',
        openedAt: 13 * H,
        closedAt: 13.5 * H,
        outcome: 'approved',
      }),
    ],
    approvals: [{ caseId: 'c-old', submittedAt: 15 * H, settledAt: 16 * H, status: 'approved' }],
    events: [
      lifecycle('c-old', 10 * H, null, 'active'),
      lifecycle('c-old', 16 * H, 'active', 'blocked'),
      lifecycle('c-old', 17 * H, 'blocked', 'active'),
      lifecycle('c-old', 20 * H, 'active', 'terminal'),
      lifecycle('c-blocked', 25 * H, null, 'active'),
      lifecycle('c-blocked', 26 * H, 'active', 'blocked'),
    ],
    feedback: new Map<string, number | null>([['c-old', 2]]),
    operations: [
      {
        action: 'employee-case.resume',
        subjectKind: 'employee-case',
        subjectId: 'c-old',
        actorUserId: 'bob',
        firstAt: 17 * H,
        lastAt: 17 * H,
      },
    ],
  }
}

const valuesOf = (
  rows: readonly { kind: string; rowKey: string; values: object }[],
  kind: string,
) =>
  Object.fromEntries(rows.filter((row) => row.kind === kind).map((row) => [row.rowKey, row.values]))

async function assembled(seed = scenario()) {
  const { sources, data } = fakeProcessSources(seed)
  const rows = await sources.employees.casesByIds(data.cases.map((item) => item.row.caseId))
  const calls: unknown[][] = []
  const watched: ProcessSources = {
    ...sources,
    calls: new Proxy(sources.calls, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver)
        if (property !== 'callSlices' || typeof value !== 'function') return value
        return (...args: unknown[]) => {
          calls.push(args)
          return (value as (...input: unknown[]) => unknown).apply(target, args)
        }
      },
    }),
  }
  const assemblies = await employeeAssembler.assemble(watched, rows, SNAPSHOT)
  return {
    sources,
    rows,
    assemblies,
    calls,
    byId: new Map(assemblies.map((item) => [item.unitId, item])),
  }
}

describe('RFC-633 digital-employee assembly', () => {
  test('a case is judged by its own type revision, not by the newest case’s', async () => {
    const { sources, rows, byId } = await assembled()
    const old = byId.get('c-old')!
    // Revision 11: a round of "fix review issues" is rework, so it is no first pass; the spine
    // ends at "open MR", which settled at 14 h.
    expect(old.facts.firstPassOverride).toBe(false)
    expect((old.typeJson as { rework: unknown }).rework).toEqual([
      { key: 'repair-feedback', rounds: 1 },
    ])
    expect(valuesOf(old.kindFacts, 'de-round')[DE_CASE_ROW]).toEqual({
      kOutcome: 'merged',
      tEnd: 14 * H,
      nValue: 2,
      bDecided: true,
    })
    // The in-memory engine loads the employee's cases together and judges them all by revision 12.
    const together = await loadEmployeeUnits(
      sources,
      [...rows].sort((a, b) => b.createdAt - a.createdAt),
      'full',
    )
    const oldTogether = together.facts.find((facts) => facts.unit.id === 'c-old')!
    expect(oldTogether.firstPassOverride).toBeNull()
    expect(together.extras.get('c-old')!.rework).toEqual([])
    expect(together.extras.get('c-old')!.boundaryAt).toBe(13 * H)
    // The newest case declares no rework under its own revision; the unreadable one neither.
    expect(valuesOf(byId.get('c-new')!.kindFacts, 'de-round')[DE_CASE_ROW]).toMatchObject({
      bDecided: false,
    })
    expect(valuesOf(byId.get('c-blocked')!.kindFacts, 'de-round')[DE_CASE_ROW]).toMatchObject({
      bDecided: false,
      kOutcome: null,
    })
    // Everything else is the engine's own: the facts of a revision's cases loaded alone.
    const alone = await loadEmployeeUnits(
      sources,
      rows.filter((row) => row.caseId === 'c-old'),
      'full',
    )
    expect(old.facts).toEqual(alone.facts[0]!)
  })

  test('one definition per revision of the batch, with that revision’s manifest', async () => {
    const { assemblies } = await assembled()
    const definitions = assemblies
      .flatMap((item) => item.definitions)
      .sort((a, b) => a.revision - b.revision)
    // Revision 13 has no manifest to save.
    expect(definitions).toEqual([
      employeeDefinitionOf(REVISION_11),
      employeeDefinitionOf(REVISION_12),
    ])
    expect(definitions[0]).toEqual({
      subjectKind: 'employee-type',
      subjectId: 'development',
      revision: 11,
      catalog: { manifest: REVISION_11 },
    })
    expect(employeeTypeKeyOf({ typeId: 'development', typeRevision: 12 })).toBe('development@12')
  })

  test('host and tool tasks with what they started, and where each internal host’s calls belong', async () => {
    const { byId, calls } = await assembled()
    const old = byId.get('c-old')!
    expect([...old.hostTaskIds].sort()).toEqual(
      ['child-1', 'h-1', 'h-2', 'h-p', 'wf-child', 'wf-tool'].sort(),
    )
    expect(Object.fromEntries(old.hostPlaces)).toEqual({
      'h-1': { stageKey: 'implement', cause: 'first', runId: 'r-i' },
      'h-2': { stageKey: 'implement', cause: 'auto-retry', runId: 'r-i' },
      'h-p': { stageKey: 'plan-review', cause: 'first', runId: 'r-p' },
    })
    expect(old.unitKind).toBe('case')
    expect(old.terminalAt).toBe(20 * H)
    expect(byId.get('c-new')!.terminalAt).toBeNull()
    expect([...byId.get('c-new')!.hostTaskIds]).toEqual(['h-n'])
    // Every read of the host tasks' calls is as they had ended at the snapshot.
    expect(calls.length).toBeGreaterThan(0)
    for (const args of calls) expect(args[1]).toEqual({ endedAtOrBefore: SNAPSHOT })
  })

  test('the case’s rounds, blocks, approvals and the reason it is blocked now', async () => {
    const { byId } = await assembled()
    const old = byId.get('c-old')!
    const rounds = valuesOf(old.kindFacts, 'de-round')
    // An obsolete round is no round.
    expect(Object.keys(rounds).sort()).toEqual([DE_CASE_ROW, 'r-f', 'r-i', 'r-m', 'r-p'].sort())
    expect(rounds['r-i']).toEqual({
      kStage: 'implement',
      kItem: 'implement',
      kStatus: 'completed',
      tStart: 10 * H,
      tEnd: 12 * H,
      nDurationMs: 2 * H,
    })
    expect(valuesOf(old.kindFacts, 'de-block')).toEqual({
      'blocked:0': {
        kStatus: 'span',
        bVoid: false,
        tStart: 16 * H,
        tEnd: 17 * H,
        nWaitMs: H,
        kOutcome: 'unblocked',
      },
      operations: { kStatus: 'operations', nValue: 1, nValue2: 0 },
    })
    expect(valuesOf(old.kindFacts, 'de-approval')).toEqual({
      'approval:0': { kStatus: 'approved', tStart: 15 * H, tEnd: 16 * H, nWaitMs: H },
    })
    const pending = valuesOf(byId.get('c-new')!.kindFacts, 'de-round')
    expect(pending['n-p']).toMatchObject({ kStatus: 'running', tEnd: null, nDurationMs: null })
    const blocked = valuesOf(byId.get('c-blocked')!.kindFacts, 'de-block')
    expect(blocked.current).toEqual({ kStatus: 'current', kCode: 'waiting for credentials' })
    // Still blocked: the span is open.
    expect(blocked['blocked:0']).toMatchObject({
      bVoid: false,
      tStart: 26 * H,
      tEnd: null,
      nWaitMs: null,
    })
    // A revision whose manifest cannot be read gives no definition.
    expect(byId.get('c-blocked')!.definitions).toEqual([])
  })

  test('the projector tags every row built from a host or tool task with it, and no other row', async () => {
    const { sources } = fakeProcessSources(scenario())
    let written: readonly ProjectionOutcome[] = []
    const store = {
      async existing() {
        return new Map()
      },
      async write(outcomes: readonly ProjectionOutcome[]) {
        written = outcomes
        return { changedScopes: new Set<string>(), written: outcomes.length, failed: 0 }
      },
    } as unknown as ProjectionStore
    const projector = createProjector({
      sources,
      store,
      assemblers: {
        workflow: workflowAssembler,
        workgroup: workgroupAssembler,
        employee: employeeAssembler,
      },
      clock: () => SNAPSHOT,
    })
    await projector.project(
      ['c-old', 'c-new'].map((unitId) => ({
        unitId,
        unitKind: 'case' as const,
        claimedSeq: 1,
        reason: 'transition' as const,
        rowState: 'placeholder' as const,
        lastProjectedAt: null,
        archivedAt: null,
        deletedAt: null,
        hasArchivedHosts: false,
        failures: 0,
      })),
    )
    const outcome = written.find(
      (item): item is Extract<ProjectionOutcome, { kind: 'projected' }> =>
        item.kind === 'projected' && item.claimed.unitId === 'c-old',
    )!
    const facts: readonly ProjectedFactRow[] = outcome.projected.facts
    const sourceOf = (row: ProjectedFactRow) => row.kSourceTask ?? null
    const slices = facts.filter((row) => row.kind === 'call-slice')
    expect(slices.map((row) => [row.kNodeRun ?? null, sourceOf(row)]).sort()).toEqual(
      [
        ['nr-1', 'h-1'],
        ['nr-p', 'h-p'],
        [null, 'h-2'],
      ].sort(),
    )
    for (const row of facts.filter((item) => item.kind === 'model-slice'))
      expect(sourceOf(row)).not.toBeNull()
    const gates = facts.filter((row) => row.kind === 'gate-round')
    expect(gates.map((row) => [row.kGateKind, row.bInherited, sourceOf(row)]).sort()).toEqual(
      [
        ['approval', false, null],
        ['blocked', false, null],
        ['review', false, 'h-p'],
        ['review', true, 'wf-tool'],
      ].sort(),
    )
    for (const row of facts.filter((item) => item.kind === 'gate-person'))
      expect(sourceOf(row)).toBe('h-p')
    const invoked = facts.filter((row) => row.kind === 'invoked')
    expect(invoked.map((row) => [row.kRef, sourceOf(row)]).sort()).toEqual(
      [
        ['child-1', 'child-1'],
        ['wf-child', 'wf-child'],
        ['wf-tool', 'wf-tool'],
      ].sort(),
    )
    const hostRefs = facts.filter((row) => row.kind === 'host-ref')
    expect(hostRefs.map((row) => [row.kRef, row.kStatus]).sort()).toEqual(
      [
        ['child-1', 'present'],
        ['h-1', 'present'],
        ['h-2', 'present'],
        ['h-p', 'present'],
        ['wf-child', 'present'],
        ['wf-tool', 'present'],
      ].sort(),
    )
    for (const kind of ['execution', 'run', 'de-round', 'de-block', 'de-approval', 'stage-wait'])
      for (const row of facts.filter((item) => item.kind === kind))
        expect([kind, row.rowKey, sourceOf(row)]).toEqual([kind, row.rowKey, null])
    // Each case writes the definition of its own revision; the case's unit row is the case.
    expect(outcome.projected.definitions.map((row) => row.revision)).toEqual([11])
    expect(outcome.projected.unit).toMatchObject({
      unitKind: 'case',
      type: 'digital-employee',
      subjectId: 'emp-1',
      capability: 'emp-1',
      firstPass: false,
      terminalAt: 20 * H,
    })
  })
})
