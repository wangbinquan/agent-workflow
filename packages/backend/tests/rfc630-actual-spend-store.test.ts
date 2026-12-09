// RFC-630 design §8 (design/RFC-630-observability-scope-aspect-navigation/design.md §8, §13.1
// "装配：期间实际消耗") — "actual spend" on both providers, over the real call store and the real
// task lineage. This file locks:
//   - the scope "everything": the totals equal the sum over the calls whose start lies in the
//     window, and equal what the RFC-371 v2 overview showed for the same calls — for a caller
//     who may read every task and for a member (the tasks it may see and its own task-less
//     calls); the totals are the sum of the buckets;
//   - the store's bucket grouping in the request's offset: a call moves into the neighbouring
//     local day; long windows fold local days into weeks starting on Monday;
//   - the part spent by a unit that started before the window, and the part of deleted tasks,
//     retired kinds and task rows that are gone (inside the totals of "everything" only);
//   - a type scope, and the agent, model and system-kind filters as the store applies them;
//   - platform calls have no actual spend (counted by their own start already; implementation
//     gate, finding A4): 422, and their calls count in "everything".
import { expect, test } from 'bun:test'
import {
  ObservationActualQuerySchema,
  observationTokenTotal,
  type ObservationActual,
  type ObservationSpend,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import type { CallScope, CallStore } from '@/modules/run-observability/application/ports/callStore'
import { createActualSpend } from '@/modules/run-observability/application/process/actualSpend'
import { spendOfBuckets } from '@/modules/run-observability/domain/process/actualSpend'
import { createCallPersistence } from '@/modules/run-observability/infrastructure/callPersistence'
import { createProcessTaskFacts } from '@/modules/task-execution/composition/processFacts'
import type { ProcessTaskFacts, ProcessViewer } from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture, type TaskFixtureSpec } from './helpers/model'
import { taskChildrenFixture } from './helpers/model/taskChildren'
import { fakeProcessSources, person } from './helpers/processMetricsFakes'
import { processTaskMembership } from './helpers/taskMembershipFacts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** Monday 2026-11-02 00:00 UTC: 08:00 at UTC+8, Sunday 19:00 at UTC−5. */
const T0 = Date.UTC(2026, 10, 2)
const NOW = T0 + 30 * DAY
const WINDOW = { from: T0, to: T0 + 7 * DAY }

const admin = person('u-admin', 'admin')
const member = person('u-m', 'user')

interface SeedModel {
  readonly model: string
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  /** null: no price for this model. */
  readonly costNano: number | null
}

interface SeedCall {
  readonly id: string
  readonly taskId: string | null
  readonly startedAt: number
  readonly purpose?: 'task' | 'system'
  readonly systemKind?: string | null
  readonly ownerUserId?: string | null
  readonly agentId?: string | null
  readonly agentName?: string
  readonly status?: 'running' | 'done' | 'failed'
  readonly models?: readonly SeedModel[]
}

const sonnet = (input: number, output: number, costNano: number | null): SeedModel => ({
  model: 'sonnet',
  input,
  output,
  costNano,
})
const haiku = (input: number, output: number, costNano: number | null): SeedModel => ({
  model: 'haiku',
  input,
  output,
  costNano,
})

const tokensOf = (row: {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}) => row.input + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0) + row.output

/** Rows as the recorder writes them: the call's totals are the sum of its model rows. */
async function seedCalls(db: PersistenceDb, calls: readonly SeedCall[]): Promise<void> {
  const { observationCalls, observationCallModels } = tablesOf(db)
  for (const call of calls) {
    const status = call.status ?? 'done'
    const ended = status !== 'running'
    const models = call.models ?? []
    const sum = (pick: (row: SeedModel) => number) =>
      models.reduce((acc, row) => acc + pick(row), 0)
    const relevant = models.filter((row) => tokensOf(row) > 0)
    const costState =
      relevant.length === 0
        ? 'none'
        : relevant.every((row) => row.costNano !== null)
          ? 'priced'
          : relevant.every((row) => row.costNano === null)
            ? 'unpriced'
            : 'partial'
    await insertOne(db, observationCalls, {
      id: call.id,
      purpose: call.purpose ?? 'task',
      taskId: call.taskId,
      nodeRunId: null,
      systemKind: call.systemKind ?? null,
      systemLabel: null,
      ownerUserId: call.ownerUserId ?? null,
      agentId: call.agentId === undefined ? 'a1' : call.agentId,
      agentName: call.agentName ?? 'planner',
      runtimeId: 'rt-1',
      runtimeName: 'claude-main',
      protocol: 'claude-code',
      status,
      startedAt: call.startedAt,
      endedAt: ended ? call.startedAt + MIN : null,
      usageState:
        models.length === 0 ? (ended ? 'none' : 'pending') : ended ? 'complete' : 'partial',
      inputTokens: sum((row) => row.input),
      cacheReadTokens: sum((row) => row.cacheRead ?? 0),
      cacheWriteTokens: sum((row) => row.cacheWrite ?? 0),
      outputTokens: sum((row) => row.output),
      reasoningTokens: 0,
      costNano: sum((row) => row.costNano ?? 0),
      costState,
      updatedAt: call.startedAt,
    })
    for (const row of models)
      await insertOne(db, observationCallModels, {
        callId: call.id,
        model: row.model,
        inputTokens: row.input,
        cacheReadTokens: row.cacheRead ?? 0,
        cacheWriteTokens: row.cacheWrite ?? 0,
        outputTokens: row.output,
        reasoningTokens: 0,
        priceId: null,
        costNano: row.costNano,
        costState: tokensOf(row) === 0 ? 'none' : row.costNano === null ? 'unpriced' : 'priced',
      })
  }
}

async function seedTask(db: PersistenceDb, id: string, spec: Partial<TaskFixtureSpec>) {
  await taskFixture(db, {
    id,
    name: `task ${id}`,
    workflowId: 'wf-a',
    workflowSnapshot: '{}',
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'done',
    inputs: '{}',
    startedAt: T0 + HOUR,
    ...spec,
  })
}

/**
 * Tasks: t-own and t-early (the member's; t-early started ten days before the window), t-other
 * (someone else's), t-deleted (the member's, deleted), t-review (a retired kind). Calls also
 * name t-gone, which has no task row.
 */
const CALLS: readonly SeedCall[] = [
  // Two models; the haiku part has no price.
  {
    id: 'k1',
    taskId: 't-own',
    startedAt: T0 + HOUR,
    models: [
      { model: 'sonnet', input: 100, cacheRead: 5, cacheWrite: 1, output: 10, costNano: 1_000 },
      haiku(20, 2, null),
    ],
  },
  // 17:00 UTC: 01:00 the next day at UTC+8.
  {
    id: 'k2',
    taskId: 't-own',
    startedAt: T0 + 17 * HOUR,
    status: 'failed',
    models: [sonnet(50, 5, 500)],
  },
  { id: 'k3', taskId: 't-early', startedAt: T0 + 2 * HOUR, models: [sonnet(30, 3, 300)] },
  {
    id: 'k4',
    taskId: 't-other',
    startedAt: T0 + 3 * HOUR,
    agentId: 'a2',
    agentName: 'coder',
    models: [sonnet(40, 4, 400)],
  },
  { id: 'k5', taskId: 't-deleted', startedAt: T0 + 4 * HOUR, models: [sonnet(6, 0, 60)] },
  { id: 'k6', taskId: 't-review', startedAt: T0 + 5 * HOUR, models: [sonnet(7, 0, 70)] },
  { id: 'k7', taskId: 't-gone', startedAt: T0 + 6 * HOUR, models: [sonnet(8, 0, 80)] },
  // Still running, nothing reported yet.
  { id: 'k8', taskId: 't-own', startedAt: T0 + 3 * DAY, status: 'running' },
  {
    id: 'p1',
    taskId: null,
    startedAt: T0 + 7 * HOUR,
    purpose: 'system',
    systemKind: 'memory-distill',
    ownerUserId: 'u-m',
    agentId: null,
    agentName: 'aw-memory',
    models: [haiku(9, 1, 100)],
  },
  {
    id: 'p2',
    taskId: null,
    startedAt: T0 + 8 * HOUR,
    purpose: 'system',
    systemKind: 'intent',
    ownerUserId: 'u-o',
    agentId: null,
    agentName: 'aw-intent',
    models: [sonnet(11, 0, 110)],
  },
  // Before the window, and at its (exclusive) end.
  { id: 'old', taskId: 't-own', startedAt: T0 - HOUR, models: [sonnet(999, 0, 9_990)] },
  { id: 'late', taskId: 't-own', startedAt: T0 + 7 * DAY, models: [sonnet(500, 0, 5_000)] },
]

async function seedWorld(db: PersistenceDb): Promise<void> {
  const { users } = tablesOf(db)
  for (const id of ['u-admin', 'u-m', 'u-o'])
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: id === 'u-admin' ? ('admin' as const) : ('user' as const),
      status: 'active' as const,
      createdAt: T0 - 100 * DAY,
      updatedAt: T0 - 100 * DAY,
    })
  await workflowFixture(db, { id: 'wf-a', name: 'wf-a', definition: '{}' })
  await seedTask(db, 't-own', { ownerUserId: 'u-m', startedAt: T0 + HOUR })
  await seedTask(db, 't-early', { ownerUserId: 'u-m', startedAt: T0 - 10 * DAY })
  await seedTask(db, 't-other', { ownerUserId: 'u-o', startedAt: T0 + 2 * HOUR })
  await seedTask(db, 't-deleted', {
    ownerUserId: 'u-m',
    startedAt: T0 + 3 * HOUR,
    deletedAt: T0 + 5 * DAY,
  })
  await taskChildrenFixture(db, {
    id: 't-review',
    status: 'done',
    startedAt: T0 + 4 * HOUR,
    subjectKind: 'code-round',
  })
  await seedCalls(db, CALLS)
}

function compose(db: PersistenceDb) {
  const { sources } = fakeProcessSources()
  const calls = createCallPersistence(db)
  const tasks = createProcessTaskFacts(db, processTaskMembership, () => NOW)
  return {
    calls,
    tasks,
    spend: createActualSpend({ sources: { ...sources, calls, tasks }, clock: () => NOW }),
  }
}

const query = (over: Record<string, unknown> = {}) =>
  ObservationActualQuerySchema.parse({ ...WINDOW, tzOffset: 0, ...over })

async function actual(
  spend: ReturnType<typeof createActualSpend>,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationActual> {
  const result = await spend.actual(actor, query(over))
  if (result === null) throw new Error('expected a result')
  return result
}

const viewerOfActor = (actor: Actor): ProcessViewer => ({
  userId: actor.user.id,
  canReadAll: actor.permissions.has('tasks:read:all'),
})

/** The flat usage of a spend, in the shape the RFC-371 v2 overview reported. */
const flat = (spend: ObservationSpend) => ({
  calls: spend.calls,
  failedCalls: spend.failedCalls,
  incompleteCalls: spend.incompleteCalls,
  unpricedCalls: spend.unpricedCalls,
  input: spend.tokens.input,
  cacheRead: spend.tokens.cacheRead,
  cacheWrite: spend.tokens.cacheWrite,
  output: spend.tokens.output,
  costNano: spend.costNano,
})

/**
 * What the RFC-371 v2 overview (`application/observationQueries.ts` before RFC-630) showed as its
 * usage: calls by purpose, task plus system, over the viewer's scopes — everything for a caller
 * who may read every task; otherwise the visible tasks with a call in the window and the
 * caller's own task-less calls.
 */
async function overviewUsage(
  calls: CallStore,
  tasks: ProcessTaskFacts,
  viewer: ProcessViewer,
  window: { readonly from: number; readonly to: number },
) {
  let scopes: CallScope[] = [{ kind: 'all' }]
  if (!viewer.canReadAll) {
    const candidates = await calls.windowTaskIds(window.from, window.to, 20_001)
    const visible = (await tasks.lineage(viewer, candidates))
      .filter((row) => row.visible)
      .map((row) => row.taskId)
    scopes = [
      { kind: 'tasks', taskIds: visible },
      { kind: 'owner', userId: viewer.userId },
    ]
  }
  const usage = {
    calls: 0,
    failedCalls: 0,
    incompleteCalls: 0,
    unpricedCalls: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    costNano: 0,
  }
  for (const scope of scopes)
    for (const row of await calls.aggregate({ ...window, scope }, 'purpose'))
      for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] += row[key]
  return usage
}

/** The sum over the seeded calls whose start lies in the window and that `keep` keeps. */
function seededSum(
  window: { readonly from: number; readonly to: number },
  keep: (call: SeedCall) => boolean = () => true,
) {
  const inside = CALLS.filter(
    (call) => call.startedAt >= window.from && call.startedAt < window.to && keep(call),
  )
  const models = inside.flatMap((call) => call.models ?? [])
  return {
    calls: inside.length,
    tokens: models.reduce((sum, row) => sum + tokensOf(row), 0),
    costNano: models.reduce((sum, row) => sum + (row.costNano ?? 0), 0),
  }
}

const brief = (spend: ObservationSpend) => ({
  calls: spend.calls,
  tokens: observationTokenTotal(spend.tokens),
  costNano: spend.costNano,
})

describeEachProvider('RFC-630 actual spend over the call store', (harness) => {
  test('"everything": the calls that started in the window, as the RFC-371 v2 overview showed them', async () => {
    const db = harness.db
    await seedWorld(db)
    const { spend, calls, tasks } = compose(db)

    const all = await actual(spend, admin)
    expect(brief(all.totals)).toEqual(seededSum(WINDOW))
    expect(brief(all.totals)).toEqual({ calls: 10, tokens: 312, costNano: 2_620 })
    expect(all.totals).toMatchObject({ failedCalls: 1, incompleteCalls: 1, unpricedCalls: 1 })
    expect(flat(all.totals)).toEqual(
      await overviewUsage(calls, tasks, viewerOfActor(admin), WINDOW),
    )
    // RFC-633: no budget, no `partial` flag.
    expect('partial' in all).toBe(false)
    // The deleted task, the retired kind and the task row that is gone, inside the totals.
    expect(all.detached).toEqual({ calls: 3, tokens: 21, costNano: 210 })
    // t-early started ten days before the window.
    expect(all.earlier).toEqual({ units: 1, tokens: 33, costNano: 300 })
    expect(spendOfBuckets(all.buckets)).toEqual(all.totals)

    // A member: its own tasks (the deleted one too, apart), and its own task-less call.
    const mine = await actual(spend, member)
    expect(brief(mine.totals)).toEqual(
      seededSum(
        WINDOW,
        (call) =>
          ['t-own', 't-early', 't-deleted'].includes(call.taskId ?? '') ||
          (call.taskId === null && call.ownerUserId === 'u-m'),
      ),
    )
    expect(brief(mine.totals)).toEqual({ calls: 6, tokens: 242, costNano: 1_960 })
    expect(flat(mine.totals)).toEqual(
      await overviewUsage(calls, tasks, viewerOfActor(member), WINDOW),
    )
    expect(mine.detached).toEqual({ calls: 1, tokens: 6, costNano: 60 })
    expect(mine.earlier).toEqual({ units: 1, tokens: 33, costNano: 300 })
  })

  test('the store buckets by local time: a call moves into the neighbouring day; weeks start on Monday', async () => {
    const db = harness.db
    await seedWorld(db)
    const { spend } = compose(db)
    const tokensByBucket = (result: ObservationActual) =>
      result.buckets.map((bucket) => [
        bucket.start - T0,
        bucket.spend.calls,
        observationTokenTotal(bucket.spend.tokens),
      ])

    const utc = await actual(spend, admin)
    expect(utc.bucket).toBe('day')
    expect(tokensByBucket(utc)).toEqual([
      [0, 9, 312],
      [DAY, 0, 0],
      [2 * DAY, 0, 0],
      [3 * DAY, 1, 0],
      [4 * DAY, 0, 0],
      [5 * DAY, 0, 0],
      [6 * DAY, 0, 0],
    ])
    // UTC+8: local days start at 16:00 UTC; k2 (17:00 UTC) is the next local day.
    const east = await actual(spend, admin, { tzOffset: 480 })
    expect(tokensByBucket(east)).toEqual([
      [-8 * HOUR, 8, 257],
      [16 * HOUR, 1, 55],
      [40 * HOUR, 0, 0],
      [64 * HOUR, 1, 0],
      [88 * HOUR, 0, 0],
      [112 * HOUR, 0, 0],
      [136 * HOUR, 0, 0],
      [160 * HOUR, 0, 0],
    ])
    expect(brief(east.totals)).toEqual(brief(utc.totals))

    // 71 days: by week, from Monday 00:00 at UTC−5 (05:00 UTC).
    const long = { from: T0 - 70 * DAY, to: T0 + DAY }
    const weeks = await actual(spend, admin, { ...long, tzOffset: -300 })
    expect(weeks.bucket).toBe('week')
    expect(weeks.buckets).toHaveLength(12)
    for (const bucket of weeks.buckets) {
      const local = new Date(bucket.start - 300 * MIN)
      expect([local.getUTCDay(), local.getUTCHours(), local.getUTCMinutes()]).toEqual([1, 0, 0])
    }
    expect(
      weeks.buckets
        .filter((bucket) => bucket.spend.calls > 0)
        .map((bucket) => [bucket.start - T0, observationTokenTotal(bucket.spend.tokens)]),
    ).toEqual([
      // `old`, k1, k3, k4, k5: Sunday local time.
      [-7 * DAY + 5 * HOUR, 1_220],
      // k6 at 05:00 UTC is Monday 00:00 local; k7, p1, p2, k2.
      [5 * HOUR, 91],
    ])
    expect(brief(weeks.totals)).toEqual(seededSum(long))
  })

  test('narrower scopes and the filters the store applies', async () => {
    const db = harness.db
    await seedWorld(db)
    const { spend } = compose(db)

    // Workflow tasks only: not the deleted one, the retired kind, the vanished row or platform calls.
    const workflows = await actual(spend, admin, { type: 'workflow' })
    expect(brief(workflows.totals)).toEqual(
      seededSum(WINDOW, (call) => ['t-own', 't-early', 't-other'].includes(call.taskId ?? '')),
    )
    expect(workflows.detached).toBeNull()
    expect(workflows.earlier).toEqual({ units: 1, tokens: 33, costNano: 300 })
    const alpha = await actual(spend, member, { type: 'workflow', capability: 'wf-a' })
    expect(brief(alpha.totals)).toEqual({ calls: 4, tokens: 226, costNano: 1_800 })

    // The model's own part: the haiku part of k1 (unpriced) and p1.
    const haikuSpend = await actual(spend, admin, { onlyKind: 'model', only: 'rt-1/haiku' })
    expect(haikuSpend.totals).toEqual({
      calls: 2,
      failedCalls: 0,
      incompleteCalls: 0,
      unpricedCalls: 1,
      tokens: { input: 29, cacheRead: 0, cacheWrite: 0, output: 3 },
      costNano: 100,
    })
    // The sonnet part of the member's workflow calls: k1's sonnet part, k2, k3.
    const sonnetOfAlpha = await actual(spend, member, {
      type: 'workflow',
      capability: 'wf-a',
      onlyKind: 'model',
      only: 'rt-1/sonnet',
    })
    expect(brief(sonnetOfAlpha.totals)).toEqual({ calls: 3, tokens: 204, costNano: 1_800 })

    const coder = await actual(spend, admin, { onlyKind: 'agent', only: 'a2' })
    expect(brief(coder.totals)).toEqual({ calls: 1, tokens: 44, costNano: 400 })
    expect(coder.detached).toEqual({ calls: 0, tokens: 0, costNano: 0 })
    const memory = await actual(spend, admin, { onlyKind: 'system', only: 'memory-distill' })
    expect(brief(memory.totals)).toEqual({ calls: 1, tokens: 10, costNano: 100 })

    for (const [actor, over] of [
      [admin, { type: 'platform' }],
      [member, { type: 'platform' }],
      [admin, { type: 'platform', capability: 'intent' }],
    ] as const)
      await expect(spend.actual(actor, query(over))).rejects.toMatchObject({
        category: 'validation',
        code: 'observation-unsupported',
        details: { reason: 'actual-scope' },
      })
    // The task-less calls are part of "everything".
    expect(brief((await actual(spend, admin)).totals)).toEqual(seededSum(WINDOW))
  })
})
