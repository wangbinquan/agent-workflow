// RFC-630 design §3.2 / §7 / §13.1 "装配" (design/RFC-630-observability-scope-aspect-navigation)
// — the observation page's reads through the application as the daemon composes it, on both
// providers. (Before RFC-630 this was rfc616-process-assembled.test.ts, over the RFC-616 process
// routes and the RFC-371 v2 task drill-down; RFC-630 replaced both with the eight routes.)
//
// The other RFC-630 tests cover each layer on its own: the pure engine, the use cases over
// in-memory facts, every fact implementation and the call store against a real database, and
// attribution and additivity over the real stores (rfc630-observation-assembled). This one
// protects what none of them can see:
//   - bootstrap binds the owners' real fact implementations and mounts the routes (a missing
//     binding or a wrong one fails here, not in a fake);
//   - one task shows the same tokens and cost in its unit view as in the units list (also sorted
//     by cost, the page's view "by task") and as the sum of its own call table — they read the
//     same call ledger;
//   - an ordinary member, through the real session path, gets its own units only and no
//     per-person detail; another member's task is not found, exactly like a missing one;
//   - an operation a person performs on a real observed route leaves a row in the operations
//     ledger and shows up in the numbers (a sink attached to the wrong application, or a write
//     window read backwards, passes every other test);
//   - the first tasks of an installation keep their tokens, with calls that start after their
//     tasks as a real runtime's do;
//   - the text-theme analysis routes kept their paths.
import { expect, test } from 'bun:test'
import {
  WORKFLOW_SCHEMA_VERSION,
  observationTokenTotal,
  type ObservationCallPage,
  type ObservationSummary,
  type ObservationUnitDetail,
  type ObservationUnitPage,
  type ProcessWorkflowSummary,
} from '@agent-workflow/shared'
import { composeRunObservationCalls } from '@/modules/run-observability/composition/runObservation'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createSession } from './helpers/auth/sessionStore'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { observationFactsOf } from './helpers/observationSeed'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { projectObservationDatabase } from './helpers/statisticsProjection'
import { createUser } from './helpers/userFixture'

const openTestApplication = registerProviderHttpApplicationLifetime()

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** Ten days ago, on the hour: the window below ended three days before the test runs. */
const T0 = Math.floor(Date.now() / HOUR) * HOUR - 10 * DAY
const WINDOW = `from=${T0}&to=${T0 + 7 * DAY}&tzOffset=0`
const DAEMON_TOKEN = 'rfc630-bootstrap-daemon-token'
const BASE = '/api/observability'
const WORKFLOW = (id: string) => `type=workflow&capability=${id}`

const DEFINITION = JSON.stringify({
  $schema_version: WORKFLOW_SCHEMA_VERSION,
  inputs: [],
  nodes: [
    { id: 'design', kind: 'agent-single', agentId: 'agent-design' },
    { id: 'code', kind: 'agent-single', agentId: 'agent-code' },
  ],
  edges: [],
})

async function seed(db: PersistenceDb) {
  const member = async (username: string) => {
    const user = await createUser(db, {
      username,
      displayName: `dn-${username}`,
      role: 'user',
      password: 'longEnoughPassword',
    })
    const { token } = await createSession({ db, userId: user.id })
    return { id: user.id, token }
  }
  const alice = await member('alice616')
  const bob = await member('bob616')
  await workflowFixture(db, { id: 'wf-asm', name: 'assembled flow', definition: DEFINITION })
  const task = (
    id: string,
    ownerUserId: string,
    spec: { status: 'done' | 'failed'; startedAt: number; finishedAt: number; runningMs: number },
  ) =>
    taskFixture(db, {
      id,
      name: `task ${id}`,
      workflowId: 'wf-asm',
      workflowSnapshot: DEFINITION,
      repoPath: '/tmp/never-read',
      worktreePath: '/tmp/never-read',
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      inputs: '{}',
      ownerUserId,
      ...spec,
    })
  await task('t-a', alice.id, {
    status: 'done',
    startedAt: T0 + HOUR,
    finishedAt: T0 + 3 * HOUR,
    runningMs: 40 * MINUTE,
  })
  await task('t-b', bob.id, {
    status: 'failed',
    startedAt: T0 + 5 * HOUR,
    finishedAt: T0 + 6 * HOUR,
    runningMs: 10 * MINUTE,
  })
  await nodeRunFixture(db, {
    id: 'ra-design',
    taskId: 't-a',
    nodeId: 'design',
    status: 'done',
    startedAt: T0 + HOUR,
    finishedAt: T0 + HOUR + 20 * MINUTE,
  })
  await nodeRunFixture(db, {
    id: 'ra-code',
    taskId: 't-a',
    nodeId: 'code',
    status: 'done',
    startedAt: T0 + 2 * HOUR,
    finishedAt: T0 + 2 * HOUR + 20 * MINUTE,
  })
  await nodeRunFixture(db, {
    id: 'rb-design',
    taskId: 't-b',
    nodeId: 'design',
    status: 'failed',
    failureCode: 'timeout',
    startedAt: T0 + 5 * HOUR,
    finishedAt: T0 + 5 * HOUR + 10 * MINUTE,
  })

  // Calls go through the recorder every runtime caller uses, not through raw rows.
  const calls = composeRunObservationCalls(db, Date.now, NO_PROCESS_FACT_CHANGES)
  const record = async (
    id: string,
    at: number,
    target: { taskId: string; nodeRunId: string | null; systemKind?: string },
    usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
  ) => {
    await calls.accept({
      id,
      purpose: target.nodeRunId === null ? 'system' : 'task',
      taskId: target.taskId,
      nodeRunId: target.nodeRunId,
      systemKind: target.systemKind ?? null,
      agentId: null,
      agentName: 'assembled-agent',
      runtimeId: null,
      runtimeName: null,
      protocol: 'opencode',
      startedAt: at,
    })
    await calls.finish(id, {
      status: 'done',
      endedAt: at + MINUTE,
      usage: {
        state: 'complete',
        models: [
          {
            model: 'assembled-model',
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cacheRead ?? 0,
            cacheWrite: usage.cacheWrite ?? 0,
            reasoning: 0,
          },
        ],
      },
    })
  }
  // t-a: 1,540 on design, 600 on code, 76 of platform work. t-b: 100 on design.
  await record(
    'c-a-design',
    T0 + HOUR,
    { taskId: 't-a', nodeRunId: 'ra-design' },
    {
      input: 1_000,
      output: 200,
      cacheRead: 300,
      cacheWrite: 40,
    },
  )
  await record(
    'c-a-code',
    T0 + 2 * HOUR,
    { taskId: 't-a', nodeRunId: 'ra-code' },
    {
      input: 500,
      output: 100,
    },
  )
  await record(
    'c-a-memory',
    T0 + 3 * HOUR,
    { taskId: 't-a', nodeRunId: null, systemKind: 'memory-distiller' },
    { input: 70, output: 6 },
  )
  await record(
    'c-b-design',
    T0 + 5 * HOUR,
    { taskId: 't-b', nodeRunId: 'rb-design' },
    {
      input: 90,
      output: 10,
    },
  )
  return { alice, bob }
}

describeEachProvider('RFC-630 observation through the composed application', (harness) => {
  /** The composed application over a database that holds nothing yet. */
  async function openEmpty() {
    const application = await openTestApplication(harness.applicationBinding, {
      token: DAEMON_TOKEN,
      dbVersion: 1,
    })
    const get = async <T>(path: string, token = DAEMON_TOKEN): Promise<T> => {
      const response = await application.app.request(path, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect([path, response.status]).toEqual([path, 200])
      return (await response.json()) as T
    }
    return { application, get }
  }

  async function projectAllRows() {
    await projectObservationDatabase({
      db: harness.db,
      facts: observationFactsOf(harness.db, Date.now),
      clock: Date.now,
    })
  }

  async function open() {
    const opened = await openEmpty()
    const people = await seed(harness.db)
    await projectAllRows()
    return { ...opened, ...people }
  }

  /** What one task shows in its unit view, and the sum of its own call table. */
  async function unitOf(get: Awaited<ReturnType<typeof openEmpty>>['get'], taskId: string) {
    const detail = await get<ObservationUnitDetail>(`${BASE}/units/workflow/${taskId}`)
    const calls = await get<ObservationCallPage>(`${BASE}/units/workflow/${taskId}/calls`)
    return {
      detail,
      calls,
      callTokens: calls.items.reduce(
        (sum, row) => sum + row.input + row.cacheRead + row.cacheWrite + row.output,
        0,
      ),
      callCost: calls.items.reduce((sum, row) => sum + row.costNano, 0),
    }
  }

  test('one task shows the same tokens and cost in its unit view, the unit list and its call table', async () => {
    const { get } = await open()
    const a = await unitOf(get, 't-a')
    const b = await unitOf(get, 't-b')
    // t-a: 1,540 on design, 600 on code, 76 of platform work. t-b: 100 on design.
    expect([a.callTokens, b.callTokens]).toEqual([2_216, 100])
    expect(a.calls.items.map((row) => row.id)).toEqual(['c-a-design', 'c-a-code', 'c-a-memory'])
    for (const { detail, callTokens, callCost } of [a, b]) {
      expect(detail.unit.tokens).toBe(callTokens)
      expect(observationTokenTotal(detail.totals.tokens)).toBe(callTokens)
      expect([detail.unit.costNano, detail.totals.costNano]).toEqual([callCost, callCost])
    }

    const units = await get<ObservationUnitPage>(`${BASE}/units?${WORKFLOW('wf-asm')}&${WINDOW}`)
    // Newest first.
    expect(units.items.map((row) => [row.unitId, row.status, row.tokens, row.costNano])).toEqual([
      ['t-b', 'failed', b.callTokens, b.callCost],
      ['t-a', 'succeeded', a.callTokens, a.callCost],
    ])
    expect(units).toMatchObject({ total: 2, page: 1 })
    // The view "by task" of the cost aspect (sorted by cost, which assembles every row first):
    // the same numbers. No price line exists here, so both cost nothing and keep their order.
    const byCost = await get<ObservationUnitPage>(
      `${BASE}/units?${WORKFLOW('wf-asm')}&${WINDOW}&sort=cost`,
    )
    expect(byCost.items.map((row) => [row.unitId, row.tokens, row.costNano])).toEqual([
      ['t-b', b.callTokens, b.callCost],
      ['t-a', a.callTokens, a.callCost],
    ])

    expect(a.detail.unit).toMatchObject({
      unitId: 't-a',
      taskId: 't-a',
      leadMs: 2 * HOUR,
      autoMs: 40 * MINUTE,
      otherMs: 80 * MINUTE,
      waits: [],
    })
    // Every token of the task sits on some stage: the two nodes and the platform work.
    expect(
      Object.fromEntries(
        a.detail.stages
          .filter((stage) => stage.tokens > 0)
          .map((stage) => [stage.key, stage.tokens]),
      ),
    ).toEqual({ design: 1_540, code: 600, 'system:other': 76 })
  })

  test('the workflow and its type are summarized from the bound fact sources', async () => {
    const { get } = await open()
    const type = await get<ObservationSummary>(`${BASE}/summary?type=workflow&${WINDOW}`)
    expect(type).toMatchObject({ viewerScope: 'all' })
    const rows = type.breakdowns.capability!.rows
    expect(rows.map((row) => row.key)).toEqual(['workflow:wf-asm'])
    // The current name comes from the workflow catalogue.
    expect(rows[0]!.capability).toEqual({
      type: 'workflow',
      id: 'wf-asm',
      name: 'assembled flow',
      deleted: false,
    })
    expect(rows[0]!.measures).toMatchObject({
      units: 2,
      perUnit: { sample: 2, tokens: 2_216 + 100 },
      firstPass: { sample: 1 },
    })

    const summary = await get<ObservationSummary>(`${BASE}/summary?${WORKFLOW('wf-asm')}&${WINDOW}`)
    expect(summary.scope.capability).toEqual(rows[0]!.capability!)
    expect(summary.totals).toMatchObject({
      units: 2,
      statuses: { succeeded: 1, failed: 1, canceled: 0, interrupted: 0, active: 0 },
    })
    const workflow = summary.capability as ProcessWorkflowSummary
    expect(workflow).toMatchObject({
      kind: 'workflow',
      subjectId: 'wf-asm',
      subjectName: 'assembled flow',
      scope: 'all',
      counts: { total: 2, succeeded: 1, failed: 1, canceled: 0, active: 0 },
      // The succeeded task: two hours from start to end, forty minutes of them running.
      time: {
        sampleUnits: 1,
        leadMs: 2 * HOUR,
        autoMs: 40 * MINUTE,
        waits: [],
        otherMs: 80 * MINUTE,
      },
    })
    expect(workflow.metrics.tokensPerUnit?.value).toBe((2_216 + 100) / 2)
    expect(workflow.metrics.successRate?.value).toBe(1 / 2)
    // The frozen definition of the newest task draws the stage list; platform work follows it.
    expect(workflow.definition?.nodes.map((node) => node.id)).toEqual(['design', 'code'])
    const stage = (key: string) => workflow.stages.find((row) => row.key === key)
    expect(stage('design')).toMatchObject({
      kind: 'agent-single',
      units: 2,
      tokensPerUnit: (1_540 + 100) / 2,
      failureRate: 1 / 2,
      topFailureCode: 'timeout',
    })
    // A stage is averaged over the units that reached it: only the first task ran `code`.
    expect(stage('code')).toMatchObject({ units: 1, tokensPerUnit: 600, failureRate: 0 })
    expect(stage('system:other')).toMatchObject({ kind: 'system', tokensPerUnit: 76 })
    expect(summary.totals.failureCodes).toEqual([{ code: 'timeout', runs: 1 }])
    // No one reviewed or answered anything, so there is nothing to show per person.
    expect(summary.gates.review).toBeNull()
    expect(summary.gates.clarify).toBeNull()
  })

  test('a member, through a real session, gets its own units only and no per-person detail', async () => {
    const { application, get, alice, bob } = await open()
    const type = await get<ObservationSummary>(
      `${BASE}/summary?type=workflow&${WINDOW}`,
      alice.token,
    )
    expect(type.viewerScope).toBe('own')
    expect(
      type.breakdowns.capability!.rows.map((row) => [
        row.key,
        row.measures.units,
        row.measures.perUnit?.tokens,
      ]),
    ).toEqual([['workflow:wf-asm', 1, 2_216]])
    // No breakdown by owner, no names.
    expect(type.breakdowns.owner).toBeUndefined()
    expect(type.identities).toEqual([])

    const units = await get<ObservationUnitPage>(
      `${BASE}/units?${WORKFLOW('wf-asm')}&${WINDOW}`,
      bob.token,
    )
    expect(units.items.map((row) => [row.unitId, row.ownerUserId])).toEqual([['t-b', null]])
    // Another member's task is not found, exactly like a task that does not exist.
    const foreign = await application.app.request(`${BASE}/units/workflow/t-a`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    })
    expect(foreign.status).toBe(404)
    const missing = await application.app.request(`${BASE}/units/workflow/t-none`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    })
    expect(missing.status).toBe(404)
    expect(await foreign.json()).toEqual(await missing.json())
  })

  test("a person's operation on an observed route is recorded and counted; a refused one and the daemon's own are not", async () => {
    const { application, get, alice, bob } = await open()
    const running = (id: string, startedAt: number) =>
      taskFixture(harness.db, {
        id,
        name: `task ${id}`,
        workflowId: 'wf-asm',
        workflowSnapshot: DEFINITION,
        repoPath: '/tmp/never-read',
        worktreePath: '/tmp/never-read',
        baseBranch: 'main',
        branch: `agent-workflow/${id}`,
        inputs: '{}',
        ownerUserId: alice.id,
        status: 'running',
        startedAt,
      })
    await running('t-c', T0 + 8 * HOUR)
    await running('t-d', T0 + 9 * HOUR)
    const cancel = (taskId: string, token: string) =>
      application.app.request(`/api/tasks/${taskId}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
    const recorded = async () => {
      const { observationOperations } = tablesOf(harness.db)
      return (await harness.db.select().from(observationOperations)).map((row) => ({
        action: row.action,
        subjectKind: row.subjectKind,
        subjectId: row.subjectId,
        actorUserId: row.actorUserId,
        transport: row.transport,
      }))
    }

    // Bob is not a member of Alice's task: the cancel is refused, and a refused operation
    // is not something a person did.
    const refused = await cancel('t-c', bob.token)
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(await recorded()).toEqual([])

    const before = Date.now()
    expect((await cancel('t-c', alice.token)).status).toBe(200)
    const rows = await recorded()
    expect(rows).toEqual([
      {
        action: 'task.cancel',
        subjectKind: 'task',
        subjectId: 't-c',
        actorUserId: alice.id,
        transport: 'http',
      },
    ])
    const { observationOperations } = tablesOf(harness.db)
    const [stored] = await harness.db.select().from(observationOperations)
    expect(Number(stored!.firstAt)).toBeGreaterThanOrEqual(before)
    expect(Number(stored!.lastAt)).toBe(Number(stored!.firstAt))

    // The daemon's own token is not a person: its cancel succeeds and leaves no row.
    expect((await cancel('t-d', DAEMON_TOKEN)).status).toBe(200)
    expect(await recorded()).toEqual(rows)
    await projectAllRows()

    // The recorded cancel is one human intervention of t-c; t-d has none.
    const summary = await get<ObservationSummary>(`${BASE}/summary?${WORKFLOW('wf-asm')}&${WINDOW}`)
    expect(summary.totals.statuses).toMatchObject({ canceled: 2 })
    // Four ended tasks, one recorded operation among them.
    expect(summary.totals.interventions).toMatchObject({ sample: 4, operations: 1 })
    const workflow = summary.capability as ProcessWorkflowSummary
    expect(workflow.counts).toMatchObject({ total: 4, canceled: 2 })
    expect(workflow.interventions.operationsPerUnit).toBe(1 / 4)
    expect(workflow.metrics.interventionsPerUnit?.value).toBe(1 / 4)
    // The unit itself lists the operation.
    const unit = await get<ObservationUnitDetail>(`${BASE}/units/workflow/t-c`)
    expect(unit.operations.map((operation) => [operation.action, operation.actorUserId])).toEqual([
      ['task.cancel', alice.id],
    ])
    expect(unit.unit.interventions).toBe(1)
  })

  // Regression (2026-11-26, found on a freshly installed database running real tasks): the first
  // two tasks ever run showed "—" for tokens on the process pages while the task page of run
  // observation showed them. A task's own calls start after the task does, so the tasks that made
  // the oldest calls on record all "started before the oldest recorded call". The other tests
  // could not see it: their fixtures start a call in the same millisecond as its task.
  test('the first tasks of an installation keep their tokens: their own calls are the oldest on record', async () => {
    const { get } = await openEmpty()
    const db = harness.db
    await workflowFixture(db, { id: 'wf-first', name: 'first flow', definition: DEFINITION })
    const calls = composeRunObservationCalls(db, Date.now, NO_PROCESS_FACT_CHANGES)
    // Two tasks launched within the same second; each spawns its runtime a second after it starts.
    for (const [id, offset, tokens] of [
      ['t-first', 0, 1_000],
      ['t-second', 400, 300],
    ] as const) {
      await taskFixture(db, {
        id,
        name: `task ${id}`,
        workflowId: 'wf-first',
        workflowSnapshot: DEFINITION,
        repoPath: '/tmp/never-read',
        worktreePath: '/tmp/never-read',
        baseBranch: 'main',
        branch: `agent-workflow/${id}`,
        inputs: '{}',
        status: 'done',
        startedAt: T0 + offset,
        finishedAt: T0 + HOUR,
        runningMs: 30 * MINUTE,
      })
      await nodeRunFixture(db, {
        id: `r-${id}`,
        taskId: id,
        nodeId: 'design',
        status: 'done',
        startedAt: T0 + offset + 900,
        finishedAt: T0 + 20 * MINUTE,
      })
      await calls.accept({
        id: `c-${id}`,
        purpose: 'task',
        taskId: id,
        nodeRunId: `r-${id}`,
        systemKind: null,
        agentId: null,
        agentName: 'assembled-agent',
        runtimeId: null,
        runtimeName: null,
        protocol: 'opencode',
        startedAt: T0 + offset + 1_000,
      })
      await calls.finish(`c-${id}`, {
        status: 'done',
        endedAt: T0 + 20 * MINUTE,
        usage: {
          state: 'complete',
          models: [
            {
              model: 'assembled-model',
              input: tokens,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              reasoning: 0,
            },
          ],
        },
      })
    }
    await projectAllRows()

    const summary = await get<ObservationSummary>(
      `${BASE}/summary?${WORKFLOW('wf-first')}&${WINDOW}`,
    )
    // No price line exists, as on every new installation: the cost is flagged, not shown as free.
    expect(summary.note).toMatchObject({ units: 2, unitsWithoutUsage: 0, unpriced: true })
    expect(summary.totals.perUnit).toEqual({ sample: 2, tokens: 1_300, costNano: 0 })
    const workflow = summary.capability as ProcessWorkflowSummary
    expect(workflow.metrics.tokensPerUnit?.value).toBe(650)
    expect(workflow.stages.find((row) => row.key === 'design')).toMatchObject({
      units: 2,
      tokensPerUnit: 650,
    })
    const type = await get<ObservationSummary>(`${BASE}/summary?type=workflow&${WINDOW}`)
    expect(
      type.breakdowns.capability!.rows.map((row) => [
        row.key,
        row.measures.units,
        row.measures.perUnit?.tokens,
        row.measures.unpricedCalls > 0,
      ]),
    ).toEqual([['workflow:wf-first', 2, 1_300, true]])
    // The same number the unit view and the call table show for each of them.
    const first = await unitOf(get, 't-first')
    expect(first.detail.unit.tokens).toBe(first.callTokens)
    const units = await get<ObservationUnitPage>(`${BASE}/units?${WORKFLOW('wf-first')}&${WINDOW}`)
    expect(units.items.map((row) => [row.unitId, row.tokens])).toEqual([
      ['t-second', 300],
      ['t-first', first.callTokens],
    ])
  })

  test('asking for a text-theme analysis of a subject with nothing written answers "empty" and queues nothing', async () => {
    const { application } = await open()
    const response = await application.app.request(
      `${BASE}/process/subjects/workflow/wf-asm/insight`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: T0, to: T0 + 7 * DAY }),
      },
    )
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ id: '', status: 'empty' })
    const view = await application.app.request(
      `${BASE}/process/subjects/workflow/wf-asm/insight?from=${T0}&to=${T0 + 7 * DAY}`,
      { headers: { Authorization: `Bearer ${DAEMON_TOKEN}` } },
    )
    expect(await view.json()).toMatchObject({
      schedule: 'manual',
      result: null,
      active: null,
      failure: null,
    })
  })
})
