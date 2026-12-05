// RFC-633 §14 item 1 (design/RFC-633-observability-complete-live-statistics/design.md; proposal
// AC-2, AC-7, AC-9) — the oracle comparison where it needs more than "both engines answer alike":
//
// The rules RFC-633 adds, asserted on the projection against the in-memory engine:
//   - the previous period of a comparison that starts before the retention period is not
//     compared (`compare.unavailable: 'retention'`, no baseline); one the history backfill has not
//     reached yet neither (`'not-covered'`); a window the backfill has not reached is refused
//     (409 `observation-not-covered`, with the coverage) — design §6, §8.4;
//   - a window that starts before the retention floor counts from the floor (design §6, §7.1);
//   - hints read through the result cache (once a minute per capability version, design §8.10)
//     are the hints computed without it.
//
// And places where the projection must still give the oracle's numbers (AC-2) in situations the
// seeded world of the other oracle files keeps away from, so that each reads on its own:
//   - a mind-map round's category coverage is judged by the newest unit's definition (design
//     §2.2 #3, #8), also when an older revision configured other categories;
//   - a clarify follow-up call that is still running is placed on the stage whose round was open
//     when it started, as the ended ones are (design §8.1: running calls are read live);
//   - a workflow task without a source id names its stages from the newest task's frozen
//     definition (design §2.2 #3);
//   - a comparison's `baselineUnits` under an "only" part counts the baseline's units as the
//     oracle does.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  OBSERVATION_NOT_COVERED_CODE,
  ObservationCallsQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  type ObservationSummary,
  type ObservationSummaryDeferred,
  type ObservationSummaryQuery,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { createScopeLoader } from '@/modules/run-observability/application/process/scopeLoader'
import {
  PROJECTION_STATE_KEYS,
  coverageOf,
} from '@/modules/run-observability/application/projection/jobs'
import { workflowStatistics } from '@/modules/run-observability/application/statistics/kinds'
import { createResultCache } from '@/modules/run-observability/application/statistics/resultCache'
import {
  createProjectedSummary,
  type CachedHints,
} from '@/modules/run-observability/application/statistics/summary'
import { createProjectionQueries } from '@/modules/run-observability/infrastructure/statistics/statisticsQueries'
import type { ProcessTaskGateRoundRow } from '@/platform/contracts/processFacts'
import { OBSERVATION_FIGURE_RULES } from '@/modules/run-observability/application/statistics/summary'
import { describeEachProvider } from './helpers/eachProvider'
import {
  gateRound,
  nodeRun,
  person,
  taskUnit,
  workflowDefinition,
  type FakeTask,
} from './helpers/processMetricsFakes'
import {
  DAY,
  GONE_FLOW,
  HOUR,
  IDENTITIES,
  MIN,
  RETENTION_MS,
  buildOracleWorld,
  differences,
  oracleOf,
  reviewFlowDefinition,
  settle,
  without,
  type OracleWorld,
  type WorldCall,
} from './helpers/statisticsOracle'

const BUDGET_MS = 300_000
const NOW = Date.UTC(2026, 10, 20, 15, 30)
const WORLD = buildOracleWorld({ seed: 633, now: NOW })

const admin = person('root', 'admin')
const alice = person('alice', 'user')

const SEPARATE = ['coverage', 'candidates', 'identities'] as const

type SummaryRead = (
  actor: Actor,
  query: ObservationSummaryQuery,
) => Promise<ObservationSummary | ObservationSummaryDeferred | null>

async function summaryOf(
  engine: { readonly summary: SummaryRead },
  actor: Actor,
  query: Record<string, unknown>,
): Promise<ObservationSummary> {
  const found = await engine.summary(actor, ObservationSummaryQuerySchema.parse(query))
  if (found === null || typeof found !== 'object' || 'job' in found)
    throw new Error(`expected a summary, got ${JSON.stringify(found)}`)
  return found as ObservationSummary
}

/** One ended call of a task, with one priced model row. */
function call(
  over: Partial<WorldCall> & {
    readonly id: string
    readonly taskId: string | null
    readonly startedAt: number
  },
): WorldCall {
  return {
    nodeRunId: null,
    purpose: 'task',
    systemKind: null,
    ownerUserId: null,
    agentId: 'agent-design',
    agentName: 'Designer',
    runtimeId: 'rt-claude',
    runtimeName: 'Claude main',
    protocol: 'claude-code',
    status: 'done',
    endedAt: over.startedAt + 30_000,
    models: [
      { model: 'sonnet', input: 100, output: 50, cacheRead: 0, cacheWrite: 0, costNano: 10_000 },
    ],
    ...over,
  }
}

/** A small world of workflow tasks: their rows, definitions, runs, rounds and calls. */
function smallWorld(input: {
  readonly tasks: readonly FakeTask[]
  readonly definitions: ReadonlyMap<string, WorkflowDefinition>
  readonly nodeRuns: readonly ReturnType<typeof nodeRun>[]
  readonly gateRounds: readonly ProcessTaskGateRoundRow[]
  readonly calls: readonly WorldCall[]
  readonly workflowNames: ReadonlyMap<string, string>
}): OracleWorld {
  return {
    now: NOW,
    facts: {
      tasks: [...input.tasks],
      nodeRuns: [...input.nodeRuns],
      gateRounds: [...input.gateRounds],
      definitions: new Map(input.definitions),
      identities: [...IDENTITIES],
      workflowNames: new Map(input.workflowNames),
    },
    calls: input.calls,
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

const flowTask = (over: Parameters<typeof taskUnit>[0]): FakeTask => ({
  kind: 'workflow',
  row: taskUnit({ autoMs: HOUR / 2, ...over }),
})

describeEachProvider('RFC-633 statistics oracle: the rules', (harness) => {
  test(
    'a previous period before the retention period is not compared; the rest is the uncompared summary',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      for (const position of [{}, { type: 'workflow', capability: 'wf-review' }]) {
        const window = { from: NOW - 200 * DAY, to: NOW }
        // RFC-633 (new rule, design §8.4): the period before [now - 200 d, now) starts 400 days
        // ago, before the 366-day retention: "上一期超出统计保留期", no comparison.
        const projected = await summaryOf(env.projected, admin, {
          ...position,
          ...window,
          compare: 'period',
        })
        const uncompared = await summaryOf(env.oracle, admin, {
          ...position,
          ...window,
          compare: 'off',
        })
        expect(projected.compare).toEqual({
          mode: 'period',
          split: null,
          baselineUnits: 0,
          unavailable: 'retention',
        })
        expect(projected.baseline).toBeNull()
        expect(
          differences(
            without(uncompared, [...SEPARATE, 'compare', 'capability']),
            without(projected, [...SEPARATE, 'compare', 'capability']),
          ),
        ).toEqual([])
        if (uncompared.capability !== null && uncompared.capability.kind === 'workflow') {
          expect(
            differences(
              {
                ...uncompared.capability,
                compare: { ...uncompared.capability.compare, mode: 'period' },
              },
              projected.capability,
            ),
          ).toEqual([])
        }
      }
    },
    BUDGET_MS,
  )

  test(
    'while the backfill has not reached the previous period it is not compared; a window it has not reached is refused (409)',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const coveredFrom = NOW - 40 * DAY
      await env.store.setState(
        PROJECTION_STATE_KEYS.backfill,
        {
          startedAt: NOW - DAY,
          task: { startedAt: coveredFrom, taskId: 'x' },
          taskDone: false,
          caseDone: false,
          caseCursor: null,
          caseEdge: coveredFrom,
          coveredFrom,
        },
        NOW,
      )
      const coverage = await coverageOf(env.store, NOW)
      expect(coverage.coveredFrom).toBe(coveredFrom)
      expect(coverage.complete).toBe(false)

      // A 30-day window is covered; the period before it is not yet: "上一期建立中".
      const window = { from: NOW - 30 * DAY, to: NOW }
      const projected = await summaryOf(env.projected, admin, { ...window, compare: 'period' })
      const uncompared = await summaryOf(env.oracle, admin, { ...window, compare: 'off' })
      expect(projected.compare).toEqual({
        mode: 'period',
        split: null,
        baselineUnits: 0,
        unavailable: 'not-covered',
      })
      expect(projected.coverage.coveredFrom).toBe(coveredFrom)
      expect(projected.coverage.complete).toBe(false)
      expect(projected.coverage.backfill).toEqual({ done: 40 * DAY, total: RETENTION_MS })
      expect(
        differences(
          without(uncompared, [...SEPARATE, 'compare']),
          without(projected, [...SEPARATE, 'compare']),
        ),
      ).toEqual([])

      // A 60-day window starts before the coverage: no numbers, the coverage instead.
      const reads: (() => Promise<unknown>)[] = [
        () =>
          env.projected.summary(
            admin,
            ObservationSummaryQuerySchema.parse({ from: NOW - 60 * DAY, to: NOW }),
          ),
        () =>
          env.projected.units(
            admin,
            ObservationUnitsQuerySchema.parse({ from: NOW - 60 * DAY, to: NOW }),
          ),
      ]
      for (const read of reads) {
        const refused = await settle(read())
        expect(refused.ok).toBe(false)
        if (!refused.ok) {
          expect(refused.error.code).toBe(OBSERVATION_NOT_COVERED_CODE)
          expect((refused.error.details as { reason: string }).reason).toBe('backfill')
        }
      }
      // Units that have not ended are listed whatever the window: they read no window.
      const running = ObservationUnitsQuerySchema.parse({
        from: NOW - 60 * DAY,
        to: NOW,
        status: 'running',
      })
      const [oracleRunning, projectedRunning] = await Promise.all([
        env.oracle.units(admin, running),
        env.projected.units(admin, running),
      ])
      expect(
        differences(
          without(oracleRunning!, ['coverage']),
          without(projectedRunning!, ['coverage']),
        ),
      ).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    'a window that starts before the retention floor counts from the floor',
    async () => {
      // One unit started 368 days ago (the retention job has not cleaned it up yet).
      const ancient = flowTask({
        taskId: 'ancient-1',
        subjectId: 'wf-gone',
        subjectRevision: 1,
        status: 'done',
        startedAt: NOW - 368 * DAY,
        finishedAt: NOW - 368 * DAY + HOUR,
      })
      const world: OracleWorld = {
        ...WORLD,
        facts: {
          ...WORLD.facts,
          tasks: [...(WORLD.facts.tasks ?? []), ancient],
          definitions: new Map([
            ...(WORLD.facts.definitions ?? new Map()),
            ['ancient-1', GONE_FLOW],
          ]),
        },
        projectTaskIds: [...WORLD.projectTaskIds, 'ancient-1'],
      }
      const env = await oracleOf(harness.db, world)
      const window = { from: NOW - 370 * DAY, to: NOW - 5 * DAY }
      const projected = await summaryOf(env.projected, admin, window)
      const oracle = await summaryOf(env.oracle, admin, window)
      // The oracle still counts it; the projection counts from now − 366 days.
      expect(projected.totals.units).toBe(oracle.totals.units - 1)
      const page = ObservationUnitsQuerySchema.parse({ ...window, q: 'ancient-1' })
      const oracleUnits = (await env.oracle.units(admin, page))!
      const projectedUnits = (await env.projected.units(admin, page))!
      expect(oracleUnits.total).toBe(1)
      expect(projectedUnits.total).toBe(0)
    },
    BUDGET_MS,
  )

  test(
    'hints read through the result cache (once a minute per capability version) are the hints computed now',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const clock = () => NOW
      const sources = env.sources
      const queries = createProjectionQueries(harness.db, env.store)
      const kinds = {
        workflow: workflowStatistics,
        agent: workflowStatistics,
        workgroup: workflowStatistics,
        'digital-employee': workflowStatistics,
      }
      const coverage = async () =>
        await env.expectedCoverage({ type: null, capability: null, unit: null })
      const cached = createProjectedSummary({
        sources,
        loader: createScopeLoader(sources),
        queries,
        kinds,
        clock,
        coverage,
        hintCache: createResultCache<CachedHints>({
          clock,
          minIntervalMs: 60_000,
          maxEntries: 500,
        }),
        versionOf: async (scopeKey) => (await env.store.versions()).get(scopeKey) ?? 0,
      })
      for (const query of [
        { from: NOW - 30 * DAY, to: NOW },
        { type: 'workflow', from: NOW - 90 * DAY, to: NOW },
        { type: 'workflow', capability: 'wf-review', from: NOW - 30 * DAY, to: NOW },
        { type: 'agent', capability: 'ag-helper', from: NOW - 90 * DAY, to: NOW },
      ]) {
        const fresh = await summaryOf(env.projected, admin, query)
        // Twice: computed, then read from the cache.
        for (let round = 0; round < 2; round++) {
          const read = await summaryOf({ summary: cached }, admin, query)
          expect(differences(fresh.hints, read.hints)).toEqual([])
        }
      }
    },
    BUDGET_MS,
  )

  test(
    "a mind map is judged by the newest unit's definition, also when an older revision configured other categories",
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
      const world = smallWorld({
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
        definitions: new Map([
          ['mm-1', mindmapFlow(['A', 'B'])],
          ['mm-2', mindmapFlow(['A', 'B', 'C', 'D'])],
        ]),
        nodeRuns: [
          nodeRun({
            taskId: 'mm-1',
            nodeRunId: 'mm-1:r1',
            nodeId: 'design',
            startedAt: older + MIN,
            finishedAt: older + 5 * MIN,
            seq: 1,
          }),
          nodeRun({
            taskId: 'mm-2',
            nodeRunId: 'mm-2:r1',
            nodeId: 'design',
            startedAt: newer + MIN,
            finishedAt: newer + 5 * MIN,
            seq: 1,
          }),
        ],
        gateRounds: [
          round('mm-1', older + 10 * MIN, ['A', 'B']),
          round('mm-2', newer + 10 * MIN, ['A']),
        ],
        calls: [
          call({ id: 'c-mm-0', taskId: 'mm-1', nodeRunId: 'mm-1:r1', startedAt: older + 2 * MIN }),
        ],
        workflowNames: new Map([['wf-mm', 'Mind map flow']]),
      })
      const env = await oracleOf(harness.db, world)
      const query = { type: 'workflow', capability: 'wf-mm', from: NOW - 7 * DAY, to: NOW }
      const oracle = await summaryOf(env.oracle, admin, query)
      const projected = await summaryOf(env.projected, admin, query)
      // The newest unit (revision 2) configures A, B, C, D: (2 + 1) of (4 + 4) are covered.
      expect(oracle.gates.mindmap?.categoryCoverage).toBe(3 / 8)
      expect(differences(oracle.gates, projected.gates)).toEqual([])
      expect(differences(oracle.capability, projected.capability)).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    'a clarify follow-up call still running is placed on the stage whose round was open when it started',
    async () => {
      const start = NOW - 2 * HOUR
      const opened = start + 25 * MIN
      const followup = (id: string, startedAt: number, endedAt: number | null) =>
        call({
          id,
          taskId: 'fu-1',
          purpose: 'system',
          systemKind: 'clarify-followup',
          agentId: 'aw-followup',
          agentName: 'Follow-up',
          startedAt,
          endedAt,
          status: endedAt === null ? 'running' : 'done',
        })
      const world = smallWorld({
        tasks: [
          flowTask({
            taskId: 'fu-1',
            subjectId: 'wf-review',
            subjectRevision: 3,
            status: 'awaiting_human',
            startedAt: start,
            finishedAt: null,
            autoMs: null,
          }),
        ],
        definitions: new Map([['fu-1', reviewFlowDefinition(3)]]),
        nodeRuns: [
          nodeRun({
            taskId: 'fu-1',
            nodeRunId: 'fu-1:r1',
            nodeId: 'design',
            startedAt: start + MIN,
            finishedAt: start + 20 * MIN,
            seq: 1,
          }),
        ],
        gateRounds: [
          gateRound({
            taskId: 'fu-1',
            gateNodeRunId: 'fu-1:ask-gate',
            kind: 'clarify',
            stageNodeId: 'ask',
            relatedNodeId: 'design',
            ordinal: 1,
            openedAt: opened,
            closedAt: null,
            outcome: null,
            mindmap: true,
          }),
        ],
        calls: [
          call({ id: 'c-fu-1', taskId: 'fu-1', nodeRunId: 'fu-1:r1', startedAt: start + 2 * MIN }),
          followup('c-fu-2', opened + MIN, opened + MIN + 10_000),
          followup('c-fu-3', opened + 5 * MIN, null),
        ],
        workflowNames: new Map([['wf-review', 'Review flow']]),
      })
      const env = await oracleOf(harness.db, world)
      const query = { type: 'workflow', capability: 'wf-review', from: NOW - DAY, to: NOW }
      const oracle = await summaryOf(env.oracle, admin, query)
      const projected = await summaryOf(env.projected, admin, query)
      // Both follow-ups started while the round at "ask" was open: both are its system work.
      expect(oracle.breakdowns.stage?.rows.find((row) => row.key === 'ask')?.measures.calls).toBe(2)
      expect(differences(oracle.breakdowns.stage, projected.breakdowns.stage)).toEqual([])
      const calls = ObservationCallsQuerySchema.parse({
        type: 'workflow',
        capability: 'wf-review',
        from: NOW - DAY,
        to: NOW,
      })
      const [oracleCalls, projectedCalls] = await Promise.all([
        env.oracle.calls(admin, calls),
        env.projected.calls(admin, calls),
      ])
      expect(
        differences(without(oracleCalls!, ['coverage']), without(projectedCalls!, ['coverage'])),
      ).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    "a workflow task without a source id names its stages from the newest task's frozen definition",
    async () => {
      const definition = workflowDefinition([
        { id: 'alpha', kind: 'agent-single', title: 'Alpha' },
        { id: 'omega', kind: 'review', title: 'Omega' },
      ])
      const first = NOW - 2 * DAY
      const second = NOW - DAY
      const world = smallWorld({
        tasks: [
          flowTask({
            taskId: 'src-1',
            subjectId: null,
            subjectRevision: null,
            startedAt: first,
            finishedAt: first + HOUR,
          }),
          flowTask({
            taskId: 'src-2',
            subjectId: null,
            subjectRevision: null,
            startedAt: second,
            finishedAt: second + HOUR,
          }),
        ],
        definitions: new Map([
          ['src-1', definition],
          ['src-2', definition],
        ]),
        nodeRuns: [
          nodeRun({
            taskId: 'src-1',
            nodeRunId: 'src-1:r1',
            nodeId: 'alpha',
            startedAt: first + MIN,
            finishedAt: first + 10 * MIN,
            seq: 1,
          }),
          nodeRun({
            taskId: 'src-2',
            nodeRunId: 'src-2:r1',
            nodeId: 'alpha',
            startedAt: second + MIN,
            finishedAt: second + 10 * MIN,
            seq: 1,
          }),
        ],
        gateRounds: [
          gateRound({
            taskId: 'src-2',
            gateNodeRunId: 'src-2:omega-gate',
            stageNodeId: 'omega',
            relatedNodeId: 'alpha',
            openedAt: second + 15 * MIN,
            closedAt: second + 40 * MIN,
            deciderUserId: 'bob',
          }),
        ],
        calls: [
          call({
            id: 'c-src-1',
            taskId: 'src-1',
            nodeRunId: 'src-1:r1',
            startedAt: first + 2 * MIN,
          }),
          call({
            id: 'c-src-2',
            taskId: 'src-2',
            nodeRunId: 'src-2:r1',
            startedAt: second + 2 * MIN,
          }),
        ],
        workflowNames: new Map(),
      })
      const env = await oracleOf(harness.db, world)
      const query = { type: 'workflow', capability: '-', from: NOW - 7 * DAY, to: NOW }
      const oracle = await summaryOf(env.oracle, admin, query)
      const projected = await summaryOf(env.projected, admin, query)
      // The oracle reads the newest task's definition: "Alpha" is an agent stage, "Omega" a review.
      expect(
        oracle.breakdowns.stage?.rows.map((row) => [row.key, row.label, row.stage?.kind]),
      ).toEqual([
        ['alpha', 'Alpha', 'agent-single'],
        ['omega', 'Omega', 'review'],
      ])
      expect(differences(oracle.breakdowns.stage, projected.breakdowns.stage)).toEqual([])
      expect(differences(oracle.capability, projected.capability)).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    'a comparison under an "only" part counts the baseline\'s units as the in-memory engine does',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      for (const query of [
        // Only revision 3 has the call node: the units below revision 3 have nothing in it.
        {
          type: 'workflow',
          capability: 'wf-review',
          from: NOW - 30 * DAY,
          to: NOW,
          compare: 'version',
          split: 3,
          onlyKind: 'stage',
          only: 'call',
        },
        {
          type: 'workflow',
          capability: 'wf-review',
          from: NOW - 7 * DAY,
          to: NOW,
          compare: 'period',
          onlyKind: 'stage',
          only: 'loop',
        },
        {
          from: NOW - 7 * DAY,
          to: NOW,
          compare: 'period',
          onlyKind: 'agent',
          only: 'agent-helper',
        },
      ]) {
        for (const actor of [admin, alice]) {
          const oracle = await summaryOf(env.oracle, actor, query)
          const projected = await summaryOf(env.projected, actor, query)
          expect(differences(oracle.compare, projected.compare)).toEqual([])
          expect(differences(oracle.baseline, projected.baseline)).toEqual([])
        }
      }
    },
    BUDGET_MS,
  )

  test('T4: every design §8.3 figure rule is declared once with non-empty fields', () => {
    expect(OBSERVATION_FIGURE_RULES.length).toBeGreaterThanOrEqual(20)
    const keys = OBSERVATION_FIGURE_RULES.map((rule) => rule.id)
    expect(new Set(keys).size).toBe(keys.length)
    for (const rule of OBSERVATION_FIGURE_RULES) {
      expect(rule.sample.length).toBeGreaterThan(0)
      expect(rule.filter.length).toBeGreaterThan(0)
      expect(rule.aggregation.length).toBeGreaterThan(0)
      expect(rule.partRule.length).toBeGreaterThan(0)
      expect(rule.reference.length).toBeGreaterThan(0)
    }
  })

  test(
    'RFC-633 P1-2: onlyKind=model still produces agent and system candidates matching the in-memory engine',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const base = await summaryOf(env.projected, admin, {
        type: 'workflow',
        from: NOW - 30 * DAY,
        to: NOW,
      })
      const modelKey = base.candidates.model?.[0]?.key
      expect(modelKey).toBeDefined()
      const query = {
        type: 'workflow' as const,
        from: NOW - 30 * DAY,
        to: NOW,
        onlyKind: 'model' as const,
        only: modelKey!,
      }
      const oracle = await summaryOf(env.oracle, admin, query)
      const projected = await summaryOf(env.projected, admin, query)
      // Oracle returns `candidates: {}` by design; its breakdowns carry the exact partKeysOf sets.
      expect((projected.candidates.agent ?? []).map((c) => c.key).sort()).toEqual(
        (oracle.breakdowns.agent?.rows ?? []).map((r) => r.key).sort(),
      )
      expect((projected.candidates.agent ?? []).length).toBeGreaterThan(0)
      expect((projected.candidates.system ?? []).map((c) => c.key).sort()).toEqual(
        (oracle.breakdowns.system?.rows ?? []).map((r) => r.key).sort(),
      )
    },
    BUDGET_MS,
  )

  test(
    'RFC-633 P2-5 / 2A P2-1: a call started over 6 hours ago that finishes after last_projected_at stays counted (zero dip, including under only=agent/model)',
    async () => {
      const longStart = NOW - 10 * HOUR
      const def = workflowDefinition([
        { id: 'code', kind: 'agent-single', title: 'Code' },
        { id: 'review', kind: 'review', title: 'Review' },
      ])
      const world = smallWorld({
        tasks: [
          flowTask({
            taskId: 'long-call-task',
            subjectId: 'wf-long',
            subjectRevision: 1,
            startedAt: longStart,
            finishedAt: null,
            status: 'running',
            autoMs: null,
          }),
        ],
        definitions: new Map([['long-call-task', def]]),
        nodeRuns: [
          nodeRun({
            taskId: 'long-call-task',
            nodeRunId: 'nr-long-1',
            nodeId: 'code',
            seq: 1,
            status: 'failed',
            failureCode: 'E_OVER_6H',
            startedAt: longStart,
            finishedAt: longStart + 30 * MIN,
          }),
        ],
        gateRounds: [
          gateRound({
            taskId: 'long-call-task',
            gateNodeRunId: 'long-call-task:review-1',
            stageNodeId: 'review',
            relatedNodeId: 'code',
            openedAt: longStart + 40 * MIN,
            closedAt: longStart + 50 * MIN,
            deciderUserId: 'bob',
          }),
        ],
        calls: [
          call({
            id: 'call-over-6h',
            taskId: 'long-call-task',
            nodeRunId: 'nr-long-1',
            status: 'running',
            startedAt: longStart + MIN,
            endedAt: null,
          }),
        ],
        workflowNames: new Map([['wf-long', 'Long Flow']]),
      })
      const env = await oracleOf(harness.db, world)
      // Simulate `last_projected_at = NOW - 30m` and the >6h call ending at `NOW - 5m` before
      // re-projection runs (design §8.1: zero dip on finish).
      const { observationCalls, observationUnits } = tablesOf(harness.db)
      await harness.db
        .update(observationUnits)
        .set({ lastProjectedAt: NOW - 30 * MIN, finalAt: null })
        .where(eq(observationUnits.unitId, 'long-call-task'))
      await harness.db
        .update(observationCalls)
        .set({ status: 'done', endedAt: NOW - 5 * MIN, updatedAt: NOW - 5 * MIN })
        .where(eq(observationCalls.id, 'call-over-6h'))
      const res = await summaryOf(env.projected, admin, {
        type: 'workflow',
        capability: 'wf-long',
        from: NOW - 24 * HOUR,
        to: NOW,
      })
      expect(res.totals.calls).toBe(1)
      expect(res.totals.costNano).toBeGreaterThan(0)
      const agentKey = res.breakdowns.agent?.rows[0]?.key
      const modelKey = res.breakdowns.model?.rows[0]?.key
      expect(agentKey).toBeDefined()
      expect(modelKey).toBeDefined()
      // Under `onlyKind=agent` and `onlyKind=model`, `derivedExists` must also include the >6h
      // ended call so derived failureCodes / gateRounds do not dip until re-projection.
      for (const part of [
        { onlyKind: 'agent' as const, only: agentKey!, expectedGates: 1 },
        { onlyKind: 'model' as const, only: modelKey!, expectedGates: 0 },
      ]) {
        const filtered = await summaryOf(env.projected, admin, {
          type: 'workflow',
          capability: 'wf-long',
          from: NOW - 24 * HOUR,
          to: NOW,
          onlyKind: part.onlyKind,
          only: part.only,
        })
        expect(filtered.totals.calls).toBe(1)
        expect(filtered.totals.runs.count).toBe(1)
        expect(filtered.totals.failureCodes).toEqual([{ code: 'E_OVER_6H', runs: 1 }])
        expect(filtered.totals.gates.reduce((sum, g) => sum + g.rounds, 0)).toBe(part.expectedGates)
      }
    },
    BUDGET_MS,
  )
})
