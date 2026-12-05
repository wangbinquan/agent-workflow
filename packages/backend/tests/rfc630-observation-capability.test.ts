// RFC-630 design §5 / §7 and proposal §5.3 / §8.3 (design/RFC-630-observability-scope-aspect-navigation)
// — one workflow's own summary through the observation use cases, over in-memory facts. The
// summary of one capability keeps RFC-616's shape for the cards that moved (`summary.capability`):
// this file carries over, scenario for scenario, what `rfc616-process-queries.test.ts` locked
// through the RFC-616 process routes those use cases replaced. Locks:
//   - the headline numbers, the time split (three parts add up to the lead time), tokens by cause
//     adding up to the units' tokens (totals over every unit, proposal §8.3), the system work by
//     kind, interventions of a unit's own rounds, stability, origins, revisions, the data note
//     and the definition of the newest task;
//   - the stage rows: nodes, the loop wrapper, the call node (its own tokens, the child's waiting
//     only), platform work; the review statistics of this workflow only;
//   - a member sees its own tasks without per-person detail; a collaborator sees the task it takes
//     part in; RFC-633: past RFC-630's unit limit every unit counts, and the note has neither
//     `partial` nor `unitLimit`; units before
//     the first recorded call and without a running-time record are counted apart; the first
//     tasks of an installation keep their tokens; the calls of a task a unit started are not a
//     record of the unit's own; a cost that rests on calls without a price is flagged;
//   - the hints of the computed summary, and too few units for any; the share of waiting a hint
//     quotes is the tile's, over succeeded units with a running-time record;
//   - under a stage filter the capability's own summary still has the stage rows of the whole
//     capability, wrappers with their rounds and shards (what "only this wrapper" shows);
//   - the previous period, a revision split (the follow-up generation of the current group only)
//     and the origin filter, which narrows the statistics but not the origin counts;
//   - the breakdown by capability of the type agrees with the capability's own totals, and names a
//     deleted workflow without a name;
//   - the row of a unit (time split, tokens, own rounds) and the detail of one unit (the stages it
//     touched, two rounds open at once waited for once);
//   - reruns that act on a wrapper (review rework of a whole invocation, a manual retry and its
//     placeholder, a revival with its recorded retry, a loop that ran out of rounds), on the
//     summary and on the unit row read at list depth;
//   - degradations: usage whose node run is gone, follow-up generation placed call by call, and a
//     fact source that fails fails the request instead of answering zero.
import { describe, expect, test } from 'bun:test'
import {
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  observationMetricValue,
  type ObservationSummary,
  type ObservationUnitDetail,
  type ObservationUnitPage,
  type ProcessWorkflowSummary,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import type { ActualSpend } from '@/modules/run-observability/application/process/actualSpend'
import type { ObservationQueries } from '@/modules/run-observability/application/process/observationApi'
import { createObservationQueries } from '@/modules/run-observability/application/process/observationQueries'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import {
  fakeProcessSources,
  gateRound,
  nodeRun,
  person,
  taskUnit,
  usageRow,
  wrapperRun,
  type FakeProcessData,
} from './helpers/processMetricsFakes'

const M = 60_000
const H = 60 * M
const NOW = 100 * H
const WINDOW = { from: 0, to: 1_000 * H, tzOffset: 0, compare: 'off' as const }
/** RFC-630's unit limit (`OBSERVATION_UNIT_LIMIT`), removed by RFC-633. */
const RFC630_UNIT_LIMIT = 2_000

const admin = person('admin', 'admin')
const alice = person('alice', 'user')
const nobody = person('ghost', 'user', ['tasks:read'])

const definition = {
  $schema_version: 7,
  inputs: [],
  edges: [],
  nodes: [
    { id: 'design', kind: 'agent-single', title: 'Design' },
    { id: 'review', kind: 'review', title: 'Plan review' },
    { id: 'loop', kind: 'wrapper-loop', nodeIds: ['code'], maxIterations: 5 },
    { id: 'code', kind: 'agent-single', agentName: 'coder' },
    { id: 'call', kind: 'call-workflow', title: 'Sub flow' },
  ],
} as unknown as WorkflowDefinition

function scenario(): Partial<FakeProcessData> {
  return {
    usageSince: 0,
    workflowNames: new Map([['wf-1', 'Requirement to merge']]),
    identities: [
      { id: 'bob', username: 'bob', displayName: 'Bob' },
      { id: 'carol', username: 'carol', displayName: 'Carol' },
      { id: 'alice', username: 'alice', displayName: 'Alice' },
      { id: 'dave', username: 'dave', displayName: 'Dave' },
    ],
    // The summary draws its stages from the newest unit; a unit's own detail from its own definition.
    definitions: new Map([
      ['t1', definition],
      ['t3', definition],
    ]),
    tasks: [
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 't1',
          subjectRevision: 2,
          startedAt: 10 * H,
          finishedAt: 20 * H,
          autoMs: 3 * H,
        }),
      },
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 't2',
          ownerUserId: 'dave',
          origin: 'scheduled',
          status: 'failed',
          startedAt: 30 * H,
          finishedAt: 31 * H,
          autoMs: H / 2,
        }),
      },
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 't3',
          status: 'running',
          startedAt: 40 * H,
          finishedAt: null,
          autoMs: H,
        }),
      },
      // Before the window: the baseline of a period comparison.
      {
        kind: 'workflow',
        row: taskUnit({ taskId: 't0', startedAt: -50 * H, finishedAt: -48 * H, autoMs: H }),
      },
      // Another workflow and a workgroup task never leak into wf-1.
      {
        kind: 'workflow',
        row: taskUnit({ taskId: 'x1', subjectId: 'wf-2', startedAt: 12 * H, finishedAt: 13 * H }),
      },
      {
        kind: 'workgroup',
        row: taskUnit({
          taskId: 'g1',
          subjectId: 'wf-1',
          engineKind: 'workgroup-turns',
          startedAt: 12 * H,
        }),
      },
    ],
    nodeRuns: [
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-design-1',
        nodeId: 'design',
        startedAt: 10 * H,
        finishedAt: 10.5 * H,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-review-park',
        nodeId: 'review',
        rerunCause: 'review-park',
        status: 'awaiting_review',
        startedAt: null,
        finishedAt: null,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-design-2',
        nodeId: 'design',
        rerunCause: 'review-iterate',
        startedAt: 13 * H,
        finishedAt: 13.5 * H,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-code-1',
        nodeId: 'code',
        containerRunId: 'loop-run-1',
        status: 'failed',
        failureCode: 'envelope-missing',
        startedAt: 14 * H,
        finishedAt: 15 * H,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-code-2',
        nodeId: 'code',
        containerRunId: 'loop-run-1',
        rerunCause: 'process-retry',
        startedAt: 15 * H,
        finishedAt: 15.5 * H,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-call-1',
        nodeId: 'call',
        startedAt: 16 * H,
        finishedAt: 18 * H,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-commit',
        nodeId: '__commit_push__:code',
        rerunCause: 'commit-push-session',
        startedAt: 18 * H,
        finishedAt: 18 * H + 6 * M,
      }),
      // A manual retry: the placeholder (failed, never started) and the real rerun.
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-placeholder',
        nodeId: 'design',
        rerunCause: 'retry-node',
        status: 'failed',
        startedAt: null,
        finishedAt: 19 * H,
      }),
      nodeRun({
        taskId: 't1',
        nodeRunId: 'r-design-3',
        nodeId: 'design',
        rerunCause: 'revival',
        startedAt: 19 * H,
        finishedAt: 19.5 * H,
      }),
      nodeRun({
        taskId: 't2',
        nodeRunId: 'r2-design',
        nodeId: 'design',
        status: 'failed',
        failureCode: 'timeout',
        startedAt: 30 * H,
        finishedAt: 30.5 * H,
      }),
      nodeRun({
        taskId: 't3',
        nodeRunId: 'r3-design',
        nodeId: 'design',
        status: 'running',
        startedAt: 40 * H,
        finishedAt: null,
      }),
      nodeRun({
        taskId: 't0',
        nodeRunId: 'r0-design',
        nodeId: 'design',
        startedAt: -50 * H,
        finishedAt: -49 * H,
      }),
    ],
    wrappers: [
      wrapperRun({
        taskId: 't1',
        runId: 'loop-run-1',
        nodeId: 'loop',
        seq: 1,
        startedAt: 14 * H,
        finishedAt: 15.5 * H,
      }),
    ],
    descendants: [
      { unitTaskId: 't1', taskId: 'c1', callNodeId: 'call', callNodeRunId: 'r-call-1' },
    ],
    gateRounds: [
      gateRound({
        taskId: 't1',
        gateNodeRunId: 'rr-1',
        ordinal: 1,
        openedAt: 10.5 * H,
        closedAt: 13 * H,
        outcome: 'iterated',
        deciderUserId: 'bob',
        measures: { comments: 4, commenters: 2 },
        people: [
          { userId: 'bob', comments: 3, answers: 0 },
          { userId: 'carol', comments: 1, answers: 0 },
        ],
      }),
      gateRound({
        taskId: 't1',
        gateNodeRunId: 'rr-1',
        ordinal: 2,
        openedAt: 13.5 * H,
        closedAt: 14 * H,
        outcome: 'approved',
        deciderUserId: 'bob',
        measures: { comments: 0 },
      }),
      // A clarify round inside the called task: waiting time and an intervention of t1, nothing else.
      gateRound({
        taskId: 'c1',
        kind: 'clarify',
        stageNodeId: 'child-ask',
        relatedNodeId: 'child-design',
        gateNodeRunId: 'child-ask-run',
        openedAt: 16.5 * H,
        closedAt: 17.5 * H,
        outcome: 'continue',
        deciderUserId: 'alice',
        measures: { questions: 3 },
      }),
    ],
    usage: [
      usageRow({ taskId: 't1', nodeRunId: 'r-design-1', tokens: 1_000 }),
      usageRow({ taskId: 't1', nodeRunId: 'r-design-2', tokens: 500 }),
      usageRow({ taskId: 't1', nodeRunId: 'r-code-1', tokens: 300 }),
      usageRow({ taskId: 't1', nodeRunId: 'r-code-2', tokens: 100 }),
      usageRow({ taskId: 't1', nodeRunId: 'r-design-3', tokens: 50 }),
      usageRow({ taskId: 't1', nodeRunId: 'r-commit', tokens: 20 }),
      usageRow({ taskId: 't1', purpose: 'system', systemKind: 'memory-distiller', tokens: 30 }),
      usageRow({ taskId: 'c1', nodeRunId: 'child-run', tokens: 400 }),
      usageRow({ taskId: 'c1', purpose: 'system', systemKind: 'change-narrative', tokens: 10 }),
      usageRow({ taskId: 't2', nodeRunId: 'r2-design', tokens: 200 }),
      usageRow({ taskId: 't3', nodeRunId: 'r3-design', tokens: 70 }),
      usageRow({ taskId: 't0', nodeRunId: 'r0-design', tokens: 100 }),
    ],
    operations: [
      {
        action: 'review.view',
        subjectKind: 'node-run',
        subjectId: 'rr-1',
        actorUserId: 'bob',
        firstAt: 11 * H,
        lastAt: 11 * H + 12 * M,
      },
      {
        action: 'task.resume',
        subjectKind: 'task',
        subjectId: 't1',
        actorUserId: 'alice',
        firstAt: 19 * H,
        lastAt: 19 * H,
      },
    ],
  }
}

const NO_ACTUAL: ActualSpend = {
  async actual() {
    throw new Error('actual spend is not under test here')
  },
}

function observationOf(
  seed: Partial<FakeProcessData> = scenario(),
  wrap: (sources: ProcessSources) => ProcessSources = (sources) => sources,
): ObservationQueries {
  return createObservationQueries({
    sources: wrap(fakeProcessSources(seed).sources),
    actual: NO_ACTUAL,
    clock: () => NOW,
  })
}

const WF_1 = { type: 'workflow', capability: 'wf-1' } as const

async function summaryOf(
  queries: ObservationQueries,
  actor: Actor = admin,
  over: Record<string, unknown> = WF_1,
): Promise<ObservationSummary> {
  const summary = await queries.summary(
    actor,
    ObservationSummaryQuerySchema.parse({ ...WINDOW, ...over }),
  )
  if (summary === null) throw new Error('the scope was expected to exist')
  // RFC-633: only the projected summary may defer a large scope to a statistic job.
  if ('job' in summary) throw new Error('the in-memory engine answers at once')
  return summary
}

/** The workflow's own summary, in the RFC-616 shape the moved cards read. */
async function workflowOf(
  queries: ObservationQueries,
  actor: Actor = admin,
  over: Record<string, unknown> = {},
): Promise<ProcessWorkflowSummary> {
  const detail = (await summaryOf(queries, actor, { ...WF_1, ...over })).capability
  if (detail === null || detail.kind !== 'workflow')
    throw new Error('a workflow summary was expected')
  return detail
}

async function unitsOf(
  queries: ObservationQueries,
  actor: Actor = admin,
  over: Record<string, unknown> = {},
): Promise<ObservationUnitPage> {
  const page = await queries.units(
    actor,
    ObservationUnitsQuerySchema.parse({ ...WINDOW, ...WF_1, ...over }),
  )
  if (page === null) throw new Error('the scope was expected to exist')
  return page
}

async function detailOf(
  queries: ObservationQueries,
  unitId: string,
  actor: Actor = admin,
): Promise<ObservationUnitDetail> {
  const detail = await queries.unit(actor, { type: 'workflow', unitId }, {})
  if (detail === null || 'redirect' in detail) throw new Error('the unit was expected')
  return detail
}

const stageOf = (summary: ProcessWorkflowSummary, key: string) =>
  summary.stages.find((stage) => stage.key === key)!

describe('RFC-630 one workflow: its own summary', () => {
  test('the headline numbers', async () => {
    const summary = await workflowOf(observationOf())
    expect(summary).toMatchObject({
      kind: 'workflow',
      asOf: NOW,
      subjectId: 'wf-1',
      subjectName: 'Requirement to merge',
      scope: 'all',
      counts: { total: 3, succeeded: 1, failed: 1, canceled: 0, active: 1 },
      compare: { mode: 'off', split: null, baselineUnits: 0 },
    })
    const value = (id: keyof typeof summary.metrics) => summary.metrics[id]!.value
    expect(value('units')).toBe(3)
    expect(value('successRate')).toBe(1 / 2)
    expect(value('leadP50')).toBe(10 * H)
    expect(value('flowEfficiency')).toBe(0.3)
    // Tokens: the two ended tasks' own calls (2000 + 200) / 2; the running task is not in the sample.
    expect(value('tokensPerUnit')).toBe(1_100)
    expect(value('costNanoPerUnit')).toBe(11_000)
    expect(value('firstPassRate')).toBe(0)
    // t1: two review rounds, one manual retry, one resume; the clarify round was its child's.
    expect(value('interventionsPerUnit')).toBe(4 / 2)
    expect(summary.metrics.units!.baseline).toBeNull()
  })

  test('where the time went: the three parts add up to the lead time', async () => {
    const { time } = await workflowOf(observationOf())
    expect(time).toEqual({
      sampleUnits: 1,
      leadMs: 10 * H,
      autoMs: 3 * H,
      waits: [
        { kind: 'review', ms: 3 * H },
        // The clarify round happened in the task the call node started.
        { kind: 'clarify', ms: H },
      ],
      otherMs: 3 * H,
    })
  })

  test('tokens by cause add up to the tokens of the units', async () => {
    const summary = await workflowOf(observationOf())
    // Totals over the three tasks' own calls (2000 + 200 + 70, the running one up to now).
    expect(summary.causes.map((slice) => [slice.cause, slice.tokens])).toEqual([
      ['first', 1_570],
      ['review-rework', 500],
      ['clarify-rerun', 0],
      ['auto-retry', 100],
      // The rerun after the manual retry is a recovery.
      ['other-rerun', 50],
      // Commit and push, and memory extraction.
      ['system', 50],
    ])
    expect(summary.causes.reduce((sum, slice) => sum + slice.tokens, 0)).toBe(2_270)
    // What the system slice was spent on: the platform's own session is named by its rerun
    // cause, a recorded kind is kept as recorded; the child task's system work is the child's.
    expect(summary.systemWork.map((slice) => [slice.kind, slice.tokens])).toEqual([
      ['memory-distiller', 30],
      ['commit-push', 20],
    ])
    const system = summary.causes.find((slice) => slice.cause === 'system')!
    expect(summary.systemWork.reduce((sum, slice) => sum + slice.costNano, 0)).toBe(system.costNano)
  })

  test('interventions, stability, origins, revisions and the data note', async () => {
    const summary = await workflowOf(observationOf())
    expect(summary.interventions).toEqual({
      // The child's clarify round is the child's intervention (RFC-630 proposal §6.2).
      gates: [{ kind: 'review', perUnit: 1 }],
      manualRetriesPerUnit: 0.5,
      operationsPerUnit: 0.5,
    })
    expect(summary.stability).toEqual({
      failureCodes: [
        { code: 'envelope-missing', runs: 1 },
        { code: 'timeout', runs: 1 },
      ],
      autoRetries: 1,
      interruptions: 0,
      recoveries: 1,
      // One placeholder row: the manual retry is counted once and is not a failed execution.
      manualRetries: 1,
      limitCancellations: 0,
      operations: 1,
    })
    expect(summary.origins).toEqual([
      { origin: 'manual', units: 2 },
      { origin: 'scheduled', units: 1 },
    ])
    expect(summary.revisions).toEqual([
      { revision: 2, units: 1 },
      { revision: 1, units: 2 },
    ])
    // RFC-633: no unit limit, so no `partial` and no `unitLimit` in the note.
    expect(summary.note).toEqual({
      units: 3,
      unitsWithoutUsage: 0,
      unitsWithoutRuntime: 0,
      runsWithoutCause: 0,
      usageLowerBound: false,
      unpriced: false,
    })
    // The canvas is the frozen definition of the newest task.
    expect(summary.definition).toBe(definition)
  })

  test('stages: nodes, the wrapper, the call node, platform work', async () => {
    const summary = await workflowOf(observationOf())
    expect(summary.stages.map((stage) => stage.key)).toEqual([
      'design',
      'review',
      'loop',
      'code',
      'call',
      'system:commit-push',
      'system:other',
    ])
    expect(stageOf(summary, 'design')).toMatchObject({
      label: 'Design',
      kind: 'agent-single',
      removed: false,
      units: 3,
      // Three real runs in t1 (the placeholder is not one), one in t2, one in t3.
      runsPerUnit: 5 / 3,
      durationMs: { n: 1, p50: 90 * M },
      tokensPerUnit: 875,
      tokenShare: 1_750 / 2_200,
      failureRate: 1 / 4,
      autoRetryRate: 0,
      topFailureCode: 'timeout',
      rejectRate: 1 / 2,
      reworkTokenShare: 500 / 1_750,
    })
    expect(stageOf(summary, 'code')).toMatchObject({
      label: 'coder',
      parentKey: 'loop',
      runsPerUnit: 2,
      durationMs: { n: 1, p50: 90 * M },
      failureRate: 1 / 2,
      autoRetryRate: 1 / 2,
      topFailureCode: 'envelope-missing',
    })
    expect(stageOf(summary, 'loop')).toMatchObject({
      kind: 'wrapper-loop',
      durationMs: { n: 1, p50: 1.5 * H },
      loop: {
        roundsMean: 1,
        roundsMax: 1,
        maxIterations: 5,
        capRate: 0,
        capIncludesFullRuns: false,
      },
    })
    // The call node: its own run time and the child's waiting. The child's tokens and rounds
    // are the child's own (proposal §6.2): the node itself called no model.
    expect(stageOf(summary, 'call')).toMatchObject({
      label: 'Sub flow',
      runsPerUnit: 1,
      durationMs: { n: 1, p50: 2 * H },
      tokensPerUnit: 0,
      gateRoundsPerUnit: 0,
      gateWaitMsPerUnit: H,
      // The child's gates say nothing about this workflow's reviews.
      gateFirstPassRate: null,
    })
    expect(stageOf(summary, 'review')).toMatchObject({
      label: 'Plan review',
      runsPerUnit: null,
      gateRoundsPerUnit: 2,
      gateWaitMsPerUnit: 3 * H,
      gateFirstPassRate: 0,
    })
    expect(stageOf(summary, 'system:commit-push')).toMatchObject({
      kind: 'system',
      removed: false,
      tokensPerUnit: 20,
    })
    expect(stageOf(summary, 'system:other')).toMatchObject({ kind: 'system', tokensPerUnit: 30 })
    // Every token of the sample is on some stage.
    const sampleTokens = 2_000 + 200
    expect(
      summary.stages.reduce((sum, stage) => sum + (stage.tokenShare ?? 0) * sampleTokens, 0),
    ).toBeCloseTo(sampleTokens)
  })

  test('review statistics describe this workflow only; the child task has its own', async () => {
    const whole = await summaryOf(observationOf())
    const summary = whole.capability as ProcessWorkflowSummary
    expect(summary.review).toMatchObject({
      rounds: 2,
      voidRounds: 0,
      durationMs: { n: 2, p50: H / 2, p90: 2.5 * H },
      responseMs: { n: 1, p50: H / 2 },
      handlingMs: { n: 1, p50: 2 * H },
      roundsPerUnit: 2,
      firstPassRate: 0,
      commentsPerRound: 2,
      commentsPerCommenter: 2,
      reworkMs: { n: 1, p50: H / 2 },
      decisions: { approved: 1, iterated: 1, rejected: 0 },
      commentsByRound: [
        { ordinal: 1, rounds: 1, comments: 4 },
        { ordinal: 2, rounds: 1, comments: 0 },
      ],
      byStage: [
        { stageKey: 'review', relatedStageKey: 'design', roundsPerUnit: 2, firstPassRate: 0 },
      ],
      people: [
        { userId: 'bob', decisions: 2, comments: 3, answers: 0, responseP50: H / 2 },
        { userId: 'carol', decisions: 0, comments: 1, answers: 0, responseP50: null },
      ],
    })
    expect(summary.clarify).toBeNull()
    expect(summary.mindmap).toBeNull()
    // The answer names the review's people (beside the owners its breakdown by owner names).
    expect(whole.identities.map((identity) => identity.id)).toEqual(
      expect.arrayContaining(['bob', 'carol']),
    )
  })
})

describe('RFC-630 one workflow: who and what is counted', () => {
  test('a member sees the statistics of their own tasks, without per-person detail', async () => {
    const whole = await summaryOf(observationOf(), alice)
    const summary = whole.capability as ProcessWorkflowSummary
    expect(summary.scope).toBe('own')
    // dave's failed task is not alice's.
    expect(summary.counts).toEqual({
      total: 2,
      succeeded: 1,
      failed: 0,
      canceled: 0,
      interrupted: 0,
      active: 1,
    })
    expect(summary.metrics.tokensPerUnit!.value).toBe(2_000)
    expect(summary.origins).toEqual([{ origin: 'manual', units: 2 }])
    expect(summary.review!.people).toBeNull()
    // The averages a member sees are still computed.
    expect(summary.review!.commentsPerCommenter).toBe(2)
    expect(summary.identities).toEqual([])
    expect(whole.identities).toEqual([])
  })

  test('a collaborator sees a task they take part in', async () => {
    const seed = scenario()
    seed.tasks![1] = { ...seed.tasks![1]!, collaborators: ['alice'] }
    expect((await workflowOf(observationOf(seed), alice)).counts.total).toBe(3)
  })

  test('an account without a task read scope gets an empty summary of the workflow', async () => {
    const summary = await workflowOf(observationOf(), nobody)
    expect(summary.counts.total).toBe(0)
    expect(summary.metrics.successRate).toEqual({ value: null, baseline: null })
  })

  // RFC-633 (design §8.1, proposal AC-1): no unit limit is left — one unit past RFC-630's limit
  // counts like every other, the oldest included, and nothing says "partial".
  test("past RFC-630's unit limit every unit is aggregated, the oldest included", async () => {
    const tasks = Array.from({ length: RFC630_UNIT_LIMIT + 1 }, (_, index) => ({
      kind: 'workflow' as const,
      row: taskUnit({
        taskId: `t${index}`,
        startedAt: index * M,
        finishedAt: index * M + M,
        autoMs: M,
      }),
    }))
    const summary = await summaryOf(observationOf({ tasks }))
    expect(summary.note).toMatchObject({ units: RFC630_UNIT_LIMIT + 1 })
    expect('partial' in summary.note).toBe(false)
    expect('unitLimit' in summary.note).toBe(false)
    // The oldest task counts too.
    expect(summary.totals.units).toBe(RFC630_UNIT_LIMIT + 1)
    const workflow = summary.capability as ProcessWorkflowSummary
    expect(workflow.trend.reduce((sum, point) => sum + point.units, 0)).toBe(RFC630_UNIT_LIMIT + 1)
  })

  test('units before the first recorded call and units without a running-time record are counted apart', async () => {
    const seed = scenario()
    seed.usageSince = 25 * H
    // t1 ran before calls were recorded: neither it nor the task it called left any.
    seed.usage = seed.usage!.filter((row) => row.taskId !== 't1' && row.taskId !== 'c1')
    seed.tasks![0] = { kind: 'workflow', row: { ...seed.tasks![0]!.row, autoMs: null } }
    const whole = await summaryOf(observationOf(seed))
    // t1 started before records began; only t2 is in the token sample.
    expect(whole.note).toMatchObject({ unitsWithoutUsage: 1, unitsWithoutRuntime: 1 })
    const summary = whole.capability as ProcessWorkflowSummary
    expect(summary.metrics.tokensPerUnit!.value).toBe(200)
    expect(summary.time.sampleUnits).toBe(0)
  })

  // Regression (2026-11-26, a freshly installed database): the first tasks of an installation
  // showed no tokens. Their own calls are the oldest on record and start after the tasks do, so
  // "started before the oldest recorded call" was true of exactly the tasks that had records.
  test('a task whose own calls are the oldest on record is in the token sample', async () => {
    const seed = scenario()
    // t1 started at 10 h; its first call, the oldest one there is, a minute later.
    seed.usageSince = 10 * H + M
    const queries = observationOf(seed)
    const whole = await summaryOf(queries)
    expect(whole.note).toMatchObject({ unitsWithoutUsage: 0 })
    const summary = whole.capability as ProcessWorkflowSummary
    // Both ended tasks: t1's own calls (2,000) and t2 (200).
    expect(summary.metrics.tokensPerUnit!.value).toBe(1_100)
    expect(stageOf(summary, 'design').tokensPerUnit).toBe(875)
    // The row of the workflow in the breakdown by capability of its type counts it too
    // (RFC-616's listing row; it reads the same units as the workflow's own summary).
    const type = await summaryOf(queries, admin, { type: 'workflow' })
    const row = type.breakdowns.capability!.rows.find((item) => item.key === 'workflow:wf-1')!
    expect(row.measures.perUnit).toEqual({ sample: 2, tokens: 2_200, costNano: 22_000 })
  })

  // Found on a real installation (2026-11-26): no price line was configured, and the listing showed
  // "¥0.00" for every workflow. The breakdown row and the data note say the cost rests on calls
  // without a price.
  test('a cost that rests on calls without a price is flagged, for the workflow it belongs to only', async () => {
    const unpricedByCapability = (summary: ObservationSummary) =>
      Object.fromEntries(
        summary.breakdowns.capability!.rows.map((row) => [row.key, row.measures.unpricedCalls > 0]),
      )
    const priced = await summaryOf(observationOf(), admin, { type: 'workflow' })
    expect(unpricedByCapability(priced)).toEqual({ 'workflow:wf-1': false, 'workflow:wf-2': false })

    const seed = scenario()
    seed.usage = seed.usage!.map((row) =>
      row.taskId === 't2' ? { ...row, unpricedCalls: 1, costNano: 0 } : row,
    )
    const queries = observationOf(seed)
    // Only the workflow that t2 belongs to; the other one has no unpriced call.
    expect(unpricedByCapability(await summaryOf(queries, admin, { type: 'workflow' }))).toEqual({
      'workflow:wf-1': true,
      'workflow:wf-2': false,
    })
    const summary = await summaryOf(queries)
    expect(summary.note.unpriced).toBe(true)
    expect((summary.capability as ProcessWorkflowSummary).note.unpriced).toBe(true)
  })

  test('the calls of a task it called are not a record of its own', async () => {
    const seed = scenario()
    seed.usageSince = 10 * H + M
    // Only the called task c1 left calls; t1 itself made none, and started before the oldest call.
    seed.usage = seed.usage!.filter((row) => row.taskId !== 't1')
    const summary = await summaryOf(observationOf(seed))
    // c1 is a unit of its own workflow: what it spent is not t1's (proposal §6.2).
    expect(summary.note).toMatchObject({ unitsWithoutUsage: 1 })
    expect((summary.capability as ProcessWorkflowSummary).metrics.tokensPerUnit!.value).toBe(200)
  })
})

// The rules are tested on hand-made facts (rfc630-process-hints); this protects the wiring that
// fills those facts from a workflow's real numbers.
describe('RFC-630 one workflow: hints of the computed summary', () => {
  const reviewed = (count: number): Partial<FakeProcessData> => {
    const ids = Array.from({ length: count }, (_, index) => `h${index + 1}`)
    return {
      usageSince: 0,
      tasks: ids.map((taskId, index) => ({
        kind: 'workflow' as const,
        row: taskUnit({
          taskId,
          startedAt: (10 + 20 * index) * H,
          finishedAt: (20 + 20 * index) * H,
          autoMs: 2 * H,
        }),
      })),
      nodeRuns: ids.map((taskId, index) =>
        nodeRun({
          taskId,
          nodeRunId: `d-${taskId}`,
          nodeId: 'design',
          startedAt: (10 + 20 * index) * H,
          finishedAt: (11 + 20 * index) * H,
        }),
      ),
      // Each task's design waited six of its ten hours for a review that sent it back.
      gateRounds: ids.map((taskId, index) =>
        gateRound({
          taskId,
          gateNodeRunId: `r-${taskId}`,
          stageNodeId: 'review',
          relatedNodeId: 'design',
          openedAt: (11 + 20 * index) * H,
          closedAt: (17 + 20 * index) * H,
          outcome: 'iterated',
          deciderUserId: 'bob',
        }),
      ),
    }
  }
  const hintsOf = async (count: number) => (await summaryOf(observationOf(reviewed(count)))).hints

  test('waiting, a slow gate and a stage that is sent back are found, most severe first, with the numbers the page shows', async () => {
    expect(await hintsOf(5)).toMatchObject([
      {
        id: 'wait-dominant',
        severity: 'high',
        params: { share: 0.6, gate: 'review', gateShare: 0.6 },
        capability: null,
        aspect: 'human',
        gate: 'review',
      },
      {
        id: 'output-rejected',
        severity: 'high',
        params: { stageKey: 'design', rate: 1, rounds: 5 },
        capability: null,
        aspect: 'quality',
        gate: null,
        stage: { key: 'design' },
      },
      {
        id: 'gate-slow',
        severity: 'mid',
        params: { gate: 'review', p50: 6 * H, p90: 6 * H, rounds: 5 },
        capability: null,
        aspect: 'human',
        gate: 'review',
      },
    ])
  })

  test('four tasks are too few for any of them', async () => {
    expect(await hintsOf(4)).toEqual([])
  })

  // Implementation gate, finding A6: the hint fires on, and quotes, the share of waiting the tile
  // shows — over succeeded units that have a running-time record. Three more succeeded tasks
  // without one (and without waiting) would have pulled the share down to 30 of 80 hours.
  test('units without a running-time record do not move the share of waiting the hint quotes', async () => {
    const seed = reviewed(5)
    const untimed = [0, 1, 2].map((index) => ({
      kind: 'workflow' as const,
      row: taskUnit({
        taskId: `u${index}`,
        startedAt: (200 + 20 * index) * H,
        finishedAt: (210 + 20 * index) * H,
        autoMs: null,
      }),
    }))
    const summary = await summaryOf(observationOf({ ...seed, tasks: [...seed.tasks!, ...untimed] }))
    expect(summary.note.unitsWithoutRuntime).toBe(3)
    const wait = summary.hints.find((hint) => hint.id === 'wait-dominant')
    expect(wait?.params.share).toBe(0.6)
    expect(wait?.params.share).toBe(observationMetricValue(summary.totals, 'waitShare'))
  })
})

describe('RFC-630 one workflow: its own summary under a stage filter', () => {
  // Implementation gate, item A7: the page shows a wrapper's rounds and shards under "only this
  // wrapper" from the stage rows of the capability's own summary. Those rows describe the whole
  // capability whatever stage is filtered on, wrappers with their loop and fan-out facts.
  const wrapped = {
    $schema_version: 7,
    inputs: [],
    edges: [],
    nodes: [
      { id: 'loop', kind: 'wrapper-loop', nodeIds: ['code'], maxIterations: 4 },
      { id: 'code', kind: 'agent-single', title: 'Code' },
      { id: 'fan', kind: 'wrapper-fanout', nodeIds: ['check'] },
      { id: 'check', kind: 'agent-single', title: 'Check' },
    ],
  } as unknown as WorkflowDefinition
  const seed = (): Partial<FakeProcessData> => ({
    usageSince: 0,
    workflowNames: new Map([['wf-w', 'Wrapped']]),
    definitions: new Map([['w1', wrapped]]),
    tasks: [
      {
        kind: 'workflow',
        row: taskUnit({ taskId: 'w1', subjectId: 'wf-w', startedAt: 10 * H, finishedAt: 20 * H }),
      },
    ],
    wrappers: [
      wrapperRun({
        taskId: 'w1',
        runId: 'loop-1',
        nodeId: 'loop',
        rounds: 2,
        startedAt: 10 * H,
        finishedAt: 14 * H,
      }),
      wrapperRun({
        taskId: 'w1',
        runId: 'fan-1',
        nodeId: 'fan',
        rounds: 0,
        shards: 3,
        startedAt: 14 * H,
        finishedAt: 16 * H,
      }),
    ],
    nodeRuns: [
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'c-1',
        nodeId: 'code',
        containerRunId: 'loop-1',
        startedAt: 10 * H,
        finishedAt: 12 * H,
      }),
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'c-2',
        nodeId: 'code',
        containerRunId: 'loop-1',
        startedAt: 12 * H,
        finishedAt: 14 * H,
      }),
      ...[1, 2, 3].map((shard) =>
        nodeRun({
          taskId: 'w1',
          nodeRunId: `k-${shard}`,
          nodeId: 'check',
          containerRunId: 'fan-1',
          shardKey: `s${shard}`,
          startedAt: 14 * H,
          finishedAt: 16 * H,
        }),
      ),
    ],
    usage: [
      usageRow({ taskId: 'w1', nodeRunId: 'c-1', tokens: 10 }),
      usageRow({ taskId: 'w1', nodeRunId: 'k-1', tokens: 5 }),
    ],
  })
  const WF_W = { type: 'workflow', capability: 'wf-w' } as const
  const detailOfScope = async (over: Record<string, unknown>) => {
    const detail = (await summaryOf(observationOf(seed()), admin, { ...WF_W, ...over })).capability
    if (detail === null || detail.kind !== 'workflow')
      throw new Error('a workflow summary was expected')
    return detail
  }

  test('the stage rows of the whole capability, the wrappers with their rounds and shards', async () => {
    const whole = await detailOfScope({})
    expect(stageOf(whole, 'loop').loop).toMatchObject({ roundsMean: 2, roundsMax: 2 })
    expect(stageOf(whole, 'fan').fanout).toMatchObject({ shardsMean: 3 })
    for (const only of ['loop', 'fan', 'code', 'check']) {
      const filtered = await detailOfScope({ onlyKind: 'stage', only })
      expect([only, filtered.stages]).toEqual([only, whole.stages])
    }
  })
})

describe('RFC-630 one workflow: comparison and filters', () => {
  test('against the previous period', async () => {
    const seed = scenario()
    // The baseline task ran from 1 h to 3 h, inside the period just before the compared one.
    seed.tasks![3] = {
      kind: 'workflow',
      row: taskUnit({ taskId: 't0', startedAt: H, finishedAt: 3 * H, autoMs: H }),
    }
    seed.nodeRuns = seed.nodeRuns!.map((run) =>
      run.nodeRunId === 'r0-design' ? { ...run, startedAt: H, finishedAt: 2 * H } : run,
    )
    // The period before [5 h, 100 h) would start before time zero; it is cut there.
    const whole = await summaryOf(observationOf(seed), admin, {
      ...WF_1,
      from: 5 * H,
      to: 100 * H,
      compare: 'period',
    })
    const summary = whole.capability as ProcessWorkflowSummary
    expect(summary.compare).toEqual({ mode: 'period', split: null, baselineUnits: 1 })
    expect(summary.metrics.units).toEqual({ value: 3, baseline: 1 })
    expect(summary.metrics.leadP50).toEqual({ value: 10 * H, baseline: 2 * H })
    expect(summary.metrics.tokensPerUnit).toEqual({ value: 1_100, baseline: 100 })
    expect(summary.metrics.firstPassRate).toEqual({ value: 0, baseline: 1 })
    expect(stageOf(summary, 'design').baseline).toEqual({ durationP50: H, tokensPerUnit: 100 })
    // Regression: the revision picker lists the range's own tasks; the task of the earlier
    // period it is compared with is not one of them.
    expect(summary.revisions.reduce((units, entry) => units + entry.units, 0)).toBe(3)
    expect(whole.revisions.reduce((units, entry) => units + entry.units, 0)).toBe(3)
  })

  test('under a revision split the follow-up generation numbers describe the current group only', async () => {
    // Regression: both groups are loaded together, and the follow-up calls of both were averaged.
    const mapRound = (taskId: string, at: number) =>
      gateRound({
        taskId,
        kind: 'clarify',
        stageNodeId: 'ask',
        relatedNodeId: 'a',
        gateNodeRunId: `ask-${taskId}`,
        openedAt: at,
        closedAt: at + H,
        outcome: 'continue',
        deciderUserId: 'alice',
        mindmap: true,
        measures: { questions: 2 },
      })
    const queries = observationOf({
      usageSince: 0,
      tasks: [
        {
          kind: 'workflow',
          row: taskUnit({
            taskId: 'old',
            subjectRevision: 1,
            startedAt: 10 * H,
            finishedAt: 14 * H,
            autoMs: H,
          }),
        },
        {
          kind: 'workflow',
          row: taskUnit({
            taskId: 'new',
            subjectRevision: 2,
            startedAt: 20 * H,
            finishedAt: 24 * H,
            autoMs: H,
          }),
        },
      ],
      gateRounds: [mapRound('old', 11 * H), mapRound('new', 21 * H)],
      followups: [
        {
          taskId: 'old',
          startedAt: 11.2 * H,
          endedAt: 11.2 * H + 10 * M,
          tokens: 900,
          costNano: 0,
        },
        { taskId: 'new', startedAt: 21.2 * H, endedAt: 21.2 * H + 2 * M, tokens: 100, costNano: 0 },
      ],
    })
    expect((await workflowOf(queries)).mindmap).toMatchObject({
      maps: 2,
      followupGenerationTokens: 500,
      followupGenerationMs: 6 * M,
    })
    const split = await workflowOf(queries, admin, { compare: 'version', split: 2 })
    expect(split.counts.total).toBe(1)
    expect(split.mindmap).toMatchObject({
      maps: 1,
      followupGenerationTokens: 100,
      followupGenerationMs: 2 * M,
    })
  })

  test('split at a revision: at or above is current, below is the baseline', async () => {
    const whole = await summaryOf(observationOf(), admin, {
      ...WF_1,
      compare: 'version',
      split: 2,
    })
    const summary = whole.capability as ProcessWorkflowSummary
    expect(summary.compare).toEqual({ mode: 'version', split: 2, baselineUnits: 2 })
    expect(summary.counts.total).toBe(1)
    expect(summary.metrics.units).toEqual({ value: 1, baseline: 2 })
    expect(summary.metrics.tokensPerUnit).toEqual({ value: 2_000, baseline: 200 })
    // Both groups stay listed so the split can be moved.
    const both = [
      { revision: 2, units: 1 },
      { revision: 1, units: 2 },
    ]
    expect(summary.revisions).toEqual(both)
    expect(whole.revisions).toEqual(both)
  })

  test('the origin filter narrows the statistics but not the origin counts', async () => {
    const summary = await workflowOf(observationOf(), admin, {
      onlyKind: 'origin',
      only: 'scheduled',
    })
    expect(summary.counts).toMatchObject({ total: 1, failed: 1 })
    expect(summary.origins).toEqual([
      { origin: 'manual', units: 2 },
      { origin: 'scheduled', units: 1 },
    ])
  })
})

// RFC-616's listing of workflows is the breakdown by capability of the workflow type (design §5.5).
describe('RFC-630 the workflows of the type, by capability', () => {
  test('one row per workflow, with the numbers the workflow shows itself; a deleted one keeps its id', async () => {
    const queries = observationOf()
    const type = await summaryOf(queries, admin, { type: 'workflow' })
    const rows = Object.fromEntries(type.breakdowns.capability!.rows.map((row) => [row.key, row]))
    expect(Object.keys(rows).sort()).toEqual(['workflow:wf-1', 'workflow:wf-2'])
    expect(rows['workflow:wf-1']!.capability).toEqual({
      type: 'workflow',
      id: 'wf-1',
      name: 'Requirement to merge',
      deleted: false,
    })
    // wf-2 has no current name: a deleted workflow, still counted under its id.
    expect(rows['workflow:wf-2']!.capability).toEqual({
      type: 'workflow',
      id: 'wf-2',
      name: null,
      deleted: true,
    })
    expect(rows['workflow:wf-2']!.measures.units).toBe(1)
    // The row and the workflow's own summary agree on the same numbers.
    const own = await summaryOf(queries)
    expect(rows['workflow:wf-1']!.measures).toEqual(own.totals)
    expect(own.totals.units).toBe(3)
  })
})

describe('RFC-630 one workflow: its units', () => {
  test('a row carries the unit time split, tokens and its own gate rounds', async () => {
    const page = await unitsOf(observationOf())
    const row = page.items.find((item) => item.unitId === 't1')!
    expect(row).toMatchObject({
      taskId: 't1',
      type: 'workflow',
      status: 'succeeded',
      outcome: 'done',
      origin: 'manual',
      ownerUserId: 'alice',
      revision: 2,
      leadMs: 10 * H,
      autoMs: 3 * H,
      waits: [
        { kind: 'review', ms: 3 * H },
        { kind: 'clarify', ms: H },
      ],
      otherMs: 3 * H,
      tokens: 2_000,
      // The child's clarify round is waiting time of t1 (above), not one of its rounds.
      gateRounds: [{ kind: 'review', rounds: 2 }],
      autoRetries: 1,
      manualRetries: 1,
      firstPass: false,
    })
    // A running unit's lead time runs to now and it is not judged yet.
    expect(page.items.find((item) => item.unitId === 't3')).toMatchObject({
      status: 'active',
      leadMs: NOW - 40 * H,
      firstPass: null,
    })
    expect(page.identities.map((identity) => identity.id).sort()).toEqual(['alice', 'dave'])
  })

  test('unit detail lists the stages the unit touched', async () => {
    const detail = await detailOf(observationOf(), 't1')
    expect(detail.unit.unitId).toBe('t1')
    const stage = (key: string) => detail.stages.find((item) => item.key === key)!
    expect(detail.stages.map((item) => item.key)).toEqual([
      'design',
      'review',
      'loop',
      'code',
      'call',
      'system:commit-push',
      'system:other',
    ])
    expect(stage('design')).toMatchObject({
      runs: 3,
      failedRuns: 0,
      durationMs: 90 * M,
      tokens: 1_550,
    })
    expect(stage('code')).toMatchObject({ runs: 2, failedRuns: 1, autoRetries: 1, tokens: 400 })
    expect(stage('loop')).toMatchObject({ runs: 0, durationMs: 1.5 * H })
    expect(stage('review')).toMatchObject({ gateRounds: 2, gateWaitMs: 3 * H, comments: 4 })
    // The child's tokens, rounds and questions are the child's; its waiting is still t1's.
    expect(stage('call')).toMatchObject({
      runs: 1,
      tokens: 0,
      gateRounds: 0,
      gateWaitMs: H,
      questions: 0,
    })
    expect(detail.stages.reduce((sum, item) => sum + item.tokens, 0)).toBe(detail.unit.tokens)
  })

  test('two rounds open at once at one stage are waited for once', async () => {
    // Regression: the unit detail summed the spans, so two parallel askers through one
    // mediator node made the task wait twice as long as it lasted.
    const round = (askingShardKey: string, openedAt: number, closedAt: number) =>
      gateRound({
        taskId: 'w1',
        kind: 'clarify',
        stageNodeId: 'ask',
        relatedNodeId: 'code',
        askingShardKey,
        gateNodeRunId: `ask-${askingShardKey}`,
        instanceKey: `code|${askingShardKey}`,
        openedAt,
        closedAt,
        outcome: 'continue',
        deciderUserId: 'alice',
      })
    const queries = observationOf({
      usageSince: 0,
      tasks: [
        {
          kind: 'workflow',
          row: taskUnit({ taskId: 'w1', startedAt: 10 * H, finishedAt: 20 * H, autoMs: 2 * H }),
        },
      ],
      // 11 h → 13 h and 12 h → 15 h: four hours of waiting, not five.
      gateRounds: [round('a', 11 * H, 13 * H), round('b', 12 * H, 15 * H)],
    })
    const detail = await detailOf(queries, 'w1')
    expect(detail.stages.find((stage) => stage.key === 'ask')).toMatchObject({
      gateRounds: 2,
      gateWaitMs: 4 * H,
    })
    // The same four hours the unit row and the stage summary report.
    expect(detail.unit.waits).toEqual([{ kind: 'clarify', ms: 4 * H }])
    expect(stageOf(await workflowOf(queries), 'ask')).toMatchObject({
      gateRoundsPerUnit: 2,
      gateWaitMsPerUnit: 4 * H,
    })
  })

  test('a stage that ran and never asked, or was never reworked, reports zero — not "unknown"', async () => {
    const summary = await workflowOf(observationOf())
    // `code` ran in the scenario's tasks, asked nobody, and spent tokens none of which was rework.
    expect(stageOf(summary, 'code')).toMatchObject({ clarifyRate: 0, reworkTokenShare: 0 })
    // A wrapper has no runs and no tokens of its own: there is nothing to take a share of.
    expect(stageOf(summary, 'loop')).toMatchObject({ clarifyRate: null, reworkTokenShare: null })
  })
})

// RFC-616 design §4.1: a rerun can act on a wrapper as a whole. The reason is then on the wrapper's
// own row, and the rows inside the new invocation are minted as first executions again.
describe('RFC-630 one workflow: reruns that act on a wrapper', () => {
  const loopDefinition = {
    $schema_version: 7,
    inputs: [],
    edges: [],
    nodes: [
      { id: 'loop', kind: 'wrapper-loop', nodeIds: ['code'], maxIterations: 5 },
      { id: 'code', kind: 'agent-single', title: 'Code' },
      { id: 'review', kind: 'review', title: 'Loop review' },
    ],
  } as unknown as WorkflowDefinition
  /** One succeeded task whose loop ran once (100 tokens) before whatever `extra` adds. */
  const looped = (extra: Partial<FakeProcessData>): Partial<FakeProcessData> => ({
    usageSince: 0,
    definitions: new Map([['w1', loopDefinition]]),
    tasks: [
      {
        kind: 'workflow',
        row: taskUnit({ taskId: 'w1', startedAt: 10 * H, finishedAt: 20 * H, autoMs: 2 * H }),
      },
    ],
    ...extra,
    wrappers: [
      wrapperRun({
        taskId: 'w1',
        runId: 'loop-1',
        nodeId: 'loop',
        seq: 1,
        startedAt: 10 * H,
        finishedAt: 11 * H,
      }),
      ...(extra.wrappers ?? []),
    ],
    nodeRuns: [
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'code-1',
        nodeId: 'code',
        containerRunId: 'loop-1',
        startedAt: 10 * H,
        finishedAt: 11 * H,
      }),
      ...(extra.nodeRuns ?? []),
    ],
    usage: [usageRow({ taskId: 'w1', nodeRunId: 'code-1', tokens: 100 }), ...(extra.usage ?? [])],
  })
  const secondInvocation = (rerunCause: string) => ({
    wrappers: [
      wrapperRun({
        taskId: 'w1',
        runId: 'loop-2',
        nodeId: 'loop',
        rerunCause,
        seq: 5,
        startedAt: 13 * H,
        finishedAt: 14 * H,
      }),
    ],
    // Inside the new invocation the node has no earlier row: it is minted as a first execution again.
    nodeRuns: [
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'code-2',
        nodeId: 'code',
        containerRunId: 'loop-2',
        startedAt: 13 * H,
        finishedAt: 14 * H,
      }),
    ],
    usage: [usageRow({ taskId: 'w1', nodeRunId: 'code-2', tokens: 60 })],
  })
  const tokensByCause = (summary: ProcessWorkflowSummary) =>
    Object.fromEntries(
      summary.causes
        .filter((slice) => slice.tokens > 0)
        .map((slice) => [slice.cause, slice.tokens]),
    )
  const summaryFor = (seed: Partial<FakeProcessData>) => workflowOf(observationOf(seed))
  /** The unit's row in the unit list, which reads grouped executions (list depth), not single runs. */
  const listRowOf = async (seed: Partial<FakeProcessData>) =>
    (await unitsOf(observationOf(seed))).items[0]!

  test('a review that sends back what a loop exposes makes the whole new invocation review rework', async () => {
    const seed = looped({
      ...secondInvocation('review-iterate'),
      gateRounds: [
        gateRound({
          taskId: 'w1',
          gateNodeRunId: 'rr',
          stageNodeId: 'review',
          relatedNodeId: 'loop',
          openedAt: 11 * H,
          closedAt: 13 * H,
          outcome: 'iterated',
          deciderUserId: 'bob',
        }),
        gateRound({
          taskId: 'w1',
          gateNodeRunId: 'rr',
          stageNodeId: 'review',
          relatedNodeId: 'loop',
          ordinal: 2,
          openedAt: 14 * H,
          closedAt: 15 * H,
          deciderUserId: 'bob',
        }),
      ],
    })
    const summary = await summaryFor(seed)
    expect(tokensByCause(summary)).toEqual({ first: 100, 'review-rework': 60 })
    expect(summary.metrics.firstPassRate).toEqual({ value: 0, baseline: null })
    expect(stageOf(summary, 'code')).toMatchObject({ runsPerUnit: 2, reworkTokenShare: 60 / 160 })
    // Two invocations of one round each: the loop is not "re-run nobody asked for".
    expect(stageOf(summary, 'loop')).toMatchObject({ loop: { roundsMean: 1, roundsMax: 1 } })
    // The unit list, which reads grouped executions instead of single runs, says the same.
    expect((await listRowOf(seed)).firstPass).toBe(false)
  })

  test('a manual retry of a wrapper is one retry; its placeholder is neither an invocation nor a failure', async () => {
    const seed = looped({
      wrappers: [
        // The placeholder sits on the wrapper's own slot: failed, never started.
        wrapperRun({
          taskId: 'w1',
          runId: 'loop-placeholder',
          nodeId: 'loop',
          rerunCause: 'retry-node',
          seq: 4,
          status: 'failed',
          startedAt: null,
          finishedAt: 12 * H,
          rounds: 0,
        }),
        ...secondInvocation('revival').wrappers,
      ],
      nodeRuns: secondInvocation('revival').nodeRuns,
      usage: secondInvocation('revival').usage,
    })
    const summary = await summaryFor(seed)
    expect(summary.stability).toMatchObject({ manualRetries: 1, recoveries: 1 })
    expect(summary.interventions.manualRetriesPerUnit).toBe(1)
    expect(tokensByCause(summary)).toEqual({ first: 100, 'other-rerun': 60 })
    // Two real invocations of one round each; a placeholder with no rounds would drag the mean to 2/3.
    expect(stageOf(summary, 'loop')).toMatchObject({ loop: { roundsMean: 1, roundsMax: 1 } })
    expect(summary.metrics.firstPassRate).toEqual({ value: 0, baseline: null })
    expect(await listRowOf(seed)).toMatchObject({
      firstPass: false,
      manualRetries: 1,
      interventions: 1,
    })
  })

  test('a retry that revives a canceled wrapper leaves no placeholder: the recorded operation is the retry', async () => {
    const retried = (operations: number) =>
      looped({
        ...secondInvocation('revival'),
        operations: Array.from({ length: operations }, (_, index) => ({
          action: 'task.retry-node' as const,
          subjectKind: 'task' as const,
          subjectId: 'w1',
          actorUserId: 'alice',
          firstAt: 12 * H + index,
          lastAt: 12 * H + index,
        })),
      })
    expect((await summaryFor(retried(0))).stability.manualRetries).toBe(0)
    const summary = await summaryFor(retried(2))
    expect(summary.stability.manualRetries).toBe(2)
    expect(summary.metrics.firstPassRate).toEqual({ value: 0, baseline: null })
    // A retry that left both a placeholder and a recorded operation is still one retry.
    const both = retried(1)
    both.nodeRuns = [
      ...both.nodeRuns!,
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'code-placeholder',
        nodeId: 'code',
        containerRunId: 'loop-1',
        rerunCause: 'retry-node',
        status: 'failed',
        startedAt: null,
        finishedAt: 12 * H,
      }),
    ]
    expect((await summaryFor(both)).stability.manualRetries).toBe(1)
  })

  test('a loop that ran out of rounds breaks first pass although no node failed', async () => {
    const seed = looped({ ...secondInvocation('revival') })
    seed.wrappers![0] = { ...seed.wrappers![0]!, status: 'exhausted' }
    const summary = await summaryFor(seed)
    expect(summary.stability.failureCodes).toEqual([])
    expect(summary.metrics.firstPassRate).toEqual({ value: 0, baseline: null })
    expect((await listRowOf(seed)).firstPass).toBe(false)
    // Without the exhausted invocation the same task is a first pass: a recovery alone does not break it.
    const clean = looped({ ...secondInvocation('revival') })
    expect((await summaryFor(clean)).metrics.firstPassRate).toEqual({ value: 1, baseline: null })
  })
})

// RFC-616 design §12: what the numbers do when a fact is missing or a source is down.
describe('RFC-630 one workflow: degradations', () => {
  const single = (extra: Partial<FakeProcessData>): Partial<FakeProcessData> => ({
    usageSince: 0,
    tasks: [
      {
        kind: 'workflow',
        row: taskUnit({ taskId: 'u1', startedAt: 10 * H, finishedAt: 12 * H, autoMs: H }),
      },
    ],
    nodeRuns: [
      nodeRun({
        taskId: 'u1',
        nodeRunId: 'r-a',
        nodeId: 'a',
        startedAt: 10 * H,
        finishedAt: 10.5 * H,
      }),
    ],
    ...extra,
  })

  test('usage whose node run is gone stays in the total, on the unattributed stage', async () => {
    const summary = await workflowOf(
      observationOf(
        single({
          usage: [
            usageRow({ taskId: 'u1', nodeRunId: 'r-a', tokens: 100 }),
            usageRow({ taskId: 'u1', nodeRunId: 'gone', tokens: 40 }),
          ],
        }),
      ),
    )
    expect(summary.metrics.tokensPerUnit!.value).toBe(140)
    expect(stageOf(summary, 'a')).toMatchObject({ tokensPerUnit: 100, tokenShare: 100 / 140 })
    expect(stageOf(summary, 'unattributed')).toMatchObject({
      kind: 'unattributed',
      tokensPerUnit: 40,
      tokenShare: 40 / 140,
    })
    // Nothing says it was a rerun, so it is a first execution.
    expect(summary.causes.find((slice) => slice.cause === 'first')!.tokens).toBe(140)
  })

  test('follow-up generation is placed call by call: on the round it fell into, else on other platform work', async () => {
    const summary = await workflowOf(
      observationOf(
        single({
          definitions: new Map([
            [
              'u1',
              {
                $schema_version: 7,
                inputs: [],
                edges: [],
                nodes: [
                  { id: 'a', kind: 'agent-single', title: 'A' },
                  { id: 'ask', kind: 'clarify', title: 'Ask' },
                ],
              } as unknown as WorkflowDefinition,
            ],
          ]),
          gateRounds: [
            gateRound({
              taskId: 'u1',
              kind: 'clarify',
              stageNodeId: 'ask',
              relatedNodeId: 'a',
              gateNodeRunId: 'ask-run',
              openedAt: 10.5 * H,
              closedAt: 11.5 * H,
              outcome: 'continue',
              deciderUserId: 'alice',
              mindmap: true,
              measures: { questions: 2 },
            }),
          ],
          usage: [
            usageRow({ taskId: 'u1', nodeRunId: 'r-a', tokens: 100 }),
            // The call store reports both follow-up calls as one system row without a node run.
            usageRow({
              taskId: 'u1',
              purpose: 'system',
              systemKind: 'clarify-followup',
              tokens: 60,
            }),
          ],
          followups: [
            { taskId: 'u1', startedAt: 11 * H, endedAt: 11 * H + M, tokens: 45, costNano: 450 },
            { taskId: 'u1', startedAt: 11.8 * H, endedAt: 11.8 * H + M, tokens: 15, costNano: 150 },
          ],
        }),
      ),
    )
    expect(summary.metrics.tokensPerUnit!.value).toBe(160)
    // 11:00 is inside the round that was open from 10:30 to 11:30; 11:48 is inside none.
    expect(stageOf(summary, 'ask')).toMatchObject({ kind: 'clarify', tokensPerUnit: 45 })
    expect(stageOf(summary, 'system:other')).toMatchObject({ kind: 'system', tokensPerUnit: 15 })
    expect(summary.causes.map((slice) => [slice.cause, slice.tokens])).toEqual([
      ['first', 100],
      ['review-rework', 0],
      ['clarify-rerun', 0],
      ['auto-retry', 0],
      ['other-rerun', 0],
      ['system', 60],
    ])
  })

  test('a fact source that fails fails the request; a missing fact is never answered as zero', async () => {
    const queries = observationOf(scenario(), (sources) => ({
      ...sources,
      gates: {
        ...sources.gates,
        rounds: async () => {
          throw new Error('gate ledger unavailable')
        },
      },
    }))
    await expect(summaryOf(queries)).rejects.toThrow('gate ledger unavailable')
    await expect(summaryOf(queries, admin, { type: 'workflow' })).rejects.toThrow(
      'gate ledger unavailable',
    )
    await expect(unitsOf(queries)).rejects.toThrow('gate ledger unavailable')
    await expect(detailOf(queries, 't1')).rejects.toThrow('gate ledger unavailable')
  })
})
