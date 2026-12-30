// RFC-371 v2 (design/RFC-371-run-observability/redesign-v2-20261014.md §3–§5),
// on both providers: one call row per runtime process updated in place, the
// price version frozen by acceptance time, and the ledger read back over the
// visible scope (administrators: everything; others: the tasks task-execution
// confirms plus their own task-less system calls).
//
// RFC-630 (design/RFC-630-observability-scope-aspect-navigation §7, §10) replaced the
// RFC-371 v2 read use cases. What this file read through them it now reads through
// the observation use cases, over the real call ledger and the real task facts (the
// other contexts' facts are in-memory fakes): the breakdown by model and a unit's call
// table name the built-in price line; a unit's row and call table hold every call of
// its task, made before the window too, each named by its node and which execution it
// was; a member reads the tasks it owns or takes part in and its own task-less calls.
// The call-time totals of the old overview are actual spend (rfc630-actual-spend-store);
// keyset pages gave way to page numbers (rfc630-observation-records, the module contract).
//
// RFC-633: the summary and the unit list are read from the statistics projection; the tests
// project their tasks (`projectObservationTasks`) before they read them. One unit's own call
// table is still read from its live facts.
import { uncheckedRounds } from './helpers/jobOutcomes'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  ObservationCallsQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  observationModelKey,
} from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeRunObservation } from '@/modules/run-observability/composition/runObservation'
import { createProcessTaskFacts } from '@/modules/task-execution/composition/processFacts'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import type { CallObservationStart } from '@/modules/run-observability/application/callObservations'
import { describeEachProvider } from './helpers/eachProvider'
import { fakeProcessSources } from './helpers/processMetricsFakes'
import { projectObservationTasks } from './helpers/statisticsProjection'
import { processTaskMembership } from './helpers/taskMembershipFacts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 9, 1)
const WINDOW = { from: T0, to: T0 + 7 * DAY, tzOffset: 0 }

function actor(id: string, role: 'admin' | 'user'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}
const admin = actor('u-admin', 'admin')
const member = actor('u-member', 'user')

const runtimes = {
  directory: async () => ({
    runtimes: [
      {
        registrationId: 'rt-1',
        name: 'claude-main',
        configurationRevision: 1,
        protocol: 'claude-code' as const,
        model: 'sonnet',
        enabled: true,
      },
    ],
  }),
}

/** The one assembly the roots bind, over the real task facts; the other contexts are fakes. */
function compose(db: PersistenceDb, now: { value: number }) {
  const { sources } = fakeProcessSources()
  return composeRunObservation({
    writable: () => true,
    work: openApplicationWork(),
    rounds: uncheckedRounds,
    db,
    runtimes,
    tasks: createProcessTaskFacts(db, processTaskMembership, () => now.value),
    workgroups: sources.workgroups,
    gates: sources.gates,
    employees: sources.employees,
    events: sources.events,
    alerts: sources.alerts,
    identities: sources.identities,
    workflowNames: sources.workflowNames,
    runner: {
      async run() {
        return { ok: false, code: 'store-no-model', message: 'no model in the store test' }
      },
    },
    configuration: { read: async () => ({}) },
    clock: () => now.value,
    report: () => {},
  })
}

type Queries = ReturnType<typeof compose>['queries']

/**
 * RFC-633: project the three base tasks as the drain loop would, over the same facts `compose`
 * reads (the real task facts, the other contexts' fakes), and record the history as complete.
 */
async function projectBase(db: PersistenceDb, now: { value: number }) {
  const { sources } = fakeProcessSources()
  await projectObservationTasks({
    db,
    facts: {
      tasks: createProcessTaskFacts(db, processTaskMembership, () => now.value),
      workgroups: sources.workgroups,
      gates: sources.gates,
      employees: sources.employees,
      events: sources.events,
      alerts: sources.alerts,
      identities: sources.identities,
      workflowNames: sources.workflowNames,
    },
    clock: () => now.value,
    taskIds: ['t-own', 't-collab', 't-hidden'],
  })
}

/** The table of one task's own calls, in the order they ran. */
async function unitCallsOf(queries: Queries, actor: Actor, unitId: string) {
  const page = await queries.unitCalls(actor, { type: 'workflow', unitId }, { page: 1 })
  if (page === null || 'redirect' in page) throw new Error('the unit was expected')
  return page.items
}

async function unitsOf(queries: Queries, actor: Actor) {
  const page = await queries.units(actor, ObservationUnitsQuerySchema.parse(WINDOW))
  if (page === null) throw new Error('every scope has units')
  return page.items
}

async function platformCallsOf(queries: Queries, actor: Actor) {
  const page = await queries.calls(
    actor,
    ObservationCallsQuerySchema.parse({ ...WINDOW, type: 'platform' }),
  )
  if (page === null) throw new Error('platform calls always answer')
  return page.items
}

async function seedTask(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly owner: string
    readonly startedAt: number
    readonly status: 'done' | 'failed' | 'running'
    readonly finishedAt?: number
  },
) {
  await taskFixture(db, {
    id: input.id,
    name: `task ${input.id}`,
    workflowId: 'wf',
    workflowSnapshot: '{}',
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read',
    baseBranch: 'main',
    branch: `agent-workflow/${input.id}`,
    status: input.status,
    inputs: '{}',
    startedAt: input.startedAt,
    finishedAt: input.finishedAt ?? null,
    runningMs: 0,
    ownerUserId: input.owner,
    executionLineageId: input.id,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: input.id, workflowRevision: null },
    ]),
  })
}

async function seedBase(db: PersistenceDb) {
  const { users, taskCollaborators } = tablesOf(db)
  for (const id of ['u-admin', 'u-member', 'u-other'])
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: id === 'u-admin' ? ('admin' as const) : ('user' as const),
      status: 'active' as const,
      createdAt: T0,
      updatedAt: T0,
    })
  await workflowFixture(db, { id: 'wf', name: 'wf', definition: '{}' })
  await seedTask(db, {
    id: 't-own',
    owner: 'u-member',
    startedAt: T0 + HOUR,
    status: 'done',
    finishedAt: T0 + 2 * HOUR,
  })
  await seedTask(db, {
    id: 't-collab',
    owner: 'u-other',
    startedAt: T0 + 3 * HOUR,
    status: 'failed',
    finishedAt: T0 + 5 * HOUR,
  })
  await seedTask(db, {
    id: 't-hidden',
    owner: 'u-other',
    startedAt: T0 + 4 * HOUR,
    status: 'running',
  })
  await insertOne(db, taskCollaborators, {
    taskId: 't-collab',
    userId: 'u-member',
    role: 'collaborator',
    addedBy: 'u-other',
    addedAt: T0,
  })
  for (const [id, retryIndex] of [
    ['nr-own-1', 0],
    ['nr-own-2', 1],
  ] as const)
    await nodeRunFixture(db, {
      id,
      taskId: 't-own',
      nodeId: 'plan',
      status: 'done',
      retryIndex,
      iteration: 0,
    })
}

function call(id: string, overrides: Partial<CallObservationStart> = {}): CallObservationStart {
  return {
    id,
    purpose: 'task',
    taskId: 't-own',
    nodeRunId: null,
    agentId: 'a1',
    agentName: 'planner',
    runtimeId: 'rt-1',
    runtimeName: 'claude-main',
    protocol: 'claude-code',
    startedAt: T0 + HOUR,
    ...overrides,
  }
}

const model = (
  name: string,
  input: number,
  output: number,
  extra: Partial<Record<string, number>> = {},
) => ({
  model: name,
  input,
  cacheRead: extra.cacheRead ?? 0,
  cacheWrite: extra.cacheWrite ?? 0,
  output,
  reasoning: extra.reasoning ?? 0,
})

describeEachProvider('RFC-371 v2 observation store', (harness) => {
  test('a call is accepted, updated in place, ended once and repaired after a restart', async () => {
    const db = harness.db
    await seedBase(db)
    const now = { value: T0 + HOUR }
    const { calls } = compose(db, now)
    const row = async (id: string) => {
      const { observationCalls } = tablesOf(db)
      return (await db.select().from(observationCalls).where(eq(observationCalls.id, id)))[0]!
    }
    const models = async (id: string) => {
      const { observationCallModels } = tablesOf(db)
      return await db
        .select()
        .from(observationCallModels)
        .where(eq(observationCallModels.callId, id))
    }

    await calls.accept(call('c1', { nodeRunId: 'nr-own-1' }))
    expect(await row('c1')).toMatchObject({
      status: 'running',
      usageState: 'pending',
      costState: 'none',
      endedAt: null,
    })

    await calls.usage('c1', { state: 'partial', models: [model('sonnet', 100, 10)] })
    expect(await row('c1')).toMatchObject({
      usageState: 'partial',
      inputTokens: 100,
      outputTokens: 10,
      costState: 'unpriced',
    })

    // The final snapshot replaces the model rows instead of adding to them.
    await calls.usage('c1', {
      state: 'complete',
      models: [model('sonnet', 200, 20, { reasoning: 5 }), model('haiku', 5, 5)],
    })
    expect(await row('c1')).toMatchObject({
      usageState: 'complete',
      inputTokens: 205,
      outputTokens: 25,
      reasoningTokens: 5,
    })
    expect((await models('c1')).map((m) => m.model).sort()).toEqual(['haiku', 'sonnet'])

    now.value = T0 + 2 * HOUR
    await calls.finish('c1', { status: 'done', endedAt: T0 + 2 * HOUR, usage: null })
    expect(await row('c1')).toMatchObject({
      status: 'done',
      endedAt: T0 + 2 * HOUR,
      usageState: 'complete',
    })
    // An ended call ignores late writes.
    await calls.usage('c1', { state: 'partial', models: [model('sonnet', 1, 1)] })
    await calls.finish('c1', { status: 'failed', endedAt: T0 + 3 * HOUR, usage: null })
    expect(await row('c1')).toMatchObject({ status: 'done', inputTokens: 205 })

    // A finish without any metered usage records the call as unreported.
    await calls.accept(call('c-silent'))
    await calls.finish('c-silent', { status: 'failed', endedAt: T0 + 2 * HOUR, usage: null })
    expect(await row('c-silent')).toMatchObject({ status: 'failed', usageState: 'none' })

    // Boot repair: only calls started before this boot.
    now.value = T0 + 5 * HOUR
    await calls.accept(call('c-stale', { startedAt: T0 + 4 * HOUR }))
    await calls.usage('c-stale', { state: 'partial', models: [model('sonnet', 7, 0)] })
    await calls.accept(call('c-fresh', { startedAt: T0 + 6 * HOUR }))
    now.value = T0 + 7 * HOUR
    expect(await calls.repairInterrupted(T0 + 5 * HOUR)).toBe(1)
    expect(await row('c-stale')).toMatchObject({
      status: 'interrupted',
      endedAt: T0 + 5 * HOUR,
      usageState: 'partial',
      inputTokens: 7,
    })
    expect(await row('c-fresh')).toMatchObject({ status: 'running' })
  })

  test('a call is priced by the version in force when it was accepted; saves use compare-and-set', async () => {
    const db = harness.db
    await seedBase(db)
    const now = { value: T0 }
    const { calls, pricing } = compose(db, now)
    const first = await pricing.save(
      'rt-1',
      {
        model: 'sonnet',
        rates: { input: '2', cacheRead: '0.5', cacheWrite: null, output: '8' },
        effectiveFrom: 0,
        note: 'acceptance rates',
        expectedLatestId: null,
      },
      'u-admin',
    )
    expect(first).toMatchObject({
      runtimeId: 'rt-1',
      model: 'sonnet',
      rates: { input: '2', cacheRead: '0.5', cacheWrite: null, output: '8' },
      createdAt: T0,
      createdBy: 'u-admin',
    })
    await expect(
      pricing.save(
        'rt-1',
        {
          model: 'sonnet',
          rates: { input: '1', cacheRead: null, cacheWrite: null, output: null },
          effectiveFrom: 0,
          note: '',
          expectedLatestId: null,
        },
        'u-admin',
      ),
    ).rejects.toMatchObject({ code: 'price-conflict' })
    await expect(
      pricing.save(
        'rt-missing',
        {
          model: 'sonnet',
          rates: { input: '1', cacheRead: null, cacheWrite: null, output: null },
          effectiveFrom: 0,
          note: '',
          expectedLatestId: null,
        },
        'u-admin',
      ),
    ).rejects.toMatchObject({ code: 'runtime-not-found' })

    // Accepted before the second version: keeps the first price for good.
    await calls.accept(call('p-early', { startedAt: T0 + 2 }))
    now.value = T0 + 5
    const second = await pricing.save(
      'rt-1',
      {
        model: 'sonnet',
        rates: { input: '4', cacheRead: '0.5', cacheWrite: '3', output: '8' },
        effectiveFrom: 0,
        note: 'raise',
        expectedLatestId: first.id,
      },
      'u-admin',
    )
    await calls.accept(call('p-late', { startedAt: T0 + 10 }))
    const million = model('sonnet', 1_000_000, 1_000_000, { cacheWrite: 10 })
    for (const id of ['p-early', 'p-late'])
      await calls.finish(id, {
        status: 'done',
        endedAt: T0 + 20,
        usage: { state: 'complete', models: [million, model('unknown-model', 5, 0)] },
      })
    const { observationCalls, observationCallModels } = tablesOf(db)
    const early = (
      await db.select().from(observationCalls).where(eq(observationCalls.id, 'p-early'))
    )[0]!
    const late = (
      await db.select().from(observationCalls).where(eq(observationCalls.id, 'p-late'))
    )[0]!
    // ¥2 + ¥8 known, cache write rate unknown → partial; the unknown model is unpriced.
    expect(early).toMatchObject({ costNano: 10_000_000_000, costState: 'partial' })
    // ¥4 + ¥8 + 10 × ¥3/M.
    expect(late).toMatchObject({ costNano: 12_000_030_000, costState: 'partial' })
    const lateModels = await db
      .select()
      .from(observationCallModels)
      .where(eq(observationCallModels.callId, 'p-late'))
    expect(lateModels.find((m) => m.model === 'sonnet')).toMatchObject({
      priceId: second.id,
      costNano: 12_000_030_000,
      costState: 'priced',
    })
    expect(lateModels.find((m) => m.model === 'unknown-model')).toMatchObject({
      priceId: null,
      costNano: null,
      costState: 'unpriced',
    })

    expect((await pricing.history('rt-1', 'sonnet')).items.map((v) => v.id)).toEqual([
      second.id,
      first.id,
    ])
    const directory = await pricing.directory()
    expect(directory.runtimes).toHaveLength(1)
    expect(directory.runtimes[0]).toMatchObject({
      runtimeId: 'rt-1',
      configuredModel: 'sonnet',
    })
    expect(directory.runtimes[0]!.models).toEqual([
      { model: 'sonnet', calls: 2, current: expect.objectContaining({ id: second.id }) },
      { model: 'unknown-model', calls: 2, current: null },
    ])
  })

  // RFC-633 AC-8 (design/RFC-633-observability-complete-live-statistics/design.md §14 item 9;
  // added by the takeover review of 2026-12-02, which found the rule had no test at all). The
  // statistics are projected per unit and projected again on every later signal: if a projection
  // priced calls itself, raising a price — or supplying one for a period that had none — would
  // rewrite a year of history the next time each unit is touched. Cost is what the ledger froze
  // when the call was accepted; the projection only adds it up.
  test('RFC-633 AC-8: a price changed, or supplied for the past, leaves what was counted as it was; a call started afterwards counts at the new price', async () => {
    const db = harness.db
    await seedBase(db)
    const now = { value: T0 }
    const { calls, pricing, queries } = compose(db, now)
    const rates = (input: string, output: string) => ({
      input,
      cacheRead: null,
      cacheWrite: null,
      output,
    })
    const million = (name: string, output = 1_000_000) => ({
      state: 'complete' as const,
      models: [model(name, 1_000_000, output)],
    })
    const first = await pricing.save(
      'rt-1',
      {
        model: 'sonnet',
        rates: rates('2', '8'),
        effectiveFrom: 0,
        note: '',
        expectedLatestId: null,
      },
      'u-admin',
    )
    // One call at the first price, and one of a model nobody has priced yet.
    now.value = T0 + HOUR
    await calls.accept(call('ac8-early', { startedAt: T0 + HOUR + 1 }))
    await calls.finish('ac8-early', {
      status: 'done',
      endedAt: T0 + HOUR + 2,
      usage: million('sonnet'),
    })
    await calls.accept(call('ac8-unpriced', { startedAt: T0 + HOUR + 3 }))
    await calls.finish('ac8-unpriced', {
      status: 'done',
      endedAt: T0 + HOUR + 4,
      usage: million('haiku', 0),
    })

    const byModel = async () => {
      await projectBase(db, now)
      const summary = await queries.summary(admin, ObservationSummaryQuerySchema.parse(WINDOW))
      if (summary === null || 'job' in summary) throw new Error('the summary was expected')
      return {
        total: summary.totals.costNano,
        models: Object.fromEntries(
          summary.breakdowns.model!.rows.map((row) => [
            row.key,
            {
              calls: row.measures.calls,
              costNano: row.measures.costNano,
              unpriced: row.measures.unpricedCalls,
            },
          ]),
        ),
      }
    }
    const sonnet = observationModelKey('rt-1', 'sonnet')
    const haiku = observationModelKey('rt-1', 'haiku')
    now.value = T0 + 2 * HOUR
    const before = await byModel()
    expect(before).toEqual({
      total: 10_000_000_000,
      models: {
        [sonnet]: { calls: 1, costNano: 10_000_000_000, unpriced: 0 },
        [haiku]: { calls: 1, costNano: 0, unpriced: 1 },
      },
    })

    // The price is doubled, and the unpriced model is given a price that reaches back to the start.
    now.value = T0 + 3 * HOUR
    await pricing.save(
      'rt-1',
      {
        model: 'sonnet',
        rates: rates('4', '16'),
        effectiveFrom: 0,
        note: 'raise',
        expectedLatestId: first.id,
      },
      'u-admin',
    )
    await pricing.save(
      'rt-1',
      {
        model: 'haiku',
        rates: rates('1', '1'),
        effectiveFrom: 0,
        note: 'supplied later',
        expectedLatestId: null,
      },
      'u-admin',
    )
    // Every unit is projected again, as any later signal does: what was counted is as it was.
    expect(await byModel()).toEqual(before)

    // Calls started after the change count at the prices in force then.
    now.value = T0 + 3 * HOUR + 10
    await calls.accept(call('ac8-late', { startedAt: T0 + 3 * HOUR + 10 }))
    await calls.finish('ac8-late', {
      status: 'done',
      endedAt: T0 + 3 * HOUR + 11,
      usage: million('sonnet'),
    })
    await calls.accept(call('ac8-late-haiku', { startedAt: T0 + 3 * HOUR + 12 }))
    await calls.finish('ac8-late-haiku', {
      status: 'done',
      endedAt: T0 + 3 * HOUR + 13,
      usage: million('haiku', 0),
    })
    // Read after they ended (a projection absorbs the calls that ended by its snapshot).
    now.value = T0 + 4 * HOUR
    expect(await byModel()).toEqual({
      total: 10_000_000_000 + 20_000_000_000 + 1_000_000_000,
      models: {
        [sonnet]: { calls: 2, costNano: 10_000_000_000 + 20_000_000_000, unpriced: 0 },
        [haiku]: { calls: 2, costNano: 1_000_000_000, unpriced: 1 },
      },
    })
  })

  // Locks the 2026-10-14 verification finding: system agents configured through
  // a legacy `*Model` setting run without a runtime registration and stayed
  // unpriced forever. They now price on their protocol's built-in line.
  test('a call without a runtime registration is priced on its protocol built-in line', async () => {
    const db = harness.db
    await seedBase(db)
    const now = { value: T0 }
    const { calls, pricing, queries } = compose(db, now)
    const builtin = {
      purpose: 'system' as const,
      systemKind: 'memory-distill',
      agentId: null,
      agentName: 'aw-memory-distiller',
      runtimeId: null,
      runtimeName: null,
      protocol: 'opencode',
    }
    const usage = {
      state: 'complete' as const,
      models: [model('opencode-go/deepseek', 1_000_000, 0)],
    }
    await calls.accept(call('b-unpriced', { ...builtin, startedAt: T0 + 1 }))
    await calls.finish('b-unpriced', { status: 'done', endedAt: T0 + 2, usage })
    const { observationCalls, observationCallModels } = tablesOf(db)
    expect(
      (await db.select().from(observationCalls).where(eq(observationCalls.id, 'b-unpriced')))[0],
    ).toMatchObject({ runtimeId: 'builtin:opencode', costState: 'unpriced' })
    // A call recorded before built-in keys existed joins the same line.
    await insertOne(db, observationCalls, {
      id: 'b-legacy',
      purpose: 'system',
      taskId: 't-own',
      nodeRunId: null,
      systemKind: 'memory-distill',
      systemLabel: null,
      ownerUserId: null,
      agentId: null,
      agentName: 'aw-memory-distiller',
      runtimeId: null,
      runtimeName: null,
      protocol: 'opencode',
      status: 'done',
      startedAt: T0 + 3,
      endedAt: T0 + 4,
      usageState: 'complete',
      inputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costNano: 0,
      costState: 'unpriced',
      updatedAt: T0 + 4,
    })
    await insertOne(db, observationCallModels, {
      callId: 'b-legacy',
      model: 'opencode-go/deepseek',
      inputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      priceId: null,
      costNano: null,
      costState: 'unpriced',
    })

    const before = await pricing.directory()
    expect(before.runtimes.map((runtime) => [runtime.runtimeId, runtime.builtin])).toEqual([
      ['rt-1', false],
      ['builtin:opencode', true],
    ])
    expect(before.runtimes[1]).toMatchObject({
      name: 'opencode',
      protocol: 'opencode',
      configuredModel: null,
      models: [{ model: 'opencode-go/deepseek', calls: 2, current: null }],
    })

    const saved = await pricing.save(
      'builtin:opencode',
      {
        model: 'opencode-go/deepseek',
        rates: { input: '2', cacheRead: '0.5', cacheWrite: '3', output: '8' },
        effectiveFrom: 0,
        note: '',
        expectedLatestId: null,
      },
      'u-admin',
    )
    expect(saved.runtimeId).toBe('builtin:opencode')
    // Only the built-in lines of known protocols exist.
    await expect(
      pricing.save(
        'builtin:unknown',
        {
          model: 'm',
          rates: { input: '1', cacheRead: null, cacheWrite: null, output: null },
          effectiveFrom: 0,
          note: '',
          expectedLatestId: null,
        },
        'u-admin',
      ),
    ).rejects.toMatchObject({ code: 'runtime-not-found' })

    now.value = T0 + 10
    await calls.accept(call('b-priced', { ...builtin, startedAt: T0 + 10 }))
    await calls.finish('b-priced', { status: 'done', endedAt: T0 + 11, usage })
    expect(
      (await db.select().from(observationCalls).where(eq(observationCalls.id, 'b-priced')))[0],
    ).toMatchObject({ costNano: 2_000_000_000, costState: 'priced' })

    // RFC-630: the breakdown by model reads all three calls on that one line, and the task's call
    // table names it for every call, the legacy row recorded without a runtime key included.
    await projectBase(db, now)
    const summary = await queries.summary(admin, ObservationSummaryQuerySchema.parse(WINDOW))
    // RFC-633: an administrator's summary is computed at once, never deferred to a job.
    if (summary === null || 'job' in summary) throw new Error('the summary was expected')
    const byModel = summary.breakdowns.model!.rows
    expect(byModel.map((row) => [row.key, row.measures.calls])).toEqual([
      [observationModelKey('builtin:opencode', 'opencode-go/deepseek'), 3],
    ])
    expect(byModel[0]!.measures).toMatchObject({ unpricedCalls: 2, costNano: 2_000_000_000 })
    expect(
      (await unitCallsOf(queries, admin, 't-own')).map((row) => [row.id, row.runtimeId]),
    ).toEqual([
      ['b-unpriced', 'builtin:opencode'],
      ['b-legacy', 'builtin:opencode'],
      ['b-priced', 'builtin:opencode'],
    ])
  })

  // Locks the 2026-10-14 verification finding: a process stopped from outside
  // may be mid-request, and OpenCode records a request's tokens only once it
  // completes, so the summary of a canceled or interrupted call is a lower bound.
  test('a canceled or interrupted call keeps its usage as a lower bound', async () => {
    const db = harness.db
    await seedBase(db)
    const now = { value: T0 }
    const { calls } = compose(db, now)
    const complete = { state: 'complete' as const, models: [model('sonnet', 10, 1)] }
    for (const [id, status] of [
      ['k-done', 'done'],
      ['k-failed', 'failed'],
      ['k-canceled', 'canceled'],
      ['k-interrupted', 'interrupted'],
    ] as const) {
      await calls.accept(call(id))
      await calls.finish(id, { status, endedAt: T0 + 1, usage: complete })
    }
    const { observationCalls } = tablesOf(db)
    const states = Object.fromEntries(
      (await db.select().from(observationCalls)).map((row) => [row.id, row.usageState]),
    )
    expect(states).toEqual({
      'k-done': 'complete',
      'k-failed': 'complete',
      'k-canceled': 'partial',
      'k-interrupted': 'partial',
    })
  })

  test('every call of a task reads back: before the window too, named by its node and execution', async () => {
    const db = harness.db
    await seedBase(db)
    const now = { value: T0 + 6 * DAY }
    const { calls, queries } = compose(db, now)
    const seedCall = async (
      input: CallObservationStart,
      usage: ReturnType<typeof model>[],
      status: 'done' | 'failed' = 'done',
    ) => {
      await calls.accept(input)
      await calls.finish(input.id, {
        status,
        endedAt: input.startedAt + 10 * 60_000,
        usage: { state: 'complete', models: usage },
      })
    }
    await seedCall(call('c-own', { nodeRunId: 'nr-own-1' }), [model('sonnet', 1000, 100)])
    await seedCall(
      call('c-own-retry', { nodeRunId: 'nr-own-2', startedAt: T0 + 2 * HOUR }),
      [model('sonnet', 500, 50)],
      'failed',
    )
    await seedCall(
      call('c-collab', {
        taskId: 't-collab',
        agentId: 'a2',
        agentName: 'coder',
        startedAt: T0 + DAY + HOUR,
      }),
      [model('haiku', 300, 30)],
    )
    await seedCall(
      call('s-merge', {
        purpose: 'system',
        systemKind: 'merge-resolve',
        agentId: null,
        agentName: 'aw-merge',
        startedAt: T0 + 3 * HOUR,
      }),
      [model('sonnet', 40, 4)],
    )
    await seedCall(
      call('s-mem', {
        purpose: 'system',
        taskId: null,
        systemKind: 'memory-distill',
        systemLabel: '记忆提取',
        ownerUserId: 'u-member',
        agentId: null,
        agentName: 'aw-memory-distiller',
        startedAt: T0 + 3 * DAY,
      }),
      [model('haiku', 10, 1)],
    )
    await seedCall(
      call('s-other', {
        purpose: 'system',
        taskId: null,
        systemKind: 'mcp-runtime-test',
        ownerUserId: 'u-other',
        agentId: null,
        agentName: 'aw-mcp-runtime-test',
        startedAt: T0 + 3 * DAY,
      }),
      [model('haiku', 1, 1)],
    )
    // Before the window: still a call of the task, which started inside it.
    await seedCall(call('c-old', { startedAt: T0 - DAY }), [model('sonnet', 9, 9)])

    await projectBase(db, now)
    const units = await unitsOf(queries, admin)
    expect(units.map((row) => row.unitId)).toEqual(['t-hidden', 't-collab', 't-own'])
    // A task's consumption includes its system work (the merge) and its call before the window.
    expect(units[2]).toMatchObject({ status: 'succeeded', calls: 4 })
    expect(units[2]!.tokenClasses).toMatchObject({ input: 1_549, output: 163 })

    const own = await unitCallsOf(queries, admin, 't-own')
    expect(own.map((row) => [row.id, row.nodeId, row.attempt])).toEqual([
      ['c-old', null, null],
      ['c-own', 'plan', 1],
      ['c-own-retry', 'plan', 2],
      ['s-merge', null, null],
    ])
    expect(own[1]!.models).toEqual([
      {
        model: 'sonnet',
        input: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 100,
        reasoning: 0,
        costNano: null,
      },
    ])
    expect(own.map((row) => row.unit?.id)).toEqual(['t-own', 't-own', 't-own', 't-own'])
    expect(await queries.unit(admin, { type: 'workflow', unitId: 'missing' }, {})).toBeNull()

    // Calls that belong to no task, of every owner.
    expect((await platformCallsOf(queries, admin)).map((row) => row.id)).toEqual([
      's-other',
      's-mem',
    ])
  })

  test('a member reads only the tasks it owns or takes part in, and its own task-less calls', async () => {
    const db = harness.db
    await seedBase(db)
    const now = { value: T0 + 6 * DAY }
    const { calls, queries } = compose(db, now)
    for (const input of [
      call('c-own'),
      call('c-collab', { taskId: 't-collab', startedAt: T0 + DAY }),
      call('c-hidden', { taskId: 't-hidden', startedAt: T0 + DAY }),
      call('s-merge', { purpose: 'system', systemKind: 'merge-resolve', startedAt: T0 + 2 * HOUR }),
      call('s-mem', {
        purpose: 'system',
        taskId: null,
        systemKind: 'memory-distill',
        ownerUserId: 'u-member',
        startedAt: T0 + 2 * DAY,
      }),
      call('s-other', {
        purpose: 'system',
        taskId: null,
        systemKind: 'memory-distill',
        ownerUserId: 'u-other',
        startedAt: T0 + 2 * DAY,
      }),
    ]) {
      await calls.accept(input)
      await calls.finish(input.id, {
        status: 'done',
        endedAt: input.startedAt + 1,
        usage: { state: 'complete', models: [model('sonnet', 10, 1)] },
      })
    }
    await projectBase(db, now)
    expect((await unitsOf(queries, member)).map((row) => row.unitId)).toEqual(['t-collab', 't-own'])
    expect(await queries.unit(member, { type: 'workflow', unitId: 't-hidden' }, {})).toBeNull()
    expect((await unitCallsOf(queries, member, 't-own')).map((row) => row.id)).toEqual([
      'c-own',
      's-merge',
    ])
    expect((await platformCallsOf(queries, member)).map((row) => row.id)).toEqual(['s-mem'])

    // Without task read permission nothing is read.
    const nobody = { ...member, permissions: new Set<string>() } as unknown as Actor
    expect(await unitsOf(queries, nobody)).toEqual([])
    expect(await platformCallsOf(queries, nobody)).toEqual([])
  })
})
