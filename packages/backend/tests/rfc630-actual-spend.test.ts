// RFC-630 design §8 (design/RFC-630-observability-scope-aspect-navigation/design.md §8;
// proposal §6.1) — locks "actual spend" (期间实际消耗), the one number on the observation page
// taken by the time each call started instead of by the time its unit started:
//   - the totals are the sum of the buckets; every bucket of the window is there, empty ones
//     with zeros; weeks start on Monday in the request's offset; an offset moves a call into the
//     neighbouring day;
//   - "earlier": a unit that started before the window is counted once, with exactly what its
//     calls inside the window spent; a case counts by its own start, not by its host task's;
//   - the scope "everything" includes the calls that belong to no unit (a deleted task, a retired
//     kind, the host task of an agent action, a task row that is gone) and reports them apart;
//     every narrower scope leaves them out and reports null;
//   - an internal host task counts under its case (named by the lineage, or found through its
//     round); a workflow a digital employee runs as a tool counts under that workflow;
//   - scope by type and by capability, with the capability's name; the "only" filters origin,
//     owner (only for a caller who may read every task), version, agent, model (that model's own
//     tokens and cost) and system kind — every kind, the sessions of commit and push and of
//     conflict resolution included, which record their calls with their kind (implementation
//     gate, finding A4);
//   - 422 for platform calls (counted by their own start already: their cost is their actual
//     spend), a stage, a cause, a filter not offered at the position, an unreadable model key;
//     null for a capability that never had a visible unit;
//   - a member sees only the calls of tasks and cases it may see and its own platform calls; a
//     caller who may read no task gets zeros;
//   - RFC-371 v2's read budget; one aggregate without chunking when every task is in the scope,
//     otherwise 500 task ids per statement.
//
// RFC-633: the page reads actual spend from the statistics projection, without any budget
// (design §8.8; `rfc633-list-queries`, `rfc633-statistics-oracle-*`). This in-memory engine is
// the projection's oracle now; it kept the budget for a member, but no answer carries a
// `partial` flag any more.
import { describe, expect, test } from 'bun:test'
import {
  ObservationActualQuerySchema,
  observationTokenTotal,
  type ObservationActual,
  type ProcessOrigin,
} from '@agent-workflow/shared'
import type {
  CallAggregate,
  CallBucketOptions,
  CallFilter,
  CallGroup,
  CallStore,
  GroupedModelAggregate,
  ModelGroup,
} from '@/modules/run-observability/application/ports/callStore'
import {
  ACTUAL_TASK_BUDGET,
  createActualSpend,
} from '@/modules/run-observability/application/process/actualSpend'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import {
  NO_SPEND,
  actualBucketsOf,
  actualStoreBucketMs,
  detachedOf,
  earlierOf,
  placeInScope,
  placeOfTask,
  spendOfBuckets,
  type ActualPlace,
  type ActualScope,
  type ActualUnit,
} from '@/modules/run-observability/domain/process/actualSpend'
import type { Actor } from './helpers/auth/actor'
import {
  PROCESS_FACT_ID_BATCH,
  type ProcessEmployeeCaseRow,
  type ProcessEmployeeRoundRow,
  type ProcessTaskLineageRow,
  type ProcessViewer,
} from '@/platform/contracts/processFacts'
import { fakeProcessSources, person, taskUnit, type FakeCase } from './helpers/processMetricsFakes'
import { httpStatusOf } from '@/platform/http/errorStatus'
import type { AppErrorCategory } from '@/platform/errors/errorCategory'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** Monday 2026-11-02 00:00 UTC. */
const T0 = Date.UTC(2026, 10, 2)

const admin = person('u-admin', 'admin')
const member = person('u-m', 'user')
const nobody = person('u-none', 'user', [])

// --- an in-memory call ledger with the call store's semantics ------------------------------

interface Part {
  readonly model: string
  readonly input: number
  readonly output?: number
  /** Default ten nano-yuan per token; null: the part has no price. */
  readonly costNano?: number | null
}

interface Call {
  readonly id: string
  readonly taskId: string | null
  readonly startedAt: number
  readonly parts: readonly Part[]
  readonly purpose?: 'task' | 'system'
  readonly systemKind?: string | null
  readonly ownerUserId?: string | null
  /** Default `a1`. */
  readonly agentKey?: string
  /** Default `rt-1`. */
  readonly runtimeKey?: string
  readonly status?: 'done' | 'failed' | 'interrupted' | 'running'
  readonly incomplete?: boolean
}

const sonnet = (tokens: number): Part => ({ model: 'sonnet', input: tokens })
const haiku = (tokens: number): Part => ({ model: 'haiku', input: tokens })

const partTokens = (part: Part) => part.input + (part.output ?? 0)
const partCost = (part: Part) =>
  part.costNano === undefined ? 10 * partTokens(part) : (part.costNano ?? 0)

interface StoreCall {
  readonly method: 'aggregate' | 'aggregateModels'
  readonly scope: CallFilter['scope']['kind']
  readonly ids: number
  readonly group: string
  readonly bucketMs: number | null
}

function bucketStartOf(time: number, options: CallBucketOptions): number {
  const offset = options.offsetMinutes * 60_000
  return Math.floor((time + offset) / options.bucketMs) * options.bucketMs - offset
}

function ledgerStore(
  calls: readonly Call[],
  log: StoreCall[],
  windowIds?: () => readonly string[],
): CallStore {
  const matches = (call: Call, filter: CallFilter): boolean => {
    const scope = filter.scope
    if (scope.kind === 'tasks' && scope.taskIds.length > PROCESS_FACT_ID_BATCH)
      throw new RangeError('task id batch exceeds 500')
    const scoped =
      scope.kind === 'all'
        ? true
        : scope.kind === 'tasks'
          ? call.taskId !== null && scope.taskIds.includes(call.taskId)
          : scope.kind === 'detached'
            ? call.taskId === null
            : call.taskId === null && call.ownerUserId === scope.userId
    return (
      scoped &&
      (filter.from === undefined || call.startedAt >= filter.from) &&
      (filter.to === undefined || call.startedAt < filter.to) &&
      (!filter.purpose || (call.purpose ?? 'task') === filter.purpose) &&
      (!filter.systemKind || call.systemKind === filter.systemKind) &&
      (filter.agentKey === undefined || (call.agentKey ?? 'a1') === filter.agentKey)
    )
  }
  const keyOf = (
    call: Call,
    group: string,
    options: number | CallBucketOptions | undefined,
  ): string | null => {
    if (group === 'task') return call.taskId
    if (group === 'none') return null
    if (group !== 'bucket' || typeof options !== 'object') throw new Error(`unexpected ${group}`)
    return String(bucketStartOf(call.startedAt, options))
  }
  const record = (
    method: StoreCall['method'],
    filter: CallFilter,
    group: string,
    options: number | CallBucketOptions | undefined,
  ) =>
    log.push({
      method,
      scope: filter.scope.kind,
      ids: filter.scope.kind === 'tasks' ? filter.scope.taskIds.length : 0,
      group,
      bucketMs: typeof options === 'object' ? options.bucketMs : null,
    })
  const failed = (call: Call) => (call.status === 'failed' || call.status === 'interrupted' ? 1 : 0)

  return {
    async windowTaskIds(from: number, to: number, limit: number) {
      if (windowIds) return windowIds().slice(0, limit)
      const ids = calls
        .filter((call) => call.taskId !== null && call.startedAt >= from && call.startedAt < to)
        .map((call) => call.taskId!)
      return [...new Set(ids)].slice(0, limit)
    },
    async aggregate(filter: CallFilter, group: CallGroup, options?: number | CallBucketOptions) {
      record('aggregate', filter, group, options)
      if (filter.model) throw new Error('actual spend reads models through aggregateModels')
      const rows = new Map<string | null, CallAggregate>()
      for (const call of calls) {
        if (!matches(call, filter)) continue
        const key = keyOf(call, group, options)
        const before = rows.get(key)
        rows.set(key, {
          key,
          label: null,
          calls: (before?.calls ?? 0) + 1,
          endedCalls: (before?.endedCalls ?? 0) + (call.status === 'running' ? 0 : 1),
          incompleteCalls: (before?.incompleteCalls ?? 0) + (call.incomplete ? 1 : 0),
          failedCalls: (before?.failedCalls ?? 0) + failed(call),
          input: (before?.input ?? 0) + call.parts.reduce((sum, part) => sum + part.input, 0),
          cacheRead: 0,
          cacheWrite: 0,
          output:
            (before?.output ?? 0) + call.parts.reduce((sum, part) => sum + (part.output ?? 0), 0),
          reasoning: 0,
          costNano:
            (before?.costNano ?? 0) + call.parts.reduce((sum, part) => sum + partCost(part), 0),
          unpricedCalls:
            (before?.unpricedCalls ?? 0) +
            (call.parts.some((part) => part.costNano === null) ? 1 : 0),
          durationMs: 0,
          tasks: 0,
          agents: 0,
        })
      }
      return [...rows.values()]
    },
    async aggregateModels(
      filter: CallFilter,
      group: ModelGroup = 'none',
      options?: CallBucketOptions,
    ) {
      record('aggregateModels', filter, group, options)
      const rows = new Map<string, GroupedModelAggregate>()
      for (const call of calls) {
        if (!matches(call, filter)) continue
        const runtime = call.runtimeKey ?? 'rt-1'
        for (const part of call.parts) {
          if (
            filter.model &&
            (filter.model.runtimeKey !== runtime || filter.model.model !== part.model)
          )
            continue
          const key = keyOf(call, group, options)
          const id = JSON.stringify([runtime, part.model, key])
          const before = rows.get(id)
          rows.set(id, {
            key,
            runtimeId: runtime,
            runtimeName: null,
            protocol: 'claude-code',
            model: part.model,
            calls: (before?.calls ?? 0) + 1,
            endedCalls: (before?.endedCalls ?? 0) + (call.status === 'running' ? 0 : 1),
            incompleteCalls: (before?.incompleteCalls ?? 0) + (call.incomplete ? 1 : 0),
            failedCalls: (before?.failedCalls ?? 0) + failed(call),
            input: (before?.input ?? 0) + part.input,
            cacheRead: 0,
            cacheWrite: 0,
            output: (before?.output ?? 0) + (part.output ?? 0),
            reasoning: 0,
            costNano: (before?.costNano ?? 0) + partCost(part),
            unpricedCalls: (before?.unpricedCalls ?? 0) + (part.costNano === null ? 1 : 0),
            // The actual-spend store's aggregate reads no durations: none are seeded.
            durationMs: 0,
          })
        }
      }
      return [...rows.values()]
    },
  } as unknown as CallStore
}

// --- tasks, cases and rounds ------------------------------------------------------------------

interface TaskSeed {
  readonly id: string
  /** The raw subject kind. */
  readonly kind: string
  readonly startedAt: number
  readonly subjectId?: string | null
  readonly subjectName?: string | null
  readonly revision?: number | null
  readonly origin?: ProcessOrigin
  readonly owner?: string | null
  readonly collaborators?: readonly string[]
  readonly roundId?: string | null
  readonly caseId?: string | null
  readonly deleted?: boolean
}

const sees = (viewer: ProcessViewer, task: TaskSeed) =>
  viewer.canReadAll ||
  task.owner === viewer.userId ||
  (task.collaborators ?? []).includes(viewer.userId)

function lineageOf(
  tasks: readonly TaskSeed[],
  viewer: ProcessViewer,
  ids: readonly string[],
): ProcessTaskLineageRow[] {
  if (ids.length > PROCESS_FACT_ID_BATCH) throw new RangeError('id batch exceeds 500')
  const wanted = new Set(ids)
  return tasks
    .filter((task) => wanted.has(task.id))
    .map((task) => ({
      taskId: task.id,
      name: `task ${task.id}`,
      subjectKind: task.kind,
      subjectId: task.subjectId ?? null,
      subjectName: task.subjectName ?? null,
      subjectRevision: task.revision ?? null,
      origin: task.origin ?? 'manual',
      ownerUserId: task.owner ?? null,
      startedAt: task.startedAt,
      employeeRoundId: task.roundId ?? null,
      employeeCaseId: task.caseId ?? null,
      visible: sees(viewer, task),
      deleted: task.deleted === true,
    }))
}

function caseRow(
  over: Partial<ProcessEmployeeCaseRow> & {
    readonly caseId: string
    readonly employeeId: string
    readonly createdAt: number
  },
): ProcessEmployeeCaseRow {
  return {
    name: `case ${over.caseId}`,
    employeeName: 'Ada',
    employeeTypeId: 'type-1',
    employeeTypeRevision: 1,
    employeeRevision: 1,
    typeId: 'type-1',
    typeRevision: 1,
    origin: 'manual',
    ownerUserId: null,
    state: 'terminal',
    terminalKind: 'merged',
    blockReason: null,
    terminalAt: null,
    ...over,
  }
}

function round(caseId: string, roundId: string, createdAt: number): ProcessEmployeeRoundRow {
  return {
    caseId,
    roundId,
    workItemRef: 'implement',
    state: 'completed',
    attemptOrdinal: 0,
    createdAt,
    settledAt: createdAt + HOUR,
  }
}

interface World {
  readonly tasks: readonly TaskSeed[]
  readonly calls: readonly Call[]
  readonly cases?: readonly FakeCase[]
  readonly rounds?: readonly ProcessEmployeeRoundRow[]
  readonly workflowNames?: Readonly<Record<string, string>>
  readonly windowIds?: () => readonly string[]
}

function harness(world: World) {
  const log: StoreCall[] = []
  const lineageBatches: number[] = []
  const caseReads: string[] = []
  const unitKinds = new Set(['workflow', 'workgroup', 'agent'])
  const { sources: base } = fakeProcessSources({
    // What `units` answers (the "does this capability exist" read): units of the three task kinds.
    tasks: world.tasks
      .filter((task) => unitKinds.has(task.kind))
      .map((task) => ({
        kind: task.kind as 'workflow' | 'workgroup' | 'agent',
        row: taskUnit({
          taskId: task.id,
          subjectKind: task.kind as 'workflow' | 'workgroup' | 'agent',
          subjectId: task.subjectId ?? null,
          subjectName: task.subjectName ?? null,
          subjectRevision: task.revision ?? null,
          origin: task.origin ?? 'manual',
          ownerUserId: task.owner ?? null,
          startedAt: task.startedAt,
        }),
        collaborators: task.collaborators ?? [],
        deleted: task.deleted === true,
      })),
    cases: [...(world.cases ?? [])],
    rounds: [...(world.rounds ?? [])],
    workflowNames: new Map(Object.entries(world.workflowNames ?? {})),
  })
  const sources: ProcessSources = {
    ...base,
    calls: ledgerStore(world.calls, log, world.windowIds),
    tasks: {
      ...base.tasks,
      async lineage(viewer, ids) {
        lineageBatches.push(ids.length)
        return lineageOf(world.tasks, viewer, ids)
      },
    },
    employees: {
      ...base.employees,
      async case(viewer, caseId) {
        caseReads.push(caseId)
        return await base.employees.case(viewer, caseId)
      },
    },
  }
  const spend = createActualSpend({ sources, clock: () => T0 + 30 * DAY })
  return { spend, log, lineageBatches, caseReads }
}

const query = (over: Record<string, unknown> = {}) =>
  ObservationActualQuerySchema.parse({ from: T0, to: T0 + 7 * DAY, tzOffset: 0, ...over })

/** Calls, the four token classes summed, and cost. */
const brief = (spend: {
  calls: number
  tokens: ObservationActual['totals']['tokens']
  costNano: number
}) => ({
  calls: spend.calls,
  tokens: observationTokenTotal(spend.tokens),
  costNano: spend.costNano,
})

async function actualOf(
  world: World,
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<ObservationActual> {
  const result = await harness(world).spend.actual(actor, query(over))
  if (result === null) throw new Error('expected a result')
  return result
}

// --- the reference world ------------------------------------------------------------------------
//
// Every call costs ten nano-yuan per token, except c-ag (unpriced). Inside the window
// [T0, T0 + 7 days): 16 calls, 557 tokens, 5,460 nano-yuan.

const TASKS: readonly TaskSeed[] = [
  {
    id: 'wf-a1',
    kind: 'workflow',
    subjectId: 'wf-a',
    revision: 2,
    owner: 'u-m',
    startedAt: T0 + HOUR,
  },
  // Started three days before the window: its calls inside the window are "earlier".
  {
    id: 'wf-a0',
    kind: 'workflow',
    subjectId: 'wf-a',
    revision: 1,
    owner: 'u-m',
    startedAt: T0 - 3 * DAY,
  },
  {
    id: 'wf-b1',
    kind: 'workflow',
    subjectId: 'wf-b',
    revision: 1,
    owner: 'u-o',
    origin: 'scheduled',
    startedAt: T0 + 2 * HOUR,
  },
  {
    id: 'wg-1',
    kind: 'workgroup',
    subjectId: 'wg-1',
    subjectName: 'squad',
    owner: 'u-o',
    collaborators: ['u-m'],
    startedAt: T0 + 3 * HOUR,
  },
  // A single-agent task from before agents were referenced by id: capability `~helper`.
  { id: 'ag-1', kind: 'agent', subjectName: 'helper', owner: 'u-m', startedAt: T0 + 3 * HOUR },
  // The internal host of a round of case-1. The host task is not the member's; the case is.
  {
    id: 'host-1',
    kind: 'digital-employee',
    owner: 'u-o',
    roundId: 'r1',
    caseId: 'case-1',
    origin: 'digital-employee',
    startedAt: T0 + 4 * HOUR,
  },
  // The lineage does not name this host's case: its round does.
  {
    id: 'host-2',
    kind: 'digital-employee',
    owner: 'u-o',
    roundId: 'r2',
    origin: 'digital-employee',
    startedAt: T0 + 5 * HOUR,
  },
  // A workflow case-1 runs as a tool: a unit of that workflow.
  {
    id: 'tool-1',
    kind: 'workflow',
    subjectId: 'wf-a',
    revision: 3,
    owner: 'u-m',
    roundId: 'r1',
    caseId: 'case-1',
    origin: 'digital-employee',
    startedAt: T0 + 4 * HOUR,
  },
  // The host of an agent action: the round reference names no reaction round and no case.
  {
    id: 'action-1',
    kind: 'digital-employee',
    owner: 'u-m',
    roundId: 'act-9',
    origin: 'digital-employee',
    startedAt: T0 + 6 * HOUR,
  },
  {
    id: 'del-1',
    kind: 'workflow',
    subjectId: 'wf-a',
    revision: 2,
    owner: 'u-m',
    deleted: true,
    startedAt: T0 + 6 * HOUR,
  },
  { id: 'cr-1', kind: 'code-round', owner: 'u-admin', startedAt: T0 + 6 * HOUR },
  // `gone-1` has calls but no task row.
]

const CASES: readonly FakeCase[] = [
  // Started two days before the window; its host task ran inside it.
  {
    row: caseRow({
      caseId: 'case-1',
      employeeId: 'emp-1',
      ownerUserId: 'u-m',
      employeeRevision: 4,
      createdAt: T0 - 2 * DAY,
    }),
  },
  {
    row: caseRow({
      caseId: 'case-2',
      employeeId: 'emp-1',
      ownerUserId: 'u-o',
      origin: 'scheduled',
      employeeRevision: 5,
      createdAt: T0 + 5 * HOUR,
    }),
  },
]

const ROUNDS = [round('case-1', 'r1', T0 + 4 * HOUR), round('case-2', 'r2', T0 + 5 * HOUR)]

const CALLS: readonly Call[] = [
  // Two models in one call: sonnet 100 tokens (90 in, 10 out), haiku 10.
  {
    id: 'c-a1',
    taskId: 'wf-a1',
    startedAt: T0 + HOUR,
    parts: [{ model: 'sonnet', input: 90, output: 10 }, haiku(10)],
  },
  {
    id: 's-a1',
    taskId: 'wf-a1',
    startedAt: T0 + HOUR + 5 * MIN,
    purpose: 'system',
    systemKind: 'memory-distill',
    agentKey: '~aw-memory',
    parts: [sonnet(4)],
  },
  {
    id: 'c-a1b',
    taskId: 'wf-a1',
    startedAt: T0 + DAY + 2 * HOUR,
    agentKey: 'a2',
    status: 'failed',
    parts: [haiku(55)],
  },
  { id: 'c-a0', taskId: 'wf-a0', startedAt: T0 + 30 * MIN, parts: [sonnet(22)] },
  // Before the window, and at its end (the end is exclusive): never counted.
  { id: 'c-a0-old', taskId: 'wf-a0', startedAt: T0 - 2 * DAY, parts: [sonnet(999)] },
  { id: 'c-late', taskId: 'wf-a1', startedAt: T0 + 7 * DAY, parts: [sonnet(500)] },
  { id: 'c-b1', taskId: 'wf-b1', startedAt: T0 + 2 * HOUR, parts: [sonnet(44)] },
  { id: 'c-wg', taskId: 'wg-1', startedAt: T0 + 3 * HOUR, agentKey: 'a2', parts: [sonnet(33)] },
  {
    id: 'c-ag',
    taskId: 'ag-1',
    startedAt: T0 + 3 * HOUR + 30 * MIN,
    agentKey: '~helper',
    incomplete: true,
    parts: [{ model: 'sonnet', input: 11, costNano: null }],
  },
  { id: 'c-h1', taskId: 'host-1', startedAt: T0 + 4 * HOUR, parts: [sonnet(66)] },
  { id: 'c-tool', taskId: 'tool-1', startedAt: T0 + 4 * HOUR + 30 * MIN, parts: [sonnet(88)] },
  { id: 'c-h2', taskId: 'host-2', startedAt: T0 + 5 * HOUR + 10 * MIN, parts: [sonnet(77)] },
  { id: 'c-act', taskId: 'action-1', startedAt: T0 + 6 * HOUR, parts: [sonnet(5)] },
  { id: 'c-del', taskId: 'del-1', startedAt: T0 + 6 * HOUR + 10 * MIN, parts: [sonnet(6)] },
  { id: 'c-cr', taskId: 'cr-1', startedAt: T0 + 6 * HOUR + 20 * MIN, parts: [sonnet(7)] },
  { id: 'c-gone', taskId: 'gone-1', startedAt: T0 + 6 * HOUR + 30 * MIN, parts: [sonnet(8)] },
  {
    id: 'p-m',
    taskId: null,
    startedAt: T0 + 7 * HOUR,
    purpose: 'system',
    systemKind: 'memory-distill',
    ownerUserId: 'u-m',
    agentKey: '~aw-memory',
    parts: [sonnet(9)],
  },
  {
    id: 'p-o',
    taskId: null,
    startedAt: T0 + 8 * HOUR,
    purpose: 'system',
    systemKind: 'intent',
    ownerUserId: 'u-o',
    agentKey: '~aw-intent',
    parts: [sonnet(12)],
  },
]

const WORLD: World = {
  tasks: TASKS,
  calls: CALLS,
  cases: CASES,
  rounds: ROUNDS,
  workflowNames: { 'wf-a': 'Alpha', 'wf-c': 'Gamma' },
}

const NO_DETACHED = { calls: 0, tokens: 0, costNano: 0 }

// --- pure rules -----------------------------------------------------------------------------------

describe('RFC-630 actual spend — where a task’s calls belong', () => {
  const lineage = (
    over: Partial<ProcessTaskLineageRow> & { taskId: string },
  ): ProcessTaskLineageRow => ({
    name: 'a task',
    subjectKind: 'workflow',
    subjectId: 'wf-a',
    subjectName: null,
    subjectRevision: 2,
    origin: 'manual',
    ownerUserId: 'u-m',
    startedAt: T0,
    employeeRoundId: null,
    employeeCaseId: null,
    visible: true,
    deleted: false,
    ...over,
  })
  const none = { kind: 'none' } as const
  const all: ActualScope = { type: null, capability: null, attribute: null }

  test('a task of the three unit kinds is its own unit, under its capability id', () => {
    expect(placeOfTask(lineage({ taskId: 't1' }), none, false)).toEqual({
      kind: 'unit',
      visible: true,
      unit: {
        key: 'workflow:t1',
        type: 'workflow',
        id: 't1',
        capability: 'wf-a',
        subjectName: null,
        startedAt: T0,
        attributes: { origin: 'manual', ownerUserId: 'u-m', revision: 2 },
      },
    })
    const agent = (subjectName: string | null) =>
      placeOfTask(
        lineage({ taskId: 'a', subjectKind: 'agent', subjectId: null, subjectName }),
        none,
        true,
      )
    expect(agent('helper')).toMatchObject({ unit: { type: 'agent', capability: '~helper' } })
    expect(agent(null)).toMatchObject({ unit: { type: 'agent', capability: '-' } })
    expect(
      placeOfTask(lineage({ taskId: 'g', subjectKind: 'workgroup', subjectId: null }), none, true),
    ).toMatchObject({ unit: { type: 'workgroup', capability: '-' } })
    // A workflow a digital employee runs as a tool stays a unit of its workflow.
    expect(
      placeOfTask(
        lineage({
          taskId: 'tool',
          employeeRoundId: 'r1',
          employeeCaseId: 'case-1',
          origin: 'digital-employee',
        }),
        none,
        true,
      ),
    ).toMatchObject({ kind: 'unit', unit: { type: 'workflow', id: 'tool', capability: 'wf-a' } })
  })

  test('deleted tasks, retired kinds, action hosts and vanished task rows belong to no unit', () => {
    expect(placeOfTask(lineage({ taskId: 'd', deleted: true }), none, true)).toEqual({
      kind: 'detached',
      visible: true,
    })
    for (const subjectKind of ['code-round', 'unknown'])
      expect(
        placeOfTask(lineage({ taskId: 'r', subjectKind, visible: false }), none, false),
      ).toEqual({
        kind: 'detached',
        visible: false,
      })
    const host = lineage({
      taskId: 'h',
      subjectKind: 'digital-employee',
      subjectId: null,
      employeeRoundId: 'act-1',
    })
    expect(placeOfTask(host, none, false)).toEqual({ kind: 'detached', visible: true })
    // A task row that is gone, or a case that cannot be read: only a read-all viewer sees the calls.
    expect(placeOfTask(undefined, none, true)).toEqual({ kind: 'detached', visible: true })
    expect(placeOfTask(undefined, none, false)).toEqual({ kind: 'detached', visible: false })
    expect(placeOfTask(host, { kind: 'unreadable' }, true)).toEqual({
      kind: 'detached',
      visible: true,
    })
    expect(placeOfTask(host, { kind: 'unreadable' }, false)).toEqual({
      kind: 'detached',
      visible: false,
    })
  })

  test('an internal host task belongs to its case, by the case’s start and visibility', () => {
    const host = lineage({
      taskId: 'h',
      subjectKind: 'digital-employee',
      subjectId: null,
      startedAt: T0 + DAY,
      visible: false,
      employeeRoundId: 'r1',
      employeeCaseId: 'case-1',
    })
    expect(
      placeOfTask(
        host,
        {
          kind: 'case',
          value: {
            caseId: 'case-1',
            employeeId: 'emp-1',
            startedAt: T0 - DAY,
            visible: true,
            attributes: null,
          },
        },
        false,
      ),
    ).toEqual({
      kind: 'unit',
      visible: true,
      unit: {
        key: 'digital-employee:case-1',
        type: 'digital-employee',
        id: 'case-1',
        capability: 'emp-1',
        subjectName: null,
        startedAt: T0 - DAY,
        attributes: null,
      },
    })
  })

  test('the scope keeps visible places of its type, capability and run attribute', () => {
    const unit = (over: Partial<ActualUnit> = {}): ActualPlace => ({
      kind: 'unit',
      visible: true,
      unit: {
        key: 'workflow:t',
        type: 'workflow',
        id: 't',
        capability: 'wf-a',
        subjectName: null,
        startedAt: T0,
        attributes: { origin: 'scheduled', ownerUserId: null, revision: null },
        ...over,
      },
    })
    const detached: ActualPlace = { kind: 'detached', visible: true }
    expect(placeInScope(unit(), all)).toBe(true)
    expect(placeInScope(detached, all)).toBe(true)
    expect(placeInScope({ ...detached, visible: false }, all)).toBe(false)
    expect(placeInScope({ ...unit(), visible: false }, all)).toBe(false)
    // Narrower scopes never hold calls that belong to no unit.
    const workflows: ActualScope = { type: 'workflow', capability: null, attribute: null }
    expect(placeInScope(detached, workflows)).toBe(false)
    expect(placeInScope(unit(), workflows)).toBe(true)
    expect(placeInScope(unit({ type: 'workgroup' }), workflows)).toBe(false)
    expect(placeInScope(unit(), { type: 'platform', capability: null, attribute: null })).toBe(
      false,
    )
    expect(placeInScope(unit(), { ...workflows, capability: 'wf-a' })).toBe(true)
    expect(placeInScope(unit(), { ...workflows, capability: 'wf-b' })).toBe(false)
    // Run attributes use the keys of the breakdowns: `-` for no owner and no revision.
    const by = (kind: 'origin' | 'owner' | 'version', key: string): ActualScope => ({
      ...all,
      attribute: { kind, key },
    })
    expect(placeInScope(unit(), by('origin', 'scheduled'))).toBe(true)
    expect(placeInScope(unit(), by('origin', 'manual'))).toBe(false)
    expect(placeInScope(unit(), by('owner', '-'))).toBe(true)
    expect(placeInScope(unit(), by('version', '-'))).toBe(true)
    expect(
      placeInScope(
        unit({ attributes: { origin: 'manual', ownerUserId: 'u', revision: 3 } }),
        by('version', '3'),
      ),
    ).toBe(true)
    expect(placeInScope(detached, by('origin', 'scheduled'))).toBe(false)
    // A case whose row was not read matches no run attribute.
    expect(placeInScope(unit({ attributes: null }), by('origin', 'scheduled'))).toBe(false)
  })
})

describe('RFC-630 actual spend — buckets and parts of the totals', () => {
  const spent = (tokens: number) => ({
    ...NO_SPEND,
    calls: 1,
    tokens: { ...NO_SPEND.tokens, input: tokens },
    costNano: 10 * tokens,
  })

  test('every bucket of the window is present, empty ones with zeros, and the totals are their sum', () => {
    const window = { from: T0 + 2 * HOUR, to: T0 + 3 * DAY, tzOffset: 0, bucket: 'day' as const }
    const buckets = actualBucketsOf(
      [
        { start: T0, spend: spent(5) },
        { start: T0, spend: spent(7) },
        { start: T0 + 2 * DAY, spend: spent(1) },
      ],
      window,
    )
    // The first bucket starts at the aligned midnight before `from`.
    expect(
      buckets.map((bucket) => [bucket.start - T0, bucket.end - T0, bucket.spend.calls]),
    ).toEqual([
      [0, DAY, 2],
      [DAY, 2 * DAY, 0],
      [2 * DAY, 3 * DAY, 1],
    ])
    expect(buckets[1]!.spend).toEqual(NO_SPEND)
    expect(brief(spendOfBuckets(buckets))).toEqual({ calls: 3, tokens: 13, costNano: 130 })
  })

  test('weeks are folded from local days and start on Monday in the offset', () => {
    expect(actualStoreBucketMs('week')).toBe(DAY)
    expect(actualStoreBucketMs('3h')).toBe(3 * HOUR)
    // UTC−5: local Monday 00:00 is 05:00 UTC. T0 + 5 h is a local Monday; T0 − 19 h a local Sunday.
    const window = {
      from: T0 - 14 * DAY,
      to: T0 + 3 * DAY,
      tzOffset: -300,
      bucket: 'week' as const,
    }
    const buckets = actualBucketsOf(
      [
        { start: T0 - 19 * HOUR, spend: spent(1) },
        { start: T0 - 7 * DAY + 5 * HOUR, spend: spent(2) },
        { start: T0 + 5 * HOUR, spend: spent(4) },
        { start: T0 + DAY + 5 * HOUR, spend: spent(8) },
      ],
      window,
    )
    expect(buckets.map((bucket) => (bucket.start - T0) / HOUR)).toEqual([
      -21 * 24 + 5,
      -14 * 24 + 5,
      -7 * 24 + 5,
      5,
    ])
    for (const bucket of buckets) {
      const local = new Date(bucket.start - 300 * MIN)
      expect([local.getUTCDay(), local.getUTCHours()]).toEqual([1, 0])
    }
    expect(buckets.map((bucket) => observationTokenTotal(bucket.spend.tokens))).toEqual([
      0, 0, 3, 12,
    ])
  })

  test('a unit started before the window counts once, with what it spent inside the window', () => {
    const caseOne: ActualUnit = {
      key: 'digital-employee:case-1',
      type: 'digital-employee',
      id: 'case-1',
      capability: 'emp-1',
      subjectName: null,
      startedAt: T0 - DAY,
      attributes: null,
    }
    const fresh: ActualUnit = {
      ...caseOne,
      key: 'workflow:t',
      type: 'workflow',
      id: 't',
      capability: 'wf-a',
      startedAt: T0 + HOUR,
    }
    // Two host tasks of one case that started the day before the window.
    const places = new Map<string, ActualPlace>([
      ['host-a', { kind: 'unit', visible: true, unit: caseOne }],
      ['host-b', { kind: 'unit', visible: true, unit: caseOne }],
      ['t', { kind: 'unit', visible: true, unit: fresh }],
      ['gone', { kind: 'detached', visible: true }],
    ])
    const spend = new Map([
      ['host-a', spent(3)],
      ['host-b', spent(4)],
      ['t', spent(100)],
      ['gone', spent(20)],
    ])
    expect(earlierOf(spend, places, T0)).toEqual({ units: 1, tokens: 7, costNano: 70 })
    expect(detachedOf(spend, places)).toEqual({ calls: 1, tokens: 20, costNano: 200 })
  })
})

// --- the use case -----------------------------------------------------------------------------------

describe('RFC-630 actual spend — the scope "everything"', () => {
  test('a caller who may read every task: every call in the window, in one aggregate per grouping', async () => {
    const { spend, log } = harness(WORLD)
    const result = (await spend.actual(admin, query()))!
    expect(result).toMatchObject({
      asOf: T0 + 30 * DAY,
      from: T0,
      to: T0 + 7 * DAY,
      viewerScope: 'all',
      identities: [],
      bucket: 'day',
      scope: { type: null, capability: null, unit: null, only: null },
    })
    expect(result.totals).toEqual({
      calls: 16,
      failedCalls: 1,
      incompleteCalls: 1,
      unpricedCalls: 1,
      tokens: { input: 547, cacheRead: 0, cacheWrite: 0, output: 10 },
      costNano: 5_460,
    })
    // Every bucket of the window, the totals their sum.
    expect(result.buckets.map((bucket) => [bucket.start, bucket.end])).toEqual(
      Array.from({ length: 7 }, (_, day) => [T0 + day * DAY, T0 + (day + 1) * DAY]),
    )
    expect(result.buckets.map((bucket) => observationTokenTotal(bucket.spend.tokens))).toEqual([
      502, 55, 0, 0, 0, 0, 0,
    ])
    expect(brief(spendOfBuckets(result.buckets))).toEqual(brief(result.totals))
    // Deleted task, retired kind, action host, vanished task row; part of the totals.
    expect(result.detached).toEqual({ calls: 4, tokens: 26, costNano: 260 })
    // wf-a0 (three days before) and case-1 (two days before, by the case's start).
    expect(result.earlier).toEqual({ units: 2, tokens: 88, costNano: 880 })
    // Every task is in the scope: one aggregate per grouping, no chunk of task ids.
    expect(log.map((entry) => [entry.method, entry.scope, entry.group, entry.bucketMs])).toEqual([
      ['aggregate', 'all', 'task', null],
      ['aggregate', 'all', 'bucket', DAY],
    ])
  })

  test('the totals equal the sum over the calls that started in the window (what the RFC-371 v2 overview showed)', async () => {
    const result = await actualOf(WORLD, admin)
    const inside = CALLS.filter((call) => call.startedAt >= T0 && call.startedAt < T0 + 7 * DAY)
    const tokens = inside
      .flatMap((call) => call.parts)
      .reduce((sum, part) => sum + partTokens(part), 0)
    const cost = inside.flatMap((call) => call.parts).reduce((sum, part) => sum + partCost(part), 0)
    expect(brief(result.totals)).toEqual({ calls: inside.length, tokens, costNano: cost })
  })

  test('a member: the tasks and cases it may see, and its own platform calls', async () => {
    const result = await actualOf(WORLD, member)
    expect(result.viewerScope).toBe('own')
    // Not: wf-b1 (someone else's), host-2 (its case is someone else's), cr-1, gone-1, p-o.
    // Yes: host-1, whose task is someone else's but whose case is the member's.
    expect(brief(result.totals)).toEqual({ calls: 11, tokens: 409, costNano: 3_980 })
    expect(result.detached).toEqual({ calls: 2, tokens: 11, costNano: 110 })
    expect(result.earlier).toEqual({ units: 2, tokens: 88, costNano: 880 })
    // RFC-633: no answer says `partial` any more.
    expect('partial' in result).toBe(false)
  })

  test('a caller who may read no task gets zeros and every bucket, not an error', async () => {
    const { spend, log } = harness(WORLD)
    const result = (await spend.actual(nobody, query()))!
    expect(result.totals).toEqual(NO_SPEND)
    expect(result.buckets).toHaveLength(7)
    expect(result.detached).toEqual(NO_DETACHED)
    expect(result.earlier).toEqual({ units: 0, tokens: 0, costNano: 0 })
    expect(log).toEqual([])
    const typed = (await spend.actual(nobody, query({ type: 'workflow', capability: 'wf-a' })))!
    expect(typed.detached).toBeNull()
    expect(typed.scope.capability).toEqual({
      type: 'workflow',
      id: 'wf-a',
      name: null,
      deleted: false,
    })
  })

  test('the read budget of a member: the in-memory engine reads the newest subset, 500 ids at a time', async () => {
    const ids = [
      'wf-a1',
      ...Array.from({ length: ACTUAL_TASK_BUDGET }, (_, index) => `bulk-${index}`),
    ]
    const { spend, lineageBatches, log } = harness({ ...WORLD, windowIds: () => ids })
    const result = (await spend.actual(member, query()))!
    // RFC-633: the `partial` flag is gone from every answer (the page's actual spend is read
    // from the projection, which has no budget); the in-memory engine still stops at its budget.
    expect('partial' in result).toBe(false)
    // The budget's tasks, 500 at a time; the one over it is not read.
    expect(lineageBatches).toHaveLength(ACTUAL_TASK_BUDGET / PROCESS_FACT_ID_BATCH)
    expect(Math.max(...lineageBatches)).toBe(PROCESS_FACT_ID_BATCH)
    expect(brief(result.totals)).toEqual({ calls: 4, tokens: 178, costNano: 1_780 })
    expect(log.every((entry) => entry.scope !== 'all')).toBe(true)
    // A caller who may read every task has no budget: every task in one aggregate.
    const everything = await actualOf({ ...WORLD, windowIds: () => ids }, admin)
    expect('partial' in everything).toBe(false)
    expect(brief(everything.totals)).toEqual(brief((await actualOf(WORLD, admin)).totals))
  })
})

describe('RFC-630 actual spend — narrower scopes', () => {
  test('one type: its units only, nothing that belongs to no unit, no platform calls', async () => {
    const workflows = await actualOf(WORLD, admin, { type: 'workflow' })
    // wf-a1, wf-a0, wf-b1 and the tool run tool-1; not the deleted del-1.
    expect(brief(workflows.totals)).toEqual({ calls: 6, tokens: 323, costNano: 3_230 })
    expect(workflows.detached).toBeNull()
    expect(workflows.earlier).toEqual({ units: 1, tokens: 22, costNano: 220 })
    expect(workflows.scope).toMatchObject({ type: 'workflow', capability: null })

    const employees = await actualOf(WORLD, admin, { type: 'digital-employee' })
    // case-1 through host-1 (named by the lineage), case-2 through host-2 (found by its round);
    // neither the tool run nor the action host.
    expect(brief(employees.totals)).toEqual({ calls: 2, tokens: 143, costNano: 1_430 })
    expect(employees.earlier).toEqual({ units: 1, tokens: 66, costNano: 660 })
    expect(employees.detached).toBeNull()

    const mine = await actualOf(WORLD, member, { type: 'digital-employee' })
    expect(brief(mine.totals)).toEqual({ calls: 1, tokens: 66, costNano: 660 })
  })

  test('chunks of 500 task ids, with every chunk read, when not every task is in the scope', async () => {
    const tasks: TaskSeed[] = Array.from({ length: 1_201 }, (_, index) => ({
      id: `bulk-${index}`,
      kind: 'workflow',
      subjectId: 'wf-x',
      owner: 'u-m',
      startedAt: T0 + HOUR,
    }))
    const calls: Call[] = tasks.map((task, index) => ({
      id: `call-${index}`,
      taskId: task.id,
      startedAt: T0 + 2 * HOUR,
      parts: [sonnet(1)],
    }))
    const { spend, log, lineageBatches } = harness({ tasks, calls, workflowNames: { 'wf-x': 'X' } })
    const result = (await spend.actual(admin, query({ type: 'workflow', capability: 'wf-x' })))!
    expect(brief(result.totals)).toEqual({ calls: 1_201, tokens: 1_201, costNano: 12_010 })
    expect(lineageBatches).toEqual([500, 500, 201])
    const buckets = log.filter((entry) => entry.group === 'bucket')
    expect(buckets.map((entry) => [entry.scope, entry.ids])).toEqual([
      ['tasks', 500],
      ['tasks', 500],
      ['tasks', 201],
    ])
    // A member's per-task totals are chunked too.
    const own = harness({ tasks, calls, workflowNames: { 'wf-x': 'X' } })
    const theirs = (await own.spend.actual(member, query()))!
    expect(brief(theirs.totals).calls).toBe(1_201)
    expect(own.log.filter((entry) => entry.group === 'task').map((entry) => entry.ids)).toEqual([
      500, 500, 201,
    ])
  })

  test('one capability, with its name; a deleted one keeps its id; one that never existed is not found', async () => {
    const alpha = await actualOf(WORLD, admin, { type: 'workflow', capability: 'wf-a' })
    expect(brief(alpha.totals)).toEqual({ calls: 5, tokens: 279, costNano: 2_790 })
    expect(alpha.earlier).toEqual({ units: 1, tokens: 22, costNano: 220 })
    expect(alpha.scope.capability).toEqual({
      type: 'workflow',
      id: 'wf-a',
      name: 'Alpha',
      deleted: false,
    })

    // The workflow is gone (no live name) but its tasks are still visible.
    const beta = await actualOf(WORLD, admin, { type: 'workflow', capability: 'wf-b' })
    expect(brief(beta.totals).tokens).toBe(44)
    expect(beta.scope.capability).toEqual({
      type: 'workflow',
      id: 'wf-b',
      name: null,
      deleted: true,
    })

    // A live workflow that ran nothing: an empty answer with its name.
    const gamma = await actualOf(WORLD, admin, { type: 'workflow', capability: 'wf-c' })
    expect(gamma.totals).toEqual(NO_SPEND)
    expect(gamma.scope.capability).toEqual({
      type: 'workflow',
      id: 'wf-c',
      name: 'Gamma',
      deleted: false,
    })

    const { spend } = harness(WORLD)
    expect(await spend.actual(admin, query({ type: 'workflow', capability: 'wf-none' }))).toBeNull()
    expect(
      await spend.actual(admin, query({ type: 'workgroup', capability: 'wg-none' })),
    ).toBeNull()
    expect(
      await spend.actual(admin, query({ type: 'digital-employee', capability: 'emp-none' })),
    ).toBeNull()
    expect(
      await spend.actual(admin, query({ type: 'digital-employee', capability: '-' })),
    ).toBeNull()
    // Not visible to the member at any time: not found, in the shape of something that does not exist.
    expect(await spend.actual(member, query({ type: 'workflow', capability: 'wf-b' }))).toBeNull()

    const squad = await actualOf(WORLD, member, { type: 'workgroup', capability: 'wg-1' })
    expect(brief(squad.totals).tokens).toBe(33)
    expect(squad.scope.capability).toEqual({
      type: 'workgroup',
      id: 'wg-1',
      name: 'squad',
      deleted: false,
    })

    const helper = await actualOf(WORLD, member, { type: 'agent', capability: '~helper' })
    expect(brief(helper.totals).tokens).toBe(11)
    expect(helper.scope.capability).toEqual({
      type: 'agent',
      id: '~helper',
      name: 'helper',
      deleted: false,
    })

    const ada = await actualOf(WORLD, admin, { type: 'digital-employee', capability: 'emp-1' })
    expect(brief(ada.totals).tokens).toBe(143)
    expect(ada.scope.capability).toEqual({
      type: 'digital-employee',
      id: 'emp-1',
      name: 'Ada',
      deleted: false,
    })
  })

  test('the action host task with no case is in "everything" only', async () => {
    const actionOnly: World = {
      tasks: TASKS.filter((task) => task.id === 'action-1'),
      calls: CALLS.filter((call) => call.id === 'c-act'),
    }
    const everything = await actualOf(actionOnly, admin)
    expect(everything.detached).toEqual({ calls: 1, tokens: 5, costNano: 50 })
    expect(brief(everything.totals)).toEqual({ calls: 1, tokens: 5, costNano: 50 })
    const employees = await actualOf(actionOnly, admin, { type: 'digital-employee' })
    expect(employees.totals).toEqual(NO_SPEND)
  })

  test('platform calls have no actual spend: they are counted by their own start already', async () => {
    const { spend, log } = harness(WORLD)
    const reason = (actor: Actor, over: Record<string, unknown>) =>
      spend.actual(actor, query(over)).then(
        () => 'answered',
        (error: { category: AppErrorCategory; code?: string; details?: { reason?: string } }) => [
          httpStatusOf(error) as number,
          error.code,
          error.details?.reason,
        ],
      )
    const refused = [422, 'observation-unsupported', 'actual-scope']
    for (const actor of [admin, member, nobody])
      expect(await reason(actor, { type: 'platform' })).toEqual(refused)
    expect(await reason(admin, { type: 'platform', capability: 'intent' })).toEqual(refused)
    expect(
      await reason(admin, { type: 'platform', onlyKind: 'agent', only: '~aw-intent' }),
    ).toEqual(refused)
    // Nothing is read for them.
    expect(log).toEqual([])
    // Their calls still count in the scope "everything".
    expect(brief((await actualOf(WORLD, admin)).totals).calls).toBe(16)
  })
})

describe('RFC-630 actual spend — "only" filters', () => {
  test('origin: units of that origin, a case by its own row; nothing that belongs to no unit', async () => {
    const { spend, caseReads } = harness(WORLD)
    const scheduled = (await spend.actual(admin, query({ onlyKind: 'origin', only: 'scheduled' })))!
    // wf-b1, and case-2 (a scheduled case; its host task's own origin says "digital employee").
    expect(brief(scheduled.totals)).toEqual({ calls: 2, tokens: 121, costNano: 1_210 })
    expect(scheduled.detached).toBeNull()
    expect(scheduled.scope.only).toEqual({ kind: 'origin', key: 'scheduled', label: null })
    // The round lookup carries each case's origin, owner and revision: no case is read by id
    // (design §12: reads by id go in batches, never one row at a time).
    expect(caseReads).toEqual([])
    // The tool run of a case is a unit started by a digital employee.
    const called = await actualOf(WORLD, admin, { onlyKind: 'origin', only: 'digital-employee' })
    expect(brief(called.totals).tokens).toBe(88)
  })

  test('owner, for a caller who may read every task', async () => {
    const mine = await actualOf(WORLD, admin, { type: 'workflow', onlyKind: 'owner', only: 'u-m' })
    expect(brief(mine.totals)).toEqual({ calls: 5, tokens: 279, costNano: 2_790 })
    await expect(
      harness(WORLD).spend.actual(member, query({ onlyKind: 'owner', only: 'u-m' })),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-not-allowed' } })
  })

  test('version, of one workflow and of one digital employee', async () => {
    const two = await actualOf(WORLD, admin, {
      type: 'workflow',
      capability: 'wf-a',
      onlyKind: 'version',
      only: '2',
    })
    expect(brief(two.totals)).toEqual({ calls: 3, tokens: 169, costNano: 1_690 })
    expect(two.earlier).toEqual({ units: 0, tokens: 0, costNano: 0 })
    const five = await actualOf(WORLD, admin, {
      type: 'digital-employee',
      capability: 'emp-1',
      onlyKind: 'version',
      only: '5',
    })
    expect(brief(five.totals)).toEqual({ calls: 1, tokens: 77, costNano: 770 })
  })

  test('agent: that agent’s calls, the platform calls and the detached part included in "everything"', async () => {
    const second = await actualOf(WORLD, admin, { onlyKind: 'agent', only: 'a2' })
    expect(second.totals).toMatchObject({ calls: 2, failedCalls: 1, costNano: 880 })
    expect(second.detached).toEqual(NO_DETACHED)
    const memory = await actualOf(WORLD, admin, { onlyKind: 'agent', only: '~aw-memory' })
    expect(brief(memory.totals)).toEqual({ calls: 2, tokens: 13, costNano: 130 })
    expect(memory.scope.only).toEqual({ kind: 'agent', key: '~aw-memory', label: 'aw-memory' })
  })

  test('model: that model’s own tokens and cost; a call counts once under each model it used', async () => {
    const result = await actualOf(WORLD, admin, { onlyKind: 'model', only: 'rt-1/haiku' })
    // The haiku part of c-a1 (10) and c-a1b (55).
    expect(result.totals).toEqual({
      calls: 2,
      failedCalls: 1,
      incompleteCalls: 0,
      unpricedCalls: 0,
      tokens: { input: 65, cacheRead: 0, cacheWrite: 0, output: 0 },
      costNano: 650,
    })
    expect(
      result.buckets.map((bucket) => observationTokenTotal(bucket.spend.tokens)).slice(0, 2),
    ).toEqual([10, 55])
    expect(result.scope.only).toEqual({ kind: 'model', key: 'rt-1/haiku', label: 'haiku' })
    const sonnetOfAlpha = await actualOf(WORLD, admin, {
      type: 'workflow',
      capability: 'wf-a',
      onlyKind: 'model',
      only: 'rt-1/sonnet',
    })
    // c-a1's sonnet part (100), s-a1, c-a0, c-tool.
    expect(brief(sonnetOfAlpha.totals)).toEqual({ calls: 4, tokens: 214, costNano: 2_140 })
    // The unattributed model of a runtime has a key of its own.
    const unattributed = await actualOf(
      {
        tasks: [{ id: 'u1', kind: 'workflow', subjectId: 'wf-a', owner: 'u-m', startedAt: T0 }],
        calls: [{ id: 'x', taskId: 'u1', startedAt: T0 + HOUR, parts: [{ model: '', input: 3 }] }],
      },
      admin,
      { onlyKind: 'model', only: 'rt-1/' },
    )
    expect(brief(unattributed.totals)).toEqual({ calls: 1, tokens: 3, costNano: 30 })
    expect(unattributed.scope.only?.label).toBeNull()
  })

  test('system kind: task calls and platform calls of that kind', async () => {
    const memory = await actualOf(WORLD, admin, { onlyKind: 'system', only: 'memory-distill' })
    expect(brief(memory.totals)).toEqual({ calls: 2, tokens: 13, costNano: 130 })
    expect(
      brief((await actualOf(WORLD, member, { onlyKind: 'system', only: 'intent' })).totals).calls,
    ).toBe(0)
  })

  test('system kind: the sessions of commit and push and of conflict resolution, recorded with their kind', async () => {
    // As `taskAgentRun.ts` records them: purpose system, the session's kind (finding A4).
    const sessions: World = {
      tasks: [{ id: 's-1', kind: 'workflow', subjectId: 'wf-a', owner: 'u-m', startedAt: T0 }],
      calls: [
        { id: 'x-work', taskId: 's-1', startedAt: T0 + HOUR, parts: [sonnet(50)] },
        {
          id: 'x-push',
          taskId: 's-1',
          startedAt: T0 + 2 * HOUR,
          purpose: 'system',
          systemKind: 'commit-push',
          agentKey: '~aw-git',
          parts: [sonnet(7)],
        },
        {
          id: 'x-merge',
          taskId: 's-1',
          startedAt: T0 + 3 * HOUR,
          purpose: 'system',
          systemKind: 'merge-resolve',
          status: 'failed',
          parts: [haiku(3)],
        },
      ],
      workflowNames: { 'wf-a': 'Alpha' },
    }
    const push = await actualOf(sessions, admin, { onlyKind: 'system', only: 'commit-push' })
    expect(brief(push.totals)).toEqual({ calls: 1, tokens: 7, costNano: 70 })
    expect(push.scope.only).toEqual({ kind: 'system', key: 'commit-push', label: null })
    const merge = await actualOf(sessions, admin, {
      type: 'workflow',
      capability: 'wf-a',
      onlyKind: 'system',
      only: 'merge-resolve',
    })
    expect(merge.totals).toMatchObject({ calls: 1, failedCalls: 1, costNano: 30 })
    expect(
      brief((await actualOf(sessions, member, { onlyKind: 'system', only: 'commit-push' })).totals)
        .calls,
    ).toBe(1)
  })

  test('422: a stage or a cause, a filter not offered at the position, a model key that does not parse', async () => {
    const { spend } = harness(WORLD)
    const reason = (actor: Actor, over: Record<string, unknown>) =>
      spend.actual(actor, query(over)).then(
        () => 'answered',
        (error: { category: AppErrorCategory; details?: { reason?: string } }) => [
          httpStatusOf(error) as number,
          error.details?.reason,
        ],
      )
    expect(
      await reason(admin, {
        type: 'workflow',
        capability: 'wf-a',
        onlyKind: 'stage',
        only: 'plan',
      }),
    ).toEqual([422, 'actual-scope'])
    expect(await reason(admin, { onlyKind: 'cause', only: 'review-rework' })).toEqual([
      422,
      'actual-scope',
    ])
    // Every kind of system work is a filter of the call ledger, the sessions' kinds included.
    for (const only of ['commit-push', 'merge-resolve'])
      expect(await reason(admin, { onlyKind: 'system', only })).toBe('answered')
    expect(await reason(admin, { onlyKind: 'version', only: '2' })).toEqual([
      422,
      'only-not-allowed',
    ])
    // Platform calls have no card, whatever the filter.
    expect(await reason(admin, { type: 'platform', onlyKind: 'system', only: 'intent' })).toEqual([
      422,
      'actual-scope',
    ])
    expect(await reason(admin, { type: 'platform', onlyKind: 'origin', only: 'manual' })).toEqual([
      422,
      'actual-scope',
    ])
    expect(await reason(member, { onlyKind: 'owner', only: 'u-m' })).toEqual([
      422,
      'only-not-allowed',
    ])
    expect(await reason(admin, { onlyKind: 'model', only: 'no-separator' })).toEqual([
      422,
      'only-invalid',
    ])
    // Refused before anything is read, for a caller who may read no task too.
    expect(await reason(nobody, { onlyKind: 'cause', only: 'first' })).toEqual([
      422,
      'actual-scope',
    ])
  })
})

describe('RFC-630 actual spend — time buckets of the window', () => {
  const one = (startedAt: number, tokens: number, id: string): Call => ({
    id,
    taskId: 't1',
    startedAt,
    parts: [sonnet(tokens)],
  })
  const tasks: readonly TaskSeed[] = [
    { id: 't1', kind: 'workflow', subjectId: 'wf-a', owner: 'u-m', startedAt: T0 - 80 * DAY },
  ]

  test('an offset moves a call into the neighbouring day', async () => {
    const world: World = {
      tasks,
      calls: [one(T0 + 15 * HOUR, 1, 'evening'), one(T0 + 17 * HOUR, 2, 'night')],
    }
    // Five days: read by day (more than four days, at most 62).
    const utc = await actualOf(world, admin, { to: T0 + 5 * DAY })
    expect(utc.bucket).toBe('day')
    expect(
      utc.buckets.map((bucket) => [bucket.start - T0, observationTokenTotal(bucket.spend.tokens)]),
    ).toEqual([
      [0, 3],
      [DAY, 0],
      [2 * DAY, 0],
      [3 * DAY, 0],
      [4 * DAY, 0],
    ])
    // UTC+8: 17:00 UTC is 01:00 the next local day. The first bucket starts at local midnight.
    const east = await actualOf(world, admin, { to: T0 + 5 * DAY, tzOffset: 480 })
    expect(
      east.buckets.map((bucket) => [bucket.start - T0, observationTokenTotal(bucket.spend.tokens)]),
    ).toEqual([
      [-8 * HOUR, 1],
      [16 * HOUR, 2],
      [40 * HOUR, 0],
      [64 * HOUR, 0],
      [88 * HOUR, 0],
      [112 * HOUR, 0],
    ])
    expect(brief(spendOfBuckets(east.buckets))).toEqual(brief(east.totals))
  })

  test('short windows are read by the hour and by three hours', async () => {
    const world: World = {
      tasks,
      calls: [one(T0 + 10 * MIN, 1, 'a'), one(T0 + 2 * HOUR + 50 * MIN, 2, 'b')],
    }
    const { spend, log } = harness(world)
    const hourly = (await spend.actual(admin, query({ to: T0 + 6 * HOUR })))!
    expect(hourly.bucket).toBe('1h')
    expect(hourly.buckets.map((bucket) => observationTokenTotal(bucket.spend.tokens))).toEqual([
      1, 0, 2, 0, 0, 0,
    ])
    const blocks = (await spend.actual(admin, query({ to: T0 + 2 * DAY })))!
    expect(blocks.bucket).toBe('3h')
    expect(blocks.buckets).toHaveLength(16)
    expect(blocks.buckets[0]!.spend.calls).toBe(2)
    expect(log.filter((entry) => entry.group === 'bucket').map((entry) => entry.bucketMs)).toEqual([
      HOUR,
      3 * HOUR,
    ])
  })

  test('long windows are read by local day and folded into weeks from Monday', async () => {
    // UTC−5: T0 + 2 h is Sunday 21:00 local, T0 + 6 h Monday 01:00 local.
    const world: World = {
      tasks,
      calls: [one(T0 + 2 * HOUR, 1, 'sunday'), one(T0 + 6 * HOUR, 2, 'monday')],
    }
    const { spend, log } = harness(world)
    const result = (await spend.actual(
      admin,
      query({ from: T0 - 70 * DAY, to: T0 + DAY, tzOffset: -300 }),
    ))!
    expect(result.bucket).toBe('week')
    expect(result.buckets).toHaveLength(12)
    for (const bucket of result.buckets) {
      const local = new Date(bucket.start - 300 * MIN)
      expect([local.getUTCDay(), local.getUTCHours(), local.getUTCMinutes()]).toEqual([1, 0, 0])
    }
    const filled = result.buckets.filter((bucket) => bucket.spend.calls > 0)
    expect(
      filled.map((bucket) => [bucket.start - T0, observationTokenTotal(bucket.spend.tokens)]),
    ).toEqual([
      [-7 * DAY + 5 * HOUR, 1],
      [5 * HOUR, 2],
    ])
    expect(log.filter((entry) => entry.group === 'bucket').map((entry) => entry.bucketMs)).toEqual([
      DAY,
    ])
    // The unit started 80 days before the window's start.
    expect(result.earlier).toEqual({ units: 1, tokens: 3, costNano: 30 })
  })
})
