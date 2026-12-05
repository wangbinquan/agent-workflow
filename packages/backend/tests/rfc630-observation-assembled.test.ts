// RFC-630 design §13.1 "装配" (design/RFC-630-observability-scope-aspect-navigation/design.md;
// proposal §6.2, AC-6, AC-7, AC-8, AC-9, AC-12, AC-16) — the observation read model assembled the
// way the daemon binds it, over the real tables of both providers.
//
// The use cases have tests over in-memory facts and every fact owner has tests of its own; this
// file proves the whole chain — real rows, the owners' real fact implementations, the real call
// ledger, the use cases — gives numbers that add up. One world is seeded for every test; each test
// is one property of design §13.1 "装配".
//
// The world (T0 = Monday 2026-11-02 00:00 UTC, window [T0, T0 + 7 days), now = T0 + 30 days;
// A = u-alice, B = u-bob; costs in nano-yuan of the task's OWN calls):
//
//   unit   type / capability            owner  start     status          own calls (cost)
//   P      workflow wf-a "Flow A"       A      T0+1h     done            design 1000, 2 follow-ups 40+40 placed on
//                                                                        the clarify stage "ask" by time, memory
//                                                                        30 (no node run), commit-push session 20,
//                                                                        merge-resolve session 10           = 1140
//   C      workgroup wg-1 "Squad"       A      T0+2h     done            leader 500; one completion confirmation;
//          started by P's call node "call"
//   P2     workflow wf-b "Flow B"       B      T0+10h    done            design 2000 (sonnet 1500 + haiku 500)
//   C2     workflow wf-b                B      T0+11h    done            design 300; started by P2's call node
//   AG     agent agent-helper "Helper"  A      T0+20h    done            400; one answered question
//   K1     case of emp-1 "Reviewer"     A      T0+30h    ended T0+36h    300 through its internal host task H1
//          (round r1); round r2 ran workflow wf-tool as a tool: T1
//   T1     workflow wf-tool             A      T0+31h    done            700; its review waited 30 minutes
//   L1-0…4 workflow wf-l1 (loop ≤ 2)    A      T0+40h…   done            10 each; every loop ran 2 rounds (capped)
//   L2-0…4 workflow wf-l2 (loop ≤ 4)    B      T0+50h…   done            20 each; L2-4's call failed
//
//   not a unit of the window:
//   E1      wf-a, started 10 days before the window        B   60 inside the window, 990 before it
//   X-del   wf-a, deleted                                  A   50
//   X-review a retired kind (code-round)                   -   70
//   H-act   host task of an agent action (no case)         A   80
//   P-live  wf-live, running since T0-20d; its call node started C-live          A
//   C-live  wf-review, awaiting review since T0-20d+90m (one open review round)  A
//   Q-1     wf-a, queued since T0-1d                                             B
//   I-1     wf-a, interrupted since T0-15d                                       B
//
//   calls that belong to no task: 51 in the window (26 memory-distill × 10 by aw-memory, 25 intent ×
//   20 by aw-intent; A started 11 of them, 160), one before it.
//   alerts: open on P-live and on I-1; one on P resolved in the window.
//
// Totals of the window: units 5490 + platform 760 = 6250; by call time (actual spend) 6510.
import { describe, expect, test } from 'bun:test'
import { Hono, type MiddlewareHandler } from 'hono'
import {
  ObservationActualQuerySchema,
  ObservationCallsQuerySchema,
  ObservationLiveQuerySchema,
  ObservationScopesQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitQuerySchema,
  ObservationUnitsQuerySchema,
  WORKGROUP_TURN_LEADER_NODE_ID,
  observationTokenTotal,
  type ObservationActual,
  type ObservationBreakdown,
  type ObservationCallPage,
  type ObservationLive,
  type ObservationMeasures,
  type ObservationSpend,
  type ObservationSummary,
  type ObservationTokens,
  type ObservationUnitDetail,
  type ObservationUnitPage,
  type ObservationUnitParams,
  type ObservationUnitRow,
  type ProcessWorkflowSummary,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import {
  OBSERVATION_HOST_TASK_CODE,
  OBSERVATION_NOT_FOUND_CODE,
  isObservationRedirect,
  type ObservationJobs,
  type ObservationQueries,
} from '@/modules/run-observability/application/process/observationApi'
import { spendOfBuckets } from '@/modules/run-observability/domain/process/actualSpend'
import { mountObservabilityRoutes } from '@/modules/run-observability/inbound/http/observabilityRoutes'
import { errorHandler } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { taskChildrenFixture } from './helpers/model/taskChildren'
import { projectObservationDatabase } from './helpers/statisticsProjection'
import {
  DAY,
  HOUR,
  MINUTE,
  composeObservation,
  costOfCall,
  internalHostOf,
  observationFactsOf,
  observer,
  seedAlert,
  seedCalls,
  seedCase,
  seedClarifyRound,
  seedEmployee,
  seedOperation,
  seedRecovery,
  seedReviewVersion,
  seedRound,
  seedRun,
  seedTask,
  seedUsers,
  seedWorkflow,
  tokenClassesOfCall,
  tokensOfCall,
  toolWorkflowOf,
  workflowDefinitionJson,
  workgroupConfigJson,
  type SeedCall,
  type SeedModel,
} from './helpers/observationSeed'

/** Seeding the world and reading every scope takes a few seconds on PostgreSQL; bun's 5 s is not that. */
const TEST_BUDGET_MS = 120_000

const T0 = Date.UTC(2026, 10, 2)
const WINDOW = { from: T0, to: T0 + 7 * DAY } as const
const NOW = T0 + 30 * DAY

const ADMIN = 'u-admin'
const ALICE = 'u-alice'
const BOB = 'u-bob'
const admin = observer(ADMIN, 'admin')
const alice = observer(ALICE, 'user')

// --- definitions ------------------------------------------------------------------------------

const FLOW_A = workflowDefinitionJson([
  { id: 'design', kind: 'agent-single', title: 'Design', agentId: 'agent-design' },
  { id: 'ask', kind: 'clarify', title: 'Ask' },
  {
    id: 'call',
    kind: 'call-workgroup',
    title: 'Hand over',
    workgroupName: 'Squad',
    goalTemplate: 'ship it',
  },
])
const FLOW_B = workflowDefinitionJson([
  { id: 'design', kind: 'agent-single', title: 'Draft', agentId: 'agent-design' },
  { id: 'call', kind: 'call-workflow', title: 'Recurse', workflowName: 'Flow B' },
])
const TOOL_FLOW = workflowDefinitionJson([
  { id: 'build', kind: 'agent-single', title: 'Build', agentId: 'agent-builder' },
  { id: 'check', kind: 'review', title: 'Check' },
])
/** A loop around one agent node; a loop that ends at its limit counts as capped. */
const loopFlow = (name: string, maxIterations: number) =>
  workflowDefinitionJson([
    {
      id: 'loop',
      kind: 'wrapper-loop',
      title: `Loop ${name}`,
      nodeIds: ['work'],
      maxIterations,
      continueOnMaxIterations: true,
    },
    { id: 'work', kind: 'agent-single', title: `Work ${name}`, agentId: 'agent-looper' },
  ])
const LOOP_ONE = loopFlow('one', 2)
const LOOP_TWO = loopFlow('two', 4)
const LIVE_FLOW = workflowDefinitionJson([
  { id: 'design', kind: 'agent-single', title: 'Design', agentId: 'agent-design' },
  { id: 'call', kind: 'call-workflow', title: 'Ask for review', workflowName: 'Review flow' },
])
const REVIEW_FLOW = workflowDefinitionJson([
  { id: 'draft', kind: 'agent-single', title: 'Draft', agentId: 'agent-design' },
  { id: 'check', kind: 'review', title: 'Check' },
])
const SQUAD = workgroupConfigJson({
  workgroupId: 'wg-1',
  workgroupName: 'Squad',
  completionGate: true,
})

const WORKFLOWS: readonly (readonly [string, string, string])[] = [
  ['wf-a', 'Flow A', FLOW_A],
  ['wf-b', 'Flow B', FLOW_B],
  ['wf-tool', 'Tool flow', TOOL_FLOW],
  ['wf-l1', 'Loop one', LOOP_ONE],
  ['wf-l2', 'Loop two', LOOP_TWO],
  ['wf-live', 'Live flow', LIVE_FLOW],
  ['wf-review', 'Review flow', REVIEW_FLOW],
]

/** When C-live's review round opened; it is still open. */
const LIVE_REVIEW_OPENED = T0 - 20 * DAY + 90 * MINUTE

// --- calls ------------------------------------------------------------------------------------

const sonnet = (
  input: number,
  output: number,
  costNano: number,
  extra: Partial<SeedModel> = {},
): SeedModel => ({ model: 'sonnet', input, output, costNano, ...extra })
const haiku = (input: number, output: number, costNano: number): SeedModel => ({
  model: 'haiku',
  input,
  output,
  costNano,
})

const LOOP_UNITS = [0, 1, 2, 3, 4].flatMap((index) => [
  {
    id: `L1-${index}`,
    flow: 'wf-l1',
    definition: LOOP_ONE,
    owner: ALICE,
    start: T0 + (40 + index) * HOUR,
  },
  {
    id: `L2-${index}`,
    flow: 'wf-l2',
    definition: LOOP_TWO,
    owner: BOB,
    start: T0 + (50 + index) * HOUR,
  },
])

/** The calls of the units of the window. */
const UNIT_CALLS: readonly SeedCall[] = [
  {
    id: 'c-p-design',
    taskId: 'P',
    nodeRunId: 'p-design',
    startedAt: T0 + HOUR,
    agentId: 'agent-design',
    agentName: 'designer',
    models: [sonnet(100, 10, 1_000, { cacheRead: 20, cacheWrite: 5 })],
  },
  // Follow-up questions are generated while the round is open; they have no node run.
  {
    id: 'c-p-fu1',
    taskId: 'P',
    purpose: 'system',
    systemKind: 'clarify-followup',
    startedAt: T0 + HOUR + 40 * MINUTE,
    agentName: 'aw-followup',
    models: [haiku(4, 1, 40)],
  },
  {
    id: 'c-p-fu2',
    taskId: 'P',
    purpose: 'system',
    systemKind: 'clarify-followup',
    startedAt: T0 + HOUR + 50 * MINUTE,
    agentName: 'aw-followup',
    models: [haiku(4, 1, 40)],
  },
  {
    id: 'c-p-memory',
    taskId: 'P',
    purpose: 'system',
    systemKind: 'memory-distill',
    startedAt: T0 + 5 * HOUR + 30 * MINUTE,
    agentName: 'aw-distiller',
    models: [haiku(2, 1, 30)],
  },
  // The platform's own sessions inside the task: system work of their kind on the session's node
  // run, as the recorder writes them (`taskAgentRun.ts`, `observationSystemKind`).
  {
    id: 'c-p-commit',
    taskId: 'P',
    nodeRunId: 'p-commit',
    purpose: 'system',
    systemKind: 'commit-push',
    startedAt: T0 + 5 * HOUR,
    agentName: 'aw-git',
    models: [sonnet(3, 1, 20)],
  },
  {
    id: 'c-p-merge',
    taskId: 'P',
    nodeRunId: 'p-merge',
    purpose: 'system',
    systemKind: 'merge-resolve',
    startedAt: T0 + 5 * HOUR + 10 * MINUTE,
    agentName: 'aw-git',
    models: [sonnet(2, 0, 10)],
  },
  {
    id: 'c-c-leader',
    taskId: 'C',
    nodeRunId: 'c-leader',
    startedAt: T0 + 2 * HOUR,
    agentId: 'agent-lead',
    agentName: 'planner',
    models: [sonnet(50, 5, 500)],
  },
  {
    id: 'c-p2-design',
    taskId: 'P2',
    nodeRunId: 'p2-design',
    startedAt: T0 + 10 * HOUR,
    agentId: 'agent-design',
    agentName: 'designer',
    models: [sonnet(150, 20, 1_500), haiku(50, 0, 500)],
  },
  {
    id: 'c-c2-design',
    taskId: 'C2',
    nodeRunId: 'c2-design',
    startedAt: T0 + 11 * HOUR,
    agentId: 'agent-design',
    agentName: 'designer',
    models: [sonnet(30, 3, 300)],
  },
  {
    id: 'c-ag-main',
    taskId: 'AG',
    nodeRunId: 'ag-main',
    startedAt: T0 + 20 * HOUR,
    agentId: 'agent-helper',
    agentName: 'Helper',
    models: [sonnet(40, 4, 400)],
  },
  {
    id: 'c-h1',
    taskId: 'H1',
    startedAt: T0 + 30 * HOUR,
    agentId: 'agent-reviewer',
    agentName: 'reviewer',
    models: [sonnet(30, 3, 300)],
  },
  {
    id: 'c-t1-build',
    taskId: 'T1',
    nodeRunId: 't1-build',
    startedAt: T0 + 31 * HOUR,
    agentId: 'agent-builder',
    agentName: 'builder',
    models: [sonnet(70, 7, 700)],
  },
  ...LOOP_UNITS.map(
    (unit): SeedCall => ({
      id: `c-${unit.id}`,
      taskId: unit.id,
      nodeRunId: `${unit.id}-w0`,
      startedAt: unit.start,
      agentId: 'agent-looper',
      agentName: 'looper',
      status: unit.id === 'L2-4' ? 'failed' : 'done',
      models: [unit.flow === 'wf-l1' ? sonnet(1, 0, 10) : sonnet(2, 0, 20)],
    }),
  ),
]

/** Calls of tasks that are no unit of the window. */
const OTHER_TASK_CALLS: readonly SeedCall[] = [
  {
    id: 'c-e1',
    taskId: 'E1',
    startedAt: T0 + DAY,
    agentId: 'agent-design',
    agentName: 'designer',
    models: [sonnet(6, 0, 60)],
  },
  {
    id: 'c-e1-old',
    taskId: 'E1',
    startedAt: T0 - 9 * DAY,
    agentId: 'agent-design',
    agentName: 'designer',
    models: [sonnet(99, 0, 990)],
  },
  {
    id: 'c-xdel',
    taskId: 'X-del',
    startedAt: T0 + 60 * HOUR,
    agentId: 'agent-design',
    agentName: 'designer',
    models: [sonnet(5, 0, 50)],
  },
  {
    id: 'c-xrev',
    taskId: 'X-review',
    startedAt: T0 + 61 * HOUR,
    agentName: 'code-reviewer',
    models: [sonnet(7, 0, 70)],
  },
  {
    id: 'c-hact',
    taskId: 'H-act',
    startedAt: T0 + 62 * HOUR,
    agentName: 'action-runner',
    models: [sonnet(8, 0, 80)],
  },
]

/** Calls that belong to no task: 26 memory extractions and 25 intents in the window, one before. */
const PLATFORM_CALLS: readonly SeedCall[] = [
  ...Array.from({ length: 51 }, (_, index): SeedCall => {
    const memory = index % 2 === 0
    return {
      id: `pl-${String(index).padStart(2, '0')}`,
      taskId: null,
      purpose: 'system',
      systemKind: memory ? 'memory-distill' : 'intent',
      startedAt: T0 + 70 * HOUR + index * MINUTE,
      ownerUserId: index % 5 === 0 ? ALICE : BOB,
      agentName: memory ? 'aw-memory' : 'aw-intent',
      runtimeId: 'rt-sys',
      runtimeName: 'system-runtime',
      models: [{ model: 'haiku', input: memory ? 1 : 2, costNano: memory ? 10 : 20 }],
    }
  }),
  {
    id: 'pl-old',
    taskId: null,
    purpose: 'system',
    systemKind: 'intent',
    startedAt: T0 - HOUR,
    ownerUserId: BOB,
    agentName: 'aw-intent',
    runtimeId: 'rt-sys',
    runtimeName: 'system-runtime',
    models: [{ model: 'haiku', input: 9, costNano: 90 }],
  },
]

const ALL_CALLS = [...UNIT_CALLS, ...OTHER_TASK_CALLS, ...PLATFORM_CALLS]

const inWindow = (call: SeedCall) => call.startedAt >= WINDOW.from && call.startedAt < WINDOW.to

/** Cost and the four token classes of some seeded calls. */
function spendOf(calls: readonly SeedCall[]) {
  const tokens: ObservationTokens = calls.reduce<ObservationTokens>(
    (sum, call) => {
      const own = tokenClassesOfCall(call)
      return {
        input: sum.input + own.input,
        cacheRead: sum.cacheRead + own.cacheRead,
        cacheWrite: sum.cacheWrite + own.cacheWrite,
        output: sum.output + own.output,
      }
    },
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  )
  return { costNano: calls.reduce((sum, call) => sum + costOfCall(call), 0), ...tokens }
}

// --- the world ----------------------------------------------------------------------------------

async function seedWorld(db: PersistenceDb): Promise<void> {
  await seedUsers(
    db,
    [
      { id: ADMIN, role: 'admin' },
      { id: ALICE, role: 'user' },
      { id: BOB, role: 'user' },
    ],
    T0 - 100 * DAY,
  )
  for (const [id, name, definition] of WORKFLOWS) await seedWorkflow(db, id, name, definition)
  await seedEmployee(db, { id: 'emp-1', name: 'Reviewer', typeId: 'fixture.type', at: T0 - DAY })

  // P (wf-a): a design, a question, a call node that started workgroup task C, two sessions.
  await seedTask(db, {
    id: 'P',
    workflowId: 'wf-a',
    workflowSnapshot: FLOW_A,
    ownerUserId: ALICE,
    status: 'done',
    startedAt: T0 + HOUR,
    finishedAt: T0 + 6 * HOUR,
    runningMs: 2 * HOUR,
  })
  const run = (
    taskId: string,
    id: string,
    nodeId: string,
    startedAt: number,
    finishedAt: number | null,
    extra: Partial<Parameters<typeof seedRun>[1]> = {},
  ) =>
    seedRun(db, {
      id,
      taskId,
      nodeId,
      status: finishedAt === null ? 'running' : 'done',
      startedAt,
      finishedAt,
      ...extra,
    })
  await run('P', 'p-design', 'design', T0 + HOUR, T0 + HOUR + 30 * MINUTE)
  await run('P', 'p-ask', 'ask', T0 + HOUR + 30 * MINUTE, T0 + 2 * HOUR)
  await run('P', 'p-call', 'call', T0 + 2 * HOUR, T0 + 4 * HOUR, { childTaskId: 'C' })
  await run('P', 'p-commit', '__commit_push__:main', T0 + 5 * HOUR, T0 + 5 * HOUR + 10 * MINUTE, {
    rerunCause: 'commit-push-session',
  })
  await run(
    'P',
    'p-merge',
    '__merge_resolve__:main',
    T0 + 5 * HOUR + 10 * MINUTE,
    T0 + 5 * HOUR + 20 * MINUTE,
    { rerunCause: 'merge-resolve' },
  )
  await seedClarifyRound(db, {
    id: 'cr-p',
    taskId: 'P',
    askingNodeId: 'design',
    askingNodeRunId: 'p-design',
    intermediaryNodeId: 'ask',
    intermediaryNodeRunId: 'p-ask',
    createdAt: T0 + HOUR + 30 * MINUTE,
    answeredAt: T0 + 2 * HOUR,
    answeredBy: ALICE,
  })
  await seedOperation(db, {
    id: 'op-p',
    action: 'task.resume',
    subjectKind: 'task',
    subjectId: 'P',
    actorUserId: ALICE,
    at: T0 + 5 * HOUR,
  })
  await seedAlert(db, {
    id: 'al-resolved',
    taskId: 'P',
    rule: 'stuck-running',
    detectedAt: T0 + 3 * HOUR,
    resolvedAt: T0 + 4 * HOUR,
  })

  // C: the workgroup P's call node handed its stage to, with one completion confirmation.
  await seedTask(db, {
    id: 'C',
    workflowId: 'wf-a',
    workgroupId: 'wg-1',
    workgroupConfigJson: SQUAD,
    parentTaskId: 'P',
    parentNodeRunId: 'p-call',
    ownerUserId: ALICE,
    status: 'done',
    startedAt: T0 + 2 * HOUR,
    finishedAt: T0 + 4 * HOUR,
    runningMs: HOUR,
  })
  await run('C', 'c-leader', WORKGROUP_TURN_LEADER_NODE_ID, T0 + 2 * HOUR, T0 + 3 * HOUR, {
    rerunCause: 'wg-leader-round',
    wgRound: 1,
  })
  await run('C', 'c-gate', '__wg_completion__', T0 + 3 * HOUR, T0 + 3 * HOUR + 30 * MINUTE, {
    rerunCause: 'wg-gate',
    wgRound: 1,
  })

  // P2 (wf-b) started C2, another task of the same workflow.
  await seedTask(db, {
    id: 'P2',
    workflowId: 'wf-b',
    workflowSnapshot: FLOW_B,
    ownerUserId: BOB,
    status: 'done',
    startedAt: T0 + 10 * HOUR,
    finishedAt: T0 + 14 * HOUR,
    runningMs: 3 * HOUR,
  })
  await run('P2', 'p2-design', 'design', T0 + 10 * HOUR, T0 + 10 * HOUR + 30 * MINUTE)
  await run('P2', 'p2-call', 'call', T0 + 11 * HOUR, T0 + 13 * HOUR, { childTaskId: 'C2' })
  await seedTask(db, {
    id: 'C2',
    workflowId: 'wf-b',
    workflowSnapshot: FLOW_B,
    parentTaskId: 'P2',
    parentNodeRunId: 'p2-call',
    ownerUserId: BOB,
    status: 'done',
    startedAt: T0 + 11 * HOUR,
    finishedAt: T0 + 13 * HOUR,
    runningMs: HOUR,
  })
  await run('C2', 'c2-design', 'design', T0 + 11 * HOUR, T0 + 12 * HOUR)

  // AG runs one agent directly and asked one question.
  await seedTask(db, {
    id: 'AG',
    workflowId: 'wf-a',
    sourceAgentName: 'Helper',
    sourceAgentId: 'agent-helper',
    ownerUserId: ALICE,
    status: 'done',
    startedAt: T0 + 20 * HOUR,
    finishedAt: T0 + 22 * HOUR,
    runningMs: HOUR,
  })
  await run('AG', 'ag-main', '__agent_main__', T0 + 20 * HOUR, T0 + 21 * HOUR)
  await run('AG', 'ag-ask', '__agent_clarify__', T0 + 21 * HOUR, T0 + 21 * HOUR + 30 * MINUTE)
  await seedClarifyRound(db, {
    id: 'cr-ag',
    taskId: 'AG',
    askingNodeId: '__agent_main__',
    askingNodeRunId: 'ag-main',
    intermediaryNodeId: '__agent_clarify__',
    intermediaryNodeRunId: 'ag-ask',
    createdAt: T0 + 21 * HOUR,
    answeredAt: T0 + 21 * HOUR + 30 * MINUTE,
    answeredBy: ALICE,
  })

  // K1: round r1 ran on the internal host H1, round r2 ran workflow wf-tool as a tool (T1).
  await seedCase(db, {
    id: 'K1',
    employeeId: 'emp-1',
    typeId: 'fixture.type',
    ownerUserId: ALICE,
    createdAt: T0 + 30 * HOUR,
    terminalAt: T0 + 36 * HOUR,
  })
  await seedRound(db, {
    id: 'r1',
    caseId: 'K1',
    employeeId: 'emp-1',
    workItemRef: 'review-item',
    createdAt: T0 + 30 * HOUR,
    settledAt: T0 + 31 * HOUR,
  })
  await seedRound(db, {
    id: 'r2',
    caseId: 'K1',
    employeeId: 'emp-1',
    workItemRef: 'implement',
    createdAt: T0 + 31 * HOUR,
    settledAt: T0 + 35 * HOUR,
  })
  await seedTask(db, {
    id: 'H1',
    ...internalHostOf('r1', 'K1'),
    ownerUserId: ALICE,
    status: 'done',
    startedAt: T0 + 30 * HOUR,
    finishedAt: T0 + 31 * HOUR,
  })
  await seedTask(db, {
    id: 'T1',
    workflowId: 'wf-tool',
    workflowSnapshot: TOOL_FLOW,
    ...toolWorkflowOf('r2', 'K1'),
    ownerUserId: ALICE,
    status: 'done',
    startedAt: T0 + 31 * HOUR,
    finishedAt: T0 + 35 * HOUR,
    runningMs: 2 * HOUR,
  })
  await run('T1', 't1-build', 'build', T0 + 31 * HOUR, T0 + 32 * HOUR)
  await run('T1', 't1-check', 'check', T0 + 32 * HOUR, T0 + 32 * HOUR + 30 * MINUTE)
  await seedReviewVersion(db, {
    id: 'dv-t1',
    taskId: 'T1',
    reviewNodeId: 'check',
    reviewNodeRunId: 't1-check',
    sourceNodeId: 'build',
    createdAt: T0 + 32 * HOUR,
    decision: 'approved',
    decidedAt: T0 + 32 * HOUR + 30 * MINUTE,
    decidedBy: ALICE,
  })

  // Ten loop tasks: each loop invocation ran two rounds of `work`.
  for (const unit of LOOP_UNITS) {
    await seedTask(db, {
      id: unit.id,
      workflowId: unit.flow,
      workflowSnapshot: unit.definition,
      ownerUserId: unit.owner,
      status: 'done',
      startedAt: unit.start,
      finishedAt: unit.start + 30 * MINUTE,
      runningMs: 20 * MINUTE,
    })
    await run(unit.id, `${unit.id}-loop`, 'loop', unit.start, unit.start + 20 * MINUTE)
    for (const iteration of [0, 1])
      await run(
        unit.id,
        `${unit.id}-w${iteration}`,
        'work',
        unit.start + iteration * 10 * MINUTE,
        unit.start + (iteration + 1) * 10 * MINUTE,
        { containerRunId: `${unit.id}-loop`, iteration },
      )
  }

  // Tasks that are no unit of the window.
  await seedTask(db, {
    id: 'E1',
    workflowId: 'wf-a',
    workflowSnapshot: FLOW_A,
    ownerUserId: BOB,
    status: 'done',
    startedAt: T0 - 10 * DAY,
    finishedAt: T0 + 2 * DAY,
    runningMs: HOUR,
  })
  await seedTask(db, {
    id: 'X-del',
    workflowId: 'wf-a',
    workflowSnapshot: FLOW_A,
    ownerUserId: ALICE,
    status: 'done',
    startedAt: T0 + 60 * HOUR,
    finishedAt: T0 + 61 * HOUR,
    deletedAt: T0 + 70 * HOUR,
  })
  await taskChildrenFixture(db, {
    id: 'X-review',
    status: 'done',
    startedAt: T0 + 61 * HOUR,
    subjectKind: 'code-round',
  })
  await seedTask(db, {
    id: 'H-act',
    ...internalHostOf('action-run-1', null),
    ownerUserId: ALICE,
    status: 'done',
    startedAt: T0 + 62 * HOUR,
    finishedAt: T0 + 63 * HOUR,
  })

  // What is open right now: P-live runs and waits on C-live's review; Q-1 is queued; I-1 interrupted.
  await seedTask(db, {
    id: 'P-live',
    workflowId: 'wf-live',
    workflowSnapshot: LIVE_FLOW,
    ownerUserId: ALICE,
    status: 'running',
    startedAt: T0 - 20 * DAY,
    runningMs: 10 * MINUTE,
    runningSince: NOW - HOUR,
  })
  await run('P-live', 'pl-design', 'design', T0 - 20 * DAY, T0 - 20 * DAY + 30 * MINUTE)
  await run('P-live', 'pl-call', 'call', T0 - 20 * DAY + 30 * MINUTE, null, {
    childTaskId: 'C-live',
  })
  await seedTask(db, {
    id: 'C-live',
    workflowId: 'wf-review',
    workflowSnapshot: REVIEW_FLOW,
    parentTaskId: 'P-live',
    parentNodeRunId: 'pl-call',
    ownerUserId: ALICE,
    status: 'awaiting_review',
    startedAt: T0 - 20 * DAY + 30 * MINUTE,
  })
  await run('C-live', 'cl-draft', 'draft', T0 - 20 * DAY + 30 * MINUTE, T0 - 20 * DAY + HOUR)
  await run('C-live', 'cl-check', 'check', LIVE_REVIEW_OPENED, null, { status: 'awaiting_review' })
  await seedReviewVersion(db, {
    id: 'dv-live',
    taskId: 'C-live',
    reviewNodeId: 'check',
    reviewNodeRunId: 'cl-check',
    sourceNodeId: 'draft',
    createdAt: LIVE_REVIEW_OPENED,
    decision: 'pending',
  })
  await seedTask(db, {
    id: 'Q-1',
    workflowId: 'wf-a',
    workflowSnapshot: FLOW_A,
    ownerUserId: BOB,
    status: 'pending',
    startedAt: T0 - DAY,
  })
  await seedTask(db, {
    id: 'I-1',
    workflowId: 'wf-a',
    workflowSnapshot: FLOW_A,
    ownerUserId: BOB,
    status: 'interrupted',
    startedAt: T0 - 15 * DAY,
    runningMs: HOUR,
  })
  await seedAlert(db, {
    id: 'al-open-1',
    taskId: 'P-live',
    rule: 'stuck-running',
    detectedAt: T0 - 19 * DAY,
  })
  await seedAlert(db, {
    id: 'al-open-2',
    taskId: 'I-1',
    rule: 'orphan-run',
    severity: 'error',
    detectedAt: T0 - 14 * DAY,
  })
  await seedRecovery(db, { id: 'rec-i1', taskId: 'I-1', kind: 'auto-resume', at: T0 - 14 * DAY })

  await seedCalls(db, ALL_CALLS)
}

// --- reading ------------------------------------------------------------------------------------

async function summaryOf(
  queries: ObservationQueries,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationSummary> {
  const summary = await queries.summary(
    actor,
    ObservationSummaryQuerySchema.parse({ ...WINDOW, ...over }),
  )
  if (summary === null || 'job' in summary)
    throw new Error(`no summary for ${JSON.stringify(over)}`)
  return summary
}

async function unitsOf(
  queries: ObservationQueries,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationUnitPage> {
  const page = await queries.units(actor, ObservationUnitsQuerySchema.parse({ ...WINDOW, ...over }))
  if (page === null) throw new Error(`no units for ${JSON.stringify(over)}`)
  return page
}

async function callsOf(
  queries: ObservationQueries,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationCallPage> {
  const page = await queries.calls(actor, ObservationCallsQuerySchema.parse({ ...WINDOW, ...over }))
  if (page === null) throw new Error(`no calls for ${JSON.stringify(over)}`)
  return page
}

async function unitOf(
  queries: ObservationQueries,
  actor: Actor,
  type: ObservationUnitParams['type'],
  unitId: string,
  query: Record<string, unknown> = {},
): Promise<ObservationUnitDetail> {
  const found = await queries.unit(actor, { type, unitId }, ObservationUnitQuerySchema.parse(query))
  if (found === null || isObservationRedirect(found)) throw new Error(`no unit view of ${unitId}`)
  return found
}

async function liveOf(
  queries: ObservationQueries,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationLive> {
  const live = await queries.live(actor, ObservationLiveQuerySchema.parse(over))
  if (live === null) throw new Error(`no live state for ${JSON.stringify(over)}`)
  return live
}

async function actualOf(
  queries: ObservationQueries,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationActual> {
  const actual = await queries.actual(
    actor,
    ObservationActualQuerySchema.parse({ ...WINDOW, ...over }),
  )
  if (actual === null) throw new Error(`no actual spend for ${JSON.stringify(over)}`)
  return actual
}

/** The routes over the composed use cases, with the actor a session would have put there. */
const NO_JOBS: ObservationJobs = {
  async request() {
    throw new Error('statistic jobs are not exercised here')
  },
  async get() {
    return null
  },
  async cancel() {
    return null
  },
}

function routesOf(queries: ObservationQueries, actor: Actor): Hono {
  const app = new Hono()
  const inject: MiddlewareHandler = async (c, next) => {
    c.set('actor', actor)
    await next()
  }
  app.use('*', inject)
  app.onError(errorHandler)
  mountObservabilityRoutes(app, { queries, jobs: NO_JOBS })
  return app
}

/** Cost and token classes, the numbers that add up across levels. */
const spendNumbers = (measures: Pick<ObservationMeasures, 'costNano' | 'tokens'>) => ({
  costNano: measures.costNano,
  ...measures.tokens,
})
const unitNumbers = (row: ObservationUnitRow) => ({ costNano: row.costNano, ...row.tokenClasses })
const addNumbers = (rows: readonly ReturnType<typeof spendNumbers>[]) =>
  rows.reduce(
    (sum, row) => ({
      costNano: sum.costNano + row.costNano,
      input: sum.input + row.input,
      cacheRead: sum.cacheRead + row.cacheRead,
      cacheWrite: sum.cacheWrite + row.cacheWrite,
      output: sum.output + row.output,
    }),
    { costNano: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  )
/** The rows of a breakdown (RFC-633 returns every row with no `rest` truncation). */
const rowsWithRest = (breakdown: ObservationBreakdown | undefined) =>
  (breakdown?.rows ?? []).map((row) => spendNumbers(row.measures))
const costsOf = (breakdown: ObservationBreakdown | undefined) =>
  Object.fromEntries((breakdown?.rows ?? []).map((row) => [row.key, row.measures.costNano]))
const roundsOf = (measures: ObservationMeasures, kind: string) =>
  measures.gates.find((gate) => gate.kind === kind)?.rounds ?? 0
const brief = (spend: ObservationSpend) => ({
  calls: spend.calls,
  tokens: observationTokenTotal(spend.tokens),
  costNano: spend.costNano,
})

const UNIT_TYPES = ['workflow', 'workgroup', 'agent', 'digital-employee', 'platform'] as const

describeEachProvider('RFC-630 observation through the composed read model', (harness) => {
  async function open(): Promise<ObservationQueries> {
    await seedWorld(harness.db)
    await projectObservationDatabase({
      db: harness.db,
      facts: observationFactsOf(harness.db, () => NOW),
      clock: () => NOW,
    })
    return composeObservation(harness.db, () => NOW).queries
  }

  test(
    'a call-node child counts only under its own capability, and everything = Σ types = Σ capabilities = Σ units',
    async () => {
      const queries = await open()
      const all = await summaryOf(queries, admin)
      // Each call once: the units' own calls and those that belong to no task.
      const expected = spendOf([...UNIT_CALLS, ...PLATFORM_CALLS.filter(inWindow)])
      expect(expected.costNano).toBe(6_250)
      expect(spendNumbers(all.totals)).toEqual(expected)
      expect(all.totals.units).toBe(17)
      expect(all.note).toMatchObject({ units: 17 })
      expect(costsOf(all.breakdowns.type)).toEqual({
        workflow: 4_290,
        workgroup: 500,
        agent: 400,
        'digital-employee': 300,
        platform: 760,
      })

      // The child counts under its own capability only; the parent lists what it spent.
      const parent = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-a' })
      const child = await summaryOf(queries, admin, { type: 'workgroup', capability: 'wg-1' })
      expect(parent.totals).toMatchObject({ units: 1, costNano: 1_140 })
      expect(child.totals).toMatchObject({ units: 1, costNano: 500 })
      expect(parent.invoked).toEqual({
        tasks: 1,
        tokens: 55,
        costNano: 500,
        unpriced: false,
        byStage: [{ stageKey: 'call', tasks: 1, tokens: 55, costNano: 500, unpriced: false }],
      })
      expect(parent.invoked?.costNano).toBe(child.totals.costNano)
      expect(costsOf(all.breakdowns.capability)).toMatchObject({
        'workflow:wf-a': 1_140,
        'workgroup:wg-1': 500,
      })

      // Every level adds up, for cost and each token class.
      const byType = all.breakdowns.type!
      expect(addNumbers(rowsWithRest(byType))).toEqual(spendNumbers(all.totals))
      const typeTotals: ReturnType<typeof spendNumbers>[] = []
      for (const type of UNIT_TYPES) {
        const scope = await summaryOf(queries, admin, { type })
        typeTotals.push(spendNumbers(scope.totals))
        const row = byType.rows.find((entry) => entry.key === type)!
        expect([type, spendNumbers(scope.totals)]).toEqual([type, spendNumbers(row.measures)])
        const capabilities = scope.breakdowns.capability!
        expect([type, addNumbers(rowsWithRest(capabilities))]).toEqual([
          type,
          spendNumbers(scope.totals),
        ])
        if (type === 'platform') continue
        for (const entry of capabilities.rows) {
          const id = entry.capability!.id
          const capability = await summaryOf(queries, admin, { type, capability: id })
          expect([id, spendNumbers(capability.totals)]).toEqual([id, spendNumbers(entry.measures)])
          const units = await unitsOf(queries, admin, { type, capability: id })
          expect(units.total).toBe(capability.totals.units)
          expect([id, addNumbers(units.items.map(unitNumbers))]).toEqual([
            id,
            spendNumbers(capability.totals),
          ])
        }
      }
      expect(addNumbers(typeTotals)).toEqual(spendNumbers(all.totals))
    },
    TEST_BUDGET_MS,
  )

  test(
    "a called workgroup's completion confirmation is counted in everything, once",
    async () => {
      const queries = await open()
      const all = await summaryOf(queries, admin)
      expect(roundsOf(all.totals, 'completion')).toBe(1)
      expect(all.gates.completion?.rounds).toBe(1)
      const typeRow = (key: string) => all.breakdowns.type!.rows.find((row) => row.key === key)!
      expect(roundsOf(typeRow('workgroup').measures, 'completion')).toBe(1)
      expect(roundsOf(typeRow('workflow').measures, 'completion')).toBe(0)

      // It is the workgroup's round: the workflow whose call node started it has none.
      const group = await summaryOf(queries, admin, { type: 'workgroup', capability: 'wg-1' })
      expect(roundsOf(group.totals, 'completion')).toBe(1)
      const parent = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-a' })
      expect(roundsOf(parent.totals, 'completion')).toBe(0)
      const parentView = await unitOf(queries, admin, 'workflow', 'P')
      expect(parentView.gateRounds.filter((round) => round.kind === 'completion')).toEqual([])
    },
    TEST_BUDGET_MS,
  )

  test(
    'a capability that calls itself: parent and child are its units, and every breakdown still adds up',
    async () => {
      const queries = await open()
      const nested = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-b' })
      expect(nested.totals).toMatchObject({ units: 2, costNano: 2_300 })
      expect(spendNumbers(nested.totals)).toEqual(
        spendOf(UNIT_CALLS.filter((call) => call.taskId === 'P2' || call.taskId === 'C2')),
      )
      // The child is a unit of this scope: the capability started nothing else.
      expect(nested.invoked).toBeNull()

      const stages = nested.breakdowns.stage!
      expect(
        addNumbers(
          stages.rows
            .filter((row) => row.stage?.parentKey == null)
            .map((row) => spendNumbers(row.measures)),
        ),
      ).toEqual(spendNumbers(nested.totals))
      for (const dimension of ['agent', 'model', 'cause', 'origin', 'owner', 'version'] as const)
        expect([dimension, addNumbers(rowsWithRest(nested.breakdowns[dimension]))]).toEqual([
          dimension,
          spendNumbers(nested.totals),
        ])
      // A call that used two models is split by model exactly.
      expect(costsOf(nested.breakdowns.model)).toEqual({
        'rt-1/sonnet': 1_800,
        'rt-1/haiku': 500,
      })

      const units = await unitsOf(queries, admin, { type: 'workflow', capability: 'wf-b' })
      expect(units.items.map((row) => [row.unitId, row.origin, row.costNano])).toEqual([
        ['C2', 'subtask', 300],
        ['P2', 'manual', 2_000],
      ])
    },
    TEST_BUDGET_MS,
  )

  test(
    'an agent capability: one stage, its question counted',
    async () => {
      const queries = await open()
      const agent = await summaryOf(queries, admin, { type: 'agent', capability: 'agent-helper' })
      expect(agent.scope.capability).toEqual({
        type: 'agent',
        id: 'agent-helper',
        name: 'Helper',
        deleted: false,
      })
      expect(agent.capability).toEqual({ kind: 'agent' })
      expect(agent.totals).toMatchObject({ units: 1, costNano: 400 })
      expect(agent.totals.clarify).toEqual({ units: 1, rounds: 1 })
      expect(roundsOf(agent.totals, 'clarify')).toBe(1)
      expect(agent.gates.clarify?.rounds).toBe(1)
      // One stage: no breakdown by stage and no filter on one.
      expect(agent.breakdowns.stage).toBeUndefined()
      await expect(
        queries.summary(
          admin,
          ObservationSummaryQuerySchema.parse({
            ...WINDOW,
            type: 'agent',
            capability: 'agent-helper',
            onlyKind: 'stage',
            only: 'agent',
          }),
        ),
      ).rejects.toMatchObject({ details: { reason: 'only-not-allowed' } })

      // The question is held on the agent's one stage.
      const unit = await unitOf(queries, admin, 'agent', 'AG')
      expect(unit.unit).toMatchObject({ type: 'agent', costNano: 400, status: 'succeeded' })
      expect(unit.timeline.map((stage) => stage.key)).toEqual(['agent'])
      expect(unit.gateRounds.map((round) => [round.kind, round.stageKey, round.inherited])).toEqual(
        [['clarify', 'agent', false]],
      )
      // The type sees the same unit.
      const agents = await summaryOf(queries, admin, { type: 'agent' })
      expect(agents.totals).toMatchObject({ units: 1, costNano: 400 })
    },
    TEST_BUDGET_MS,
  )

  test(
    'calls that belong to no task: their own summary, and their row in every dimension of everything',
    async () => {
      const queries = await open()
      const platform = await summaryOf(queries, admin, { type: 'platform' })
      expect(platform.totals).toMatchObject({ units: 0, calls: 51, costNano: 760 })
      expect(platform).toMatchObject({
        grain: 'part',
        runsAre: 'calls',
        notApplicable: { quality: 'platform', human: 'platform' },
        capability: null,
        hints: [],
      })
      expect(costsOf(platform.breakdowns.capability)).toEqual({
        'platform:memory-distill': 260,
        'platform:intent': 500,
      })
      const intent = await summaryOf(queries, admin, { type: 'platform', capability: 'intent' })
      expect(intent.totals).toMatchObject({ calls: 25, costNano: 500 })

      const all = await summaryOf(queries, admin)
      const row = (dimension: keyof ObservationSummary['breakdowns'], key: string) => {
        const found = all.breakdowns[dimension]?.rows.find((entry) => entry.key === key)
        if (found === undefined) throw new Error(`no ${dimension} row ${key}`)
        return found
      }
      expect(row('type', 'platform').measures).toMatchObject({ units: 0, calls: 51, costNano: 760 })
      expect(row('capability', 'platform:memory-distill')).toMatchObject({
        sub: 'platform',
        capability: { type: 'platform', id: 'memory-distill', name: null, deleted: false },
        measures: { units: 0, calls: 26, costNano: 260 },
      })
      expect(row('capability', 'platform:intent').measures).toMatchObject({
        calls: 25,
        costNano: 500,
      })
      expect(row('agent', '~aw-memory').measures).toMatchObject({ calls: 26, costNano: 260 })
      expect(row('agent', '~aw-intent').measures).toMatchObject({ calls: 25, costNano: 500 })
      expect(row('model', 'rt-sys/haiku').measures).toMatchObject({ calls: 51, costNano: 760 })
      // System work of the units (follow-ups, memory, the two sessions: 140) and the platform's.
      expect(row('cause', 'system').measures).toMatchObject({ calls: 5 + 51, costNano: 140 + 760 })
      expect(costsOf(all.breakdowns.system)).toEqual({
        'clarify-followup': 80,
        'commit-push': 20,
        intent: 500,
        'memory-distill': 30 + 260,
        'merge-resolve': 10,
      })
      expect(row('origin', 'platform').measures).toMatchObject({ units: 0, costNano: 760 })
      expect(row('owner', 'platform').measures).toMatchObject({ units: 0, costNano: 760 })
      expect(row('owner', 'platform').userId).toBeUndefined()

      // With those rows every dimension adds up to the totals; the system kinds to system work.
      for (const dimension of [
        'type',
        'capability',
        'agent',
        'model',
        'cause',
        'origin',
        'owner',
      ] as const)
        expect([dimension, addNumbers(rowsWithRest(all.breakdowns[dimension]))]).toEqual([
          dimension,
          spendNumbers(all.totals),
        ])
      expect(addNumbers(rowsWithRest(all.breakdowns.system))).toEqual(
        spendNumbers(row('cause', 'system').measures),
      )
    },
    TEST_BUDGET_MS,
  )

  test(
    'actual spend: totals by call time, the part of units that started earlier, deleted and retired tasks in everything only',
    async () => {
      const queries = await open()
      const actual = await actualOf(queries, admin)
      const inside = ALL_CALLS.filter(inWindow)
      expect(brief(actual.totals)).toEqual({
        calls: inside.length,
        tokens: inside.reduce((sum, call) => sum + tokensOfCall(call), 0),
        costNano: inside.reduce((sum, call) => sum + costOfCall(call), 0),
      })
      expect(brief(actual.totals)).toMatchObject({ calls: 77, costNano: 6_510 })
      expect(actual.totals.failedCalls).toBe(1)
      // E1 started ten days before the window; only its call inside the window counts.
      expect(actual.earlier).toEqual({ units: 1, tokens: 6, costNano: 60 })
      // The deleted task, the retired kind and the host of an agent action: in the totals.
      expect(actual.detached).toEqual({ calls: 3, tokens: 5 + 7 + 8, costNano: 50 + 70 + 80 })
      expect(actual.bucket).toBe('day')
      expect(actual.buckets).toHaveLength(7)
      expect(spendOfBuckets(actual.buckets)).toEqual(actual.totals)

      // One type: no detached part and no platform calls; the earlier unit is still there.
      const flows = await actualOf(queries, admin, { type: 'workflow' })
      expect(flows.detached).toBeNull()
      expect(brief(flows.totals)).toMatchObject({ costNano: 4_290 + 60 })
      expect(flows.earlier).toEqual({ units: 1, tokens: 6, costNano: 60 })
      // The case's spend is its internal host task's.
      const employee = await actualOf(queries, admin, {
        type: 'digital-employee',
        capability: 'emp-1',
      })
      expect(brief(employee.totals)).toEqual({ calls: 1, tokens: 33, costNano: 300 })
    },
    TEST_BUDGET_MS,
  )

  test(
    'a digital employee that uses a workflow as a tool: the tool task counts under the workflow, the case waits on it',
    async () => {
      const queries = await open()
      const tool = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-tool' })
      expect(tool.totals).toMatchObject({ units: 1, costNano: 700 })
      expect(roundsOf(tool.totals, 'review')).toBe(1)
      expect(costsOf(tool.breakdowns.origin)).toEqual({ 'digital-employee': 700 })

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
      // The internal host task is folded into the case; the tool task is not.
      expect(employee.totals).toMatchObject({ units: 1, costNano: 300 })
      expect(roundsOf(employee.totals, 'review')).toBe(0)
      expect(employee.invoked).toEqual({
        tasks: 1,
        tokens: 77,
        costNano: 700,
        unpriced: false,
        byStage: [{ stageKey: 'implement', tasks: 1, tokens: 77, costNano: 700, unpriced: false }],
      })
      // The case waited 30 minutes on the tool's review.
      expect(employee.totals.time).toMatchObject({ sample: 1, waitMs: 30 * MINUTE })
      const cases = await unitsOf(queries, admin, { type: 'digital-employee' })
      expect(
        cases.items.map((row) => [row.unitId, row.taskId, row.costNano, row.leadMs, row.waits]),
      ).toEqual([['K1', null, 300, 6 * HOUR, [{ kind: 'review', ms: 30 * MINUTE }]]])

      // The internal host task is no unit of its own anywhere.
      const scopes = await queries.scopes(admin, ObservationScopesQuerySchema.parse(WINDOW))
      const types = Object.fromEntries(scopes.types.map((entry) => [entry.type, entry]))
      expect(types['digital-employee']!.units).toBe(1)
      expect(types.workflow!.units).toBe(14)
      expect(
        types.workflow!.capabilities.map((entry) => [entry.id, entry.name, entry.units]),
      ).toEqual([
        ['wf-l1', 'Loop one', 5],
        ['wf-l2', 'Loop two', 5],
        ['wf-b', 'Flow B', 2],
        ['wf-a', 'Flow A', 1],
        ['wf-tool', 'Tool flow', 1],
      ])
      const allUnits = await unitsOf(queries, admin)
      expect(allUnits.items.map((row) => row.unitId)).not.toContain('H1')
      expect(allUnits.total).toBe(17)

      // The unit route: the internal host task points at its case; the tool task is a workflow unit.
      const app = routesOf(queries, admin)
      const host = await app.request('/api/observability/units/workflow/H1')
      expect(host.status).toBe(409)
      expect(await host.json()).toMatchObject({
        ok: false,
        code: OBSERVATION_HOST_TASK_CODE,
        details: { type: 'digital-employee', unitId: 'K1' },
      })
      const hostCalls = await app.request('/api/observability/units/workflow/H1/calls')
      expect(hostCalls.status).toBe(409)
      const toolTask = await app.request('/api/observability/units/workflow/T1')
      expect(toolTask.status).toBe(200)
      expect(((await toolTask.json()) as ObservationUnitDetail).unit).toMatchObject({
        unitId: 'T1',
        type: 'workflow',
        origin: 'digital-employee',
        costNano: 700,
      })
      const theCase = await app.request('/api/observability/units/digital-employee/K1')
      expect(theCase.status).toBe(200)
      expect(((await theCase.json()) as ObservationUnitDetail).unit).toMatchObject({
        unitId: 'K1',
        costNano: 300,
      })
      // The host of an agent action belongs to no case: no unit, like one that does not exist.
      const action = await app.request('/api/observability/units/workflow/H-act')
      expect(action.status).toBe(404)
      expect(await action.json()).toMatchObject({ ok: false, code: OBSERVATION_NOT_FOUND_CODE })
    },
    TEST_BUDGET_MS,
  )

  test(
    "the stage row of a call node carries what the started task spent, outside the parent's own cost",
    async () => {
      const queries = await open()
      const parent = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-a' })
      const child = await summaryOf(queries, admin, { type: 'workgroup', capability: 'wg-1' })
      const callRow = parent.breakdowns.stage!.rows.find((row) => row.key === 'call')!
      expect(callRow.label).toBe('Hand over')
      expect(callRow.measures.costNano).toBe(0)
      expect(callRow.invoked).toEqual({ tasks: 1, tokens: 55, costNano: 500, unpriced: false })
      expect(callRow.invoked?.costNano).toBe(child.totals.costNano)
      // The stage rows add up to the parent's own cost: the started task is not in them.
      expect(
        Object.fromEntries(
          parent.breakdowns
            .stage!.rows.filter((row) => row.measures.costNano > 0)
            .map((row) => [row.key, row.measures.costNano]),
        ),
      ).toEqual({
        design: 1_000,
        ask: 80,
        'system:commit-push': 20,
        'system:merge-resolve': 10,
        'system:other': 30,
      })

      // The parent's own view says the same, and names the child.
      const unit = await unitOf(queries, admin, 'workflow', 'P')
      expect(unit.totals.costNano).toBe(1_140)
      expect(unit.invoked).toMatchObject({
        tasks: 1,
        tokens: 55,
        costNano: 500,
        byStage: [{ stageKey: 'call', tasks: 1, tokens: 55, costNano: 500, unpriced: false }],
        units: [
          {
            type: 'workgroup',
            id: 'C',
            name: 'task C',
            capabilityName: 'Squad',
            tokens: 55,
            costNano: 500,
            unpriced: false,
          },
        ],
      })
      expect(unit.breakdowns.stage!.rows.find((row) => row.key === 'call')!.invoked).toEqual({
        tasks: 1,
        tokens: 55,
        costNano: 500,
        unpriced: false,
      })
      expect(unit.timeline.find((stage) => stage.key === 'call')!.children).toEqual([
        { type: 'workgroup', id: 'C', name: 'task C' },
      ])
    },
    TEST_BUDGET_MS,
  )

  test(
    'two workflows in one scope each use their own definition: loop limit and stage names',
    async () => {
      const queries = await open()
      const flows = await summaryOf(queries, admin, { type: 'workflow' })
      // wf-l1's loops end at their limit of 2; wf-l2's run the same 2 rounds below a limit of 4.
      expect(
        flows.hints
          .filter((hint) => hint.id === 'loop-capped')
          .map((hint) => [hint.capability?.id, hint.params.stageKey, hint.params.rate]),
      ).toEqual([['wf-l1', 'loop', 1]])
      // Outside its capability the hint still names the stage as wf-l1's own definition does.
      expect(flows.hints.find((hint) => hint.id === 'loop-capped')?.stage).toMatchObject({
        key: 'loop',
        label: 'Loop one',
      })
      const one = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-l1' })
      const two = await summaryOf(queries, admin, { type: 'workflow', capability: 'wf-l2' })
      expect(one.hints.filter((hint) => hint.id === 'loop-capped')).toHaveLength(1)
      expect(two.hints.filter((hint) => hint.id === 'loop-capped')).toEqual([])
      const loopOf = (summary: ObservationSummary) =>
        (summary.capability as ProcessWorkflowSummary).stages.find((row) => row.key === 'loop')
      expect(loopOf(one)).toMatchObject({
        label: 'Loop one',
        loop: { maxIterations: 2, capRate: 1, roundsMean: 2 },
      })
      expect(loopOf(two)).toMatchObject({
        label: 'Loop two',
        loop: { maxIterations: 4, capRate: 0, roundsMean: 2 },
      })

      // One agent's calls across both, each named by its own workflow's stage.
      const calls = await callsOf(queries, admin, {
        type: 'workflow',
        onlyKind: 'agent',
        only: 'agent-looper',
      })
      expect(calls.total).toBe(10)
      expect(
        calls.items
          .map((row) => [row.unit?.id, row.stageKey, row.stageLabel])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual(
        LOOP_UNITS.map((unit) => [
          unit.id,
          'work',
          unit.flow === 'wf-l1' ? 'Work one' : 'Work two',
        ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      )
    },
    TEST_BUDGET_MS,
  )

  test(
    'right now: a running parent and its child waiting for review are one running and one waiting, the round listed once',
    async () => {
      const queries = await open()
      const live = await liveOf(queries, admin)
      // P-live and the queued Q-1 run; C-live waits; I-1 is interrupted.
      expect(live.counts).toEqual({ running: 2, waiting: 1, interrupted: 1, openAlerts: 2 })
      expect(live.waiting.items).toHaveLength(1)
      expect(live.waiting.total).toBe(1)
      expect(live.waiting.items).toMatchObject([
        {
          unit: { type: 'workflow', id: 'C-live', name: 'task C-live' },
          capability: { type: 'workflow', id: 'wf-review', name: 'Review flow', deleted: false },
          stageKey: 'check',
          stageLabel: 'Check',
          kind: 'review',
          ordinal: 1,
          since: LIVE_REVIEW_OPENED,
          handlerUserId: ALICE,
        },
      ])
      expect(live.longestWaitMs).toBe(NOW - LIVE_REVIEW_OPENED)
      // The parent holds the round as inherited (waiting time only), never as one of its own.
      const parent = await unitOf(queries, admin, 'workflow', 'P-live')
      expect(parent.unit).toMatchObject({ status: 'active', waiting: false })
      expect(
        parent.gateRounds.map((round) => [round.kind, round.inherited, round.child?.id ?? null]),
      ).toEqual([['review', true, 'C-live']])

      // The lists are the same units.
      const running = await unitsOf(queries, admin, { status: 'running' })
      const waiting = await unitsOf(queries, admin, { status: 'waiting' })
      const interrupted = await unitsOf(queries, admin, { status: 'interrupted' })
      expect(running.items.map((row) => row.unitId)).toEqual(['Q-1', 'P-live'])
      expect(waiting.items.map((row) => [row.unitId, row.waiting])).toEqual([['C-live', true]])
      expect(interrupted.items.map((row) => [row.unitId, row.status])).toEqual([
        ['I-1', 'interrupted'],
      ])
      expect([running.total, waiting.total, interrupted.total]).toEqual([
        live.counts.running,
        live.counts.waiting,
        live.counts.interrupted,
      ])

      // Unresolved alerts with their total; the resolved one is in the window's summary.
      expect(live.alerts.items.map((alert) => [alert.id, alert.unit.id]).sort()).toEqual([
        ['al-open-1', 'P-live'],
        ['al-open-2', 'I-1'],
      ])
      expect(live.alerts.items).toHaveLength(live.counts.openAlerts)
      expect(live.alerts.total).toBe(live.counts.openAlerts)
      const all = await summaryOf(queries, admin)
      expect(all.resolvedAlerts.items.map((alert) => [alert.id, alert.unit.id])).toEqual([
        ['al-resolved', 'P'],
      ])
      // One capability: its own open units only.
      const reviewFlow = await liveOf(queries, admin, { type: 'workflow', capability: 'wf-review' })
      expect(reviewFlow.counts).toEqual({ running: 0, waiting: 1, interrupted: 0, openAlerts: 0 })
    },
    TEST_BUDGET_MS,
  )

  test(
    'call tables: each lists exactly the calls its summary counts',
    async () => {
      const queries = await open()
      const ids = (page: ObservationCallPage) => page.items.map((row) => row.id).sort()

      // A question stage holds the follow-up calls placed on it by time.
      const ask = { type: 'workflow', capability: 'wf-a', onlyKind: 'stage', only: 'ask' }
      const askSummary = await summaryOf(queries, admin, ask)
      const askCalls = await callsOf(queries, admin, ask)
      expect(askSummary.totals.calls).toBe(2)
      expect(askCalls.total).toBe(askSummary.totals.calls)
      expect(ids(askCalls)).toEqual(['c-p-fu1', 'c-p-fu2'])
      expect(askCalls.items.map((row) => [row.stageKey, row.cause])).toEqual([
        ['ask', 'system'],
        ['ask', 'system'],
      ])

      // System work: calls without a node run and the platform's own sessions.
      const system = { type: 'workflow', capability: 'wf-a', onlyKind: 'cause', only: 'system' }
      const systemSummary = await summaryOf(queries, admin, system)
      const systemCalls = await callsOf(queries, admin, system)
      expect(systemSummary.totals.calls).toBe(5)
      expect(systemCalls.total).toBe(systemSummary.totals.calls)
      expect(ids(systemCalls)).toEqual([
        'c-p-commit',
        'c-p-fu1',
        'c-p-fu2',
        'c-p-memory',
        'c-p-merge',
      ])
      const place = Object.fromEntries(
        systemCalls.items.map((row) => [row.id, [row.nodeRunId, row.stageKey, row.cause]]),
      )
      expect(place['c-p-memory']).toEqual([null, 'system:other', 'system'])
      expect(place['c-p-commit']).toEqual(['p-commit', 'system:commit-push', 'system'])
      expect(place['c-p-merge']).toEqual(['p-merge', 'system:merge-resolve', 'system'])

      // The stage of other system work holds the memory extraction, which has no node run
      // (implementation gate, finding A1); each session's kind holds its session.
      const other = {
        type: 'workflow',
        capability: 'wf-a',
        onlyKind: 'stage',
        only: 'system:other',
      }
      const otherCalls = await callsOf(queries, admin, other)
      expect(ids(otherCalls)).toEqual(['c-p-memory'])
      expect(otherCalls.total).toBe((await summaryOf(queries, admin, other)).totals.calls)
      for (const [kind, id] of [
        ['commit-push', 'c-p-commit'],
        ['merge-resolve', 'c-p-merge'],
        ['memory-distill', 'c-p-memory'],
      ] as const) {
        const scope = { type: 'workflow', capability: 'wf-a', onlyKind: 'system', only: kind }
        const kindCalls = await callsOf(queries, admin, scope)
        expect([kind, ids(kindCalls)]).toEqual([kind, [id]])
        expect([kind, kindCalls.total]).toEqual([
          kind,
          (await summaryOf(queries, admin, scope)).totals.calls,
        ])
      }

      // Everything: the platform's calls are system work too.
      const everything = { onlyKind: 'cause', only: 'system' }
      const everythingSummary = await summaryOf(queries, admin, everything)
      const firstPage = await callsOf(queries, admin, everything)
      const secondPage = await callsOf(queries, admin, { ...everything, page: 2 })
      expect(everythingSummary.totals.calls).toBe(5 + 51)
      expect(firstPage).toMatchObject({ total: 56 })
      expect(firstPage.items).toHaveLength(firstPage.pageSize)
      expect(secondPage.items).toHaveLength(56 - firstPage.pageSize)
      expect(new Set([...firstPage.items, ...secondPage.items].map((row) => row.id)).size).toBe(56)

      // Calls that belong to no task page with their total.
      const platformSummary = await summaryOf(queries, admin, { type: 'platform' })
      const platformFirst = await callsOf(queries, admin, { type: 'platform' })
      const platformSecond = await callsOf(queries, admin, { type: 'platform', page: 2 })
      expect(platformFirst).toMatchObject({ total: 51, page: 1 })
      expect(platformFirst.total).toBe(platformSummary.totals.calls)
      expect(platformFirst.items).toHaveLength(platformFirst.pageSize)
      expect(platformSecond).toMatchObject({ total: 51, page: 2 })
      expect(platformSecond.items).toHaveLength(51 - platformFirst.pageSize)
      const listed = [...platformFirst.items, ...platformSecond.items]
      expect(new Set(listed.map((row) => row.id)).size).toBe(51)
      expect(listed.every((row) => row.unit === null && row.cause === 'system')).toBe(true)
      // Newest first.
      expect(platformFirst.items[0]!.id).toBe('pl-50')
    },
    TEST_BUDGET_MS,
  )

  test(
    'one unit seen three ways — in the list, on its own, broken down by cost — has the same lead time, cost and status',
    async () => {
      const queries = await open()
      const shape = (row: ObservationUnitRow) => ({
        status: row.status,
        outcome: row.outcome,
        leadMs: row.leadMs,
        autoMs: row.autoMs,
        costNano: row.costNano,
        tokens: row.tokens,
      })
      for (const [type, id, lead, cost] of [
        ['workflow', 'P', 5 * HOUR, 1_140],
        ['digital-employee', 'K1', 6 * HOUR, 300],
      ] as const) {
        const listed = (await unitsOf(queries, admin)).items.find((row) => row.unitId === id)!
        const own = await unitOf(queries, admin, type, id)
        const byCost = (await unitsOf(queries, admin, { sort: 'cost' })).items.find(
          (row) => row.unitId === id,
        )!
        expect([id, shape(listed)]).toEqual([id, shape(own.unit)])
        expect([id, shape(byCost)]).toEqual([id, shape(own.unit)])
        expect(shape(own.unit)).toMatchObject({ status: 'succeeded', leadMs: lead, costNano: cost })
        expect(own.totals.costNano).toBe(cost)
      }
      // The cost order is the order of the units' own cost.
      const byCost = await unitsOf(queries, admin, { sort: 'cost' })
      expect(byCost.items.slice(0, 3).map((row) => [row.unitId, row.costNano])).toEqual([
        ['P2', 2_000],
        ['P', 1_140],
        ['T1', 700],
      ])
    },
    TEST_BUDGET_MS,
  )

  test(
    'a member sees only its own units in every use case, and no per-person field anywhere',
    async () => {
      const queries = await open()
      const mine = new Set(['P', 'C', 'AG', 'K1', 'T1', 'L1-0', 'L1-1', 'L1-2', 'L1-3', 'L1-4'])

      const scopes = await queries.scopes(alice, ObservationScopesQuerySchema.parse(WINDOW))
      expect(scopes.viewerScope).toBe('own')
      expect(Object.fromEntries(scopes.types.map((entry) => [entry.type, entry.units]))).toEqual({
        workflow: 7,
        workgroup: 1,
        agent: 1,
        'digital-employee': 1,
        platform: 11,
      })

      const summary = await summaryOf(queries, alice)
      expect(summary.viewerScope).toBe('own')
      expect(summary.totals).toMatchObject({ units: 10, costNano: 3_090 + 160 })
      expect(summary.breakdowns.owner).toBeUndefined()
      expect(summary.gates.people).toBeNull()
      expect(summary.identities).toEqual([])
      await expect(
        queries.summary(
          alice,
          ObservationSummaryQuerySchema.parse({ ...WINDOW, onlyKind: 'owner', only: ALICE }),
        ),
      ).rejects.toMatchObject({ details: { reason: 'only-not-allowed' } })

      const units = await unitsOf(queries, alice)
      expect(new Set(units.items.map((row) => row.unitId))).toEqual(mine)
      expect(units.items.every((row) => row.ownerUserId === null)).toBe(true)
      expect(units.identities).toEqual([])

      const sonnet = { onlyKind: 'model', only: 'rt-1/sonnet' }
      const calls = await callsOf(queries, alice, sonnet)
      expect(calls.total).toBe(12)
      expect(calls.items.every((row) => row.unit !== null && mine.has(row.unit.id))).toBe(true)
      expect(calls.identities).toEqual([])
      expect((await callsOf(queries, admin, sonnet)).total).toBe(19)

      const own = await unitOf(queries, alice, 'workflow', 'P')
      expect(own.unit.ownerUserId).toBeNull()
      expect(own.gateRounds.length).toBeGreaterThan(0)
      expect(own.gateRounds.every((round) => round.deciderUserId === null)).toBe(true)
      expect(own.operations.map((row) => [row.action, row.actorUserId])).toEqual([
        ['task.resume', null],
      ])
      expect(own.identities).toEqual([])
      expect(await queries.unit(alice, { type: 'workflow', unitId: 'P2' }, {})).toBeNull()
      expect(
        await queries.unitCalls(alice, { type: 'workflow', unitId: 'P' }, { page: 1 }),
      ).toMatchObject({ total: 6 })
      expect(
        await queries.unitCalls(alice, { type: 'workflow', unitId: 'P2' }, { page: 1 }),
      ).toBeNull()

      const live = await liveOf(queries, alice)
      expect(live.counts).toEqual({ running: 1, waiting: 1, interrupted: 0, openAlerts: 1 })
      expect(live.waiting.items.map((row) => [row.unit.id, row.handlerUserId])).toEqual([
        ['C-live', null],
      ])
      expect(live.alerts.items.map((alert) => alert.id)).toEqual(['al-open-1'])
      expect(live.identities).toEqual([])

      const actual = await actualOf(queries, alice)
      // Her units, her non-unit action host, and the task-less calls she started; deleted tasks
      // leave tombstones without viewers and are visible only to `tasks:read:all` (RFC-633 §7.2/§8.8).
      expect(actual.totals.costNano).toBe(3_090 + 80 + 160)
      expect(actual.identities).toEqual([])

      // The account that may read every task sees who did what.
      const everything = await summaryOf(queries, admin)
      expect(
        everything.breakdowns.owner!.rows.map((row) => [row.key, row.userId ?? null]).sort(),
      ).toEqual([
        ['platform', null],
        [ALICE, ALICE],
        [BOB, BOB],
      ])
      expect(everything.identities.map((identity) => identity.id).sort()).toEqual([ALICE, BOB])
      const seen = await unitOf(queries, admin, 'workflow', 'P')
      expect(seen.unit.ownerUserId).toBe(ALICE)
      expect(seen.gateRounds.map((round) => round.deciderUserId)).toEqual([ALICE])
      expect(seen.operations.map((row) => row.actorUserId)).toEqual([ALICE])
      expect(seen.identities.map((identity) => identity.id)).toEqual([ALICE])
      expect((await liveOf(queries, admin)).waiting.items[0]!.handlerUserId).toBe(ALICE)
    },
    TEST_BUDGET_MS,
  )
})

describe('RFC-630 assembled observation world', () => {
  test('the seeded calls add up to the totals the tests rely on', () => {
    expect(spendOf(UNIT_CALLS).costNano).toBe(5_490)
    expect(spendOf(PLATFORM_CALLS.filter(inWindow)).costNano).toBe(760)
    expect(ALL_CALLS.filter(inWindow)).toHaveLength(77)
    expect(
      spendOf(PLATFORM_CALLS.filter((call) => inWindow(call) && call.ownerUserId === ALICE))
        .costNano,
    ).toBe(160)
  })
})
