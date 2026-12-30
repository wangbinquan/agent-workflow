// RFC-630 (design/RFC-630-observability-scope-aspect-navigation/design.md §3.1, §7) — the
// module contract of run observation, on both providers.
//
// Locks the one assembly the roots bind (`composeRunObservation`): its write side and its
// observation use cases share one call ledger, so what runtime callers record is what the
// page reads back; platform windows are start-inclusive and end-exclusive and the system
// kind narrows them; a call finalized concurrently keeps its first final snapshot; a full
// page of calls takes a query budget that does not grow with the calls; and the assembly
// mounts exactly the eleven statistics routes (RFC-633 added the three routes of statistic
// jobs), the three price routes and the two text-theme analysis routes.
//
// RFC-633: lists have no cap any more — a page of calls carries its exact total and no
// `truncated` flag; a summary may be deferred to a statistic job (`ObservationSummaryDeferred`),
// which platform calls never are.
//
// The other contexts' facts are in-memory fakes here: platform calls belong to no task, and
// the real fact implementations have their own dual-provider tests.
import { uncheckedRounds } from './helpers/jobOutcomes'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { ObservationSummaryQuerySchema, type ObservationSummary } from '@agent-workflow/shared'
import { buildActor } from './helpers/auth/actor'
import { composeRunObservation } from '@/modules/run-observability/composition/runObservation'
import type {
  CallObservationStart,
  CallObservedUsage,
} from '@/modules/run-observability/application/callObservations'
import { describeEachProvider } from './helpers/eachProvider'
import { fakeProcessSources } from './helpers/processMetricsFakes'

const admin = buildActor({
  user: {
    id: 'contract-admin',
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    status: 'active',
  },
  source: 'session',
})
const platform = { type: 'platform', from: 1_000, to: 2_000, tzOffset: 0 } as const

function call(id: string, startedAt: number, systemKind = 'intent'): CallObservationStart {
  return {
    id,
    startedAt,
    purpose: 'system',
    taskId: null,
    nodeRunId: null,
    systemKind,
    agentId: null,
    agentName: 'contract-agent',
    runtimeId: null,
    runtimeName: null,
    protocol: 'opencode',
  }
}
function usage(input: number): CallObservedUsage {
  return {
    state: 'complete',
    models: [
      { model: 'contract-model', input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    ],
  }
}

describeEachProvider('run-observability assembled write and query contract', (harness) => {
  function compose() {
    const { sources } = fakeProcessSources()
    return composeRunObservation({
      writable: () => true,
      work: openApplicationWork(),
      rounds: uncheckedRounds,
      db: harness.db,
      runtimes: {
        async directory() {
          return { runtimes: [] }
        },
      },
      tasks: sources.tasks,
      workgroups: sources.workgroups,
      gates: sources.gates,
      employees: sources.employees,
      events: sources.events,
      alerts: sources.alerts,
      identities: sources.identities,
      workflowNames: sources.workflowNames,
      runner: {
        async run() {
          return { ok: false, code: 'contract-no-model', message: 'no model in the contract' }
        },
      },
      configuration: { read: async () => ({}) },
      clock: () => 3_000,
      report: () => {},
    })
  }

  /** The platform summary: computed now, never deferred (RFC-633 defers large own-unit scopes). */
  async function platformSummary(
    queries: ReturnType<typeof compose>['queries'],
  ): Promise<ObservationSummary> {
    const summary = await queries.summary(
      admin,
      ObservationSummaryQuerySchema.parse({ ...platform, compare: 'off' }),
    )
    if (summary === null || 'job' in summary) throw new Error('platform summaries answer at once')
    return summary
  }

  async function platformCalls(
    queries: ReturnType<typeof compose>['queries'],
    extra: { readonly capability?: string; readonly page?: number } = {},
  ) {
    const page = await queries.calls(admin, { ...platform, page: 1, ...extra })
    if (page === null) throw new Error('platform calls always answer')
    return page
  }

  test('platform windows are start-inclusive/end-exclusive and the system kind narrows them', async () => {
    const observation = compose()
    for (const [id, start, kind] of [
      ['before', 999, 'intent'],
      ['start', 1_000, 'intent'],
      ['inside', 1_999, 'narrative'],
      ['end', 2_000, 'intent'],
    ] as const)
      await observation.calls.accept(call(id, start, kind))

    const all = await platformCalls(observation.queries)
    expect(all.items.map((row) => row.id).sort()).toEqual(['inside', 'start'])
    // RFC-633: the total is exact; no cap, so no `truncated` flag.
    expect(all.total).toBe(2)
    expect('truncated' in all).toBe(false)
    const intent = await platformCalls(observation.queries, { capability: 'intent' })
    expect(intent.items.map((row) => row.id)).toEqual(['start'])
    expect(intent.total).toBe(1)

    const summary = await platformSummary(observation.queries)
    expect(summary.totals.calls).toBe(2)
  })

  test('concurrent finalization serializes each call and late progress cannot replace its final model snapshot', async () => {
    const { calls, queries } = compose()
    await calls.accept(call('serialized', 1_500))
    await Promise.all([
      calls.usage('serialized', usage(10)),
      calls.finish('serialized', { status: 'done', endedAt: 1_700, usage: usage(25) }),
      calls.usage('serialized', usage(999)),
      calls.finish('serialized', { status: 'failed', endedAt: 1_800, usage: usage(888) }),
    ])
    const page = await platformCalls(queries)
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ status: 'done', endedAt: 1_700, input: 25 })
    const summary = await platformSummary(queries)
    expect(summary.totals).toMatchObject({ calls: 1, failedCalls: 0, tokens: { input: 25 } })
  })

  test('a full page of calls takes a query budget that does not grow with the calls', async () => {
    const { calls, queries } = compose()
    const selectsOfOnePage = async () => {
      const recording = harness.recordStatements()
      try {
        await platformCalls(queries)
        return recording.selects().length
      } finally {
        recording.stop()
      }
    }
    for (let index = 0; index < 3; index++)
      await calls.accept(call(`page-${String(index).padStart(3, '0')}`, 1_500))
    const few = await selectsOfOnePage()
    for (let index = 3; index < 63; index++)
      await calls.accept(call(`page-${String(index).padStart(3, '0')}`, 1_500))
    const many = await selectsOfOnePage()
    expect(many).toBe(few)

    const first = await platformCalls(queries)
    expect(first.items).toHaveLength(first.pageSize)
    expect(first).toMatchObject({ total: 63, page: 1 })
    expect('truncated' in first).toBe(false)
    const second = await platformCalls(queries, { page: 2 })
    expect(second.items).toHaveLength(63 - first.pageSize)
    expect(
      new Set([...first.items, ...second.items].map((row) => row.id)).size,
      'two pages list every call once',
    ).toBe(63)

    const empty = await queries.calls(admin, { ...platform, from: 3_000, to: 4_000, page: 1 })
    expect(empty).toMatchObject({ items: [], total: 0 })
  })

  test('the assembly mounts the statistics, price and analysis routes and nothing else', () => {
    const app = new Hono()
    compose().mount(app)
    const mounted = [
      ...new Set(
        app.routes
          .filter((route) => route.method !== 'ALL')
          .map((route) => `${route.method} ${route.path}`),
      ),
    ].sort()
    expect(mounted).toEqual(
      [
        'GET /api/observability/scopes',
        'GET /api/observability/summary',
        // RFC-633 §9: statistic jobs of custom windows.
        'POST /api/observability/jobs',
        'GET /api/observability/jobs/:id',
        'DELETE /api/observability/jobs/:id',
        'GET /api/observability/units',
        'GET /api/observability/calls',
        'GET /api/observability/units/:type/:unitId',
        'GET /api/observability/units/:type/:unitId/calls',
        'GET /api/observability/live',
        'GET /api/observability/actual',
        'GET /api/observability/pricing',
        'GET /api/observability/pricing/:runtimeId/history',
        'POST /api/observability/pricing/:runtimeId',
        'GET /api/observability/process/subjects/:kind/:subjectId/insight',
        'POST /api/observability/process/subjects/:kind/:subjectId/insight',
      ].sort(),
    )
  })
})
