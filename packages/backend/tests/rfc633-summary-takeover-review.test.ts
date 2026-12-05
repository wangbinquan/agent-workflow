// RFC-633 takeover review (2026-12-02) — the summary read path
// (design/RFC-633-observability-complete-live-statistics/design.md §8.4, §8.10, §2.2 #3, §7.3).
//
// Why this test exists: these are defects found when the first implementation was reviewed after
// the hand-over. None of them changed a number the oracle comparison reads, so every existing
// test stayed green while the page misbehaved:
//   - F-F2: "下一页" under the resolved alerts asked for the whole summary again — some 150 SQL
//     statements for fifty rows, and for a custom period a full recomputation inside the request.
//     A later page is now read by itself (`resolvedAlertsOnly`) and is never cached as a view;
//   - C-F6: a page number large enough to overflow the offset answered 500;
//   - B2-F3: a capability whose tasks were all archived answered "not found" for any time range
//     without one of its units, although archived units keep counting (design §7.3) and the same
//     capability with live tasks answered an empty summary;
//   - B2-F6: with the newest definition unreadable, the capability's own gates judged a mind map's
//     category coverage by each unit's own revision while the summary's gates called it unknown —
//     two numbers for one thing on one page;
//   - M3 / B1-F5: the summary's last result stood in for the next however old it was.
import { describe, expect, test } from 'bun:test'

import {
  OBSERVATION_LIVE_PAGE_SIZE,
  ObservationSummaryQuerySchema,
  type ObservationSummary,
  type ObservationSummaryDeferred,
  type ObservationSummaryQuery,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { createScopeLoader } from '@/modules/run-observability/application/process/scopeLoader'
import { workflowStatistics } from '@/modules/run-observability/application/statistics/kinds'
import {
  HINTS_MAX_STALE_MS,
  SUMMARY_MAX_STALE_MS,
  createCachedSummary,
  createProjectedSummary,
} from '@/modules/run-observability/application/statistics/summary'
import { createProjectionQueries } from '@/modules/run-observability/infrastructure/statistics/statisticsQueries'
import type { ProcessTaskGateRoundRow } from '@/platform/contracts/processFacts'
import { describeEachProvider } from './helpers/eachProvider'
import {
  alertRow,
  gateRound,
  nodeRun,
  person,
  taskUnit,
  workflowDefinition,
  type FakeTask,
} from './helpers/processMetricsFakes'
import {
  DAY,
  HOUR,
  IDENTITIES,
  MIN,
  oracleOf,
  type OracleWorld,
  type WorldCall,
} from './helpers/statisticsOracle'

const BUDGET_MS = 300_000
const NOW = Date.UTC(2026, 10, 20, 15, 30)
const admin = person('root', 'admin')

type SummaryRead = (
  actor: Actor,
  query: ObservationSummaryQuery,
) => Promise<ObservationSummary | ObservationSummaryDeferred | null>

const queryOf = (query: Record<string, unknown>) => ObservationSummaryQuerySchema.parse(query)

async function summaryOf(
  read: SummaryRead,
  actor: Actor,
  query: Record<string, unknown>,
): Promise<ObservationSummary> {
  const found = await read(actor, queryOf(query))
  if (found === null || typeof found !== 'object' || 'job' in found)
    throw new Error(`expected a summary, got ${JSON.stringify(found)}`)
  return found as ObservationSummary
}

const flowTask = (over: Parameters<typeof taskUnit>[0]): FakeTask => ({
  kind: 'workflow',
  row: taskUnit({ autoMs: HOUR / 2, ...over }),
})

function worldOf(input: {
  readonly tasks: readonly FakeTask[]
  readonly definitions?: ReadonlyMap<string, WorkflowDefinition>
  readonly nodeRuns?: readonly ReturnType<typeof nodeRun>[]
  readonly gateRounds?: readonly ProcessTaskGateRoundRow[]
  readonly alerts?: readonly ReturnType<typeof alertRow>[]
  readonly calls?: readonly WorldCall[]
  readonly workflowNames?: ReadonlyMap<string, string>
}): OracleWorld {
  return {
    now: NOW,
    facts: {
      tasks: [...input.tasks],
      nodeRuns: [...(input.nodeRuns ?? [])],
      gateRounds: [...(input.gateRounds ?? [])],
      definitions: new Map(input.definitions ?? []),
      alerts: [...(input.alerts ?? [])],
      identities: [...IDENTITIES],
      workflowNames: new Map(input.workflowNames ?? []),
    },
    calls: input.calls ?? [],
    units: input.tasks.map((task) => ({
      taskId: task.row.taskId,
      kind: 'workflow' as const,
      capability: task.row.subjectId ?? '-',
      status: task.row.status,
      startedAt: task.row.startedAt,
      ownerUserId: task.row.ownerUserId,
      collaborators: [],
    })),
    projectTaskIds: input.tasks.map((task) => task.row.taskId),
  }
}

const KINDS = {
  workflow: workflowStatistics,
  agent: workflowStatistics,
  workgroup: workflowStatistics,
  'digital-employee': workflowStatistics,
}

describeEachProvider('RFC-633 takeover review — a later page of resolved alerts', (harness) => {
  const RESOLVED = OBSERVATION_LIVE_PAGE_SIZE + 10
  const started = NOW - 3 * DAY
  const taskIds = ['al-1', 'al-2', 'al-3']
  const world = worldOf({
    tasks: taskIds.map((taskId, index) =>
      flowTask({
        taskId,
        subjectId: 'wf-alerts',
        subjectRevision: 1,
        status: 'done',
        startedAt: started + index * HOUR,
        finishedAt: started + index * HOUR + HOUR,
      }),
    ),
    alerts: [
      ...Array.from({ length: RESOLVED }, (_, index) =>
        alertRow({
          id: `resolved-${String(index).padStart(3, '0')}`,
          taskId: taskIds[index % taskIds.length]!,
          detectedAt: started + index * MIN,
          resolvedAt: started + index * MIN + 30_000,
        }),
      ),
      alertRow({ id: 'still-open', taskId: 'al-1', detectedAt: started + 5 * HOUR }),
    ],
    workflowNames: new Map([['wf-alerts', 'Alerts flow']]),
  })
  const window = { from: NOW - 7 * DAY, to: NOW }

  /** The projected summary with every statistics query it makes recorded by name. */
  async function recordedSummary() {
    const env = await oracleOf(harness.db, world)
    const real = createProjectionQueries(harness.db, env.store)
    const asked: string[] = []
    const queries = new Proxy(real, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          asked.push(String(property))
          return (value as (...inner: unknown[]) => unknown).apply(target, args)
        }
      },
    })
    const summary = createProjectedSummary({
      sources: env.sources,
      loader: createScopeLoader(env.sources),
      queries,
      kinds: KINDS,
      clock: () => NOW,
      coverage: async () =>
        await env.expectedCoverage({ type: null, capability: null, unit: null }),
    })
    return { env, summary, asked }
  }

  test(
    'the page alone: its fifty rows and their total, with nothing else of the summary computed',
    async () => {
      const { summary, asked } = await recordedSummary()
      const first = await summaryOf(summary, admin, window)
      expect(first.resolvedAlertsOnly).toBeUndefined()
      expect(first.totals.units).toBe(3)
      expect(first.resolvedAlerts).toMatchObject({
        total: RESOLVED,
        page: 1,
        pageSize: OBSERVATION_LIVE_PAGE_SIZE,
      })
      expect(first.resolvedAlerts.items).toHaveLength(OBSERVATION_LIVE_PAGE_SIZE)
      const fullQueries = new Set(asked)
      expect(fullQueries.size).toBeGreaterThan(3)

      asked.length = 0
      const second = await summaryOf(summary, admin, { ...window, resolvedPage: 2 })
      expect(second.resolvedAlertsOnly).toBe(true)
      expect(second.resolvedAlerts).toMatchObject({
        total: RESOLVED,
        page: 2,
        pageSize: OBSERVATION_LIVE_PAGE_SIZE,
      })
      expect(second.resolvedAlerts.items).toHaveLength(10)
      // The two pages are the resolved alerts, each once; the open one is on neither.
      const ids = [...first.resolvedAlerts.items, ...second.resolvedAlerts.items].map(
        (alert) => alert.id,
      )
      expect(new Set(ids).size).toBe(RESOLVED)
      expect(ids).not.toContain('still-open')
      // Nothing but the page was read.
      expect(asked).toEqual(['resolvedAlerts'])
      // The rest is empty, and says whose page it is: the page on screen keeps its own summary.
      expect(second.scope).toEqual(first.scope)
      expect({ from: second.from, to: second.to }).toEqual({ from: first.from, to: first.to })
      expect(second.trend.points).toEqual([])
      expect(second.breakdowns).toEqual({})
      expect(second.hints).toEqual([])
      expect(second.note.units).toBe(0)
    },
    BUDGET_MS,
  )

  test(
    'inside a capability and under "只看" the page keeps its scope; a page past the end is empty, however far',
    async () => {
      const { summary, asked } = await recordedSummary()
      const scoped = {
        ...window,
        type: 'workflow',
        capability: 'wf-alerts',
        onlyKind: 'origin',
        only: 'manual',
      }
      const first = await summaryOf(summary, admin, scoped)
      asked.length = 0
      const second = await summaryOf(summary, admin, { ...scoped, resolvedPage: 2 })
      expect(second.resolvedAlertsOnly).toBe(true)
      expect(second.scope.capability).toEqual(first.scope.capability)
      expect(second.scope.only).toMatchObject({ kind: 'origin', key: 'manual' })
      expect(second.resolvedAlerts.total).toBe(first.resolvedAlerts.total)
      // The capability is looked up (it may not exist); no statistic is.
      expect(asked.filter((name) => name !== 'newestUnits')).toEqual(['resolvedAlerts'])

      const past = await summaryOf(summary, admin, { ...window, resolvedPage: 9 })
      expect(past.resolvedAlerts).toMatchObject({ items: [], total: RESOLVED, page: 9 })
      // An offset no table reaches is no error.
      const absurd = await summaryOf(summary, admin, {
        ...window,
        resolvedPage: 1_000_000_000_000_000,
      })
      expect(absurd.resolvedAlerts).toMatchObject({ items: [], total: RESOLVED })
      // A capability that does not exist is still not found.
      expect(
        await summary(
          admin,
          queryOf({ ...window, type: 'workflow', capability: 'wf-never', resolvedPage: 2 }),
        ),
      ).toBeNull()
    },
    BUDGET_MS,
  )
})

describeEachProvider(
  'RFC-633 takeover review — a capability whose tasks are all archived',
  (harness) => {
    test(
      'an empty summary for a time range without its units, not "not found"',
      async () => {
        const old = NOW - 40 * DAY
        const world = worldOf({
          tasks: [
            flowTask({
              taskId: 'arch-1',
              subjectId: 'wf-retired',
              subjectRevision: 1,
              status: 'done',
              startedAt: old,
              finishedAt: old + HOUR,
            }),
          ],
          // The workflow itself is deleted: nothing but the units names it.
          workflowNames: new Map(),
        })
        const env = await oracleOf(harness.db, world)
        const position = { type: 'workflow', capability: 'wf-retired' }
        // Archived: the task's rows are gone, the projection is its only record.
        await harness.session.transaction(async (tx) => {
          await env.store.markArchivedInTx(tx, ['arch-1'], NOW)
        })
        env.data.tasks.splice(0, env.data.tasks.length)

        const wide = await summaryOf(env.projected.summary, admin, {
          ...position,
          from: NOW - 60 * DAY,
          to: NOW,
        })
        expect(wide.totals.units).toBe(1)

        const recent = await summaryOf(env.projected.summary, admin, {
          ...position,
          from: NOW - 7 * DAY,
          to: NOW,
        })
        expect(recent.totals.units).toBe(0)
        expect(recent.scope.capability).toEqual(wide.scope.capability)
        expect(recent.scope.capability).toMatchObject({ type: 'workflow', id: 'wf-retired' })

        // A capability no unit ever had is not found, as before.
        expect(
          await env.projected.summary(
            admin,
            queryOf({ type: 'workflow', capability: 'wf-never', from: NOW - 7 * DAY, to: NOW }),
          ),
        ).toBeNull()
      },
      BUDGET_MS,
    )
  },
)

describeEachProvider(
  'RFC-633 takeover review — a mind map’s coverage when the newest definition cannot be read',
  (harness) => {
    /** Every `categoryCoverage` anywhere in a value. */
    const coveragesIn = (value: unknown, out: (number | null)[] = []): (number | null)[] => {
      if (value === null || typeof value !== 'object') return out
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'categoryCoverage') out.push(inner as number | null)
        else coveragesIn(inner, out)
      }
      return out
    }

    test(
      'the capability’s own gates and the summary’s gates say the same: unknown',
      async () => {
        const mindmapFlow = (categories: readonly string[]) =>
          workflowDefinition([
            { id: 'design', kind: 'agent-single', title: 'Design' },
            {
              id: 'ask',
              kind: 'clarify',
              title: 'Ask',
              interactionMode: 'mindmap',
              mindmap: { categories },
            },
          ])
        const older = NOW - 3 * DAY
        const newer = NOW - DAY
        const round = (taskId: string, openedAt: number, categories: readonly string[]) =>
          gateRound({
            taskId,
            gateNodeRunId: `${taskId}:ask-gate`,
            kind: 'clarify',
            stageNodeId: 'ask',
            relatedNodeId: 'design',
            ordinal: 1,
            openedAt,
            closedAt: openedAt + 20 * MIN,
            outcome: 'continue',
            deciderUserId: 'alice',
            mindmap: true,
            measures: { questions: 2, questionsInitial: 2, depthSum: 3, depthMax: 2 },
            categories,
          })
        const run = (taskId: string, at: number) =>
          nodeRun({
            taskId,
            nodeRunId: `${taskId}:r1`,
            nodeId: 'design',
            startedAt: at + MIN,
            finishedAt: at + 5 * MIN,
            seq: 1,
          })
        const world = worldOf({
          tasks: [
            flowTask({
              taskId: 'mm-1',
              subjectId: 'wf-mm',
              subjectRevision: 1,
              startedAt: older,
              finishedAt: older + HOUR,
            }),
            flowTask({
              taskId: 'mm-2',
              subjectId: 'wf-mm',
              subjectRevision: 2,
              startedAt: newer,
              finishedAt: newer + HOUR,
            }),
          ],
          // The older unit's revision is known and fully covered; the newest unit's is not saved.
          definitions: new Map([['mm-1', mindmapFlow(['A', 'B'])]]),
          nodeRuns: [run('mm-1', older), run('mm-2', newer)],
          gateRounds: [
            round('mm-1', older + 10 * MIN, ['A', 'B']),
            round('mm-2', newer + 10 * MIN, ['A']),
          ],
          workflowNames: new Map([['wf-mm', 'Mind map flow']]),
        })
        const env = await oracleOf(harness.db, world)
        const summary = await summaryOf(env.projected.summary, admin, {
          type: 'workflow',
          capability: 'wf-mm',
          from: NOW - 7 * DAY,
          to: NOW,
        })
        expect(summary.gates.mindmap?.maps).toBe(2)
        expect(summary.gates.mindmap?.categoryCoverage).toBeNull()
        const own = coveragesIn(summary.capability)
        expect(own.length).toBeGreaterThan(0)
        expect(own.every((coverage) => coverage === null)).toBe(true)
      },
      BUDGET_MS,
    )
  },
)

describe('RFC-633 takeover review — the cached summary', () => {
  const reader = person('root', 'admin', ['tasks:read:all'])
  const summaryAt = (label: string) => ({ label }) as unknown as ObservationSummary

  test('how long a last result may stand in: two minutes for a summary, five for hints', () => {
    expect(SUMMARY_MAX_STALE_MS).toBe(120_000)
    expect(HINTS_MAX_STALE_MS).toBe(300_000)
  })

  test('a later page of resolved alerts is never a cached view: read every time, and it leaves the first page’s view alone', async () => {
    let now = NOW
    const computed: number[] = []
    const cached = createCachedSummary({
      compute: async (_actor, query) => {
        computed.push(query.resolvedPage)
        return summaryAt(`page-${query.resolvedPage}-${computed.length}`)
      },
      versionOf: async () => 1,
      clock: () => now,
    })
    const window = { from: NOW - 7 * DAY, to: NOW }
    const first = await cached(reader, queryOf(window))
    expect(await cached(reader, queryOf(window))).toBe(first)
    expect(computed).toEqual([1])

    const second = await cached(reader, queryOf({ ...window, resolvedPage: 2 }))
    const again = await cached(reader, queryOf({ ...window, resolvedPage: 2 }))
    expect(second).not.toBe(again)
    expect(computed).toEqual([1, 2, 2])
    // The first page's view is still the one cached.
    expect(await cached(reader, queryOf(window))).toBe(first)
    expect(computed).toEqual([1, 2, 2])
    now += 1
    cached.clear()
  })

  test('a view nobody read for more than two minutes is computed before it is answered', async () => {
    let now = NOW
    let version = 1
    const computed: string[] = []
    const cached = createCachedSummary({
      compute: async () => {
        computed.push(`at+${(now - NOW) / 1_000}s`)
        return summaryAt(computed.at(-1)!)
      },
      versionOf: async () => version,
      clock: () => now,
    })
    // A fixed period: the window slides with now, the view is the same.
    const read = async () =>
      (await cached(reader, queryOf({ from: now - 7 * DAY, to: now }))) as unknown as {
        label: string
      }
    expect((await read()).label).toBe('at+0s')

    // A minute later something changed: the last result at once, a new one behind it.
    now += 60_000
    version = 2
    expect((await read()).label).toBe('at+0s')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(computed).toEqual(['at+0s', 'at+60s'])

    // The page was closed for ten minutes. What it last showed is not handed out again.
    now += 600_000
    version = 3
    expect((await read()).label).toBe('at+660s')
    expect(computed).toEqual(['at+0s', 'at+60s', 'at+660s'])
    cached.clear()
  })
})
