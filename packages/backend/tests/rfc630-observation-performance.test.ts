// RFC-630 design §12 / §13.1 "性能", proposal AC-18
// (design/RFC-630-observability-scope-aspect-navigation) — the observation read model at its limit,
// on SQLite: a scope of 2,000 units (the summary's unit limit) summarized within 2 s, and "right
// now" of every unit within 1 s. Those two budgets are asserted on request (`AW_PERF_STRICT=1`,
// the acceptance run); every run asserts that the summary's time grows with the units and not
// with their square, which is what would break the budgets as data grows.
//
// The fixture: 2,000 units started in the last 30 days across the four unit types — 1,000
// workflow tasks (400 of them of one workflow, the largest capability), 400 workgroup tasks, 300
// agent tasks, 300 digital-employee cases of three rounds each (900 internal host tasks) — with
// node runs, review rounds, completion confirmations, calls with model rows (one in four calls of a
// workflow task used two models), task-less calls, alerts, and a few hundred units that have not
// ended (running, waiting for a review, interrupted, open cases). It is written with bulk inserts
// inside transactions, in the shapes the writers leave (task creation's aggregate split, history
// node runs, the recorder's call rows), so building it takes seconds.
//
// The unit list sorted by cost is measured too (design §14 item 2): it needs the cost of every
// unit of the scope before it can cut a page, so it is the list's most expensive order.
//
// Measured after one warm-up call of each: the median of three reads. The test itself has a
// generous time budget for a loaded machine; the assertions are the proposal's budgets, and the
// measured times are printed so the delivery plan can record them.
import { expect, test } from 'bun:test'
import { getTableColumns, type Table } from 'drizzle-orm'
import {
  ObservationLiveQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  type RerunCause,
} from '@agent-workflow/shared'
import { splitTaskCreation } from '@/modules/task-execution/domain/taskCreation'
import { taskDefinitionOrigin, type TaskSubject } from '@/modules/task-execution/domain/taskSubject'
import type { DatabaseSession } from '@/platform/persistence/databaseTransaction'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type { PersistenceInsertValues } from '@/platform/persistence/singleInsert'
import { taskRepositoryNodePaths } from '@/modules/task-execution/domain/taskRepository'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixtureIdentity } from './helpers/model/identity'
import { projectObservationDatabase } from './helpers/statisticsProjection'
import {
  DAY,
  HOUR,
  MINUTE,
  alertRowOf,
  callRowsOf,
  caseRowOf,
  composeObservation,
  observationFactsOf,
  observer,
  reviewVersionRowOf,
  roundRowOf,
  seedEmployee,
  seedUsers,
  seedWorkflow,
  workflowDefinitionJson,
  workgroupConfigJson,
  type SeedCall,
} from './helpers/observationSeed'

/** Seeding, the warm-up reads and the measured ones; generous for a loaded machine. */
const TEST_BUDGET_MS = 300_000
/**
 * proposal AC-18, in milliseconds on this machine. Wall-clock budgets are asserted only when
 * `AW_PERF_STRICT=1` (the acceptance run recorded in the delivery plan): on a shared runner
 * they would mix "how the read model scales" with "how busy this machine is right now" and
 * fail now and then for the second reason (docs/dev-gotchas.md). What every run asserts is
 * the scaling itself, below.
 */
const SUMMARY_BUDGET_MS = 2_000
const LIVE_BUDGET_MS = 1_000
const STRICT = process.env.AW_PERF_STRICT === '1'
const MEASURED_RUNS = STRICT ? 3 : 1
/**
 * The scaling guard: the summary of the whole window (2,000 units) against the summary of its
 * last quarter (about 500 units of the same mix). A read model that is linear in the units
 * takes about four times as long, a quadratic one about sixteen; the limit is the geometric
 * middle. The two are measured in turn, so a slow stretch of the machine hits both, and each
 * takes the fastest of its rounds, which a pause can only raise.
 */
const SCALING_ROUNDS = 5
const SCALING_LIMIT = 8

const NOW = Date.UTC(2026, 10, 27, 12)
const WINDOW = { from: NOW - 30 * DAY, to: NOW } as const

const ADMIN = 'perf-admin'
const OWNERS = Array.from({ length: 10 }, (_, index) => `perf-owner-${index}`)
const BENCHMARK_UNITS = 2_000
const UNITS = { workflow: 1_000, workgroup: 400, agent: 300, cases: 300 } as const
const LARGEST_WORKFLOW_UNITS = 400
const ROUNDS_PER_CASE = 3
const PLATFORM_CALLS = 300

const PERF_FLOW = workflowDefinitionJson([
  { id: 'n1', kind: 'agent-single', title: 'Plan', agentId: 'agent-plan' },
  { id: 'n2', kind: 'agent-single', title: 'Design', agentId: 'agent-design' },
  { id: 'n3', kind: 'agent-single', title: 'Build', agentId: 'agent-build' },
  { id: 'n4', kind: 'agent-single', title: 'Write up', agentId: 'agent-write' },
  { id: 'rv', kind: 'review', title: 'Review' },
])
const WORKFLOW_IDS = Array.from({ length: 8 }, (_, index) => `wf-perf-${index}`)
const WORKGROUP_IDS = Array.from({ length: 4 }, (_, index) => `wg-perf-${index}`)
const AGENT_IDS = Array.from({ length: 5 }, (_, index) => `agent-perf-${index}`)
const EMPLOYEE_IDS = Array.from({ length: 3 }, (_, index) => `emp-perf-${index}`)

type TaskStatus = 'done' | 'failed' | 'running' | 'awaiting_review' | 'interrupted'

interface PerfTask {
  readonly id: string
  readonly subject: TaskSubject
  readonly status: TaskStatus
  readonly startedAt: number
  readonly finishedAt: number | null
  readonly ownerUserId: string
  readonly snapshot: string
  readonly workgroupConfig: string | null
  readonly roundId: string | null
  readonly caseId: string | null
}

type NodeRunRow = PersistenceInsertValues<PersistenceTables['nodeRuns']>

/**
 * Every unit's start, spread over the window: the index-th of 2,000. The last ones start three
 * hours before now, so everything they did (a case's three rounds take under three hours) has
 * happened by then.
 */
const startOf = (index: number) =>
  WINDOW.from + HOUR + Math.floor((index * (WINDOW.to - WINDOW.from - 4 * HOUR)) / 2_000)

/**
 * The slot of the index-th unit of a type that has `count` units: every type is spread evenly
 * over the whole window, so any part of the window holds the same mix of types.
 */
const slotOf = (index: number, count: number) => Math.floor((index * 2_000) / count)

const ownerOf = (index: number) => OWNERS[index % OWNERS.length]!

function workflowStatus(index: number): TaskStatus {
  if (index % 10 === 3) return 'running'
  if (index % 25 === 7) return 'awaiting_review'
  if (index % 50 === 11) return 'interrupted'
  if (index % 40 === 5) return 'failed'
  return 'done'
}

const ended = (status: TaskStatus) => status === 'done' || status === 'failed'

interface Fixture {
  readonly tasks: PerfTask[]
  readonly runs: NodeRunRow[]
  readonly versions: ReturnType<typeof reviewVersionRowOf>[]
  readonly calls: SeedCall[]
  readonly cases: ReturnType<typeof caseRowOf>[]
  readonly rounds: ReturnType<typeof roundRowOf>[]
  readonly alerts: ReturnType<typeof alertRowOf>[]
  /** Units that have not ended and are not interrupted; and the interrupted ones. */
  readonly open: number
  readonly interrupted: number
}

/** The whole fixture as rows, before anything is written. */
function fixtureOf(): Fixture {
  const tasks: PerfTask[] = []
  const runs: NodeRunRow[] = []
  const versions: ReturnType<typeof reviewVersionRowOf>[] = []
  const calls: SeedCall[] = []
  const cases: ReturnType<typeof caseRowOf>[] = []
  const rounds: ReturnType<typeof roundRowOf>[] = []
  const alerts: ReturnType<typeof alertRowOf>[] = []
  let open = 0
  let interrupted = 0
  /** The next attempt index of each (task, node, shard) slot. */
  const attempts = new Map<string, number>()

  const run = (
    taskId: string,
    seq: number,
    nodeId: string,
    status: NodeRunRow['status'],
    startedAt: number,
    finishedAt: number | null,
    extra: Partial<NodeRunRow> = {},
  ): string => {
    const id = `${taskId}-r${seq}`
    // An ordinary executable run, as the daemon mints one: a role and a canonical slot derived
    // from its node, and its attempt index on that slot (a retry of the same node is the next).
    const shardKey = (extra.shardKey as string | null | undefined) ?? null
    const slot = `${taskId}\u0000${nodeId}\u0000${shardKey ?? ''}`
    const attemptIndex = attempts.get(slot) ?? 0
    attempts.set(slot, attemptIndex + 1)
    const identity = nodeRunFixtureIdentity({
      id,
      taskId,
      nodeId,
      parentNodeRunId: null,
      containerRunId: null,
      iteration: 0,
      shardKey,
      rerunCause: (extra.rerunCause as RerunCause | null | undefined) ?? null,
      wrapperProgressJson: null,
    })
    runs.push({
      id,
      taskId,
      nodeId,
      seq,
      generationSeq: 0,
      status,
      startedAt,
      finishedAt,
      ...identity,
      attemptIndex,
      scopePath: '',
      recordMode: 'executable',
      provenanceQuality: 'recorded',
      envelopeNonce: `fixture:${id}`,
      ...extra,
    })
    return id
  }
  const call = (
    taskId: string,
    nodeRunId: string | null,
    index: number,
    startedAt: number,
    agentId: string,
    running: boolean,
    twoModels: boolean,
  ) => {
    calls.push({
      id: `${taskId}-c${index}`,
      taskId,
      nodeRunId,
      startedAt,
      durationMs: 4 * MINUTE,
      agentId,
      agentName: agentId,
      status: running ? 'running' : 'done',
      models: running
        ? []
        : twoModels
          ? [
              { model: 'sonnet', input: 1_200, output: 300, cacheRead: 4_000, costNano: 9_000 },
              { model: 'haiku', input: 400, output: 50, costNano: 600 },
            ]
          : [{ model: 'sonnet', input: 900, output: 200, cacheRead: 2_500, costNano: 6_000 }],
    })
  }

  // Workflow tasks: four agent nodes and a review; a failed one retried its third node.
  for (let index = 0; index < UNITS.workflow; index++) {
    const id = `wf-task-${index}`
    const status = workflowStatus(index)
    const startedAt = startOf(slotOf(index, UNITS.workflow))
    const flow = index < LARGEST_WORKFLOW_UNITS ? WORKFLOW_IDS[0]! : WORKFLOW_IDS[1 + (index % 7)]!
    tasks.push({
      id,
      subject: { kind: 'workflow', sourceId: flow },
      status,
      startedAt,
      finishedAt: ended(status) ? startedAt + 2 * HOUR : null,
      ownerUserId: ownerOf(index),
      snapshot: PERF_FLOW,
      workgroupConfig: null,
      roundId: null,
      caseId: null,
    })
    if (status === 'interrupted') interrupted++
    else if (!ended(status)) open++
    let seq = 0
    for (const [position, node] of ['n1', 'n2', 'n3', 'n4'].entries()) {
      const at = startedAt + position * 15 * MINUTE
      const last = position === 3
      const runningHere = status === 'running' && last
      const failsHere = status === 'failed' && node === 'n3'
      const runId = run(
        id,
        ++seq,
        node,
        runningHere
          ? 'running'
          : failsHere
            ? 'failed'
            : status === 'interrupted' && last
              ? 'interrupted'
              : 'done',
        at,
        runningHere ? null : at + 10 * MINUTE,
        failsHere ? { failureCode: 'timeout' } : {},
      )
      call(id, runId, position, at, `agent-${node}`, runningHere, position === 1)
      if (failsHere) {
        const retry = run(id, ++seq, node, 'done', at + 11 * MINUTE, at + 14 * MINUTE, {
          rerunCause: 'process-retry',
        })
        call(id, retry, 10 + position, at + 11 * MINUTE, `agent-${node}`, false, false)
      }
    }
    if (status === 'running' || status === 'interrupted') continue
    const reviewAt = startedAt + HOUR + 10 * MINUTE
    const waiting = status === 'awaiting_review'
    const reviewRun = run(
      id,
      ++seq,
      'rv',
      waiting ? 'awaiting_review' : 'done',
      reviewAt,
      waiting ? null : reviewAt + 30 * MINUTE,
    )
    versions.push(
      reviewVersionRowOf({
        id: `${id}-dv`,
        taskId: id,
        reviewNodeId: 'rv',
        reviewNodeRunId: reviewRun,
        sourceNodeId: 'n4',
        createdAt: reviewAt,
        decision: waiting ? 'pending' : 'approved',
        decidedAt: waiting ? null : reviewAt + 30 * MINUTE,
        decidedBy: waiting ? null : ownerOf(index),
      }),
    )
    if (index % 8 === 0)
      alerts.push(
        alertRowOf({
          id: `${id}-alert`,
          taskId: id,
          rule: 'stuck-running',
          detectedAt: startedAt + 20 * MINUTE,
          resolvedAt: index % 16 === 0 ? null : startedAt + 40 * MINUTE,
        }),
      )
  }

  // Workgroup tasks: the leader's round, two member turns, a completion confirmation.
  for (let index = 0; index < UNITS.workgroup; index++) {
    const id = `wg-task-${index}`
    const status: TaskStatus = index % 10 === 3 ? 'running' : index % 30 === 7 ? 'failed' : 'done'
    const startedAt = startOf(slotOf(index, UNITS.workgroup))
    const group = WORKGROUP_IDS[index % WORKGROUP_IDS.length]!
    tasks.push({
      id,
      subject: { kind: 'workgroup', sourceId: group },
      status,
      startedAt,
      finishedAt: ended(status) ? startedAt + 90 * MINUTE : null,
      ownerUserId: ownerOf(index),
      snapshot: '{}',
      workgroupConfig: workgroupConfigJson({
        workgroupId: group,
        workgroupName: `Group ${group}`,
        completionGate: true,
      }),
      roundId: null,
      caseId: null,
    })
    if (!ended(status)) open++
    const leader = run(id, 1, '__wg_leader__', 'done', startedAt, startedAt + 10 * MINUTE, {
      rerunCause: 'wg-leader-round',
      wgRound: 1,
    })
    call(id, leader, 0, startedAt, 'agent-lead', false, false)
    for (const turn of [1, 2]) {
      const at = startedAt + turn * 15 * MINUTE
      const runningHere = status === 'running' && turn === 2
      const member = run(
        id,
        1 + turn,
        '__wg_member__',
        runningHere ? 'running' : status === 'failed' && turn === 2 ? 'failed' : 'done',
        at,
        runningHere ? null : at + 10 * MINUTE,
        { rerunCause: 'wg-assignment', wgRound: 1 },
      )
      call(id, member, turn, at, `agent-member-${turn}`, runningHere, false)
    }
    if (status === 'done')
      run(id, 4, '__wg_gate__', 'done', startedAt + 50 * MINUTE, startedAt + 70 * MINUTE, {
        rerunCause: 'wg-gate',
        wgRound: 1,
      })
  }

  // Tasks that run one agent directly.
  for (let index = 0; index < UNITS.agent; index++) {
    const id = `agent-task-${index}`
    const status: TaskStatus = index % 10 === 3 ? 'running' : 'done'
    const startedAt = startOf(slotOf(index, UNITS.agent))
    const agent = AGENT_IDS[index % AGENT_IDS.length]!
    tasks.push({
      id,
      subject: { kind: 'agent', sourceId: agent, sourceName: `Agent ${agent}` },
      status,
      startedAt,
      finishedAt: ended(status) ? startedAt + 30 * MINUTE : null,
      ownerUserId: ownerOf(index),
      snapshot: '{}',
      workgroupConfig: null,
      roundId: null,
      caseId: null,
    })
    if (!ended(status)) open++
    const running = status === 'running'
    const main = run(
      id,
      1,
      '__agent_main__',
      running ? 'running' : 'done',
      startedAt,
      running ? null : startedAt + 20 * MINUTE,
    )
    call(id, main, 0, startedAt, agent, running, false)
  }

  // Cases: three rounds each, each on its own internal host task; one case in six still works.
  for (let index = 0; index < UNITS.cases; index++) {
    const caseId = `case-${index}`
    const createdAt = startOf(slotOf(index, UNITS.cases))
    const active = index % 6 === 0
    const employeeId = EMPLOYEE_IDS[index % EMPLOYEE_IDS.length]!
    cases.push(
      caseRowOf({
        id: caseId,
        employeeId,
        typeId: 'fixture.type',
        ownerUserId: ownerOf(index),
        createdAt,
        ...(active ? {} : { terminalAt: createdAt + 3 * HOUR }),
      }),
    )
    if (active) open++
    for (let round = 0; round < ROUNDS_PER_CASE; round++) {
      const roundId = `${caseId}-round-${round}`
      const at = createdAt + round * 50 * MINUTE
      const runningRound = active && round === ROUNDS_PER_CASE - 1
      rounds.push(
        roundRowOf({
          id: roundId,
          caseId,
          employeeId,
          workItemRef: ['triage', 'implement', 'verify'][round]!,
          createdAt: at,
          ...(runningRound ? {} : { settledAt: at + 40 * MINUTE }),
        }),
      )
      const hostId = `${roundId}-host`
      tasks.push({
        id: hostId,
        subject: { kind: 'digital-employee', sourceId: null },
        status: runningRound ? 'running' : 'done',
        startedAt: at,
        finishedAt: runningRound ? null : at + 40 * MINUTE,
        ownerUserId: ownerOf(index),
        snapshot: '{}',
        workgroupConfig: null,
        roundId,
        caseId,
      })
      call(hostId, null, 0, at, `agent-employee-${round}`, runningRound, false)
    }
  }

  // Calls that belong to no task.
  for (let index = 0; index < PLATFORM_CALLS; index++)
    calls.push({
      id: `platform-${index}`,
      taskId: null,
      purpose: 'system',
      systemKind: index % 3 === 0 ? 'intent' : 'memory-distill',
      startedAt: startOf(Math.floor((index * 2_000) / PLATFORM_CALLS)) + 5 * MINUTE,
      ownerUserId: ownerOf(index),
      agentName: index % 3 === 0 ? 'aw-intent' : 'aw-memory',
      runtimeId: 'rt-sys',
      models: [{ model: 'haiku', input: 300, output: 40, costNano: 200 }],
    })
  return { tasks, runs, versions, calls, cases, rounds, alerts, open, interrupted }
}

/** Rows of one table in batches the engine's bind limit allows. */
async function insertAll<T extends Table>(
  session: DatabaseSession,
  tx: PersistenceTx,
  table: T,
  values: readonly PersistenceInsertValues<T>[],
): Promise<void> {
  const size = session.engine.batchInsertMax(Object.keys(getTableColumns(table)).length)
  for (let offset = 0; offset < values.length; offset += size)
    await tx.insert(table).values(values.slice(offset, offset + size))
}

/** Tasks in the aggregate split task creation writes, batched inside the caller's transaction. */
async function seedTasks(
  session: DatabaseSession,
  tx: PersistenceTx,
  tasks: readonly PerfTask[],
): Promise<void> {
  const tables = tablesOf(tx)
  for (let offset = 0; offset < tasks.length; offset += 200) {
    const batch = tasks.slice(offset, offset + 200)
    const splits = batch.map((task) => ({
      task,
      split: splitTaskCreation({
        subject: task.subject,
        core: {
          id: task.id,
          name: `task ${task.id}`,
          status: task.status,
          startedAt: task.startedAt,
          finishedAt: task.finishedAt,
          ownerUserId: task.ownerUserId,
          catalogVisibility: task.subject.kind === 'digital-employee' ? 'internal' : 'public',
          branchStartedAt: task.startedAt,
        },
        definition: {
          definitionOrigin: taskDefinitionOrigin(task.subject, false),
          workflowSnapshot: task.snapshot,
          workflowVersion: task.subject.kind === 'workflow' ? 1 : null,
          inputs: '{}',
          workgroupConfigJson: task.workgroupConfig,
        },
        launch: { kind: 'root', launchOrigin: 'manual' },
        launchContext: { digitalEmployeeRoundId: task.roundId, digitalEmployeeCaseId: task.caseId },
        workspace: {
          repoPath: `/tmp/${task.id}`,
          worktreePath: `/tmp/wt-${task.id}`,
          baseBranch: 'main',
          branch: `agent-workflow/${task.id}`,
          baseCommit: null,
          spaceKind: 'remote',
        },
        repos: [],
        nodePaths: [],
      }),
    }))
    await insertAll(
      session,
      tx,
      tables.tasks,
      splits.map(({ task, split }) => ({
        ...split.task,
        // Ended tasks spent most of their lead time running; open ones run right now.
        runningMs:
          task.finishedAt === null
            ? 20 * MINUTE
            : Math.floor((task.finishedAt - task.startedAt) * 0.7),
        runningSince: task.status === 'running' ? NOW - 10 * MINUTE : null,
      })),
    )
    await insertAll(
      session,
      tx,
      tables.taskDefinitions,
      splits.map(({ split }) => split.definition),
    )
    await insertAll(
      session,
      tx,
      tables.taskLaunchContexts,
      splits.map(({ split }) => ({ ...split.launchContext, parentNodeRunId: null })),
    )
    await insertAll(
      session,
      tx,
      tables.taskWorkspaces,
      splits.map(({ split }) => split.workspace),
    )
    await insertAll(
      session,
      tx,
      tables.taskExecutionGenerations,
      splits.map(({ split }) => split.generation),
    )
    await insertAll(
      session,
      tx,
      tables.taskRepositoryMounts,
      splits.flatMap(({ split }) => split.mounts),
    )
    await insertAll(
      session,
      tx,
      tables.taskSpaceNodes,
      splits.flatMap(({ split }) =>
        taskRepositoryNodePaths(
          split.mounts.map((mount) => mount.mountPath ?? ''),
          [],
        ).map((nodePath) => ({ taskId: split.task.id, nodePath, schemaVersion: 1 })),
      ),
    )
    await insertAll(
      session,
      tx,
      tables.workgroupTaskState,
      splits.flatMap(({ split }) => (split.workgroupState === null ? [] : [split.workgroupState])),
    )
  }
}

async function seedFixture(session: DatabaseSession, fixture: Fixture): Promise<void> {
  const callRows = fixture.calls.map(callRowsOf)
  // RFC-696 T4c: write the entire benchmark fixture inside one single SQLite transaction,
  // passing `tx` (never the outer `db`) to every helper so we pay one commit instead of 36.
  await session.transaction(async (tx) => {
    await seedUsers(
      tx,
      [{ id: ADMIN, role: 'admin' }, ...OWNERS.map((id) => ({ id, role: 'user' as const }))],
      WINDOW.from - 100 * DAY,
    )
    for (const id of WORKFLOW_IDS) await seedWorkflow(tx, id, `Flow ${id}`, PERF_FLOW)
    for (const id of EMPLOYEE_IDS)
      await seedEmployee(tx, {
        id,
        name: `Employee ${id}`,
        typeId: 'fixture.type',
        at: WINDOW.from,
      })
    await seedTasks(session, tx, fixture.tasks)
    const tables = tablesOf(tx)
    // Every run's task exists; review versions name their review runs.
    await insertAll(session, tx, tables.nodeRuns, fixture.runs)
    await insertAll(session, tx, tables.docVersions, fixture.versions)
    await insertAll(session, tx, tables.lifecycleAlerts, fixture.alerts)
    await insertAll(session, tx, tables.employeeCases, fixture.cases)
    await insertAll(session, tx, tables.employeeReactionRounds, fixture.rounds)
    await insertAll(
      session,
      tx,
      tables.observationCalls,
      callRows.map((row) => row.call),
    )
    await insertAll(
      session,
      tx,
      tables.observationCallModels,
      callRows.flatMap((row) => row.models),
    )
  })
}

async function elapsedMs(read: () => Promise<unknown>): Promise<number> {
  const started = performance.now()
  await read()
  return performance.now() - started
}

async function medianMs(runs: number, read: () => Promise<unknown>): Promise<number> {
  const samples: number[] = []
  for (let index = 0; index < runs; index++) samples.push(await elapsedMs(read))
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!
}

describeEachProvider(
  'RFC-630 observation read model at 2,000 units',
  (harness) => {
    test(
      'the summary scales with the units, not with their square; on request, within the budgets of AC-18',
      async () => {
        const fixture = fixtureOf()
        expect(UNITS.workflow + UNITS.workgroup + UNITS.agent + UNITS.cases).toBe(BENCHMARK_UNITS)
        const seedStarted = performance.now()
        await seedFixture(harness.session, fixture)
        await projectObservationDatabase({
          db: harness.db,
          facts: observationFactsOf(harness.db, () => NOW),
          clock: () => NOW,
        })
        const seedMs = performance.now() - seedStarted

        const queries = composeObservation(harness.db, () => NOW).queries
        const admin = observer(ADMIN, 'admin')
        const everything = ObservationSummaryQuerySchema.parse({ ...WINDOW })
        const largest = ObservationSummaryQuerySchema.parse({
          ...WINDOW,
          type: 'workflow',
          capability: WORKFLOW_IDS[0],
        })
        const live = ObservationLiveQuerySchema.parse({})
        const byCost = ObservationUnitsQuerySchema.parse({
          ...WINDOW,
          sort: 'cost',
          direction: 'desc',
        })

        // Warm-up, and proof that the fixture holds what this test says it measures.
        const all = await queries.summary(admin, everything)
        const one = await queries.summary(admin, largest)
        const now = await queries.live(admin, live)
        if (all === null || 'job' in all || one === null || 'job' in one || now === null)
          throw new Error('every scope of the fixture exists')
        expect(all.totals.units).toBe(BENCHMARK_UNITS)
        // Every call of the units, and the task-less calls of the window.
        expect(all.totals.calls).toBe(fixture.calls.length)
        expect(one.totals.units).toBe(LARGEST_WORKFLOW_UNITS)
        expect(now.counts.running + now.counts.waiting).toBe(fixture.open)
        expect(now.counts.interrupted).toBe(fixture.interrupted)
        // The list considers every unit of the scope and hands back its dearest first.
        const dearest = await queries.units(admin, byCost)
        if (dearest === null) throw new Error('the unit list of everything exists')
        expect(dearest.total).toBe(BENCHMARK_UNITS)
        expect(dearest.items.length).toBe(dearest.pageSize)
        const costs = dearest.items.map((item) => item.costNano)
        expect(costs).toEqual([...costs].sort((a, b) => b - a))
        expect(costs[0]!).toBeGreaterThan(0)

        // The scaling guard: a quarter of the window, then the whole of it, in turn. Distinct
        // closed end timestamps bypass the per-view summary cache so each round measures real SQL.
        const quarter = ObservationSummaryQuerySchema.parse({
          from: String(NOW - (WINDOW.to - WINDOW.from) / 4),
          to: String(NOW),
        })
        const part = await queries.summary(admin, quarter)
        if (part === null || 'job' in part)
          throw new Error('the last quarter of the window has units')
        // About a quarter of the units, of every type.
        expect(part.totals.units).toBeGreaterThan(BENCHMARK_UNITS / 4 - 60)
        expect(part.totals.units).toBeLessThan(BENCHMARK_UNITS / 4 + 60)
        expect(part.breakdowns.type?.rows.map((row) => row.key).sort()).toEqual(
          all.breakdowns.type?.rows.map((row) => row.key).sort(),
        )
        let quarterMin = Infinity
        let wholeMin = Infinity
        for (let round = 0; round < SCALING_ROUNDS; round++) {
          const closedTo = String(NOW - 120_000 - round)
          const qRound = ObservationSummaryQuerySchema.parse({
            from: String(NOW - (WINDOW.to - WINDOW.from) / 4),
            to: closedTo,
          })
          const wRound = ObservationSummaryQuerySchema.parse({
            from: String(WINDOW.from),
            to: closedTo,
          })
          quarterMin = Math.min(quarterMin, await elapsedMs(() => queries.summary(admin, qRound)))
          wholeMin = Math.min(wholeMin, await elapsedMs(() => queries.summary(admin, wRound)))
        }
        const scaling = wholeMin / Math.max(quarterMin, 1)

        const everythingMs = await medianMs(MEASURED_RUNS, () => queries.summary(admin, everything))
        const largestMs = await medianMs(MEASURED_RUNS, () => queries.summary(admin, largest))
        const liveMs = await medianMs(MEASURED_RUNS, () => queries.live(admin, live))
        const byCostMs = await medianMs(MEASURED_RUNS, () => queries.units(admin, byCost))
        console.info(
          `[rfc630-performance ${harness.capabilities.provider}] ` +
            `fixture: ${fixture.tasks.length} tasks, ${fixture.runs.length} node runs, ` +
            `${fixture.calls.length} calls, ${fixture.versions.length} review rounds, ` +
            `${fixture.cases.length} cases, ${fixture.open} open + ${fixture.interrupted} interrupted units; ` +
            `seeded in ${seedMs.toFixed(0)} ms. Median of ${MEASURED_RUNS}: ` +
            `summary of everything (30 days) ${everythingMs.toFixed(0)} ms, ` +
            `summary of the largest capability (${LARGEST_WORKFLOW_UNITS} units) ${largestMs.toFixed(0)} ms, ` +
            `right now of everything ${liveMs.toFixed(0)} ms, ` +
            `unit list of everything sorted by cost ${byCostMs.toFixed(0)} ms. ` +
            `Scaling: ${part.totals.units} units ${quarterMin.toFixed(0)} ms, ` +
            `${all.totals.units} units ${wholeMin.toFixed(0)} ms, ×${scaling.toFixed(1)}`,
        )
        expect(scaling).toBeLessThan(SCALING_LIMIT)
        if (STRICT) {
          expect(everythingMs).toBeLessThan(SUMMARY_BUDGET_MS)
          expect(largestMs).toBeLessThan(SUMMARY_BUDGET_MS)
          expect(liveMs).toBeLessThan(LIVE_BUDGET_MS)
          // Within the summary's budget the order needs no "most recent 500 only" restriction.
          expect(byCostMs).toBeLessThan(SUMMARY_BUDGET_MS)
        }
      },
      TEST_BUDGET_MS,
    )
  },
  { providers: ['sqlite'] },
)
