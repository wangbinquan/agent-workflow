// RFC-633 design §8.3 (digital-employee row of the rule table), §2.2 #1, #2, #2a, #2c, §14
// item 1 — the digital-employee statistics read from the projection, against the in-memory engine
// of RFC-616/630 as the oracle, on both database engines.
//
// The cases are built with the in-memory fact fakes, projected by the real projector (the
// digital-employee assembler + `flattenUnit`) into the projection tables, and read back through
// `createEmployeeStatistics` over `createEmployeeQueries` (SQL) and `createProjectionQueries`. The
// oracle is `employeeSummary` over `createScopeLoader(…).assemble(…)` — what the summary of RFC-630
// computes for one employee. Locks:
//   - the work-item catalogue: the newest case's revision (#2), what the cases ran that it does not
//     list kept by reference and marked removed, completed with what the facts refer to;
//   - every number of the employee's own summary (outcomes, cycle, regions, work items, reviews,
//     feedback, approvals, blocks, the kind's metrics and hints), in both viewer scopes, under a
//     revision split, and for a scope with no case;
//   - the shared part of the summary as `baseSummaryOf` builds it;
//   - each case judged by its own type revision (#1, #2a): first pass, the boundary point and
//     whether first pass applies follow every case's own manifest — compared with a small
//     independent implementation, since the in-memory engine judges every case by the newest
//     case's; everything else still equals the engine;
//   - the columns only digital employees have on a type-level breakdown by capability.
import { describe, expect, test } from 'bun:test'
import {
  classifyTerminalKind,
  type ObservationCapabilityRef,
  type ProcessEmployeeSummary,
} from '@agent-workflow/shared'
import {
  boundaryWorkItemOf,
  employeeCapabilityExtra,
  employeeSummary,
  employeeUnitStatus,
} from '@/modules/run-observability/application/process/kinds/employee'
import { createScopeLoader } from '@/modules/run-observability/application/process/scopeLoader'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import { employeeAssembler } from '@/modules/run-observability/application/projection/employeeAssembly'
import type { UnitMark } from '@/modules/run-observability/application/projection/ports'
import { createProjector } from '@/modules/run-observability/application/projection/projector'
import { workflowAssembler } from '@/modules/run-observability/application/projection/workflowAssembly'
import { workgroupAssembler } from '@/modules/run-observability/application/projection/workgroupAssembly'
import type { ProjectedSummaryFrame } from '@/modules/run-observability/application/statistics/baseSummary'
import { createEmployeeStatistics } from '@/modules/run-observability/application/statistics/employeeStatistics'
import type { KindInput } from '@/modules/run-observability/application/statistics/kinds'
import type { StatisticsScope } from '@/modules/run-observability/application/statistics/ports'
import { capabilityGroupKey } from '@/modules/run-observability/domain/process/model'
import { median } from '@/modules/run-observability/domain/process/stats'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { createEmployeeQueries } from '@/modules/run-observability/infrastructure/statistics/employeeQueries'
import { createProjectionQueries } from '@/modules/run-observability/infrastructure/statistics/statisticsQueries'
import type {
  ProcessEmployeeCaseRow,
  ProcessEmployeeManifest,
  ProcessEmployeeRoundRow,
} from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  fakeProcessSources,
  gateRound,
  usageRow,
  type FakeProcessData,
} from './helpers/processMetricsFakes'

const M = 60_000
const H = 60 * M
const NOW = 500 * H
const WINDOW = { from: 0, to: 200 * H }

const ADMIN = { userId: 'admin', canReadAll: true } as const
const ALICE = { userId: 'alice', canReadAll: false } as const

const label = (text: string) => ({ 'zh-CN': text, 'en-US': text })

/** RFC-616's manifest (`rfc616-process-kinds.test.ts`): the spine ends at opening the MR. */
const REVISION_11: ProcessEmployeeManifest = {
  typeId: 'development',
  typeRevision: 11,
  regions: [
    {
      regionId: 'delivery',
      label: label('Deliver an MR'),
      order: 0,
      lanes: [{ laneId: 'main', label: label('Main'), order: 0, kind: 'spine' }],
    },
    {
      regionId: 'care',
      label: label('Look after the MR'),
      order: 1,
      lanes: [
        { laneId: 'review', label: label('Review feedback'), order: 0, kind: 'branch' },
        { laneId: 'pipeline', label: label('Pipeline'), order: 1, kind: 'branch' },
      ],
    },
  ],
  workItems: [
    {
      workItemRef: 'implement',
      regionId: 'delivery',
      laneId: 'main',
      order: 0,
      label: label('Implement'),
      nodeKind: 'business-tool',
    },
    {
      workItemRef: 'plan-review',
      regionId: 'delivery',
      laneId: 'main',
      order: 1,
      label: label('Plan review'),
      nodeKind: 'collaboration',
    },
    {
      workItemRef: 'open-mr',
      regionId: 'delivery',
      laneId: 'main',
      order: 2,
      label: label('Open MR'),
      nodeKind: 'system',
    },
    {
      workItemRef: 'repair-feedback',
      regionId: 'care',
      laneId: 'review',
      order: 0,
      label: label('Fix review issues'),
      nodeKind: 'business-tool',
    },
    {
      workItemRef: 'repair-pipeline',
      regionId: 'care',
      laneId: 'pipeline',
      order: 0,
      label: label('Fix the pipeline'),
      nodeKind: 'business-tool',
    },
  ],
  reworkWorkItemRefs: ['repair-feedback', 'repair-pipeline'],
}

/**
 * A newer revision: it declares no rework, its spine ends at the plan review, opening the MR moved
 * to a lane of its own and the pipeline fix is gone.
 */
const REVISION_12: ProcessEmployeeManifest = {
  typeId: 'development',
  typeRevision: 12,
  regions: [
    {
      regionId: 'delivery',
      label: label('Deliver an MR'),
      order: 0,
      lanes: [
        { laneId: 'main', label: label('Main'), order: 0, kind: 'spine' },
        { laneId: 'ship', label: label('Ship'), order: 1, kind: 'branch' },
      ],
    },
    {
      regionId: 'care',
      label: label('Look after the MR'),
      order: 1,
      lanes: [{ laneId: 'review', label: label('Review feedback'), order: 0, kind: 'branch' }],
    },
  ],
  workItems: [
    {
      workItemRef: 'implement',
      regionId: 'delivery',
      laneId: 'main',
      order: 0,
      label: label('Implement'),
      nodeKind: 'business-tool',
    },
    {
      workItemRef: 'plan-review',
      regionId: 'delivery',
      laneId: 'main',
      order: 1,
      label: label('Plan review'),
      nodeKind: 'collaboration',
    },
    {
      workItemRef: 'open-mr',
      regionId: 'delivery',
      laneId: 'ship',
      order: 0,
      label: label('Open MR'),
      nodeKind: 'system',
    },
    {
      workItemRef: 'repair-feedback',
      regionId: 'care',
      laneId: 'review',
      order: 0,
      label: label('Fix review issues'),
      nodeKind: 'business-tool',
    },
  ],
  reworkWorkItemRefs: null,
}

function caseRow(
  over: Partial<ProcessEmployeeCaseRow> & { caseId: string },
): ProcessEmployeeCaseRow {
  return {
    name: `case ${over.caseId}`,
    employeeId: 'emp-1',
    employeeName: 'Java backend',
    employeeTypeId: 'development',
    employeeTypeRevision: 11,
    employeeRevision: 3,
    typeId: 'development',
    typeRevision: 11,
    origin: 'manual',
    ownerUserId: 'alice',
    state: 'terminal',
    terminalKind: 'merged',
    blockReason: null,
    createdAt: 0,
    terminalAt: 0,
    ...over,
  }
}

function round(
  over: Partial<ProcessEmployeeRoundRow> & { caseId: string; roundId: string; workItemRef: string },
): ProcessEmployeeRoundRow {
  return { state: 'completed', attemptOrdinal: 0, createdAt: 0, settledAt: 0, ...over }
}

const lifecycle = (caseId: string, at: number, previousState: string | null, state: string) => ({
  subjectRef: caseId,
  occurredAt: at,
  eventTypeId: 'platform.employee-case.state-changed',
  summaryJson: JSON.stringify({ previousState, state }),
})

/** RFC-616's employee scenario, and a second employee. */
function scenario(): Partial<FakeProcessData> {
  return {
    usageSince: 0,
    manifests: new Map([['development@11', REVISION_11]]),
    cases: [
      // Merged in one go.
      { row: caseRow({ caseId: 'k1', createdAt: 10 * H, terminalAt: 20 * H }) },
      // Merged after fixing review feedback twice and one block.
      {
        row: caseRow({
          caseId: 'k2',
          ownerUserId: 'dave',
          employeeRevision: 4,
          createdAt: 30 * H,
          terminalAt: 60 * H,
        }),
      },
      {
        row: caseRow({
          caseId: 'k3',
          terminalKind: 'execution-failed',
          createdAt: 70 * H,
          terminalAt: 72 * H,
        }),
      },
      {
        row: caseRow({
          caseId: 'k4',
          terminalKind: 'closed',
          createdAt: 80 * H,
          terminalAt: 81 * H,
        }),
      },
      {
        row: caseRow({
          caseId: 'k5',
          terminalKind: 'completed',
          createdAt: 90 * H,
          terminalAt: 91 * H,
        }),
      },
      {
        row: caseRow({
          caseId: 'k6',
          state: 'blocked',
          terminalKind: null,
          blockReason: 'external dependency unavailable',
          createdAt: 100 * H,
          terminalAt: null,
        }),
      },
      // Another employee of the same type.
      {
        row: caseRow({
          caseId: 'q1',
          employeeId: 'emp-2',
          employeeName: 'Python backend',
          createdAt: 12 * H,
          terminalAt: 14 * H,
        }),
      },
      {
        row: caseRow({
          caseId: 'q2',
          employeeId: 'emp-2',
          employeeName: 'Python backend',
          terminalKind: 'execution-failed',
          createdAt: 40 * H,
          terminalAt: 45 * H,
        }),
      },
    ],
    rounds: [
      round({
        caseId: 'k1',
        roundId: 'k1-i',
        workItemRef: 'implement',
        createdAt: 10 * H,
        settledAt: 12 * H,
      }),
      round({
        caseId: 'k1',
        roundId: 'k1-p',
        workItemRef: 'plan-review',
        createdAt: 12 * H,
        settledAt: 14 * H,
      }),
      round({
        caseId: 'k1',
        roundId: 'k1-m',
        workItemRef: 'open-mr',
        createdAt: 14 * H,
        settledAt: 15 * H,
      }),
      round({
        caseId: 'k2',
        roundId: 'k2-i',
        workItemRef: 'implement',
        attemptOrdinal: 2,
        createdAt: 30 * H,
        settledAt: 34 * H,
      }),
      round({
        caseId: 'k2',
        roundId: 'k2-m',
        workItemRef: 'open-mr',
        createdAt: 34 * H,
        settledAt: 35 * H,
      }),
      round({
        caseId: 'k2',
        roundId: 'k2-f1',
        workItemRef: 'repair-feedback',
        state: 'failed',
        createdAt: 40 * H,
        settledAt: 41 * H,
      }),
      round({
        caseId: 'k2',
        roundId: 'k2-f2',
        workItemRef: 'repair-feedback',
        createdAt: 42 * H,
        settledAt: 44 * H,
      }),
      // A superseded plan is not a round.
      round({
        caseId: 'k2',
        roundId: 'k2-x',
        workItemRef: 'repair-pipeline',
        state: 'obsolete',
        createdAt: 45 * H,
        settledAt: null,
      }),
      round({
        caseId: 'k3',
        roundId: 'k3-i',
        workItemRef: 'implement',
        state: 'failed',
        createdAt: 70 * H,
        settledAt: 72 * H,
      }),
      // A work item the manifest does not list.
      round({
        caseId: 'k5',
        roundId: 'k5-s',
        workItemRef: 'sync-docs',
        createdAt: 90 * H,
        settledAt: 90.5 * H,
      }),
      round({
        caseId: 'k6',
        roundId: 'k6-i',
        workItemRef: 'implement',
        state: 'running',
        createdAt: 100 * H,
        settledAt: null,
      }),
      round({
        caseId: 'q1',
        roundId: 'q1-i',
        workItemRef: 'implement',
        createdAt: 12 * H,
        settledAt: 13 * H,
      }),
      round({
        caseId: 'q2',
        roundId: 'q2-i',
        workItemRef: 'implement',
        state: 'failed',
        createdAt: 40 * H,
        settledAt: 41 * H,
      }),
    ],
    metering: [
      { caseId: 'k1', roundId: 'k1-i', durationMs: 2 * H, totalTokens: 1_000 },
      { caseId: 'k2', roundId: 'k2-i', durationMs: 4 * H, totalTokens: 3_000 },
      { caseId: 'k2', roundId: 'k2-f2', durationMs: 2 * H, totalTokens: 900 },
      { caseId: 'q1', roundId: 'q1-i', durationMs: H, totalTokens: 100 },
    ],
    hostTasks: [
      { roundId: 'k1-i', taskId: 'h-k1-i' },
      { roundId: 'k1-p', taskId: 'h-k1-p' },
      // Three attempts of one round: the first is the first execution, the rest are retries.
      { roundId: 'k2-i', taskId: 'h-k2-i-1' },
      { roundId: 'k2-i', taskId: 'h-k2-i-2' },
      { roundId: 'k2-i', taskId: 'h-k2-i-3' },
      { roundId: 'k2-f2', taskId: 'h-k2-f2' },
      { roundId: 'q1-i', taskId: 'h-q1-i' },
    ],
    usage: [
      usageRow({ taskId: 'h-k1-i', tokens: 1_000 }),
      usageRow({ taskId: 'h-k2-i-1', tokens: 1_500 }),
      usageRow({ taskId: 'h-k2-i-2', tokens: 900 }),
      usageRow({ taskId: 'h-k2-i-3', tokens: 600 }),
      usageRow({ taskId: 'h-k2-f2', tokens: 900 }),
      usageRow({
        taskId: 'h-k2-f2',
        purpose: 'system',
        systemKind: 'memory-distiller',
        tokens: 50,
      }),
      usageRow({ taskId: 'h-q1-i', tokens: 100 }),
    ],
    gateRounds: [
      // The plan review of k1 happened in the host task of its plan-review round.
      gateRound({
        taskId: 'h-k1-p',
        gateNodeRunId: 'plan-run',
        openedAt: 12 * H,
        closedAt: 14 * H,
        outcome: 'approved',
        deciderUserId: 'bob',
        measures: { comments: 3, commenters: 1 },
        people: [{ userId: 'bob', comments: 3, answers: 0 }],
      }),
    ],
    approvals: [
      { caseId: 'k2', submittedAt: 46 * H, settledAt: 50 * H, status: 'approved' },
      // Still pending.
      { caseId: 'k6', submittedAt: 101 * H, settledAt: null, status: 'pending' },
    ],
    events: [
      lifecycle('k2', 30 * H, null, 'active'),
      lifecycle('k2', 36 * H, 'active', 'blocked'),
      lifecycle('k2', 39 * H, 'blocked', 'active'),
      lifecycle('k2', 60 * H, 'active', 'terminal'),
      // Ended while blocked: the span is void, it is still a block of the case.
      lifecycle('k4', 80 * H, null, 'active'),
      lifecycle('k4', 80.5 * H, 'active', 'blocked'),
      lifecycle('k4', 81 * H, 'blocked', 'terminal'),
      lifecycle('k6', 100 * H, null, 'active'),
      lifecycle('k6', 104 * H, 'active', 'blocked'),
      lifecycle('q2', 40 * H, null, 'active'),
      lifecycle('q2', 42 * H, 'active', 'blocked'),
      lifecycle('q2', 43 * H, 'blocked', 'active'),
      lifecycle('q2', 45 * H, 'active', 'terminal'),
    ],
    feedback: new Map<string, number | null>([
      ['k1', 0],
      ['k2', 8],
      ['k3', null],
      ['q1', 1],
    ]),
    operations: [
      {
        action: 'employee-case.resume',
        subjectKind: 'employee-case',
        subjectId: 'k2',
        actorUserId: 'bob',
        firstAt: 39 * H,
        lastAt: 39 * H,
      },
      {
        action: 'employee-case.terminate',
        subjectKind: 'employee-case',
        subjectId: 'k4',
        actorUserId: 'bob',
        firstAt: 81 * H,
        lastAt: 81 * H,
      },
      // Bob opened k1's plan half an hour after it was ready; the record hangs on the run that held it.
      {
        action: 'review.view',
        subjectKind: 'node-run',
        subjectId: 'plan-run',
        actorUserId: 'bob',
        firstAt: 12.5 * H,
        lastAt: 13 * H,
      },
    ],
    identities: [{ id: 'bob', username: 'bob', displayName: 'Bob' }],
  }
}

/** The scenario with a newer revision: two more cases, the newest under revision 12. */
function mixedScenario(): Partial<FakeProcessData> {
  const seed = scenario()
  return {
    ...seed,
    manifests: new Map([
      ['development@11', REVISION_11],
      ['development@12', REVISION_12],
    ]),
    cases: [
      ...seed.cases!,
      // Under revision 11: fixing review feedback is rework, so this is no first pass.
      { row: caseRow({ caseId: 'k8', createdAt: 105 * H, terminalAt: 108 * H }) },
      // The newest case, under revision 12.
      {
        row: caseRow({
          caseId: 'k7',
          typeRevision: 12,
          employeeTypeRevision: 12,
          createdAt: 110 * H,
          terminalAt: 115 * H,
        }),
      },
    ],
    rounds: [
      ...seed.rounds!,
      round({
        caseId: 'k8',
        roundId: 'k8-i',
        workItemRef: 'implement',
        createdAt: 105 * H,
        settledAt: 106 * H,
      }),
      round({
        caseId: 'k8',
        roundId: 'k8-m',
        workItemRef: 'open-mr',
        createdAt: 106 * H,
        settledAt: 107 * H,
      }),
      round({
        caseId: 'k8',
        roundId: 'k8-f',
        workItemRef: 'repair-feedback',
        createdAt: 107 * H,
        settledAt: 107.5 * H,
      }),
      round({
        caseId: 'k7',
        roundId: 'k7-i',
        workItemRef: 'implement',
        createdAt: 110 * H,
        settledAt: 111 * H,
      }),
      round({
        caseId: 'k7',
        roundId: 'k7-p',
        workItemRef: 'plan-review',
        createdAt: 111 * H,
        settledAt: 112 * H,
      }),
    ],
  }
}

async function projectAll(db: PersistenceDb, sources: ProcessSources, caseIds: readonly string[]) {
  const store = createProjectionStore(db)
  const marks: UnitMark[] = caseIds.map((unitId) => ({
    unitId,
    unitKind: 'case',
    reason: 'transition',
  }))
  await store.mark(marks, NOW)
  const claimed = await store.claim({
    owner: 'rfc633-employee-test',
    now: NOW,
    leaseMs: 60_000,
    throttleMs: 0,
    live: 10_000,
    background: 10_000,
  })
  expect(claimed.map((unit) => unit.unitId).sort()).toEqual([...caseIds].sort())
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
  expect(result.written).toBe(caseIds.length)
}

const caseIdsOf = (seed: Partial<FakeProcessData>) => seed.cases!.map((item) => item.row.caseId)

const capabilityOf = (id: string, name: string): ObservationCapabilityRef => ({
  type: 'digital-employee',
  id,
  name,
  deleted: false,
})

const frameOf = (
  window: { readonly from: number; readonly to: number },
  viewer: { readonly canReadAll: boolean },
  subject: { readonly id: string; readonly name: string },
  split: number | null,
): ProjectedSummaryFrame => ({
  asOf: NOW,
  from: window.from,
  to: window.to,
  tzOffset: 0,
  subjectId: subject.id,
  subjectName: subject.name,
  scope: viewer.canReadAll ? 'all' : 'own',
  compare: split === null ? { mode: 'off', split: null } : { mode: 'version', split },
  identities: [],
})

const scopeOf = (
  viewer: StatisticsScope['viewer'],
  capability: string | null,
  window: { readonly from: number; readonly to: number } = WINDOW,
): StatisticsScope => ({
  from: window.from,
  to: window.to,
  types: ['digital-employee'],
  capability,
  unitId: null,
  attribute: null,
  revision: null,
  viewer,
})

interface Request {
  readonly viewer: StatisticsScope['viewer']
  readonly employeeId: string
  readonly name: string
  readonly window?: { readonly from: number; readonly to: number }
  /** A revision split (compare by version). */
  readonly split?: number
}

/** The in-memory engine's summary of one employee (`observationSummary.ts` `capabilitySummary`). */
async function engineSummary(sources: ProcessSources, request: Request) {
  const window = request.window ?? WINDOW
  const people = request.viewer.canReadAll
  const loader = createScopeLoader(sources)
  const found = await loader.windowRows(
    request.viewer,
    { type: 'digital-employee', capability: request.employeeId },
    window,
    10_000,
  )
  const load = await loader.assemble(found.rows, 'full', NOW, { people })
  // `atRevision`: at or above the split is the current group.
  const split = request.split ?? null
  const current =
    split === null
      ? load.items
      : load.items.filter((item) => (item.facts.unit.subjectRevision ?? -Infinity) >= split)
  const baseline =
    split === null
      ? null
      : load.items.filter((item) => !((item.facts.unit.subjectRevision ?? -Infinity) >= split))
  const groupKey = `digital-employee:${request.employeeId}`
  const summary = employeeSummary({
    frame: frameOf(window, request.viewer, { id: request.employeeId, name: request.name }, split),
    load: load.employee,
    current,
    baseline,
    baselineExtras: null,
    people,
    now: NOW,
  })
  return { summary, stages: load.stagesOf(groupKey) }
}

/** The projection's summary of one employee. */
async function projectedSummary(db: PersistenceDb, sources: ProcessSources, request: Request) {
  const window = request.window ?? WINDOW
  const store = createProjectionStore(db)
  const queries = createProjectionQueries(db, store)
  const statistics = createEmployeeStatistics(createEmployeeQueries(db))
  const unfiltered = scopeOf(request.viewer, request.employeeId, window)
  const split = request.split ?? null
  const scope: StatisticsScope =
    split === null ? unfiltered : { ...unfiltered, revision: { side: 'current', split } }
  const [newest] = await queries.newestUnits(unfiltered, 1)
  const input: KindInput = {
    queries,
    sources,
    scope,
    baseline: split === null ? null : { ...unfiltered, revision: { side: 'baseline', split } },
    unfiltered,
    asOf: NOW,
    capability: capabilityOf(request.employeeId, request.name),
    newest: newest ?? null,
    people: request.viewer.canReadAll,
    frame: frameOf(window, request.viewer, { id: request.employeeId, name: request.name }, split),
  }
  const stages = await statistics.stages(input)
  const { detail, hints } = await statistics.detail(input, stages)
  return { statistics, input, stages, detail: detail as ProcessEmployeeSummary, hints }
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
  'typeId',
  'typeRevision',
  'employeeTypeRef',
  'outcomes',
  'cycle',
  'firstPassApplicable',
  'regions',
  'workItems',
  'review',
  'feedbackPerUnit',
  'approvals',
  'blocked',
  'hints',
] as const

const KIND_METRICS = ['mergeRate', 'blockedRate', 'firstPassRate'] as const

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

const kindPart = (summary: ProcessEmployeeSummary, fields: readonly string[] = KIND_FIELDS) =>
  close({ ...pick(summary, fields), metrics: pick(summary.metrics, KIND_METRICS) })

/**
 * An independent reading of design §2.2 #1 / #2a: each case by its own revision's manifest — first
 * pass of a merged, succeeded case is "no round of a declared rework item and never blocked", the
 * boundary is the first completed round of the last work item of the first region's spine.
 */
function ownJudgement(seed: Partial<FakeProcessData>, row: ProcessEmployeeCaseRow) {
  const manifest = seed.manifests!.get(`${row.typeId}@${row.typeRevision}`) ?? null
  const rounds = seed.rounds!.filter(
    (item) => item.caseId === row.caseId && item.state !== 'obsolete',
  )
  const refs = manifest?.reworkWorkItemRefs ?? null
  const bucket = row.state === 'terminal' ? classifyTerminalKind(row.terminalKind).bucket : null
  const reworked = refs !== null && rounds.some((item) => refs.includes(item.workItemRef))
  const blocked = seed.events!.some(
    (event) =>
      event.subjectRef === row.caseId &&
      (JSON.parse(event.summaryJson) as { readonly state: string }).state === 'blocked',
  )
  const firstPass =
    employeeUnitStatus(row) !== 'succeeded' || refs === null || bucket !== 'merged'
      ? null
      : !reworked && !blocked
  const boundary = boundaryWorkItemOf(manifest)
  const settled = rounds
    .filter(
      (item) =>
        item.workItemRef === boundary && item.state === 'completed' && item.settledAt !== null,
    )
    .map((item) => item.settledAt!)
    .sort((a, b) => a - b)
  return {
    firstPass,
    bucket,
    boundaryAt: boundary === null ? null : (settled[0] ?? null),
    reworkDeclared: refs !== null,
  }
}

describeEachProvider('RFC-633 digital-employee statistics', (harness) => {
  test('the work-item catalogue is the in-memory engine’s', async () => {
    const seed = scenario()
    const { sources } = fakeProcessSources(seed)
    await projectAll(harness.db, sources, caseIdsOf(seed))
    for (const viewer of [ADMIN, ALICE]) {
      const request = { viewer, employeeId: 'emp-1', name: 'Java backend' }
      const engine = await engineSummary(sources, request)
      const projected = await projectedSummary(harness.db, sources, request)
      expect([viewer.userId, close(projected.stages)]).toEqual([
        viewer.userId,
        close(engine.stages),
      ])
    }
    const { stages } = await projectedSummary(harness.db, sources, {
      viewer: ADMIN,
      employeeId: 'emp-1',
      name: 'Java backend',
    })
    // A work item the manifest does not list keeps its reference and is marked removed.
    expect(stages.find((stage) => stage.key === 'sync-docs')).toMatchObject({
      label: 'sync-docs',
      removed: true,
    })
  })

  test('the employee’s own numbers are the in-memory engine’s, in both viewer scopes', async () => {
    const seed = scenario()
    const { sources } = fakeProcessSources(seed)
    await projectAll(harness.db, sources, caseIdsOf(seed))
    for (const viewer of [ADMIN, ALICE])
      for (const [employeeId, name] of [
        ['emp-1', 'Java backend'],
        ['emp-2', 'Python backend'],
      ] as const) {
        const request = { viewer, employeeId, name }
        const engine = await engineSummary(sources, request)
        const projected = await projectedSummary(harness.db, sources, request)
        expect([viewer.userId, employeeId, kindPart(projected.detail)]).toEqual([
          viewer.userId,
          employeeId,
          kindPart(engine.summary),
        ])
        // A capability among several shows the hints its own summary shows.
        expect(await projected.statistics.hints(projected.input, projected.stages)).toEqual(
          projected.detail.hints,
        )
      }
    // The scenario reaches the parts it is there for.
    const { detail } = await projectedSummary(harness.db, sources, {
      viewer: ADMIN,
      employeeId: 'emp-1',
      name: 'Java backend',
    })
    expect(detail.typeRevision).toBe(11)
    expect(detail.employeeTypeRef).toEqual({ typeId: 'development', revision: 11 })
    expect(detail.firstPassApplicable).toBe(true)
    expect(detail.cycle?.sampleUnits).toBe(2)
    expect(detail.blocked.current).toEqual([
      { reason: 'external dependency unavailable', units: 1 },
    ])
    expect(detail.blocked.units).toBe(3)
    expect(detail.approvals.waitMs.n).toBe(1)
    expect(detail.workItems.find((item) => item.key === 'repair-feedback')?.rework).toBe(true)
  })

  test('the shared part of the summary is the in-memory engine’s', async () => {
    const seed = scenario()
    const { sources } = fakeProcessSources(seed)
    await projectAll(harness.db, sources, caseIdsOf(seed))
    for (const viewer of [ADMIN, ALICE]) {
      const request = { viewer, employeeId: 'emp-1', name: 'Java backend' }
      const engine = await engineSummary(sources, request)
      const projected = await projectedSummary(harness.db, sources, request)
      expect(close(pick(projected.detail, BASE_FIELDS))).toEqual(
        close(pick(engine.summary, BASE_FIELDS)),
      )
    }
  })

  test('a revision split: the current group, its baseline and the revisions of both', async () => {
    const seed = scenario()
    const { sources } = fakeProcessSources(seed)
    await projectAll(harness.db, sources, caseIdsOf(seed))
    const request = { viewer: ADMIN, employeeId: 'emp-1', name: 'Java backend', split: 4 }
    const engine = await engineSummary(sources, request)
    const projected = await projectedSummary(harness.db, sources, request)
    expect(kindPart(projected.detail)).toEqual(kindPart(engine.summary))
    expect(close(pick(projected.detail, ['compare', 'revisions', 'counts']))).toEqual(
      close(pick(engine.summary, ['compare', 'revisions', 'counts'])),
    )
    expect(projected.detail.counts.total).toBe(1)
    expect(projected.detail.compare.baselineUnits).toBe(5)
  })

  test('a scope with no case: an empty catalogue and the engine’s numbers of nothing', async () => {
    const seed = scenario()
    const { sources } = fakeProcessSources(seed)
    await projectAll(harness.db, sources, caseIdsOf(seed))
    const request = {
      viewer: ADMIN,
      employeeId: 'emp-1',
      name: 'Java backend',
      window: { from: 150 * H, to: 160 * H },
    }
    const engine = await engineSummary(sources, request)
    const projected = await projectedSummary(harness.db, sources, request)
    expect(projected.stages).toEqual([])
    expect(kindPart(projected.detail)).toEqual(kindPart(engine.summary))
    expect(projected.detail.typeId).toBeNull()
  })

  test('each case is judged by its own type revision; the catalogue is the newest case’s', async () => {
    const seed = mixedScenario()
    const { sources } = fakeProcessSources(seed)
    await projectAll(harness.db, sources, caseIdsOf(seed))
    const request = { viewer: ADMIN, employeeId: 'emp-1', name: 'Java backend' }
    const engine = await engineSummary(sources, request)
    const projected = await projectedSummary(harness.db, sources, request)
    // What does not depend on how a case is judged is the engine's, the catalogue included.
    const unjudged = KIND_FIELDS.filter(
      (field) => field !== 'cycle' && field !== 'firstPassApplicable',
    )
    expect(
      close({
        ...pick(projected.detail, unjudged),
        metrics: pick(projected.detail.metrics, ['mergeRate', 'blockedRate']),
      }),
    ).toEqual(
      close({
        ...pick(engine.summary, unjudged),
        metrics: pick(engine.summary.metrics, ['mergeRate', 'blockedRate']),
      }),
    )
    expect(projected.detail.typeRevision).toBe(12)
    expect(close(projected.stages)).toEqual(close(engine.stages))
    // The engine judges every case by revision 12, which declares no rework.
    expect(engine.summary.firstPassApplicable).toBe(false)
    expect(engine.summary.metrics.firstPassRate?.value ?? null).toBeNull()

    // Each case by its own revision.
    const own = seed
      .cases!.filter((item) => item.row.employeeId === 'emp-1')
      .map((item) => ({ row: item.row, ...ownJudgement(seed, item.row) }))
    const judged = own.filter((item) => item.firstPass !== null)
    expect(projected.detail.metrics.firstPassRate?.value ?? null).toBeCloseTo(
      judged.filter((item) => item.firstPass === true).length / judged.length,
      12,
    )
    expect(judged.length).toBe(3)
    expect(projected.detail.firstPassApplicable).toBe(own.some((item) => item.reworkDeclared))
    const merged = own.filter((item) => item.bucket === 'merged')
    const split = merged.filter((item) => item.boundaryAt !== null)
    expect(projected.detail.cycle).toEqual({
      sampleUnits: merged.length,
      beforeBoundaryMs: median(
        split.map((item) => Math.max(0, item.boundaryAt! - item.row.createdAt)),
      ),
      afterBoundaryMs: median(
        split.map((item) => Math.max(0, item.row.terminalAt! - item.boundaryAt!)),
      ),
      // How long a merged case waited does not depend on its revision.
      waitMs: engine.summary.cycle!.waitMs,
      // The boundary a page names is the newest revision's.
      boundaryKey: split.length > 0 ? boundaryWorkItemOf(REVISION_12) : null,
    })
    expect(projected.detail.cycle?.boundaryKey).toBe('plan-review')
    expect(projected.detail.cycle?.beforeBoundaryMs).toBe(2 * H)
    expect(projected.detail.cycle?.afterBoundaryMs).toBe(3 * H)
  })

  test('the columns only digital employees have on a breakdown by capability', async () => {
    const seed = scenario()
    const { sources } = fakeProcessSources(seed)
    await projectAll(harness.db, sources, caseIdsOf(seed))
    for (const viewer of [ADMIN, ALICE]) {
      const loader = createScopeLoader(sources)
      const found = await loader.windowRows(
        viewer,
        { type: 'digital-employee', capability: null },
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
        [...groups].map(([key, items]) => [key, employeeCapabilityExtra(items, load.employee)]),
      )
      const statistics = createEmployeeStatistics(createEmployeeQueries(harness.db))
      const queries = createProjectionQueries(harness.db, createProjectionStore(harness.db))
      const extras = await statistics.capabilityExtras!(queries, scopeOf(viewer, null), NOW)
      expect([viewer.userId, close(Object.fromEntries(extras))]).toEqual([
        viewer.userId,
        close(expected),
      ])
    }
  })
})

describe('RFC-633 digital-employee independent judgement', () => {
  test('the independent reading judges the mixed scenario as the design says', () => {
    const seed = mixedScenario()
    const byId = new Map(seed.cases!.map((item) => [item.row.caseId, ownJudgement(seed, item.row)]))
    expect(byId.get('k1')).toMatchObject({
      firstPass: true,
      boundaryAt: 15 * H,
      reworkDeclared: true,
    })
    expect(byId.get('k2')).toMatchObject({ firstPass: false, boundaryAt: 35 * H })
    expect(byId.get('k8')).toMatchObject({ firstPass: false, boundaryAt: 107 * H })
    expect(byId.get('k7')).toMatchObject({
      firstPass: null,
      boundaryAt: 112 * H,
      reworkDeclared: false,
    })
  })
})
