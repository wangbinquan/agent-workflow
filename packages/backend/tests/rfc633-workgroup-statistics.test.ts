// RFC-633 design §8.3 (workgroup row of the rule table), §2.2 #5–#7, §14 item 1 — the workgroup
// statistics read from the projection, against the in-memory engine of RFC-616/630 as the oracle,
// on both database engines.
//
// The units are built with the in-memory fact fakes, projected by the real projector (the
// workgroup assembler + `flattenUnit`) into the projection tables, and read back through
// `createWorkgroupStatistics` over `createWorkgroupQueries` (SQL) and `createProjectionQueries`.
// The oracle is `workgroupSummary` over `createScopeLoader(…).assemble(…)` — what the summary of
// RFC-630 computes for one capability. Locks:
//   - the member catalogue (design §2.2 #6): rosters newest first, names from the newest roster
//     that lists a member, a nameless leader named by the newest roster that names it, stages the
//     facts refer to met in between, platform work last — in both member views (#7);
//   - every number of the workgroup's own summary (mode #5, actors, rounds, budget, assignment
//     sources, members, the people's share, completion, plan confirmation, questions by asker,
//     the kind's metrics and hints), in both views, and for a scope with no unit;
//   - the shared part of the summary as `baseSummaryOf` builds it;
//   - hints of a capability among several equal its own summary's;
//   - a period comparison reads the baseline's own sums;
//   - the columns only workgroups have on a type-level breakdown by capability.
import { describe, expect, test } from 'bun:test'
import type { ObservationCapabilityRef, ProcessWorkgroupSummary } from '@agent-workflow/shared'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import { createScopeLoader } from '@/modules/run-observability/application/process/scopeLoader'
import {
  workgroupCapabilityExtra,
  workgroupSummary,
} from '@/modules/run-observability/application/process/kinds/workgroup'
import { employeeAssembler } from '@/modules/run-observability/application/projection/employeeAssembly'
import type { UnitMark } from '@/modules/run-observability/application/projection/ports'
import { createProjector } from '@/modules/run-observability/application/projection/projector'
import { workflowAssembler } from '@/modules/run-observability/application/projection/workflowAssembly'
import { workgroupAssembler } from '@/modules/run-observability/application/projection/workgroupAssembly'
import type { ProjectedSummaryFrame } from '@/modules/run-observability/application/statistics/baseSummary'
import type { KindInput } from '@/modules/run-observability/application/statistics/kinds'
import type { StatisticsScope } from '@/modules/run-observability/application/statistics/ports'
import {
  createWorkgroupStatistics,
  workgroupCatalogueOf,
} from '@/modules/run-observability/application/statistics/workgroupStatistics'
import type { WorkgroupStageOccurrence } from '@/modules/run-observability/application/statistics/workgroupQueriesPort'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { createProjectionQueries } from '@/modules/run-observability/infrastructure/statistics/statisticsQueries'
import { createWorkgroupQueries } from '@/modules/run-observability/infrastructure/statistics/workgroupQueries'
import { capabilityGroupKey } from '@/modules/run-observability/domain/process/model'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  ProcessNodeRunRow,
  ProcessWorkgroupAssignmentRow,
  ProcessWorkgroupMember,
  ProcessWorkgroupRosterRow,
} from '@/platform/contracts/processFacts'
import { describeEachProvider } from './helpers/eachProvider'
import {
  fakeProcessSources,
  gateRound,
  nodeRun,
  taskUnit,
  usageRow,
  type FakeProcessData,
  type FakeTask,
} from './helpers/processMetricsFakes'

const M = 60_000
const H = 60 * M
const NOW = 500 * H
const WINDOW = { from: 0, to: 100 * H }

const LEADER = '__wg_leader__'
const MEMBER = '__wg_member__'

const ADMIN = { userId: 'admin', canReadAll: true } as const
const ALICE = { userId: 'alice', canReadAll: false } as const

function assignment(
  over: Partial<ProcessWorkgroupAssignmentRow> & { taskId: string; assignmentId: string },
): ProcessWorkgroupAssignmentRow {
  return {
    round: 1,
    source: 'leader',
    assigneeMemberId: null,
    status: 'done',
    createdAt: 0,
    updatedAt: 0,
    deliveredAt: null,
    deliveredByUserId: null,
    ...over,
  }
}

const agent = (
  id: string,
  displayName: string | null,
  agentId: string,
  agentName: string,
  roleNote: string | null = null,
): ProcessWorkgroupMember => ({
  id,
  memberType: 'agent',
  displayName,
  agentId,
  agentName,
  userId: null,
  roleNote,
})

const HUMAN: ProcessWorkgroupMember = {
  id: 'm-h',
  memberType: 'human',
  displayName: 'Zhang Wei',
  agentId: null,
  agentName: null,
  userId: 'zhang',
  roleNote: 'product',
}

/** The payments squad's roster; `leaderName` and the extra members vary by unit. */
function squadRoster(
  taskId: string,
  over: {
    readonly leaderName?: string | null
    readonly coderName?: string | null
    readonly extra?: readonly ProcessWorkgroupMember[]
    readonly configRevision?: number
  } = {},
): ProcessWorkgroupRosterRow {
  return {
    taskId,
    mode: 'leader_worker',
    leaderMemberId: 'm-lead',
    members: [
      agent(
        'm-lead',
        over.leaderName === undefined ? 'planner' : over.leaderName,
        'ag-plan',
        'planner',
      ),
      agent(
        'm-a',
        over.coderName === undefined ? 'coder-a' : over.coderName,
        'ag-code',
        'coder',
        'backend',
      ),
      // Two members share one agent: a single-card run of that agent cannot be told apart.
      agent('m-b', 'audit-b', 'ag-audit', 'auditor'),
      agent('m-c', 'audit-c', 'ag-audit', 'auditor'),
      HUMAN,
      ...(over.extra ?? []),
    ],
    maxRounds: 20,
    pauseReason: null,
    configRevision: over.configRevision ?? 1,
    planRejections: 0,
  }
}

const squadTask = (
  taskId: string,
  over: Partial<FakeTask['row']> & { readonly startedAt: number },
): FakeTask => ({
  kind: 'workgroup',
  row: taskUnit({
    taskId,
    subjectKind: 'workgroup',
    subjectId: 'wg-1',
    subjectName: 'Payments squad',
    subjectRevision: null,
    engineKind: 'workgroup-turns',
    ...over,
  }),
})

/**
 * RFC-616's workgroup scenario (`rfc616-process-kinds.test.ts`), with more units: an older one, a
 * running one, four that lean on their leader and wait on a person, and a second group (a free
 * collaboration and a dynamic workflow with plan confirmations).
 */
function scenario(): Partial<FakeProcessData> {
  const tasks: FakeTask[] = [
    squadTask('g0', { startedAt: 2 * H, finishedAt: 5 * H, autoMs: H }),
    squadTask('g1', { startedAt: 10 * H, finishedAt: 20 * H, autoMs: 4 * H }),
    squadTask('g2', {
      status: 'failed',
      errorSummary: 'workgroup hit max_rounds (20)',
      ownerUserId: 'dave',
      startedAt: 30 * H,
      finishedAt: 32 * H,
      autoMs: 2 * H,
    }),
    squadTask('g3', { status: 'running', startedAt: 40 * H, finishedAt: null, autoMs: null }),
  ]
  // The oldest roster names the leader differently: a newer roster's name wins.
  const oldest = squadRoster('g0', { leaderName: 'planner-0' })
  const rosters: ProcessWorkgroupRosterRow[] = [
    { ...oldest, members: oldest.members.slice(0, 2) },
    // The older roster names the leader and lists a member the newer ones no longer have.
    squadRoster('g1', {
      configRevision: 3,
      extra: [agent('m-old', 'retired', 'ag-old', 'retired')],
    }),
    // The newest rosters do not name the leader; the coder was renamed.
    squadRoster('g2', { leaderName: null, coderName: 'coder-new' }),
    squadRoster('g3', { leaderName: null, coderName: 'coder-new' }),
  ]
  const assignments: ProcessWorkgroupAssignmentRow[] = [
    assignment({ taskId: 'g1', assignmentId: 'as-1', round: 1, assigneeMemberId: 'm-a' }),
    assignment({ taskId: 'g1', assignmentId: 'as-2', round: 1, assigneeMemberId: 'm-b' }),
    assignment({
      taskId: 'g1',
      assignmentId: 'as-3',
      round: 2,
      source: 'human',
      assigneeMemberId: 'm-a',
    }),
    // Handed to a person at 13 h, delivered by them at 15 h.
    assignment({
      taskId: 'g1',
      assignmentId: 'as-4',
      round: 2,
      assigneeMemberId: 'm-h',
      status: 'delivered',
      createdAt: 13 * H,
      updatedAt: 15 * H,
      deliveredAt: 15 * H,
      deliveredByUserId: 'zhang',
    }),
    // Handed to a person and withdrawn: a wait, but not a delivery.
    assignment({
      taskId: 'g1',
      assignmentId: 'as-5',
      round: 2,
      source: 'self_claim',
      assigneeMemberId: 'm-h',
      status: 'canceled',
      createdAt: 15 * H,
      updatedAt: 15.5 * H,
    }),
    assignment({ taskId: 'g2', assignmentId: 'bs-1', round: 1, assigneeMemberId: 'm-a' }),
    // Still waiting for the person.
    assignment({
      taskId: 'g3',
      assignmentId: 'cs-1',
      round: 1,
      assigneeMemberId: 'm-h',
      status: 'pending',
      createdAt: 41 * H,
      updatedAt: 41 * H,
    }),
  ]
  const nodeRuns: ProcessNodeRunRow[] = [
    nodeRun({
      taskId: 'g0',
      nodeRunId: 'l0',
      nodeId: LEADER,
      rerunCause: 'wg-leader-round',
      wgRound: 1,
      startedAt: 2 * H,
      finishedAt: 3 * H,
    }),
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'l1',
      nodeId: LEADER,
      rerunCause: 'wg-leader-round',
      wgRound: 1,
      startedAt: 10 * H,
      finishedAt: 10.5 * H,
    }),
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'a1',
      nodeId: MEMBER,
      rerunCause: 'wg-assignment',
      wgRound: 1,
      shardKey: 'as-1',
      agentOverrideId: 'ag-code',
      startedAt: 10.5 * H,
      finishedAt: 12 * H,
    }),
    // The auditor agent is shared by m-b and m-c: this run belongs to "one of them".
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'b1',
      nodeId: MEMBER,
      rerunCause: 'wg-assignment',
      wgRound: 1,
      shardKey: 'as-2',
      agentOverrideId: 'ag-audit',
      startedAt: 10.5 * H,
      finishedAt: 11 * H,
    }),
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'l2',
      nodeId: LEADER,
      rerunCause: 'wg-leader-round',
      wgRound: 2,
      startedAt: 12 * H,
      finishedAt: 12.5 * H,
    }),
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'l2r',
      nodeId: LEADER,
      rerunCause: 'wg-protocol-retry',
      wgRound: 2,
      startedAt: 12.5 * H,
      finishedAt: 13 * H,
    }),
    // A batch run names its member in the shard key, whatever agent ran it.
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'a2',
      nodeId: MEMBER,
      rerunCause: 'wg-assignment',
      wgRound: 2,
      shardKey: 'batch:m-c:as-3',
      agentOverrideId: 'ag-audit',
      status: 'failed',
      failureCode: 'timeout',
      startedAt: 13 * H,
      finishedAt: 14 * H,
    }),
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'm1',
      nodeId: MEMBER,
      rerunCause: 'wg-message-turn',
      wgRound: 2,
      shardKey: 'msg:m-a:0003',
      startedAt: 14 * H,
      finishedAt: 14.5 * H,
    }),
    // The completion gate holder sits on the leader node and is not a leader round.
    nodeRun({
      taskId: 'g1',
      nodeRunId: 'gate-1',
      nodeId: LEADER,
      rerunCause: 'wg-gate',
      wgRound: 2,
      status: 'awaiting_review',
      startedAt: null,
      finishedAt: null,
    }),
    nodeRun({
      taskId: 'g2',
      nodeRunId: 'l1b',
      nodeId: LEADER,
      rerunCause: 'wg-leader-round',
      wgRound: 1,
      startedAt: 30 * H,
      finishedAt: 31 * H,
    }),
    nodeRun({
      taskId: 'g3',
      nodeRunId: 'l1c',
      nodeId: LEADER,
      rerunCause: 'wg-leader-round',
      wgRound: 1,
      startedAt: 40 * H,
      finishedAt: 40.5 * H,
    }),
  ]
  const usage = [
    usageRow({ taskId: 'g0', nodeRunId: 'l0', tokens: 50 }),
    usageRow({ taskId: 'g1', nodeRunId: 'l1', tokens: 100 }),
    usageRow({ taskId: 'g1', nodeRunId: 'l2', tokens: 60 }),
    usageRow({ taskId: 'g1', nodeRunId: 'l2r', tokens: 40 }),
    usageRow({ taskId: 'g1', nodeRunId: 'a1', tokens: 500 }),
    usageRow({ taskId: 'g1', nodeRunId: 'b1', tokens: 150 }),
    usageRow({ taskId: 'g1', nodeRunId: 'a2', tokens: 90 }),
    usageRow({ taskId: 'g1', nodeRunId: 'm1', tokens: 30 }),
    usageRow({ taskId: 'g1', purpose: 'system', systemKind: 'memory-distiller', tokens: 30 }),
    usageRow({ taskId: 'g2', nodeRunId: 'l1b', tokens: 200 }),
    usageRow({ taskId: 'g3', nodeRunId: 'l1c', tokens: 70 }),
  ]
  const humanMessages = new Map([
    ['g0', 1],
    ['g1', 4],
    ['g2', 0],
    ['g3', 2],
  ])
  // Four units that lean on their leader and wait two hours for the person each time.
  for (let index = 1; index <= 4; index++) {
    const taskId = `e${index}`
    const start = (5 + index) * H
    tasks.push(squadTask(taskId, { startedAt: start, finishedAt: start + 3 * H, autoMs: H }))
    rosters.push(squadRoster(taskId))
    assignments.push(
      assignment({ taskId, assignmentId: `${taskId}-a`, round: 1, assigneeMemberId: 'm-a' }),
      assignment({
        taskId,
        assignmentId: `${taskId}-h`,
        round: 1,
        assigneeMemberId: 'm-h',
        status: 'delivered',
        createdAt: start + 0.5 * H,
        updatedAt: start + 2.5 * H,
        deliveredAt: start + 2.5 * H,
        deliveredByUserId: 'zhang',
      }),
    )
    nodeRuns.push(
      nodeRun({
        taskId,
        nodeRunId: `${taskId}-l`,
        nodeId: LEADER,
        rerunCause: 'wg-leader-round',
        wgRound: 1,
        startedAt: start,
        finishedAt: start + 0.5 * H,
      }),
      nodeRun({
        taskId,
        nodeRunId: `${taskId}-r`,
        nodeId: MEMBER,
        rerunCause: 'wg-assignment',
        wgRound: 1,
        shardKey: `${taskId}-a`,
        agentOverrideId: 'ag-code',
        startedAt: start + 0.5 * H,
        finishedAt: start + H,
      }),
    )
    usage.push(
      usageRow({ taskId, nodeRunId: `${taskId}-l`, tokens: 300 }),
      usageRow({ taskId, nodeRunId: `${taskId}-r`, tokens: 200 }),
    )
    humanMessages.set(taskId, index)
  }
  // The second group: a free collaboration, then a dynamic workflow with plan confirmations.
  tasks.push(
    {
      kind: 'workgroup',
      row: taskUnit({
        taskId: 'f1',
        subjectKind: 'workgroup',
        subjectId: 'wg-2',
        subjectName: 'Pair',
        subjectRevision: null,
        engineKind: 'workgroup-turns',
        startedAt: 50 * H,
        finishedAt: 55 * H,
        autoMs: 3 * H,
      }),
    },
    {
      kind: 'workgroup',
      row: taskUnit({
        taskId: 'f2',
        subjectKind: 'workgroup',
        subjectId: 'wg-2',
        subjectName: 'Pair',
        subjectRevision: null,
        engineKind: 'dw-generate',
        ownerUserId: 'dave',
        startedAt: 60 * H,
        finishedAt: 62 * H,
        autoMs: H,
      }),
    },
  )
  rosters.push(
    {
      taskId: 'f1',
      mode: 'free_collab',
      leaderMemberId: 'm-x',
      members: [agent('m-x', 'solo', 'ag-x', 'solo'), agent('m-y', null, 'ag-y', 'helper')],
      maxRounds: 8,
      pauseReason: null,
      configRevision: 2,
      planRejections: 0,
    },
    {
      taskId: 'f2',
      mode: 'dynamic_workflow',
      leaderMemberId: null,
      members: [agent('m-x', 'solo', 'ag-x', 'solo')],
      maxRounds: null,
      pauseReason: null,
      configRevision: 1,
      planRejections: 1,
    },
  )
  nodeRuns.push(
    nodeRun({
      taskId: 'f1',
      nodeRunId: 'x1',
      nodeId: MEMBER,
      rerunCause: 'wg-message-turn',
      shardKey: 'msg:m-x:0001',
      startedAt: 50 * H,
      finishedAt: 51 * H,
    }),
    nodeRun({
      taskId: 'f1',
      nodeRunId: 'y1',
      nodeId: MEMBER,
      rerunCause: 'wg-message-turn',
      shardKey: 'msg:m-y:0002',
      startedAt: 51 * H,
      finishedAt: 52 * H,
    }),
    // An automatic retry is not part of the budget the members used.
    nodeRun({
      taskId: 'f1',
      nodeRunId: 'y1r',
      nodeId: MEMBER,
      rerunCause: 'process-retry',
      shardKey: 'msg:m-y:0002',
      startedAt: 52 * H,
      finishedAt: 53 * H,
    }),
    nodeRun({
      taskId: 'f2',
      nodeRunId: 'o1',
      nodeId: '__dw_orchestrator__',
      rerunCause: 'dw-generate',
      startedAt: 60 * H,
      finishedAt: 60.2 * H,
    }),
  )
  usage.push(
    usageRow({ taskId: 'f1', nodeRunId: 'x1', tokens: 80 }),
    usageRow({ taskId: 'f1', nodeRunId: 'y1', tokens: 40 }),
    usageRow({ taskId: 'f2', nodeRunId: 'o1', tokens: 25 }),
  )
  humanMessages.set('f1', 2)
  humanMessages.set('f2', 0)
  return {
    usageSince: 0,
    tasks,
    rosters,
    assignments,
    nodeRuns,
    gateRuns: [
      {
        taskId: 'g1',
        nodeRunId: 'gate-1',
        kind: 'completion',
        openedAt: 16 * H,
        closedAt: 17 * H,
        round: 2,
        canceled: false,
      },
      {
        taskId: 'g1',
        nodeRunId: 'gate-2',
        kind: 'completion',
        openedAt: 18 * H,
        closedAt: 19 * H,
        round: 5,
        canceled: false,
      },
      {
        taskId: 'f2',
        nodeRunId: 'plan-1',
        kind: 'plan-confirm',
        openedAt: 60.2 * H,
        closedAt: 60.5 * H,
        round: 1,
        canceled: false,
      },
      {
        taskId: 'f2',
        nodeRunId: 'plan-2',
        kind: 'plan-confirm',
        openedAt: 61 * H,
        closedAt: 61.2 * H,
        round: 2,
        canceled: false,
      },
    ],
    gateDecisions: [
      { taskId: 'g1', at: 17 * H, userId: 'bob', approved: false },
      { taskId: 'g1', at: 19 * H, userId: 'bob', approved: true },
    ],
    gateRounds: [
      // The leader asked a person; a member asked too.
      gateRound({
        taskId: 'g1',
        kind: 'clarify',
        stageNodeId: '__wg_clarify__',
        relatedNodeId: LEADER,
        gateNodeRunId: 'cq-1',
        instanceKey: `${LEADER}|`,
        openedAt: 10.5 * H,
        closedAt: 11 * H,
        outcome: 'continue',
        deciderUserId: 'bob',
        measures: { questions: 2, answersRecommended: 1, questionsWithRecommendation: 2 },
        people: [{ userId: 'bob', comments: 0, answers: 2 }],
      }),
      gateRound({
        taskId: 'g1',
        kind: 'clarify',
        stageNodeId: '__wg_clarify__',
        relatedNodeId: MEMBER,
        askingShardKey: 'as-1',
        gateNodeRunId: 'cq-2',
        instanceKey: `${MEMBER}|as-1`,
        openedAt: 11 * H,
        closedAt: 11.5 * H,
        outcome: 'continue',
        deciderUserId: 'bob',
        measures: { questions: 4 },
      }),
    ],
    humanMessages,
    usage,
    identities: [{ id: 'bob', username: 'bob', displayName: 'Bob' }],
  }
}

/** Project every unit of the scenario with the real projector. */
async function projectAll(db: PersistenceDb, sources: ProcessSources, taskIds: readonly string[]) {
  const store = createProjectionStore(db)
  const marks: UnitMark[] = taskIds.map((unitId) => ({
    unitId,
    unitKind: 'task',
    reason: 'transition',
  }))
  await store.mark(marks, NOW)
  const claimed = await store.claim({
    owner: 'rfc633-workgroup-test',
    now: NOW,
    leaseMs: 60_000,
    throttleMs: 0,
    live: 10_000,
    background: 10_000,
  })
  expect(claimed.map((unit) => unit.unitId).sort()).toEqual([...taskIds].sort())
  const projector = createProjector({
    sources,
    store,
    assemblers: {
      workflow: workflowAssembler,
      workgroup: workgroupAssembler,
      employee: employeeAssembler,
    },
    clock: () => NOW,
  })
  const result = await projector.project(claimed)
  expect(result.failed).toBe(0)
  expect(result.written).toBe(taskIds.length)
  return store
}

const ALL_UNITS = ['g0', 'g1', 'g2', 'g3', 'e1', 'e2', 'e3', 'e4', 'f1', 'f2']

const capabilityOf = (id: string, name: string): ObservationCapabilityRef => ({
  type: 'workgroup',
  id,
  name,
  deleted: false,
})

const frameOf = (
  window: { readonly from: number; readonly to: number },
  viewer: { readonly canReadAll: boolean },
  subject: { readonly id: string | null; readonly name: string | null },
  compare: ProjectedSummaryFrame['compare'] = { mode: 'off', split: null },
): ProjectedSummaryFrame => ({
  asOf: NOW,
  from: window.from,
  to: window.to,
  tzOffset: 0,
  subjectId: subject.id,
  subjectName: subject.name,
  scope: viewer.canReadAll ? 'all' : 'own',
  compare,
  identities: [],
})

const scopeOf = (
  viewer: StatisticsScope['viewer'],
  capability: string | null,
  window: { readonly from: number; readonly to: number } = WINDOW,
): StatisticsScope => ({
  from: window.from,
  to: window.to,
  types: ['workgroup'],
  capability,
  unitId: null,
  attribute: null,
  revision: null,
  viewer,
})

/** The in-memory engine's summary of one workgroup (`observationSummary.ts` `capabilitySummary`). */
async function engineSummary(
  sources: ProcessSources,
  viewer: StatisticsScope['viewer'],
  capability: string,
  name: string,
  window: { readonly from: number; readonly to: number } = WINDOW,
  before?: { readonly from: number; readonly to: number },
) {
  const loader = createScopeLoader(sources)
  const people = viewer.canReadAll
  const loadOf = async (range: { readonly from: number; readonly to: number }) => {
    const found = await loader.windowRows(viewer, { type: 'workgroup', capability }, range, 10_000)
    return await loader.assemble(found.rows, 'full', NOW, { people })
  }
  const load = await loadOf(window)
  const baselineLoad = before === undefined ? null : await loadOf(before)
  const groupKey = `workgroup:${capability}`
  const summary = workgroupSummary({
    frame: frameOf(
      window,
      viewer,
      { id: capability, name },
      before === undefined ? { mode: 'off', split: null } : { mode: 'period', split: null },
    ),
    load: load.workgroup,
    current: load.items,
    baseline: baselineLoad?.items ?? null,
    baselineExtras: baselineLoad?.workgroup.extras ?? null,
    people,
    now: NOW,
    capability: groupKey,
  })
  return { summary, stages: load.stagesOf(groupKey), load }
}

/** The projection's summary of one workgroup. */
async function projectedSummary(
  db: PersistenceDb,
  sources: ProcessSources,
  viewer: StatisticsScope['viewer'],
  capability: string,
  name: string,
  window: { readonly from: number; readonly to: number } = WINDOW,
  before?: { readonly from: number; readonly to: number },
) {
  const store = createProjectionStore(db)
  const queries = createProjectionQueries(db, store)
  const statistics = createWorkgroupStatistics(createWorkgroupQueries(db))
  const scope = scopeOf(viewer, capability, window)
  const [newest] = await queries.newestUnits(scope, 1)
  const input: KindInput = {
    queries,
    sources,
    scope,
    baseline: before === undefined ? null : scopeOf(viewer, capability, before),
    unfiltered: scope,
    asOf: NOW,
    capability: capabilityOf(capability, name),
    newest: newest ?? null,
    people: viewer.canReadAll,
    frame: frameOf(
      window,
      viewer,
      { id: capability, name },
      before === undefined ? { mode: 'off', split: null } : { mode: 'period', split: null },
    ),
  }
  const stages = await statistics.stages(input)
  const { detail, hints } = await statistics.detail(input, stages)
  return { statistics, input, stages, detail: detail as ProcessWorkgroupSummary, hints }
}

/** Numbers compared to twelve significant digits: SQL adds in another order than JavaScript. */
function close(value: unknown): unknown {
  if (typeof value === 'number')
    return Number.isInteger(value) || !Number.isFinite(value)
      ? value
      : Number(value.toPrecision(12))
  if (Array.isArray(value)) return value.map(close)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, close(item)]),
    )
  return value
}

const pick = (value: object, keys: readonly string[]) =>
  Object.fromEntries(keys.map((key) => [key, (value as Record<string, unknown>)[key]]))

const KIND_FIELDS = [
  'kind',
  'mode',
  'actors',
  'rounds',
  'budget',
  'assignmentSources',
  'members',
  'human',
  'completion',
  'planConfirm',
  'clarify',
  'clarifyByAsker',
  'hints',
] as const

const KIND_METRICS = [
  'roundsPerUnit',
  'roundCapRate',
  'assignmentsPerUnit',
  'coordinationShare',
  'protocolRetryRate',
] as const

const BASE_FIELDS = [
  'asOf',
  'from',
  'to',
  'subjectId',
  'subjectName',
  'scope',
  'note',
  'identities',
  'compare',
  'counts',
  'metrics',
  'time',
  'causes',
  'systemWork',
  'interventions',
  'trend',
  'stability',
  'revisions',
] as const

const kindPart = (summary: ProcessWorkgroupSummary) =>
  close({ ...pick(summary, KIND_FIELDS), metrics: pick(summary.metrics, KIND_METRICS) })

describe('RFC-633 workgroup catalogue rule', () => {
  const occurrence = (
    over: Partial<WorkgroupStageOccurrence> & { stage: string; unitRank: number; part: number },
  ): WorkgroupStageOccurrence => ({
    position: 0,
    memberId: null,
    memberType: null,
    displayName: null,
    agentName: null,
    roleNote: null,
    ...over,
  })

  test('rosters before the stages their unit refers to; names from the first sight; platform work last', () => {
    const catalogue = workgroupCatalogueOf({
      leaderName: 'planner',
      occurrences: [
        occurrence({ stage: 'system:other', unitRank: 2, part: 2, position: 3 }),
        occurrence({ stage: 'unattributed', unitRank: 2, part: 1, position: 1 }),
        occurrence({
          stage: 'member:m-a',
          unitRank: 1,
          part: 0,
          position: 1,
          memberId: 'm-a',
          memberType: 'agent',
          agentName: 'coder',
          roleNote: 'backend',
        }),
        occurrence({
          stage: 'leader',
          unitRank: 1,
          part: 0,
          position: 0,
          memberId: 'm-lead',
          memberType: 'agent',
        }),
        occurrence({
          stage: 'member:m-h',
          unitRank: 1,
          part: 0,
          position: 2,
          memberId: 'm-h',
          memberType: 'human',
          displayName: 'Zhang Wei',
          roleNote: 'product',
        }),
        occurrence({ stage: 'member:m-gone', unitRank: 1, part: 1, position: 7 }),
      ],
    })
    expect(
      catalogue.stages.map((stage) => [stage.key, stage.label, stage.kind, stage.order]),
    ).toEqual([
      // A leader the newest roster does not name takes the newest name any roster gives it.
      ['leader', 'planner', 'leader', 0],
      // No display name: the agent's name.
      ['member:m-a', 'coder', 'member-agent', 1],
      ['member:m-h', 'Zhang Wei', 'member-human', 2],
      // A member stage met before any roster lists it is named by its key.
      ['member:m-gone', 'member:m-gone', 'member-agent', 3],
      ['unattributed', 'unattributed', 'unattributed', 4],
      ['system:other', 'system:other', 'system', 1_000_005],
    ])
    expect(Object.fromEntries(catalogue.members)).toEqual({
      leader: { role: 'leader', roleNote: null },
      'member:m-a': { role: 'member-agent', roleNote: 'backend' },
      'member:m-h': { role: 'member-human', roleNote: 'product' },
      'member:m-gone': { role: 'member-agent', roleNote: null },
      unattributed: { role: 'unattributed', roleNote: null },
    })
    // A leader first met in the facts, or named after its own key, takes the rosters' name too;
    // an empty name is a name.
    const leaderOf = (over: Partial<WorkgroupStageOccurrence>, leaderName: string | null) =>
      workgroupCatalogueOf({
        leaderName,
        occurrences: [occurrence({ stage: 'leader', unitRank: 1, part: 0, ...over })],
      }).stages[0]!.label
    expect(leaderOf({ part: 1 }, 'planner')).toBe('planner')
    expect(leaderOf({ displayName: 'leader' }, 'planner')).toBe('planner')
    expect(leaderOf({ displayName: null }, null)).toBe('leader')
    expect(leaderOf({ displayName: '' }, 'planner')).toBe('')
    expect(leaderOf({ displayName: 'boss' }, 'planner')).toBe('boss')
    // The folded view's one stage of people.
    expect(
      workgroupCatalogueOf({
        leaderName: null,
        occurrences: [
          occurrence({
            stage: 'member-human',
            unitRank: 1,
            part: 0,
            memberType: 'human',
            displayName: 'x',
          }),
        ],
      }).stages[0],
    ).toMatchObject({ key: 'member-human', label: 'member-human', kind: 'member-human' })
  })
})

describeEachProvider('RFC-633 workgroup statistics', (harness) => {
  test('the member catalogue is the in-memory engine’s, in both member views', async () => {
    const { sources } = fakeProcessSources(scenario())
    await projectAll(harness.db, sources, ALL_UNITS)
    for (const viewer of [ADMIN, ALICE])
      for (const [capability, name] of [
        ['wg-1', 'Payments squad'],
        ['wg-2', 'Pair'],
      ] as const) {
        const engine = await engineSummary(sources, viewer, capability, name)
        const projected = await projectedSummary(harness.db, sources, viewer, capability, name)
        expect([viewer.userId, capability, close(projected.stages)]).toEqual([
          viewer.userId,
          capability,
          close(engine.stages),
        ])
      }
    // The newest roster has no name for the leader: the older one's name is kept; the renamed coder
    // is named by the newest roster; a member only an older roster lists comes after the newer ones.
    const { stages } = await projectedSummary(harness.db, sources, ADMIN, 'wg-1', 'Payments squad')
    const labels = Object.fromEntries(stages.map((stage) => [stage.key, stage.label]))
    expect(labels.leader).toBe('planner')
    expect(labels['member:m-a']).toBe('coder-new')
    expect(stages.findIndex((stage) => stage.key === 'member:m-old')).toBeGreaterThan(
      stages.findIndex((stage) => stage.key === 'member:m-h'),
    )
    const folded = await projectedSummary(harness.db, sources, ALICE, 'wg-1', 'Payments squad')
    expect(folded.stages.map((stage) => stage.key)).toContain('member-human')
    expect(folded.stages.map((stage) => stage.key)).not.toContain('member:m-h')
  })

  test('the workgroup’s own numbers are the in-memory engine’s, in both member views', async () => {
    const { sources } = fakeProcessSources(scenario())
    await projectAll(harness.db, sources, ALL_UNITS)
    for (const viewer of [ADMIN, ALICE])
      for (const [capability, name] of [
        ['wg-1', 'Payments squad'],
        ['wg-2', 'Pair'],
      ] as const) {
        const engine = await engineSummary(sources, viewer, capability, name)
        const projected = await projectedSummary(harness.db, sources, viewer, capability, name)
        expect([viewer.userId, capability, kindPart(projected.detail)]).toEqual([
          viewer.userId,
          capability,
          kindPart(engine.summary),
        ])
        expect(projected.hints).toEqual(projected.detail.hints)
        // A capability among several shows the hints its own summary shows.
        expect(await projected.statistics.hints(projected.input, projected.stages)).toEqual(
          projected.detail.hints,
        )
      }
    // The scenario reaches the parts it is there for.
    const { detail } = await projectedSummary(harness.db, sources, ADMIN, 'wg-1', 'Payments squad')
    expect(detail.mode).toBe('leader_worker')
    expect(detail.rounds.length).toBe(2)
    expect(detail.members.map((member) => member.key)).toContain('member:m-h')
    expect(detail.completion?.rejections).toBe(1)
    expect(detail.hints.map((hint) => hint.id)).toContain('coordination-high')
    const pair = await projectedSummary(harness.db, sources, ADMIN, 'wg-2', 'Pair')
    expect(pair.detail.mode).toBe('dynamic_workflow')
    expect(pair.detail.budget).toEqual({ usedMean: 2, limitMean: 8 })
    expect(pair.detail.planConfirm?.rejections).toBe(1)
  })

  test('the shared part of the summary is the in-memory engine’s', async () => {
    const { sources } = fakeProcessSources(scenario())
    await projectAll(harness.db, sources, ALL_UNITS)
    for (const viewer of [ADMIN, ALICE]) {
      const engine = await engineSummary(sources, viewer, 'wg-1', 'Payments squad')
      const projected = await projectedSummary(
        harness.db,
        sources,
        viewer,
        'wg-1',
        'Payments squad',
      )
      expect(close(pick(projected.detail, BASE_FIELDS))).toEqual(
        close(pick(engine.summary, BASE_FIELDS)),
      )
    }
  })

  test('a scope with no unit: an empty catalogue and the engine’s numbers of nothing', async () => {
    const { sources } = fakeProcessSources(scenario())
    await projectAll(harness.db, sources, ALL_UNITS)
    const empty = { from: 80 * H, to: 90 * H }
    const engine = await engineSummary(sources, ADMIN, 'wg-1', 'Payments squad', empty)
    const projected = await projectedSummary(
      harness.db,
      sources,
      ADMIN,
      'wg-1',
      'Payments squad',
      empty,
    )
    expect(projected.stages).toEqual([])
    expect(kindPart(projected.detail)).toEqual(kindPart(engine.summary))
  })

  test('a period comparison reads the baseline’s own sums', async () => {
    const { sources } = fakeProcessSources(scenario())
    await projectAll(harness.db, sources, ALL_UNITS)
    const current = { from: 25 * H, to: 50 * H }
    const before = { from: 0, to: 25 * H }
    const engine = await engineSummary(sources, ADMIN, 'wg-1', 'Payments squad', current, before)
    const projected = await projectedSummary(
      harness.db,
      sources,
      ADMIN,
      'wg-1',
      'Payments squad',
      current,
      before,
    )
    expect(close(pick(projected.detail.metrics, KIND_METRICS))).toEqual(
      close(pick(engine.summary.metrics, KIND_METRICS)),
    )
    expect(projected.detail.metrics.assignmentsPerUnit?.baseline).not.toBeNull()
    expect(kindPart(projected.detail)).toEqual(kindPart(engine.summary))
  })

  test('the columns only workgroups have on a breakdown by capability', async () => {
    const { sources } = fakeProcessSources(scenario())
    await projectAll(harness.db, sources, ALL_UNITS)
    for (const viewer of [ADMIN, ALICE]) {
      const loader = createScopeLoader(sources)
      const found = await loader.windowRows(
        viewer,
        { type: 'workgroup', capability: null },
        WINDOW,
        10_000,
      )
      const load = await loader.assemble(found.rows, 'full', NOW, { people: viewer.canReadAll })
      const groups = new Map<string, typeof load.items>()
      for (const item of load.items) {
        const key = capabilityGroupKey(item.facts.unit)
        groups.set(key, [...(groups.get(key) ?? []), item])
      }
      const expected = Object.fromEntries(
        [...groups].map(([key, items]) => [
          key,
          workgroupCapabilityExtra(items, load.workgroup.extras),
        ]),
      )
      const statistics = createWorkgroupStatistics(createWorkgroupQueries(harness.db))
      const queries = createProjectionQueries(harness.db, createProjectionStore(harness.db))
      const extras = await statistics.capabilityExtras!(queries, scopeOf(viewer, null), NOW)
      expect([viewer.userId, close(Object.fromEntries(extras))]).toEqual([
        viewer.userId,
        close(expected),
      ])
    }
  })
})
