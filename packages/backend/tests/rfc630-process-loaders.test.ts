// RFC-630 §5.2 / §5.3 (design/RFC-630-observability-scope-aspect-navigation) — the
// loaders that assemble unit facts (`application/process/kinds/*`, `sources.ts`),
// over in-memory fact sources.
//
// Locks:
//   - an agent task is a unit of a fourth type with one stage, its clarify round
//     held there, and no definition read;
//   - a task started through a call node is a unit of its own capability: its usage
//     is not in the parent's, it is listed in the parent's `invoked` on the call
//     node, and its rounds are inherited copies the parent only waits on;
//   - a case folds in only the internal host tasks of its rounds: a workflow run as
//     a tool, and whatever a host task started, are `invoked` (and inherited waits);
//   - several workflows in one batch are each classified with their own newest
//     definition, read once per workflow, with the facts read once for all;
//   - call slices keep their agent and runtime, model slices add up to them, and
//     follow-up calls placed by time keep both and are listed as attributed calls;
//     the other calls without a node run (a task's system work beside the graph, a
//     case host's) say what they were recorded as, for the call tables (finding A1
//     of the implementation gate);
//   - five statuses: an interrupted task has not ended; a unit waits for a person
//     when its status says so or one of its own rounds is open.
import { describe, expect, test } from 'bun:test'
import { observationTokenTotal, type WorkflowDefinition } from '@agent-workflow/shared'
import type {
  ProcessEmployeeCaseRow,
  ProcessEmployeeRoundRow,
  ProcessViewer,
} from '@/platform/contracts/processFacts'
import { loadEmployeeUnits } from '@/modules/run-observability/application/process/kinds/employee'
import {
  agentHints,
  loadWorkflowUnits,
  workflowCapabilityOf,
  workflowSummary,
} from '@/modules/run-observability/application/process/kinds/workflow'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import { capabilityGroupKey } from '@/modules/run-observability/domain/process/model'
import { partMeasuresOf } from '@/modules/run-observability/domain/process/parts'
import { unitNumbers } from '@/modules/run-observability/domain/process/unitSummary'
import { invokedOf } from '@/modules/run-observability/domain/process/unitView'
import {
  callSlice,
  fakeProcessSources,
  gateRound,
  modelSlice,
  nodeRun,
  taskUnit,
  wrapperRun,
  type FakeProcessData,
} from './helpers/processMetricsFakes'

const M = 60_000
const H = 60 * M
const NOW = 500 * H
const VIEWER: ProcessViewer = { userId: 'admin', canReadAll: true }
const WINDOW = { from: 0, to: 1_000 * H }

/** The fake sources, counting the reads a test cares about. */
function sourcesOf(seed: Partial<FakeProcessData>) {
  const fake = fakeProcessSources({ usageSince: 0, ...seed })
  const reads = { definition: 0, nodeRuns: 0, callSlices: 0, modelSlices: 0 }
  const sources: ProcessSources = {
    ...fake.sources,
    tasks: {
      ...fake.sources.tasks,
      async definition(taskId) {
        reads.definition++
        return fake.sources.tasks.definition(taskId)
      },
      async nodeRuns(taskIds, filter) {
        reads.nodeRuns++
        return fake.sources.tasks.nodeRuns(taskIds, filter)
      },
    },
    calls: {
      ...fake.sources.calls,
      async callSlices(taskIds) {
        reads.callSlices++
        return fake.sources.calls.callSlices(taskIds)
      },
      async modelSlices(taskIds) {
        reads.modelSlices++
        return fake.sources.calls.modelSlices(taskIds)
      },
    },
  }
  return { sources, reads }
}

const taskRows = (sources: ProcessSources, kinds: readonly ('workflow' | 'agent')[]) =>
  sources.tasks.units(VIEWER, { ...WINDOW, kinds, limit: 100 })

const definitionOf = (nodes: readonly Record<string, unknown>[]) =>
  ({ $schema_version: 7, inputs: [], edges: [], nodes }) as unknown as WorkflowDefinition

describe('RFC-630 agent tasks', () => {
  test('a fourth type with one stage, its question held there, and no definition read', async () => {
    const { sources, reads } = sourcesOf({
      tasks: [
        {
          kind: 'agent',
          row: taskUnit({
            taskId: 'ag1',
            subjectId: 'agent-1',
            subjectName: 'Helper',
            startedAt: H,
            finishedAt: 3 * H,
            autoMs: H,
          }),
        },
      ],
      nodeRuns: [
        nodeRun({
          taskId: 'ag1',
          nodeRunId: 'p',
          nodeId: '__repo_prep__',
          startedAt: H,
          finishedAt: H + M,
        }),
        nodeRun({
          taskId: 'ag1',
          nodeRunId: 'n1',
          nodeId: '__agent_main__',
          startedAt: H,
          finishedAt: 1.5 * H,
        }),
        nodeRun({
          taskId: 'ag1',
          nodeRunId: 'n2',
          nodeId: '__agent_main__',
          rerunCause: 'clarify-answer',
          startedAt: 2 * H,
          finishedAt: 2.5 * H,
        }),
      ],
      gateRounds: [
        gateRound({
          taskId: 'ag1',
          kind: 'clarify',
          stageNodeId: '__agent_clarify__',
          relatedNodeId: '__agent_main__',
          gateNodeRunId: 'ask',
          openedAt: 1.5 * H,
          closedAt: 2 * H,
          outcome: 'continue',
        }),
      ],
      callSlices: [
        callSlice({
          taskId: 'ag1',
          nodeRunId: 'n1',
          agentKey: 'agent-1',
          agentName: 'Helper',
          runtimeKey: 'rt-1',
          input: 100,
          costNano: 10,
        }),
      ],
    })
    const rows = await taskRows(sources, ['agent'])
    const load = await loadWorkflowUnits(sources, rows, 'full')
    const [facts] = load.facts
    expect(facts!.unit).toMatchObject({
      type: 'agent',
      subjectId: 'agent-1',
      subjectName: 'Helper',
    })
    expect(capabilityGroupKey(facts!.unit)).toBe('agent:agent-1')
    expect(reads.definition).toBe(0)
    expect(load.definition).toBeNull()
    expect(load.catalog!.stages.map((stage) => [stage.key, stage.kind, stage.label])).toEqual([
      ['agent', 'agent-single', 'Helper'],
      ['system:repo-prep', 'system', 'system:repo-prep'],
    ])
    expect([...new Set(facts!.executions.map((item) => item.stageKey))].sort()).toEqual([
      'agent',
      'system:repo-prep',
    ])
    expect(facts!.executions.find((item) => item.cause === 'clarify-rerun')).toMatchObject({
      stageKey: 'agent',
      runs: 1,
    })
    expect(facts!.gates).toMatchObject([
      { kind: 'clarify', stageKey: 'agent', relatedStageKey: 'agent' },
    ])
    expect(facts!.usage).toMatchObject([
      { stageKey: 'agent', runId: 'n1', agentKey: 'agent-1', runtimeKey: 'rt-1', tokens: 100 },
    ])
    const measures = partMeasuresOf([unitNumbers(facts!, NOW)], [], [], NOW)
    expect(measures.clarify).toEqual({ units: 1, rounds: 1 })
    expect(measures.review).toEqual({ firstRounds: 0, firstPassed: 0 })
    // One unit is too few for any rule; the agent rules run without error.
    expect(agentHints({ load, current: [unitNumbers(facts!, NOW)], now: NOW })).toEqual([])
  })
})

describe('RFC-630 a task started through a call node', () => {
  const seed = (): Partial<FakeProcessData> => ({
    tasks: [
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 't1',
          subjectId: 'wf-1',
          startedAt: 10 * H,
          finishedAt: 20 * H,
          autoMs: 3 * H,
        }),
      },
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 'c1',
          subjectId: 'wf-2',
          origin: 'subtask',
          startedAt: 12 * H,
          finishedAt: 15 * H,
          autoMs: H,
        }),
      },
    ],
    workflowNames: new Map([
      ['wf-1', 'Parent flow'],
      ['wf-2', 'Child flow'],
    ]),
    definitions: new Map([
      [
        't1',
        definitionOf([
          { id: 'design', kind: 'agent-single', title: 'Design' },
          { id: 'call', kind: 'call-workflow', title: 'Sub flow' },
        ]),
      ],
      [
        'c1',
        definitionOf([
          { id: 'child-design', kind: 'agent-single', title: 'Child design' },
          { id: 'child-ask', kind: 'clarify', title: 'Ask' },
        ]),
      ],
    ]),
    nodeRuns: [
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-design',
        nodeId: 'design',
        startedAt: 10 * H,
        finishedAt: 11 * H,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-call',
        nodeId: 'call',
        startedAt: 12 * H,
        finishedAt: 15 * H,
      }),
      nodeRun({
        taskId: 'c1',
        nodeRunId: 'c-design',
        nodeId: 'child-design',
        startedAt: 12 * H,
        finishedAt: 13 * H,
      }),
    ],
    descendants: [{ unitTaskId: 't1', taskId: 'c1', callNodeId: 'call', callNodeRunId: 'r-call' }],
    gateRounds: [
      gateRound({
        taskId: 'c1',
        kind: 'clarify',
        stageNodeId: 'child-ask',
        relatedNodeId: 'child-design',
        gateNodeRunId: 'c-ask',
        openedAt: 13 * H,
        closedAt: 14 * H,
        outcome: 'continue',
      }),
    ],
    callSlices: [
      callSlice({ taskId: 't1', nodeRunId: 'r-design', input: 100, costNano: 10 }),
      callSlice({ taskId: 'c1', nodeRunId: 'c-design', input: 400, costNano: 40 }),
    ],
  })

  test('the child is a unit of its own workflow; the parent lists it and only waits on its rounds', async () => {
    const { sources, reads } = sourcesOf(seed())
    const load = await loadWorkflowUnits(sources, await taskRows(sources, ['workflow']), 'full')
    const of = (id: string) => load.facts.find((facts) => facts.unit.id === id)!
    const parent = of('t1')
    const child = of('c1')
    expect(parent.unit.subjectName).toBe('Parent flow')
    expect(parent.usageTotals).toMatchObject({ calls: 1, tokens: 100, costNano: 10 })
    expect(parent.usage.map((slice) => slice.stageKey)).toEqual(['design'])
    expect(parent.invoked).toEqual([
      { taskId: 'c1', stageKey: 'call', calls: 1, tokens: 400, costNano: 40, unpriced: false },
    ])
    expect(parent.gates).toMatchObject([
      { kind: 'clarify', stageKey: 'call', inherited: true, childTaskId: 'c1' },
    ])
    expect(child.usageTotals.tokens).toBe(400)
    expect(child.gates).toMatchObject([{ kind: 'clarify', stageKey: 'child-ask' }])
    expect(child.gates[0]!.inherited).toBeUndefined()

    const parentNumbers = unitNumbers(parent, NOW)
    // Its own interventions: none. Its waiting time: the child's question.
    expect(parentNumbers.interventions).toBe(0)
    expect(parentNumbers.time.waits).toEqual([{ kind: 'clarify', ms: H }])
    // Both units in one scope: every call once.
    const measures = partMeasuresOf(
      load.facts.map((facts) => unitNumbers(facts, NOW)),
      [],
      [],
      NOW,
    )
    expect(observationTokenTotal(measures.tokens)).toBe(500)
    expect(measures.clarify).toEqual({ units: 1, rounds: 1 })
    // "What it started spent": the parent alone says 400; the child is a unit of a scope holding both.
    expect(invokedOf([parent])!.costNano).toBe(40)
    expect(invokedOf(load.facts, new Set(['t1', 'c1']))).toBeNull()
    // One definition per workflow, every fact read once for both.
    expect(reads.definition).toBe(2)
    expect(reads.nodeRuns).toBe(1)
    expect(reads.callSlices).toBe(1)
    expect(reads.modelSlices).toBe(1)
    expect(
      workflowCapabilityOf(load, 'workflow:wf-2').catalog!.stages.find(
        (stage) => stage.key === 'child-ask',
      )!.label,
    ).toBe('Ask')
  })
})

describe('RFC-630 several workflows in one batch', () => {
  test('each is classified with its own newest definition, read once', async () => {
    const loopOf = (title: string, max: number) =>
      definitionOf([
        { id: 'L', kind: 'wrapper-loop', nodeIds: ['x'], maxIterations: max },
        { id: 'x', kind: 'agent-single', title },
      ])
    const definitionB = loopOf('Ex B', 7)
    const { sources, reads } = sourcesOf({
      tasks: [
        {
          kind: 'workflow',
          row: taskUnit({ taskId: 'a1', subjectId: 'wf-a', startedAt: H, finishedAt: 2 * H }),
        },
        {
          kind: 'workflow',
          row: taskUnit({ taskId: 'a2', subjectId: 'wf-a', startedAt: 3 * H, finishedAt: 4 * H }),
        },
        {
          kind: 'workflow',
          row: taskUnit({ taskId: 'b1', subjectId: 'wf-b', startedAt: 2 * H, finishedAt: 5 * H }),
        },
      ],
      definitions: new Map([
        // The older task of wf-a froze another definition: the newest one is what counts.
        ['a1', loopOf('Old A', 1)],
        ['a2', loopOf('Ex A', 3)],
        ['b1', definitionB],
      ]),
      nodeRuns: ['a1', 'a2', 'b1'].map((taskId) =>
        nodeRun({
          taskId,
          nodeRunId: `${taskId}-x`,
          nodeId: 'x',
          containerRunId: `${taskId}-L`,
          startedAt: H,
          finishedAt: 2 * H,
        }),
      ),
      wrappers: ['a1', 'a2', 'b1'].map((taskId) =>
        wrapperRun({ taskId, runId: `${taskId}-L`, nodeId: 'L', startedAt: H, finishedAt: 2 * H }),
      ),
    })
    const load = await loadWorkflowUnits(sources, await taskRows(sources, ['workflow']), 'full')
    expect(reads.definition).toBe(2)
    expect(reads.nodeRuns).toBe(1)
    expect([...load.capabilities.keys()].sort()).toEqual(['workflow:wf-a', 'workflow:wf-b'])
    const catalog = (key: string) => workflowCapabilityOf(load, key).catalog!
    expect(catalog('workflow:wf-a').stages.find((stage) => stage.key === 'x')!.label).toBe('Ex A')
    expect(catalog('workflow:wf-b').stages.find((stage) => stage.key === 'x')!.label).toBe('Ex B')
    expect(catalog('workflow:wf-a').loops.get('L')!.maxIterations).toBe(3)
    expect(catalog('workflow:wf-b').loops.get('L')!.maxIterations).toBe(7)

    // A summary of one of them reads that one's catalogue.
    const numbers = load.facts.map((facts) => unitNumbers(facts, NOW))
    const summaryOf = (subjectId: string) =>
      workflowSummary({
        frame: {
          asOf: NOW,
          from: WINDOW.from,
          to: WINDOW.to,
          tzOffset: 0,
          subjectId,
          subjectName: null,
          scope: 'all',
          // RFC-633: a summary frame has no unit limit (`partial`, `unitLimit`) any more.
          compare: { mode: 'off', split: null },
          identities: [],
        },
        load,
        current: numbers.filter((item) => item.facts.unit.subjectId === subjectId),
        baseline: null,
        originRows: [],
        people: false,
        now: NOW,
        capability: `workflow:${subjectId}`,
      })
    const loopRow = (subjectId: string) =>
      summaryOf(subjectId).stages.find((row) => row.key === 'L')!
    expect(loopRow('wf-a').loop!.maxIterations).toBe(3)
    expect(loopRow('wf-b').loop!.maxIterations).toBe(7)
    // The canvas is that workflow's newest frozen definition.
    expect(summaryOf('wf-b').definition).toBe(definitionB)
  })
})

describe('RFC-630 usage by agent, runtime and model', () => {
  test('call slices keep their agent and runtime; model slices add up to them', async () => {
    const { sources } = sourcesOf({
      tasks: [
        { kind: 'workflow', row: taskUnit({ taskId: 't', startedAt: H, finishedAt: 2 * H }) },
      ],
      nodeRuns: [
        nodeRun({
          taskId: 't',
          nodeRunId: 'n1',
          nodeId: 'design',
          startedAt: H,
          finishedAt: 1.5 * H,
        }),
      ],
      callSlices: [
        callSlice({
          taskId: 't',
          nodeRunId: 'n1',
          agentKey: 'ag-1',
          agentName: 'Designer',
          runtimeKey: 'rt-1',
          input: 60,
          output: 10,
          costNano: 7,
          durationMs: 5 * M,
        }),
        callSlice({
          taskId: 't',
          nodeRunId: 'n1',
          agentKey: '~helper',
          agentName: 'helper',
          runtimeKey: 'builtin:claude',
          input: 30,
          costNano: 3,
        }),
      ],
      modelSlices: [
        modelSlice({
          taskId: 't',
          nodeRunId: 'n1',
          agentKey: 'ag-1',
          runtimeKey: 'rt-1',
          model: 'sonnet',
          input: 40,
          output: 10,
          costNano: 5,
        }),
        modelSlice({
          taskId: 't',
          nodeRunId: 'n1',
          agentKey: 'ag-1',
          runtimeKey: 'rt-1',
          model: 'haiku',
          input: 20,
          costNano: 2,
        }),
        modelSlice({
          taskId: 't',
          nodeRunId: 'n1',
          agentKey: '~helper',
          runtimeKey: 'builtin:claude',
          runtimeName: null,
          protocol: 'claude',
          model: '',
          input: 30,
          costNano: 3,
        }),
      ],
    })
    const [facts] = (
      await loadWorkflowUnits(sources, await taskRows(sources, ['workflow']), 'full')
    ).facts
    expect(facts!.usage).toEqual([
      {
        stageKey: 'design',
        cause: 'first',
        runId: 'n1',
        nodeRunId: 'n1',
        agentKey: 'ag-1',
        agentName: 'Designer',
        runtimeKey: 'rt-1',
        calls: 1,
        endedCalls: 1,
        failedCalls: 0,
        incompleteCalls: 0,
        unpricedCalls: 0,
        durationMs: 5 * M,
        tokenClasses: { input: 60, cacheRead: 0, cacheWrite: 0, output: 10 },
        tokens: 70,
        costNano: 7,
      },
      expect.objectContaining({ agentKey: '~helper', runtimeKey: 'builtin:claude', tokens: 30 }),
    ])
    expect(
      facts!.models.map((slice) => [slice.agentKey, slice.model, slice.tokens, slice.runtimeName]),
    ).toEqual([
      ['ag-1', 'sonnet', 50, 'OpenCode'],
      ['ag-1', 'haiku', 20, 'OpenCode'],
      ['~helper', '', 30, null],
    ])
    const sum = (rows: readonly { readonly tokens: number; readonly costNano: number }[]) => [
      rows.reduce((total, row) => total + row.tokens, 0),
      rows.reduce((total, row) => total + row.costNano, 0),
    ]
    expect(sum(facts!.models)).toEqual(sum(facts!.usage))
    expect(facts!.usageTotals.tokenClasses).toEqual({
      input: 90,
      cacheRead: 0,
      cacheWrite: 0,
      output: 10,
    })
  })

  test('follow-up calls placed by time keep their agent and runtime and are listed', async () => {
    const { sources } = sourcesOf({
      tasks: [
        { kind: 'workflow', row: taskUnit({ taskId: 't', startedAt: 10 * H, finishedAt: 12 * H }) },
      ],
      definitions: new Map([
        [
          't',
          definitionOf([
            { id: 'a', kind: 'agent-single', title: 'A' },
            { id: 'ask', kind: 'clarify', title: 'Ask' },
          ]),
        ],
      ]),
      nodeRuns: [
        nodeRun({
          taskId: 't',
          nodeRunId: 'r-a',
          nodeId: 'a',
          startedAt: 10 * H,
          finishedAt: 10.5 * H,
        }),
      ],
      gateRounds: [
        gateRound({
          taskId: 't',
          kind: 'clarify',
          stageNodeId: 'ask',
          relatedNodeId: 'a',
          gateNodeRunId: 'ask-run',
          openedAt: 10.5 * H,
          closedAt: 11.5 * H,
          outcome: 'continue',
        }),
      ],
      callSlices: [
        callSlice({ taskId: 't', nodeRunId: 'r-a', input: 100 }),
        // The store reports both follow-up calls as one system slice without a node run.
        callSlice({
          taskId: 't',
          purpose: 'system',
          systemKind: 'clarify-followup',
          agentKey: 'sys',
          runtimeKey: 'rt-s',
          calls: 2,
          endedCalls: 2,
          input: 60,
          costNano: 600,
        }),
        // Memory extraction beside the graph: no node run, placed together.
        callSlice({ taskId: 't', purpose: 'system', systemKind: 'memory-distill' }),
      ],
      followups: [
        {
          id: 'f1',
          taskId: 't',
          startedAt: 11 * H,
          endedAt: 11 * H + M,
          tokens: 45,
          costNano: 450,
        },
        {
          id: 'f2',
          taskId: 't',
          startedAt: 11.8 * H,
          endedAt: 11.8 * H + M,
          tokens: 15,
          costNano: 150,
        },
      ],
    })
    const [facts] = (
      await loadWorkflowUnits(sources, await taskRows(sources, ['workflow']), 'full')
    ).facts
    const followups = facts!.usage.filter((slice) => slice.systemKind === 'clarify-followup')
    expect(
      followups.map((slice) => [
        slice.stageKey,
        slice.calls,
        slice.tokens,
        slice.costNano,
        slice.agentKey,
        slice.runtimeKey,
      ]),
    ).toEqual([
      ['ask', 1, 45, 450, 'sys', 'rt-s'],
      ['system:other', 1, 15, 150, 'sys', 'rt-s'],
    ])
    expect(facts!.attributedCalls).toEqual([
      { callId: 'f1', stageKey: 'ask' },
      { callId: 'f2', stageKey: 'system:other' },
    ])
    // RFC-630 implementation gate (A1): the calls without a node run that are placed together say
    // what they were recorded as, so the call tables find them; the ones placed by time do not.
    expect(followups.every((slice) => slice.withoutRun === undefined)).toBe(true)
    expect(
      facts!.usage
        .filter((slice) => slice.systemKind === 'memory-distill')
        .map((slice) => [slice.stageKey, slice.withoutRun]),
    ).toEqual([['system:other', { taskId: 't', purpose: 'system', systemKind: 'memory-distill' }]])
    expect(facts!.usage.find((slice) => slice.nodeRunId === 'r-a')?.withoutRun).toBeUndefined()
    // The model split (here the part with no model) is placed the same way.
    expect(
      facts!.models
        .filter((slice) => slice.systemKind === 'clarify-followup')
        .map((slice) => [slice.stageKey, slice.tokens]),
    ).toEqual([
      ['ask', 45],
      ['system:other', 15],
    ])
    expect(facts!.usageTotals.tokens).toBe(160)
  })
})

describe('RFC-630 statuses and waiting from the loaders', () => {
  test('an interrupted task has not ended; waiting follows its status or an open round of its own', async () => {
    const { sources } = sourcesOf({
      tasks: [
        {
          kind: 'workflow',
          row: taskUnit({
            taskId: 'int',
            status: 'interrupted',
            startedAt: 10 * H,
            finishedAt: 20 * H,
          }),
        },
        {
          kind: 'workflow',
          row: taskUnit({
            taskId: 'rev',
            status: 'awaiting_review',
            startedAt: 11 * H,
            finishedAt: null,
          }),
        },
        {
          kind: 'workflow',
          row: taskUnit({ taskId: 'run', status: 'running', startedAt: 12 * H, finishedAt: null }),
        },
        {
          kind: 'workflow',
          row: taskUnit({ taskId: 'busy', status: 'running', startedAt: 13 * H, finishedAt: null }),
        },
      ],
      gateRounds: [
        gateRound({
          taskId: 'run',
          gateNodeRunId: 'open',
          openedAt: 14 * H,
          closedAt: null,
          outcome: null,
        }),
      ],
    })
    const load = await loadWorkflowUnits(sources, await taskRows(sources, ['workflow']), 'list')
    const of = (id: string) => load.facts.find((facts) => facts.unit.id === id)!.unit
    expect(of('int')).toMatchObject({ status: 'interrupted', endedAt: null, waiting: false })
    expect(unitNumbers(load.facts.find((facts) => facts.unit.id === 'int')!, NOW).time.leadMs).toBe(
      NOW - 10 * H,
    )
    expect(of('rev')).toMatchObject({ status: 'active', waiting: true })
    expect(of('run')).toMatchObject({ status: 'active', waiting: true })
    expect(of('busy')).toMatchObject({ status: 'active', waiting: false })
  })
})

describe('RFC-630 a case folds in its internal host tasks only', () => {
  const caseRow = (over: Partial<ProcessEmployeeCaseRow> = {}): ProcessEmployeeCaseRow => ({
    caseId: 'k1',
    name: 'Fix login',
    employeeId: 'emp-1',
    employeeName: 'Java backend',
    employeeTypeId: 'development',
    employeeTypeRevision: 11,
    employeeRevision: 3,
    typeId: 'development',
    typeRevision: 11,
    origin: 'manual',
    ownerUserId: 'alice',
    state: 'active',
    terminalKind: null,
    blockReason: null,
    createdAt: 10 * H,
    terminalAt: null,
    ...over,
  })
  const round = (
    over: Partial<ProcessEmployeeRoundRow> & { roundId: string; workItemRef: string },
  ): ProcessEmployeeRoundRow => ({
    caseId: 'k1',
    state: 'completed',
    attemptOrdinal: 0,
    createdAt: 10 * H,
    settledAt: 12 * H,
    ...over,
  })

  test('a workflow run as a tool, and what a host started, are invoked and inherited waits', async () => {
    const { sources } = sourcesOf({
      cases: [{ row: caseRow() }],
      rounds: [
        round({ roundId: 'r-impl', workItemRef: 'implement' }),
        round({ roundId: 'r-tool', workItemRef: 'run-flow', createdAt: 12 * H, settledAt: 14 * H }),
      ],
      hostTasks: [
        { roundId: 'r-impl', taskId: 'h-int' },
        { roundId: 'r-tool', taskId: 'h-wf', subjectKind: 'workflow' },
      ],
      descendants: [{ unitTaskId: 'h-int', taskId: 'd1', callNodeId: null, callNodeRunId: null }],
      callSlices: [
        callSlice({
          taskId: 'h-int',
          nodeRunId: 'hn1',
          agentKey: 'coder',
          input: 100,
          costNano: 10,
        }),
        callSlice({
          taskId: 'h-int',
          purpose: 'system',
          systemKind: 'memory-distill',
          input: 5,
          costNano: 1,
        }),
        callSlice({ taskId: 'h-wf', nodeRunId: 'wn1', input: 300, costNano: 30 }),
        callSlice({ taskId: 'd1', nodeRunId: 'dn1', input: 50, costNano: 5 }),
      ],
      gateRounds: [
        gateRound({ taskId: 'h-int', gateNodeRunId: 'plan', openedAt: 10.5 * H, closedAt: 11 * H }),
        gateRound({
          taskId: 'h-wf',
          kind: 'clarify',
          gateNodeRunId: 'wf-ask',
          openedAt: 12.5 * H,
          closedAt: 13 * H,
          outcome: 'continue',
        }),
      ],
      // An approval still open: the case waits for a person.
      approvals: [{ caseId: 'k1', submittedAt: 14 * H, settledAt: null, status: 'pending' }],
    })
    const rows = await sources.employees.cases(VIEWER, { ...WINDOW, limit: 10 })
    const load = await loadEmployeeUnits(sources, rows, 'full')
    const [facts] = load.facts
    expect(facts!.unit).toMatchObject({
      type: 'digital-employee',
      subjectId: 'emp-1',
      subjectName: 'Java backend',
      status: 'active',
      waiting: true,
    })
    // Only the internal host's own calls.
    expect(facts!.usageTaskIds).toEqual(['h-int'])
    expect(facts!.usageTotals).toMatchObject({ calls: 2, tokens: 105, costNano: 11 })
    expect(
      facts!.usage.map((slice) => [slice.stageKey, slice.cause, slice.runId, slice.tokens]),
    ).toEqual([
      ['implement', 'first', 'r-impl', 100],
      ['implement', 'system', 'r-impl', 5],
    ])
    // The host's system work without a node run is found by what it was recorded as (A1).
    expect(facts!.usage.map((slice) => slice.withoutRun ?? null)).toEqual([
      null,
      { taskId: 'h-int', purpose: 'system', systemKind: 'memory-distill' },
    ])
    expect(facts!.invoked).toEqual([
      { taskId: 'd1', stageKey: 'implement', calls: 1, tokens: 50, costNano: 5, unpriced: false },
      {
        taskId: 'h-wf',
        stageKey: 'run-flow',
        calls: 1,
        tokens: 300,
        costNano: 30,
        unpriced: false,
      },
    ])
    expect(
      facts!.gates.map((gate) => [
        gate.kind,
        gate.stageKey,
        gate.inherited === true,
        gate.childTaskId ?? null,
      ]),
    ).toEqual([
      ['review', 'implement', false, null],
      ['clarify', 'run-flow', true, 'h-wf'],
      ['approval', 'unattributed', false, null],
    ])
    expect(facts!.runs.map((run) => [run.id, run.stageKey, run.startedAt, run.endedAt])).toEqual([
      ['r-impl', 'implement', 10 * H, 12 * H],
      ['r-tool', 'run-flow', 12 * H, 14 * H],
    ])
    // The tool run's question is waiting time of the case, not one of its gate rounds.
    const numbers = unitNumbers(facts!, NOW)
    expect(numbers.time.waits.find((wait) => wait.kind === 'clarify')).toEqual({
      kind: 'clarify',
      ms: H / 2,
    })
    const measures = partMeasuresOf([numbers], [], [], NOW)
    expect(measures.gates.map((gate) => gate.kind)).toEqual(['review'])
    expect(measures.clarify).toEqual({ units: 0, rounds: 0 })
  })
})
