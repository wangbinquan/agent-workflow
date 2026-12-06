// RFC-630 design §5 / §7 / §13.1 "装配" and "路由" (design/RFC-630-observability-scope-aspect-navigation)
// — the observation use cases `scopes` and `summary` over in-memory facts. Locks:
//   - every answer echoes its scope as asked, with names: a deleted workflow keeps its id and is
//     flagged, units without a source are `-`, an agent task without an id is `~name`; a
//     capability that never had a visible unit is not found, one with a live name but no unit in
//     the window answers empty; the "only" filter keeps its key and gets a label;
//   - a part without human gates of its own (a model, a cause, system work) has its quality
//     aspect, with rework and retries measured; only human intervention does not apply;
//   - every task counts under its own capability: a parent with a call-node child are two units,
//     the parent's cost leaves the child out, its `invoked` is the child's cost, "everything"
//     counts the child once, and so the child's completion gate;
//   - calls nested inside one capability still add up;
//   - an agent capability with a question; calls that belong to no task alone and as rows of
//     "everything" (also under an "only" agent filter);
//   - a case folds in its internal host task only; a workflow it runs as a tool is that
//     workflow's unit and the case's `invoked`;
//   - several workflows in one scope are each classified with their own definition, read once;
//   - additivity: everything = Σ types = Σ capabilities = Σ units, for cost and tokens;
//   - the baseline of the previous period and of a revision split; a revision split elsewhere
//     is refused;
//   - the hints of a scope of several capabilities are the hints each capability shows itself;
//   - an account that may read no task gets empty answers; a member gets no per-person field.
//
// RFC-633: every breakdown is complete — no `rest` row any more (design §8.4) — and the scope
// picker counts every unit, with no `partial` flag; the summary may be deferred to a statistic
// job by the projected engine only, never by this in-memory one.
import { describe, expect, test } from 'bun:test'
import {
  ObservationCallsQuerySchema,
  ObservationLiveQuerySchema,
  ObservationScopesQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  observationMetricValue,
  observationModelKey,
  observationTokenTotal,
  type ObservationBreakdown,
  type ObservationMeasures,
  type ObservationSummary,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import type { ActualSpend } from '@/modules/run-observability/application/process/actualSpend'
import type { ObservationQueries } from '@/modules/run-observability/application/process/observationApi'
import { createObservationQueries } from '@/modules/run-observability/application/process/observationQueries'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import {
  FAKE_RUNTIME_KEY,
  callRow,
  callSlice,
  caseRow,
  employeeRound,
  fakeProcessSources,
  gateRound,
  modelSlice,
  nodeRun,
  person,
  taskUnit,
  workflowDefinition,
  type FakeProcessData,
  type FakeTask,
} from './helpers/processMetricsFakes'

const H = 3_600_000
const NOW = 2_000 * H
const WINDOW = { from: 0, to: 1_000 * H } as const

const admin = person('admin', 'admin')
const alice = person('alice', 'user')
const nobody = person('nobody', 'user', [])

const NO_ACTUAL: ActualSpend = {
  async actual() {
    throw new Error('actual spend is not under test here')
  },
}

function observationOf(
  seed: Partial<FakeProcessData>,
  wrap: (sources: ProcessSources) => ProcessSources = (sources) => sources,
): ObservationQueries {
  const fake = fakeProcessSources({ usageSince: 0, ...seed })
  return createObservationQueries({
    sources: wrap(fake.sources),
    actual: NO_ACTUAL,
    clock: () => NOW,
  })
}

const summaryQuery = (over: Record<string, unknown> = {}) =>
  ObservationSummaryQuerySchema.parse({ ...WINDOW, ...over })
const unitsQuery = (over: Record<string, unknown> = {}) =>
  ObservationUnitsQuerySchema.parse({ ...WINDOW, ...over })

async function summaryOf(
  queries: ObservationQueries,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationSummary> {
  const summary = await queries.summary(actor, summaryQuery(over))
  if (summary === null) throw new Error('the scope was expected to exist')
  if ('job' in summary) throw new Error('the in-memory engine answers at once')
  return summary
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)
const tokensOf = (measures: ObservationMeasures) => observationTokenTotal(measures.tokens)
const costsOf = (breakdown: ObservationBreakdown | undefined) =>
  Object.fromEntries((breakdown?.rows ?? []).map((row) => [row.key, row.measures.costNano]))

const workflowTask = (over: Parameters<typeof taskUnit>[0]): FakeTask => ({
  kind: 'workflow',
  row: taskUnit(over),
})

/**
 * The world most tests read. Workflow wf-a's task P hands a stage to workgroup wg-1 (task C)
 * through a call node; workflow wf-b's P2 calls wf-b again (C2); agent task AG asked one
 * question; case K1 of employee emp-1 ran an internal host task (H1) and workflow wf-tool as a
 * tool (T1). Two calls belong to no task. Bob owns P2 and C2, Alice everything else.
 *
 * Cost: P 1000, C 500, P2 2000, C2 300, AG 400, H1 300 (K1's), T1 700; platform 100 + 50.
 */
function world(): Partial<FakeProcessData> {
  return {
    tasks: [
      workflowTask({ taskId: 'P', subjectId: 'wf-a', startedAt: 10 * H, finishedAt: 20 * H }),
      {
        kind: 'workgroup',
        row: taskUnit({
          taskId: 'C',
          subjectId: 'wg-1',
          subjectName: 'Squad',
          engineKind: 'workgroup-turns',
          origin: 'subtask',
          startedAt: 11 * H,
          finishedAt: 15 * H,
        }),
      },
      workflowTask({
        taskId: 'P2',
        subjectId: 'wf-b',
        ownerUserId: 'bob',
        startedAt: 20 * H,
        finishedAt: 30 * H,
      }),
      workflowTask({
        taskId: 'C2',
        subjectId: 'wf-b',
        ownerUserId: 'bob',
        origin: 'subtask',
        startedAt: 21 * H,
        finishedAt: 25 * H,
      }),
      {
        kind: 'agent',
        row: taskUnit({
          taskId: 'AG',
          subjectId: 'agent-1',
          subjectName: 'Helper',
          startedAt: 30 * H,
          finishedAt: 32 * H,
        }),
      },
      workflowTask({
        taskId: 'T1',
        subjectId: 'wf-tool',
        origin: 'digital-employee',
        startedAt: 41 * H,
        finishedAt: 43 * H,
      }),
    ],
    cases: [
      { row: caseRow({ caseId: 'K1', createdAt: 40 * H, state: 'terminal', terminalAt: 45 * H }) },
    ],
    rounds: [
      employeeRound({
        caseId: 'K1',
        roundId: 'r1',
        workItemRef: 'review',
        createdAt: 40 * H,
        settledAt: 41 * H,
      }),
      employeeRound({
        caseId: 'K1',
        roundId: 'r2',
        workItemRef: 'implement',
        createdAt: 41 * H,
        settledAt: 44 * H,
      }),
    ],
    hostTasks: [
      { roundId: 'r1', taskId: 'H1' },
      { roundId: 'r2', taskId: 'T1', subjectKind: 'workflow' },
    ],
    descendants: [
      { unitTaskId: 'P', taskId: 'C', callNodeId: 'call', callNodeRunId: 'p-call' },
      { unitTaskId: 'P2', taskId: 'C2', callNodeId: 'call', callNodeRunId: 'p2-call' },
    ],
    definitions: new Map([
      [
        'P',
        workflowDefinition([
          { id: 'design', kind: 'agent-single', title: 'Design' },
          { id: 'call', kind: 'call-workgroup', title: 'Hand over' },
        ]),
      ],
      // The older task of wf-b froze another definition: the newest one (C2's) is what counts.
      ['P2', workflowDefinition([{ id: 'design', kind: 'agent-single', title: 'Old draft' }])],
      [
        'C2',
        workflowDefinition([
          { id: 'design', kind: 'agent-single', title: 'Draft' },
          { id: 'call', kind: 'call-workflow', title: 'Recurse' },
        ]),
      ],
    ]),
    nodeRuns: [
      nodeRun({
        taskId: 'P',
        nodeRunId: 'p-n1',
        nodeId: 'design',
        startedAt: 10 * H,
        finishedAt: 11 * H,
      }),
      nodeRun({
        taskId: 'P',
        nodeRunId: 'p-call',
        nodeId: 'call',
        startedAt: 11 * H,
        finishedAt: 15 * H,
      }),
      nodeRun({
        taskId: 'P2',
        nodeRunId: 'p2-n1',
        nodeId: 'design',
        startedAt: 20 * H,
        finishedAt: 21 * H,
      }),
      nodeRun({
        taskId: 'P2',
        nodeRunId: 'p2-call',
        nodeId: 'call',
        startedAt: 21 * H,
        finishedAt: 25 * H,
      }),
      nodeRun({
        taskId: 'C2',
        nodeRunId: 'c2-n1',
        nodeId: 'design',
        startedAt: 21 * H,
        finishedAt: 22 * H,
      }),
      nodeRun({
        taskId: 'AG',
        nodeRunId: 'ag-n1',
        nodeId: '__agent_main__',
        startedAt: 30 * H,
        finishedAt: 31 * H,
      }),
      nodeRun({
        taskId: 'T1',
        nodeRunId: 't1-n1',
        nodeId: 'build',
        startedAt: 41 * H,
        finishedAt: 42 * H,
      }),
    ],
    callSlices: [
      callSlice({ taskId: 'P', nodeRunId: 'p-n1', input: 100, costNano: 1_000 }),
      callSlice({ taskId: 'C', input: 50, costNano: 500 }),
      callSlice({ taskId: 'P2', nodeRunId: 'p2-n1', input: 200, costNano: 2_000 }),
      callSlice({ taskId: 'C2', nodeRunId: 'c2-n1', input: 30, costNano: 300 }),
      callSlice({ taskId: 'AG', nodeRunId: 'ag-n1', input: 40, costNano: 400 }),
      callSlice({ taskId: 'H1', input: 30, costNano: 300 }),
      callSlice({ taskId: 'T1', nodeRunId: 't1-n1', input: 70, costNano: 700 }),
    ],
    // P's call is split by model: one named model.
    modelSlices: [
      modelSlice({
        taskId: 'P',
        nodeRunId: 'p-n1',
        runtimeKey: FAKE_RUNTIME_KEY,
        model: 'sonnet',
        input: 100,
        costNano: 1_000,
      }),
    ],
    gateRuns: [
      {
        taskId: 'C',
        nodeRunId: 'c-gate',
        kind: 'completion',
        openedAt: 13 * H,
        closedAt: 14 * H,
        round: 1,
        canceled: false,
      },
    ],
    gateDecisions: [{ taskId: 'C', at: 14 * H, userId: 'bob', approved: true }],
    gateRounds: [
      gateRound({
        taskId: 'AG',
        kind: 'clarify',
        stageNodeId: '__agent_clarify__',
        relatedNodeId: '__agent_main__',
        gateNodeRunId: 'ag-ask',
        openedAt: 31 * H,
        closedAt: 31.5 * H,
        outcome: 'continue',
        deciderUserId: 'alice',
      }),
      gateRound({
        taskId: 'T1',
        stageNodeId: 'check',
        relatedNodeId: 'build',
        gateNodeRunId: 't1-review',
        openedAt: 42 * H,
        closedAt: 42.5 * H,
        deciderUserId: 'bob',
      }),
    ],
    callRows: [
      // The units' calls, for the call tables.
      callRow({
        id: 'c-p',
        taskId: 'P',
        nodeRunId: 'p-n1',
        startedAt: 10 * H,
        input: 100,
        costNano: 1_000,
      }),
      callRow({
        id: 'c-p2',
        taskId: 'P2',
        nodeRunId: 'p2-n1',
        startedAt: 20 * H,
        input: 200,
        costNano: 2_000,
      }),
      callRow({
        id: 'c-c2',
        taskId: 'C2',
        nodeRunId: 'c2-n1',
        startedAt: 21 * H,
        input: 30,
        costNano: 300,
      }),
      callRow({
        id: 'c-t1',
        taskId: 'T1',
        nodeRunId: 't1-n1',
        startedAt: 41 * H,
        input: 70,
        costNano: 700,
      }),
      // Calls that belong to no task.
      callRow({
        id: 'd1',
        startedAt: 50 * H,
        purpose: 'system',
        systemKind: 'memory-distill',
        ownerUserId: 'alice',
        agentId: null,
        agentName: 'aw-memory',
        input: 10,
        costNano: 100,
      }),
      callRow({
        id: 'd2',
        startedAt: 51 * H,
        purpose: 'system',
        systemKind: 'intent',
        ownerUserId: 'bob',
        agentId: null,
        agentName: 'aw-intent',
        input: 5,
        costNano: 50,
      }),
    ],
    identities: [
      { id: 'alice', username: 'alice', displayName: 'Alice' },
      { id: 'bob', username: 'bob', displayName: 'Bob' },
    ],
    workflowNames: new Map([
      ['wf-a', 'Flow A'],
      ['wf-b', 'Flow B'],
      ['wf-tool', 'Tool flow'],
    ]),
  }
}

describe('RFC-630 scope echo and capability names', () => {
  test('the echo repeats the request; deleted capabilities and units without a source keep their ids', async () => {
    const base = world()
    const queries = observationOf({
      ...base,
      tasks: [
        ...base.tasks!,
        // A workflow that no longer exists, a workflow task without a source, an old agent task.
        workflowTask({ taskId: 'G', subjectId: 'wf-gone', startedAt: 60 * H, finishedAt: 61 * H }),
        workflowTask({ taskId: 'N', subjectId: null, startedAt: 62 * H, finishedAt: 63 * H }),
        {
          kind: 'agent',
          row: taskUnit({
            taskId: 'OLD',
            subjectId: null,
            subjectName: 'Old helper',
            startedAt: 64 * H,
            finishedAt: 65 * H,
          }),
        },
      ],
      workflowNames: new Map([...base.workflowNames!, ['wf-new', 'New flow']]),
    })

    expect(
      (await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-a' })).scope,
    ).toEqual({
      type: 'workflow',
      capability: { type: 'workflow', id: 'wf-a', name: 'Flow A', deleted: false },
      unit: null,
      only: null,
    })
    const gone = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-gone' })
    expect(gone.scope.capability).toEqual({
      type: 'workflow',
      id: 'wf-gone',
      name: null,
      deleted: true,
    })
    expect(gone.totals.units).toBe(1)
    const sourceless = await summaryOf(queries, admin, { type: 'workflow', capability: '-' })
    expect(sourceless.scope.capability).toEqual({
      type: 'workflow',
      id: '-',
      name: null,
      deleted: false,
    })
    expect(sourceless.totals.units).toBe(1)
    const old = await summaryOf(queries, admin, { type: 'agent', capability: '~Old helper' })
    expect(old.scope.capability).toEqual({
      type: 'agent',
      id: '~Old helper',
      name: 'Old helper',
      deleted: false,
    })
    expect(old.totals.units).toBe(1)

    // The breakdown by capability names the same way.
    const byCapability = (await summaryOf(queries, admin, { type: 'workflow' })).breakdowns
      .capability!
    expect(byCapability.rows.find((row) => row.key === 'workflow:wf-gone')?.capability).toEqual({
      type: 'workflow',
      id: 'wf-gone',
      name: null,
      deleted: true,
    })
    expect(byCapability.rows.find((row) => row.key === 'workflow:-')?.capability?.deleted).toBe(
      false,
    )

    // Never a visible unit: not found. A live workflow without a unit in the window: empty.
    expect(
      await queries.summary(admin, summaryQuery({ type: 'workflow', capability: 'wf-none' })),
    ).toBeNull()
    expect(
      await queries.summary(admin, summaryQuery({ type: 'digital-employee', capability: '-' })),
    ).toBeNull()
    const fresh = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-new' })
    expect(fresh.scope.capability).toEqual({
      type: 'workflow',
      id: 'wf-new',
      name: 'New flow',
      deleted: false,
    })
    expect(fresh.totals.units).toBe(0)
  })

  test('the "only" filter keeps its kind and key and is labelled', async () => {
    const queries = observationOf(world())
    const stage = await summaryOf(queries, admin, {
      type: 'workflow',
      capability: 'wf-a',
      onlyKind: 'stage',
      only: 'design',
    })
    expect(stage.scope.only).toEqual({ kind: 'stage', key: 'design', label: 'Design' })
    expect(stage).toMatchObject({ grain: 'part', runsAre: 'executions' })
    expect(stage.totals.costNano).toBe(1_000)

    const sonnet = observationModelKey(FAKE_RUNTIME_KEY, 'sonnet')
    const model = await summaryOf(queries, admin, { onlyKind: 'model', only: sonnet })
    expect(model.scope).toMatchObject({
      type: null,
      capability: null,
      only: { kind: 'model', key: sonnet, label: 'sonnet (OpenCode)' },
    })
    expect(model).toMatchObject({ grain: 'part', runsAre: 'calls' })
    expect(model.totals.costNano).toBe(1_000)
    // A model has no human gates of its own; its quality is still there (proposal §5.3).
    expect(model.notApplicable).toEqual({ human: 'no-gates' })

    const owner = await summaryOf(queries, admin, { onlyKind: 'owner', only: 'bob' })
    expect(owner.scope.only).toEqual({ kind: 'owner', key: 'bob', label: 'Bob' })
    expect(owner.totals.costNano).toBe(2_300)
    expect(owner).toMatchObject({ grain: 'unit', runsAre: 'executions' })

    // Not offered here: 422, and an unreadable model key is another 422.
    await expect(
      queries.summary(admin, summaryQuery({ onlyKind: 'stage', only: 'design' })),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-not-allowed' } })
    await expect(
      queries.summary(admin, summaryQuery({ onlyKind: 'model', only: 'no-slash' })),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-invalid' } })
  })
})

describe('RFC-630 the quality of a part without human gates', () => {
  // Implementation gate, finding A2: proposal §5.3 (运行里的一部分) gives the quality aspect
  // content for every part — rework and retries, their share of the runs and of the tokens; only
  // human intervention is "not applicable" for a model, a cause and system work.
  const reworked = (): Partial<FakeProcessData> => ({
    tasks: [
      workflowTask({ taskId: 'R', subjectId: 'wf-r', startedAt: 10 * H, finishedAt: 14 * H }),
    ],
    definitions: new Map([
      ['R', workflowDefinition([{ id: 'design', kind: 'agent-single', title: 'Design' }])],
    ]),
    nodeRuns: [
      nodeRun({ taskId: 'R', nodeRunId: 'r-1', nodeId: 'design', seq: 1 }),
      nodeRun({
        taskId: 'R',
        nodeRunId: 'r-2',
        nodeId: 'design',
        rerunCause: 'review-iterate',
        seq: 2,
      }),
      nodeRun({
        taskId: 'R',
        nodeRunId: 'r-3',
        nodeId: 'design',
        rerunCause: 'process-retry',
        seq: 3,
      }),
    ],
    callSlices: [
      callSlice({ taskId: 'R', nodeRunId: 'r-1', input: 60, costNano: 600 }),
      callSlice({ taskId: 'R', nodeRunId: 'r-2', input: 30, costNano: 300 }),
      callSlice({ taskId: 'R', nodeRunId: 'r-3', input: 10, costNano: 100 }),
      callSlice({
        taskId: 'R',
        purpose: 'system',
        systemKind: 'memory-distill',
        input: 5,
        costNano: 50,
      }),
    ],
    modelSlices: [
      modelSlice({ taskId: 'R', nodeRunId: 'r-1', model: 'sonnet', input: 60, costNano: 600 }),
      modelSlice({ taskId: 'R', nodeRunId: 'r-2', model: 'sonnet', input: 30, costNano: 300 }),
      modelSlice({ taskId: 'R', nodeRunId: 'r-3', model: 'sonnet', input: 10, costNano: 100 }),
      modelSlice({
        taskId: 'R',
        purpose: 'system',
        systemKind: 'memory-distill',
        model: 'haiku',
        input: 5,
        costNano: 50,
      }),
    ],
    workflowNames: new Map([['wf-r', 'Reworked']]),
  })

  test('only a model: rework and retries are measured; only human intervention does not apply', async () => {
    const queries = observationOf(reworked())
    const sonnet = observationModelKey(FAKE_RUNTIME_KEY, 'sonnet')
    const model = await summaryOf(queries, admin, { onlyKind: 'model', only: sonnet })
    expect(model.notApplicable).toEqual({ human: 'no-gates' })
    // Three calls of sonnet: one first execution, one review rework, one failure retry.
    expect(observationMetricValue(model.totals, 'wasteRunShare')).toBe(2 / 3)
    expect(observationMetricValue(model.totals, 'wasteShare')).toBe(40 / 100)
    // No human gates in the part: no rate of outputs sent back.
    expect(observationMetricValue(model.totals, 'gateRejectRate')).toBeNull()
  })

  test('only a cause or system work: quality applies, human intervention does not', async () => {
    const queries = observationOf(reworked())
    const rework = await summaryOf(queries, admin, { onlyKind: 'cause', only: 'review-rework' })
    expect(rework.notApplicable).toEqual({ human: 'no-gates' })
    expect(observationMetricValue(rework.totals, 'wasteRunShare')).toBe(1)
    expect(observationMetricValue(rework.totals, 'wasteShare')).toBe(1)
    const memory = await summaryOf(queries, admin, { onlyKind: 'system', only: 'memory-distill' })
    expect(memory.notApplicable).toEqual({ human: 'no-gates' })
    expect(observationMetricValue(memory.totals, 'wasteRunShare')).toBe(0)
    expect(observationMetricValue(memory.totals, 'wasteShare')).toBe(0)
    // A stage has human gates of its own: every aspect applies.
    const stage = await summaryOf(queries, admin, {
      type: 'workflow',
      capability: 'wf-r',
      onlyKind: 'stage',
      only: 'design',
    })
    expect(stage.notApplicable).toEqual({})
  })
})

describe('RFC-630 every task counts under its own capability', () => {
  test('a parent and its call-node child are two units; the parent lists what the child spent', async () => {
    const queries = observationOf(world())
    const all = await summaryOf(queries, admin)
    // Each call once: 5200 of the units and 150 that belong to no task.
    expect(all.totals.costNano).toBe(5_350)
    expect(all.totals.units).toBe(7)
    expect(costsOf(all.breakdowns.type)).toEqual({
      workflow: 4_000,
      workgroup: 500,
      agent: 400,
      'digital-employee': 300,
      platform: 150,
    })
    // The child's completion gate, and T1's review, are counted once.
    expect(all.totals.gates.find((gate) => gate.kind === 'completion')?.rounds).toBe(1)
    expect(all.totals.gates.find((gate) => gate.kind === 'review')?.rounds).toBe(1)

    const parent = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-a' })
    expect(parent.totals.costNano).toBe(1_000)
    expect(parent.totals.units).toBe(1)
    expect(parent.invoked).toEqual({
      tasks: 1,
      tokens: 50,
      costNano: 500,
      unpriced: false,
      byStage: [{ stageKey: 'call', tasks: 1, tokens: 50, costNano: 500, unpriced: false }],
    })
    // The call node's row says what it started, beside its own (zero) cost.
    const callNode = parent.breakdowns.stage!.rows.find((row) => row.key === 'call')!
    expect(callNode.measures.costNano).toBe(0)
    expect(callNode.invoked).toEqual({ tasks: 1, tokens: 50, costNano: 500, unpriced: false })
    expect(parent.capability).toMatchObject({ kind: 'workflow' })

    const child = await summaryOf(queries, admin, { type: 'workgroup', capability: 'wg-1' })
    expect(child.totals.costNano).toBe(500)
    expect(child.totals.gates.find((gate) => gate.kind === 'completion')?.rounds).toBe(1)
    expect(child.capability).toMatchObject({ kind: 'workgroup' })
  })

  test('calls nested inside one capability still add up', async () => {
    const queries = observationOf(world())
    const nested = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-b' })
    expect(nested.totals.units).toBe(2)
    expect(nested.totals.costNano).toBe(2_300)
    // The child is a unit of this scope: nothing else was started.
    expect(nested.invoked).toBeNull()
    const stages = nested.breakdowns.stage!
    // RFC-633: every row is there; nothing is merged into a rest row.
    expect('rest' in stages).toBe(false)
    expect(
      sum(
        stages.rows
          .filter((row) => row.stage?.parentKey == null)
          .map((row) => row.measures.costNano),
      ),
    ).toBe(2_300)
  })

  test('an agent capability: one stage, its question counted', async () => {
    const queries = observationOf(world())
    const agent = await summaryOf(queries, admin, { type: 'agent', capability: 'agent-1' })
    expect(agent.scope.capability).toEqual({
      type: 'agent',
      id: 'agent-1',
      name: 'Helper',
      deleted: false,
    })
    expect(agent.capability).toEqual({ kind: 'agent' })
    expect(agent.totals.clarify).toEqual({ units: 1, rounds: 1 })
    expect(agent.totals.gates.find((gate) => gate.kind === 'clarify')?.rounds).toBe(1)
    expect(agent.gates.clarify?.rounds).toBe(1)
    // An agent task has one stage: no breakdown by stage, no filter on one.
    expect(agent.breakdowns.stage).toBeUndefined()
    expect(agent.totals.costNano).toBe(400)
  })

  test('a case folds in its internal host task; the workflow it runs as a tool is that workflow’s', async () => {
    const queries = observationOf(world())
    const employee = await summaryOf(queries, admin, {
      type: 'digital-employee',
      capability: 'emp-1',
    })
    expect(employee.scope.capability).toEqual({
      type: 'digital-employee',
      id: 'emp-1',
      name: 'Reviewer',
      deleted: false,
    })
    expect(employee.totals).toMatchObject({ units: 1, costNano: 300 })
    expect(employee.invoked).toEqual({
      tasks: 1,
      tokens: 70,
      costNano: 700,
      unpriced: false,
      byStage: [{ stageKey: 'implement', tasks: 1, tokens: 70, costNano: 700, unpriced: false }],
    })
    // The tool's review is its own; the case only waited on it.
    expect(employee.totals.gates.find((gate) => gate.kind === 'review')).toBeUndefined()
    expect(employee.totals.time?.waitMs).toBe(0.5 * H)

    const tool = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-tool' })
    expect(tool.totals).toMatchObject({ units: 1, costNano: 700 })
    expect(tool.totals.gates.find((gate) => gate.kind === 'review')?.rounds).toBe(1)
    expect(costsOf(tool.breakdowns.origin)).toEqual({ 'digital-employee': 700 })
  })
})

describe('RFC-630 calls that belong to no task', () => {
  test('alone: the platform type, by kind, agent and model', async () => {
    const queries = observationOf(world())
    const platform = await summaryOf(queries, admin, { type: 'platform' })
    expect(platform.totals).toMatchObject({ units: 0, calls: 2, costNano: 150 })
    expect(platform).toMatchObject({
      grain: 'part',
      runsAre: 'calls',
      notApplicable: { quality: 'platform', human: 'platform' },
      capability: null,
      hints: [],
    })
    expect(
      platform.breakdowns.capability!.rows.map((row) => [row.key, row.measures.costNano]),
    ).toEqual([
      ['platform:memory-distill', 100],
      ['platform:intent', 50],
    ])
    expect(costsOf(platform.breakdowns.agent)).toEqual({ '~aw-memory': 100, '~aw-intent': 50 })
    expect(sum(platform.breakdowns.model!.rows.map((row) => row.measures.costNano))).toBe(150)
    expect(Object.keys(platform.breakdowns).sort()).toEqual(['agent', 'capability', 'model'])

    // One kind of system work is one capability of the type.
    const kind = await summaryOf(queries, admin, { type: 'platform', capability: 'intent' })
    expect(kind.totals).toMatchObject({ calls: 1, costNano: 50 })
    expect(kind.scope.capability).toEqual({
      type: 'platform',
      id: 'intent',
      name: null,
      deleted: false,
    })
    // A member counts the calls it started itself.
    expect((await summaryOf(queries, alice, { type: 'platform' })).totals.costNano).toBe(100)
  })

  // Implementation gate, round 2 (2026-11-28): platform calls were counted in "次数" and in the
  // system-work part of the time split, but their durations were left out of "时长合计" — the
  // platform type's tile read 0 beside a split that added up to minutes.
  test('their durations are in the duration total wherever they are counted', async () => {
    const MIN = 60_000
    const base = world()
    const timed = {
      ...base,
      callRows: (base.callRows ?? []).map((row) =>
        row.id === 'd1'
          ? { ...row, endedAt: row.startedAt + 4 * MIN }
          : row.id === 'd2'
            ? { ...row, endedAt: row.startedAt + 6 * MIN }
            : row,
      ),
    }
    const queries = observationOf(timed)
    const systemMs = (summary: ObservationSummary) =>
      summary.totals.causes.find((cause) => cause.cause === 'system')?.activeMs

    // The platform type: both calls.
    const platform = await summaryOf(queries, admin, { type: 'platform' })
    expect(platform.totals.runs.count).toBe(2)
    expect(platform.totals.runMs.total).toBe(10 * MIN)
    expect(systemMs(platform)).toBe(10 * MIN)
    // A platform call belongs to no unit: there is no per-unit median of them.
    expect(platform.totals.runMs.p50).toBeNull()
    expect(
      platform.breakdowns.capability!.rows.map((row) => [row.key, row.measures.runMs.total]),
    ).toEqual([
      ['platform:memory-distill', 4 * MIN],
      ['platform:intent', 6 * MIN],
    ])
    expect(
      Object.fromEntries(
        platform.breakdowns.agent!.rows.map((row) => [row.key, row.measures.runMs.total]),
      ),
    ).toEqual({ '~aw-memory': 4 * MIN, '~aw-intent': 6 * MIN })
    // By model too: a call's duration counts under the model it used.
    expect(sum(platform.breakdowns.model!.rows.map((row) => row.measures.runMs.total))).toBe(
      10 * MIN,
    )

    // One kind of the type, and "everything" narrowed to a system agent: the same call.
    const kind = await summaryOf(queries, admin, { type: 'platform', capability: 'intent' })
    expect([kind.totals.runs.count, kind.totals.runMs.total]).toEqual([1, 6 * MIN])
    const memory = await summaryOf(queries, admin, { onlyKind: 'agent', only: '~aw-memory' })
    expect([memory.totals.runs.count, memory.totals.runMs.total]).toEqual([1, 4 * MIN])
    expect(systemMs(memory)).toBe(4 * MIN)
    // Whole runs count executions, not calls: platform calls add nothing to that total.
    const all = await summaryOf(queries, admin)
    const untimed = await summaryOf(observationOf(base), admin)
    expect(all.totals.runMs.total).toBe(untimed.totals.runMs.total)
  })

  // Implementation gate, round 3 (2026-11-28): once platform durations were counted, the platform
  // row of a breakdown by type, capability, origin or owner counted calls and their time under
  // "only system work", while that scope's totals count executions and so neither — the rows no
  // longer added up to the tiles and a share of the run time could pass 100%.
  test('a platform row counts what the scope counts: no runs and no run time where runs are executions', async () => {
    const MIN = 60_000
    const base = world()
    const queries = observationOf({
      ...base,
      callRows: (base.callRows ?? []).map((row) =>
        row.id === 'd1'
          ? { ...row, endedAt: row.startedAt + 4 * MIN }
          : row.id === 'd2'
            ? { ...row, endedAt: row.startedAt + 6 * MIN }
            : row,
      ),
    })
    const addsUp = (summary: ObservationSummary, dimension: 'type' | 'capability' | 'origin') => {
      const breakdown = summary.breakdowns[dimension]!
      // RFC-633: the rows are every value of the dimension (no rest row to add).
      const rows = breakdown.rows.map((row) => row.measures)
      expect([dimension, sum(rows.map((measures) => measures.runs.count))]).toEqual([
        dimension,
        summary.totals.runs.count,
      ])
      expect([dimension, sum(rows.map((measures) => measures.runMs.total))]).toEqual([
        dimension,
        summary.totals.runMs.total,
      ])
      expect([dimension, sum(rows.map((measures) => measures.calls))]).toEqual([
        dimension,
        summary.totals.calls,
      ])
      expect([dimension, sum(rows.map((measures) => measures.costNano))]).toEqual([
        dimension,
        summary.totals.costNano,
      ])
    }

    // "Only system work": the scope counts executions. Platform calls are system work and their
    // tokens, cost and calls are in the totals, but a call is no execution.
    const system = await summaryOf(queries, admin, { onlyKind: 'cause', only: 'system' })
    expect(system.runsAre).toBe('executions')
    const platformRow = system.breakdowns.type!.rows.find((row) => row.key === 'platform')!
    expect(platformRow.measures).toMatchObject({ calls: 2, costNano: 150 })
    expect(platformRow.measures.runs.count).toBe(0)
    expect(platformRow.measures.runMs.total).toBe(0)
    for (const dimension of ['type', 'capability', 'origin'] as const) addsUp(system, dimension)
    // No row's run time is more than the whole.
    for (const row of system.breakdowns.type!.rows)
      expect(row.measures.runMs.total).toBeLessThanOrEqual(system.totals.runMs.total)

    // Whole runs count executions too: the platform row has no runs there either.
    const all = await summaryOf(queries, admin)
    const everythingRow = all.breakdowns.type!.rows.find((row) => row.key === 'platform')!
    expect([everythingRow.measures.runs.count, everythingRow.measures.runMs.total]).toEqual([0, 0])
    for (const dimension of ['type', 'capability', 'origin'] as const) addsUp(all, dimension)

    // Where the scope counts calls the platform calls are runs, with their time: one kind of
    // system work, and one model.
    const kind = await summaryOf(queries, admin, { onlyKind: 'system', only: 'memory-distill' })
    expect(kind.runsAre).toBe('calls')
    expect([kind.totals.runs.count, kind.totals.runMs.total]).toEqual([1, 4 * MIN])
    for (const dimension of ['type', 'capability', 'origin'] as const) addsUp(kind, dimension)
    const modelKey = all.breakdowns.model!.rows.find(
      (row) => row.measures.calls > 0 && row.measures.costNano > 0,
    )!.key
    const model = await summaryOf(queries, admin, { onlyKind: 'model', only: modelKey })
    expect(model.runsAre).toBe('calls')
    for (const dimension of ['type', 'capability', 'origin'] as const) addsUp(model, dimension)
  })

  test('as rows of "everything": costs and calls, never units; also under an "only" agent', async () => {
    const queries = observationOf(world())
    const all = await summaryOf(queries, admin)
    const platformRow = all.breakdowns.type!.rows.find((row) => row.key === 'platform')!
    expect(platformRow.measures).toMatchObject({ units: 0, calls: 2, costNano: 150 })
    expect(
      all.breakdowns.capability!.rows.find((row) => row.key === 'platform:memory-distill'),
    ).toMatchObject({
      sub: 'platform',
      capability: { type: 'platform', id: 'memory-distill', name: null, deleted: false },
    })
    expect(costsOf(all.breakdowns.origin).platform).toBe(150)
    expect(sum(all.trend.points.map((point) => point.values.costNano ?? 0))).toBe(
      all.totals.costNano,
    )

    const memory = await summaryOf(queries, admin, { onlyKind: 'agent', only: '~aw-memory' })
    expect(memory.scope.only).toEqual({ kind: 'agent', key: '~aw-memory', label: 'aw-memory' })
    expect(memory.totals).toMatchObject({ units: 0, calls: 1, costNano: 100 })
    for (const dimension of ['type', 'capability', 'cause', 'system', 'model', 'origin'] as const) {
      const breakdown = memory.breakdowns[dimension]!
      expect([dimension, sum(breakdown.rows.map((row) => row.measures.costNano))]).toEqual([
        dimension,
        100,
      ])
    }
    expect(costsOf(memory.breakdowns.capability)).toEqual({ 'platform:memory-distill': 100 })
    expect(costsOf(memory.breakdowns.system)).toEqual({ 'memory-distill': 100 })
  })
})

describe('RFC-630 several workflows in one scope', () => {
  test('each is classified with its own newest definition, read once per workflow', async () => {
    let definitions = 0
    const queries = observationOf(world(), (sources) => ({
      ...sources,
      tasks: {
        ...sources.tasks,
        async definition(taskId) {
          definitions++
          return sources.tasks.definition(taskId)
        },
      },
    }))
    await summaryOf(queries, admin, { type: 'workflow' })
    // wf-a, wf-b and wf-tool: one each, for four units.
    expect(definitions).toBe(3)

    // Every call of the agent is labelled with its own workflow's stage names.
    const calls = await queries.calls(
      admin,
      ObservationCallsQuerySchema.parse({
        ...WINDOW,
        type: 'workflow',
        onlyKind: 'agent',
        only: 'agent-1',
      }),
    )
    expect(
      Object.fromEntries(calls!.items.map((row) => [row.id, [row.stageKey, row.stageLabel]])),
    ).toEqual({
      'c-p': ['design', 'Design'],
      'c-p2': ['design', 'Draft'],
      'c-c2': ['design', 'Draft'],
      'c-t1': ['build', 'build'],
    })
  })
})

describe('RFC-630 additivity across levels', () => {
  test('everything = Σ types = Σ capabilities = Σ units, for cost and tokens', async () => {
    const queries = observationOf(world())
    const all = await summaryOf(queries, admin)
    expect(all.totals.costNano).toBe(5_350)
    expect(tokensOf(all.totals)).toBe(535)
    const byType = all.breakdowns.type!
    expect('rest' in byType).toBe(false)
    expect(sum(byType.rows.map((row) => row.measures.costNano))).toBe(all.totals.costNano)
    expect(sum(byType.rows.map((row) => tokensOf(row.measures)))).toBe(tokensOf(all.totals))

    let typesCost = 0
    let typesTokens = 0
    for (const type of [
      'workflow',
      'workgroup',
      'agent',
      'digital-employee',
      'platform',
    ] as const) {
      const scope = await summaryOf(queries, admin, { type })
      typesCost += scope.totals.costNano
      typesTokens += tokensOf(scope.totals)
      const row = byType.rows.find((entry) => entry.key === type)!
      expect([type, row.measures.costNano, tokensOf(row.measures)]).toEqual([
        type,
        scope.totals.costNano,
        tokensOf(scope.totals),
      ])
      const capabilities = scope.breakdowns.capability!
      expect('rest' in capabilities).toBe(false)
      expect([type, sum(capabilities.rows.map((entry) => entry.measures.costNano))]).toEqual([
        type,
        scope.totals.costNano,
      ])
      if (type === 'platform') continue
      for (const entry of capabilities.rows) {
        const id = entry.capability!.id
        const capability = await summaryOf(queries, admin, { type, capability: id })
        expect([id, capability.totals.costNano, tokensOf(capability.totals)]).toEqual([
          id,
          entry.measures.costNano,
          tokensOf(entry.measures),
        ])
        const units = await queries.units(admin, unitsQuery({ type, capability: id }))
        expect([
          id,
          sum(units!.items.map((unit) => unit.costNano)),
          sum(units!.items.map((unit) => unit.tokens)),
        ]).toEqual([id, capability.totals.costNano, tokensOf(capability.totals)])
      }
    }
    expect([typesCost, typesTokens]).toEqual([all.totals.costNano, tokensOf(all.totals)])
  })
})

describe('RFC-630 comparisons', () => {
  const versions = (): Partial<FakeProcessData> => ({
    tasks: [
      workflowTask({
        taskId: 'A0',
        subjectId: 'wf-a',
        subjectRevision: 1,
        startedAt: 50 * H,
        finishedAt: 51 * H,
      }),
      workflowTask({
        taskId: 'A1',
        subjectId: 'wf-a',
        subjectRevision: 1,
        startedAt: 150 * H,
        finishedAt: 151 * H,
      }),
      workflowTask({
        taskId: 'A2',
        subjectId: 'wf-a',
        subjectRevision: 2,
        startedAt: 160 * H,
        finishedAt: 161 * H,
      }),
      {
        kind: 'workgroup',
        row: taskUnit({
          taskId: 'G1',
          subjectId: 'wg-1',
          subjectName: 'Squad',
          startedAt: 150 * H,
        }),
      },
    ],
    callSlices: [
      callSlice({ taskId: 'A0', input: 2, costNano: 20 }),
      callSlice({ taskId: 'A1', input: 3, costNano: 30 }),
      callSlice({ taskId: 'A2', input: 1, costNano: 10 }),
    ],
    workflowNames: new Map([['wf-a', 'Flow A']]),
  })
  const window = { from: 100 * H, to: 200 * H }

  test('the previous period is the window of the same length before', async () => {
    const queries = observationOf(versions())
    const summary = await summaryOf(queries, admin, {
      ...window,
      type: 'workflow',
      capability: 'wf-a',
      compare: 'period',
    })
    expect(summary.totals.costNano).toBe(40)
    expect(summary.baseline?.costNano).toBe(20)
    expect(summary.compare).toEqual({ mode: 'period', split: null, baselineUnits: 1 })
  })

  test('a revision split divides the window’s units; elsewhere it is refused', async () => {
    const queries = observationOf(versions())
    const summary = await summaryOf(queries, admin, {
      ...window,
      type: 'workflow',
      capability: 'wf-a',
      compare: 'version',
      split: 2,
    })
    expect(summary.totals.costNano).toBe(10)
    expect(summary.baseline?.costNano).toBe(30)
    expect(summary.compare).toEqual({ mode: 'version', split: 2, baselineUnits: 1 })
    expect(summary.revisions).toEqual([
      { revision: 2, units: 1 },
      { revision: 1, units: 1 },
    ])
    for (const scope of [{}, { type: 'workflow' }, { type: 'workgroup', capability: 'wg-1' }])
      await expect(
        queries.summary(admin, summaryQuery({ ...window, ...scope, compare: 'version', split: 2 })),
      ).rejects.toMatchObject({ category: 'validation', details: { reason: 'compare-version' } })
  })
})

describe('RFC-630 hints across capabilities', () => {
  test('each capability’s most severe hint, as the capability shows it itself', async () => {
    const units = (
      subjectId: string,
      rerunCause: string,
      offset: number,
    ): Partial<FakeProcessData> => {
      const ids = [0, 1, 2, 3, 4].map((index) => `${subjectId}-${index}`)
      return {
        tasks: ids.map((taskId, index) =>
          workflowTask({
            taskId,
            subjectId,
            startedAt: (offset + index) * H,
            finishedAt: (offset + index + 1) * H,
          }),
        ),
        nodeRuns: ids.flatMap((taskId) => [
          nodeRun({ taskId, nodeRunId: `${taskId}-1`, nodeId: 'x', seq: 1 }),
          nodeRun({ taskId, nodeRunId: `${taskId}-2`, nodeId: 'x', rerunCause, seq: 2 }),
        ]),
      }
    }
    const retried = units('wf-x', 'process-retry', 10)
    const reworked = units('wf-y', 'review-iterate', 30)
    const queries = observationOf({
      tasks: [...retried.tasks!, ...reworked.tasks!],
      nodeRuns: [...retried.nodeRuns!, ...reworked.nodeRuns!],
      workflowNames: new Map([
        ['wf-x', 'Retried'],
        ['wf-y', 'Reworked'],
      ]),
    })
    const across = (await summaryOf(queries, admin)).hints
    expect(across).toHaveLength(2)
    for (const id of ['wf-x', 'wf-y']) {
      const own = await summaryOf(queries, admin, { type: 'workflow', capability: id })
      expect(own.hints.length).toBeGreaterThan(0)
      // Inside the capability the hint is about the scope itself.
      expect(own.hints.every((hint) => hint.capability === null)).toBe(true)
      expect(across.find((hint) => hint.capability?.id === id)).toEqual({
        ...own.hints[0]!,
        capability: own.scope.capability,
      })
    }
    expect(across.map((hint) => hint.id).sort()).toEqual(['auto-retry-high', 'first-pass-low'])
  })
})

describe('RFC-630 scopes', () => {
  test('unit counts per type and capability, the newest units and revisions of one', async () => {
    const queries = observationOf(world())
    const scopes = await queries.scopes(admin, ObservationScopesQuerySchema.parse(WINDOW))
    const byType = Object.fromEntries(scopes.types.map((entry) => [entry.type, entry]))
    // RFC-633: every unit is counted; no `partial` flag.
    expect('partial' in scopes).toBe(false)
    expect(byType.workflow!.units).toBe(4)
    expect(
      byType.workflow!.capabilities.map((entry) => [entry.id, entry.name, entry.units]),
    ).toEqual([
      ['wf-b', 'Flow B', 2],
      ['wf-a', 'Flow A', 1],
      ['wf-tool', 'Tool flow', 1],
    ])
    expect(byType.workgroup!.capabilities).toEqual([
      { type: 'workgroup', id: 'wg-1', name: 'Squad', deleted: false, units: 1 },
    ])
    expect(byType.agent!.capabilities[0]).toMatchObject({ id: 'agent-1', name: 'Helper' })
    expect(byType['digital-employee']!.capabilities[0]).toMatchObject({
      id: 'emp-1',
      name: 'Reviewer',
      units: 1,
    })
    // Calls for the platform type, by kind.
    expect(byType.platform!.units).toBe(2)
    expect(byType.platform!.capabilities.map((entry) => entry.id).sort()).toEqual([
      'intent',
      'memory-distill',
    ])
    expect(scopes.recentUnits).toBeNull()

    const one = await queries.scopes(
      admin,
      ObservationScopesQuerySchema.parse({ ...WINDOW, type: 'workflow', capability: 'wf-b' }),
    )
    expect(one.recentUnits).toEqual([
      { id: 'C2', name: 'task C2', startedAt: 21 * H, status: 'succeeded' },
      { id: 'P2', name: 'task P2', startedAt: 20 * H, status: 'succeeded' },
    ])
    expect(one.revisions).toEqual([{ revision: 1, units: 2 }])

    // A member counts what it may see.
    const mine = await queries.scopes(alice, ObservationScopesQuerySchema.parse(WINDOW))
    const mineByType = Object.fromEntries(mine.types.map((entry) => [entry.type, entry.units]))
    expect(mineByType).toMatchObject({ workflow: 2, platform: 1 })
    expect(mine.viewerScope).toBe('own')
  })
})

describe('RFC-630 who may see what', () => {
  test('an account that may read no task gets empty answers, never an error', async () => {
    const queries = observationOf(world())
    const summary = await summaryOf(queries, nobody)
    expect(summary.totals).toMatchObject({ units: 0, calls: 0, costNano: 0 })
    expect(summary.identities).toEqual([])
    const capability = await summaryOf(queries, nobody, { type: 'workflow', capability: 'wf-a' })
    expect(capability.scope.capability).toEqual({
      type: 'workflow',
      id: 'wf-a',
      name: null,
      deleted: false,
    })
    expect(capability.totals.units).toBe(0)
    expect((await summaryOf(queries, nobody, { type: 'platform' })).totals.calls).toBe(0)
    expect(await queries.units(nobody, unitsQuery())).toMatchObject({ items: [], total: 0 })
    expect(
      await queries.calls(
        nobody,
        ObservationCallsQuerySchema.parse({ ...WINDOW, type: 'platform' }),
      ),
    ).toMatchObject({ items: [], total: 0 })
    expect(await queries.live(nobody, ObservationLiveQuerySchema.parse({}))).toMatchObject({
      counts: { running: 0, waiting: 0, interrupted: 0, openAlerts: 0 },
      waiting: { items: [], total: 0 },
      alerts: { items: [], total: 0 },
    })
    const scopes = await queries.scopes(nobody, ObservationScopesQuerySchema.parse(WINDOW))
    expect(scopes.types.every((entry) => entry.units === 0)).toBe(true)
    expect(await queries.unit(nobody, { type: 'workflow', unitId: 'P' }, {})).toBeNull()
    expect(
      await queries.unitCalls(nobody, { type: 'workflow', unitId: 'P' }, { page: 1 }),
    ).toBeNull()
  })

  test('a member sees its own units and never a per-person field', async () => {
    const queries = observationOf(world())
    const mine = await summaryOf(queries, alice)
    expect(mine.viewerScope).toBe('own')
    // P, C, AG, T1 and K1 are Alice's; P2 and C2 are Bob's. Her own task-less call only.
    expect(mine.totals.units).toBe(5)
    expect(mine.totals.costNano).toBe(1_000 + 500 + 400 + 700 + 300 + 100)
    expect(mine.breakdowns.owner).toBeUndefined()
    expect(mine.gates.people).toBeNull()
    expect(mine.gates.clarify?.people).toBeNull()
    expect(mine.identities).toEqual([])
    await expect(
      queries.summary(alice, summaryQuery({ onlyKind: 'owner', only: 'alice' })),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-not-allowed' } })

    const units = await queries.units(alice, unitsQuery())
    expect(units!.items.length).toBe(5)
    expect(units!.items.every((row) => row.ownerUserId === null)).toBe(true)
    expect(units!.identities).toEqual([])

    // The account that may read every task sees who owns and decides.
    const everything = await summaryOf(queries, admin)
    // Calls that belong to no task are one row of their own, named by no account.
    expect(
      everything.breakdowns.owner!.rows.map((row) => [row.key, row.userId ?? null]).sort(),
    ).toEqual([
      ['alice', 'alice'],
      ['bob', 'bob'],
      ['platform', null],
    ])
    expect(everything.identities.map((identity) => identity.id).sort()).toEqual(['alice', 'bob'])
    expect(everything.gates.people?.map((row) => row.userId).sort()).toEqual(['alice', 'bob'])
  })
})
