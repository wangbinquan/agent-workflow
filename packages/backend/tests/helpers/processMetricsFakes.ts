// RFC-616 — in-memory fact sources for the process metrics use cases.
// RFC-630 — also the open units and cases, task lineage (with the host tasks of
// digital-employee rounds) and the case of a round, lifecycle alerts and recovery
// events; usage is served as call slices and model slices (RFC-616 `usage` rows are
// still accepted and turned into call slices), and the per-task call totals are
// summed from those slices. Aggregates of calls that belong to no task (and every
// other aggregate but the per-task totals) are computed from the seeded call rows,
// the same rows `callsOf` lists.
// RFC-633 — also the reads of the statistics projection (no viewer): where a task
// belongs, who may see a task or a case, the tasks above a task (from the seeded
// descendant rows), the task and case lists, and the cases with unpublished
// lifecycle events (`pendingOutboxCases`).
//
// The use cases only ever talk to ports. These fakes implement every port over
// plain arrays, so the assemblers of the three subject kinds can be tested
// without a database and with numbers small enough to check by hand. The real
// implementations have their own dual-provider tests.
import {
  TERMINAL_TASK_STATUSES,
  type ProcessIdentity,
  type ProcessTextSource,
  type TaskStatus,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { buildActor, type Actor } from './auth/actor'
import type {
  CallAggregate,
  CallBucketOptions,
  CallFilter,
  CallGroup,
  CallIndexRow,
  CallListFilter,
  CallListPage,
  CallModelRow,
  CallRow,
  CallSlice,
  CallStore,
  GroupedModelAggregate,
  ModelGroup,
  ModelSlice,
  SystemCallSlice,
} from '@/modules/run-observability/application/ports/callStore'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import type { ProcessOperation } from '@/modules/run-observability/domain/process/model'
import {
  PROCESS_FACT_ID_BATCH,
  type ProcessAlertRow,
  type ProcessDescendantRow,
  type ProcessEmployeeApprovalRow,
  type ProcessEmployeeCaseRow,
  type ProcessEmployeeManifest,
  type ProcessEmployeeMeteringRow,
  type ProcessEmployeeRoundRow,
  type ProcessExecutionRow,
  type ProcessNodeRunRow,
  type ProcessRecoveryEventRow,
  type ProcessSubjectEventRow,
  type ProcessTaskLineageRow,
  type ProcessTaskGateRoundRow,
  type ProcessTaskProjectionLookup,
  type ProcessTaskUnitKind,
  type ProcessTaskUnitRow,
  type ProcessTextItem,
  type ProcessUnitViewerRow,
  type ProcessViewer,
  type ProcessWorkgroupAssignmentRow,
  type ProcessWorkgroupGateDecisionRow,
  type ProcessWorkgroupGateRunRow,
  type ProcessWorkgroupRosterRow,
  type ProcessWrapperRow,
} from '@/platform/contracts/processFacts'

/**
 * RFC-616's compact usage seed: the calls of one (task, node run, purpose, system kind), with
 * their tokens as one number. The fake serves each as a call slice (`callSliceOfUsage`).
 */
export interface FakeUsage {
  readonly taskId: string
  /** null: the call was not made for a node run (system work beside the graph). */
  readonly nodeRunId: string | null
  readonly purpose: 'task' | 'system'
  readonly systemKind: string | null
  readonly calls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  readonly tokens: number
  readonly costNano: number
}

export interface FakeTask {
  /** The subject kind; it overrides `row.subjectKind` in what the fake returns. */
  readonly kind: ProcessTaskUnitKind
  readonly row: ProcessTaskUnitRow
  /** Users who take part in the task besides its owner. */
  readonly collaborators?: readonly string[]
  /** Soft-deleted: no longer a unit, still in the lineage. */
  readonly deleted?: boolean
}

/**
 * A round's host task; `subjectKind` defaults to the internal host (`digital-employee`).
 * RFC-630: a host that is not also a `FakeTask` (the internal host, the host of an action) is
 * a task of its own in the lineage and in `unit`; a workflow run as a tool is seeded as a
 * `FakeTask` too and gets the round ids in its lineage.
 */
export interface FakeHostTask {
  roundId: string
  taskId: string
  subjectKind?: string
  /** The case the task's launch context names; by default the case of the round, `null` for none. */
  caseId?: string | null
  name?: string
  /** By default the owner of the round's case. */
  ownerUserId?: string | null
  startedAt?: number
  /** RFC-633: what the projection's task lists read of a host task; `done`, never finished, by default. */
  status?: TaskStatus
  finishedAt?: number | null
}

const OPEN_TASK_STATUSES: readonly string[] = [
  'pending',
  'running',
  'awaiting_review',
  'awaiting_human',
]

/** RFC-633: the statuses `terminalBetween` reads (`interrupted` is terminal). */
const TERMINAL_STATUSES: readonly string[] = TERMINAL_TASK_STATUSES

/** RFC-633: ids in the database's byte order (text columns are `COLLATE "C"` on PostgreSQL). */
const byId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/** RFC-633: how many rows a list read may return, as the real reads take a limit. */
const room = (limit: number) => Math.max(0, Math.floor(limit))

export interface FakeCase {
  readonly row: ProcessEmployeeCaseRow
  readonly members?: readonly string[]
}

/** A follow-up system call; the fake makes up an id when a test does not care about it. */
export type FakeSystemCall = Omit<SystemCallSlice, 'id'> & { readonly id?: string }

export interface FakeProcessData {
  tasks: FakeTask[]
  descendants: ProcessDescendantRow[]
  nodeRuns: ProcessNodeRunRow[]
  wrappers: ProcessWrapperRow[]
  definitions: Map<string, WorkflowDefinition>
  hostTasks: FakeHostTask[]
  gateRounds: ProcessTaskGateRoundRow[]
  gateTexts: ProcessTextItem[]
  usage: FakeUsage[]
  /** RFC-630: what `callSlices` / `modelSlices` return for the tasks asked about. */
  callSlices: CallSlice[]
  modelSlices: ModelSlice[]
  /** RFC-630: the calls (and their model rows) `callsOf` lists. */
  callRows: CallRow[]
  callModels: CallModelRow[]
  followups: FakeSystemCall[]
  usageSince: number | null
  rosters: ProcessWorkgroupRosterRow[]
  assignments: ProcessWorkgroupAssignmentRow[]
  gateRuns: ProcessWorkgroupGateRunRow[]
  gateDecisions: ProcessWorkgroupGateDecisionRow[]
  humanMessages: Map<string, number>
  workgroupTexts: ProcessTextItem[]
  cases: FakeCase[]
  rounds: ProcessEmployeeRoundRow[]
  metering: ProcessEmployeeMeteringRow[]
  approvals: ProcessEmployeeApprovalRow[]
  events: ProcessSubjectEventRow[]
  feedback: Map<string, number | null>
  manifests: Map<string, ProcessEmployeeManifest>
  employeeTexts: ProcessTextItem[]
  operations: ProcessOperation[]
  identities: ProcessIdentity[]
  workflowNames: Map<string, string>
  /** RFC-630: lifecycle alerts and recovery events, by task. */
  alerts: ProcessAlertRow[]
  recoveryEvents: ProcessRecoveryEventRow[]
  /** RFC-633: cases whose lifecycle outbox still holds an entry not yet published. */
  pendingOutboxCases: string[]
}

/** Every id-list method of a real port refuses more than 500 ids; the fakes do too. */
function bounded(ids: readonly string[]): Set<string> {
  if (ids.length > PROCESS_FACT_ID_BATCH) throw new RangeError('id batch exceeds 500')
  return new Set(ids)
}

function sees(viewer: ProcessViewer, owner: string | null, others: readonly string[] = []) {
  return viewer.canReadAll || owner === viewer.userId || others.includes(viewer.userId)
}

export interface FakeProcessSourcesOptions {
  /**
   * RFC-700 T3b: opt-in (default `false`) lazy Map/sorted indexes over `seed` arrays for
   * read-only oracle worlds (`installOracleWorld(..., { immutable: true })`), turning repeated
   * per-query $O(N)$ linear array scans into $O(k)$ indexed lookups. Mutable-world tests keep
   * `immutable: false` so in-place mutations to `data.*` remain immediately visible.
   */
  readonly immutable?: boolean
}

function groupByKey<T, K extends string>(
  items: readonly T[],
  keyOf: (item: T) => K | null,
): Map<K, T[]> {
  const out = new Map<K, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    if (key === null) continue
    const list = out.get(key)
    if (list !== undefined) list.push(item)
    else out.set(key, [item])
  }
  return out
}

function collectFromIndex<T>(
  index: ReadonlyMap<string, readonly T[]>,
  ids: ReadonlySet<string>,
): T[] {
  const out: T[] = []
  for (const id of ids) {
    const list = index.get(id)
    if (list !== undefined) out.push(...list)
  }
  return out
}

export function fakeProcessSources(
  seed: Partial<FakeProcessData> = {},
  options: FakeProcessSourcesOptions = {},
): {
  readonly sources: ProcessSources
  readonly data: FakeProcessData
} {
  const immutable = options.immutable ?? false
  const data: FakeProcessData = {
    tasks: [],
    descendants: [],
    nodeRuns: [],
    wrappers: [],
    definitions: new Map(),
    hostTasks: [],
    gateRounds: [],
    gateTexts: [],
    usage: [],
    callSlices: [],
    modelSlices: [],
    callRows: [],
    callModels: [],
    followups: [],
    usageSince: 0,
    rosters: [],
    assignments: [],
    gateRuns: [],
    gateDecisions: [],
    humanMessages: new Map(),
    workgroupTexts: [],
    cases: [],
    rounds: [],
    metering: [],
    approvals: [],
    events: [],
    feedback: new Map(),
    manifests: new Map(),
    employeeTexts: [],
    operations: [],
    identities: [],
    workflowNames: new Map(),
    alerts: [],
    recoveryEvents: [],
    pendingOutboxCases: [],
    ...seed,
  }
  const newestFirst = (
    a: { startedAt: number; id: string },
    b: { startedAt: number; id: string },
  ) => b.startedAt - a.startedAt || b.id.localeCompare(a.id)

  // Lazy immutable indexes (built at most once when `immutable: true`).
  let taskByIdIdx: Map<string, FakeTask> | undefined
  let nonDeletedTasksSortedIdx: FakeTask[] | undefined
  let nodeRunsByTaskIdx: Map<string, ProcessNodeRunRow[]> | undefined
  let nodeRunByIdIdx: Map<string, ProcessNodeRunRow> | undefined
  let wrappersByTaskIdx: Map<string, ProcessWrapperRow[]> | undefined
  let descendantsByUnitIdx: Map<string, ProcessDescendantRow[]> | undefined
  let descendantsByTaskIdx: Map<string, ProcessDescendantRow[]> | undefined
  let gateRoundsByTaskIdx: Map<string, ProcessTaskGateRoundRow[]> | undefined
  let gateTextsByTaskIdx: Map<string, ProcessTextItem[]> | undefined
  let rostersByTaskIdx: Map<string, ProcessWorkgroupRosterRow[]> | undefined
  let assignmentsByTaskIdx: Map<string, ProcessWorkgroupAssignmentRow[]> | undefined
  let gateRunsByTaskIdx: Map<string, ProcessWorkgroupGateRunRow[]> | undefined
  let gateDecisionsByTaskIdx: Map<string, ProcessWorkgroupGateDecisionRow[]> | undefined
  let workgroupTextsByTaskIdx: Map<string, ProcessTextItem[]> | undefined
  let alertsByTaskIdx: Map<string, ProcessAlertRow[]> | undefined
  let openAlertsSortedIdx: ProcessAlertRow[] | undefined
  let recoveryEventsByTaskIdx: Map<string, ProcessRecoveryEventRow[]> | undefined
  let operationsByKeyIdx: Map<string, ProcessOperation[]> | undefined
  let identitiesByIdIdx:
    | Map<string, { readonly entry: ProcessIdentity; readonly order: number }>
    | undefined
  let hostByTaskIdIdx: Map<string, FakeHostTask> | undefined
  let hostsByRoundIdIdx: Map<string, FakeHostTask[]> | undefined
  let hostsOnlyIdx: FakeHostTask[] | undefined
  let caseByIdIdx: Map<string, FakeCase> | undefined
  let roundByIdIdx: Map<string, ProcessEmployeeRoundRow> | undefined
  let roundsByCaseIdIdx: Map<string, ProcessEmployeeRoundRow[]> | undefined
  let meteringByCaseIdIdx: Map<string, ProcessEmployeeMeteringRow[]> | undefined
  let approvalsByCaseIdIdx: Map<string, ProcessEmployeeApprovalRow[]> | undefined
  let eventsBySubjectIdx: Map<string, ProcessSubjectEventRow[]> | undefined
  let employeeTextsByCaseIdIdx: Map<string, ProcessTextItem[]> | undefined
  let followupsByTaskIdx: Map<string, FakeSystemCall[]> | undefined
  let pendingOutboxSetIdx: Set<string> | undefined

  const getTaskById = () =>
    (taskByIdIdx ??= new Map(data.tasks.map((task) => [task.row.taskId, task])))
  const getNonDeletedTasksSorted = () =>
    (nonDeletedTasksSortedIdx ??= data.tasks
      .filter((task) => task.deleted !== true)
      .sort((a, b) =>
        newestFirst(
          { startedAt: a.row.startedAt, id: a.row.taskId },
          { startedAt: b.row.startedAt, id: b.row.taskId },
        ),
      ))
  const getNodeRunsByTask = () =>
    (nodeRunsByTaskIdx ??= groupByKey(data.nodeRuns, (row) => row.taskId))
  const getNodeRunById = () =>
    (nodeRunByIdIdx ??= new Map(data.nodeRuns.map((row) => [row.nodeRunId, row])))
  const getWrappersByTask = () =>
    (wrappersByTaskIdx ??= groupByKey(data.wrappers, (row) => row.taskId))
  const getDescendantsByUnit = () =>
    (descendantsByUnitIdx ??= groupByKey(data.descendants, (row) => row.unitTaskId))
  const getDescendantsByTask = () =>
    (descendantsByTaskIdx ??= groupByKey(data.descendants, (row) => row.taskId))
  const getGateRoundsByTask = () =>
    (gateRoundsByTaskIdx ??= groupByKey(data.gateRounds, (row) => row.taskId))
  const getGateTextsByTask = () =>
    (gateTextsByTaskIdx ??= groupByKey(data.gateTexts, (item) => item.taskId))
  const getRostersByTask = () =>
    (rostersByTaskIdx ??= groupByKey(data.rosters, (row) => row.taskId))
  const getAssignmentsByTask = () =>
    (assignmentsByTaskIdx ??= groupByKey(data.assignments, (row) => row.taskId))
  const getGateRunsByTask = () =>
    (gateRunsByTaskIdx ??= groupByKey(data.gateRuns, (row) => row.taskId))
  const getGateDecisionsByTask = () =>
    (gateDecisionsByTaskIdx ??= groupByKey(data.gateDecisions, (row) => row.taskId))
  const getWorkgroupTextsByTask = () =>
    (workgroupTextsByTaskIdx ??= groupByKey(data.workgroupTexts, (item) => item.taskId))
  const getAlertsByTask = () => (alertsByTaskIdx ??= groupByKey(data.alerts, (row) => row.taskId))
  const getOpenAlertsSorted = () =>
    (openAlertsSortedIdx ??= data.alerts
      .filter((row) => row.resolvedAt === null)
      .sort((a, b) => b.detectedAt - a.detectedAt || b.id.localeCompare(a.id)))
  const getRecoveryEventsByTask = () =>
    (recoveryEventsByTaskIdx ??= groupByKey(data.recoveryEvents, (row) => row.taskId))
  const getOperationsByKey = () =>
    (operationsByKeyIdx ??= groupByKey(
      data.operations,
      (op) => `${op.subjectKind}\u0000${op.subjectId}`,
    ))
  const getIdentitiesById = () =>
    (identitiesByIdIdx ??= new Map(
      data.identities.map((entry, order) => [entry.id, { entry, order }]),
    ))
  const getHostByTaskId = () => {
    if (hostByTaskIdIdx === undefined) {
      hostByTaskIdIdx = new Map()
      for (const host of data.hostTasks) {
        if (!hostByTaskIdIdx.has(host.taskId)) hostByTaskIdIdx.set(host.taskId, host)
      }
    }
    return hostByTaskIdIdx
  }
  const getHostsByRoundId = () =>
    (hostsByRoundIdIdx ??= groupByKey(data.hostTasks, (row) => row.roundId))
  const getCaseById = () =>
    (caseByIdIdx ??= new Map(data.cases.map((entry) => [entry.row.caseId, entry])))
  const getRoundById = () =>
    (roundByIdIdx ??= new Map(data.rounds.map((row) => [row.roundId, row])))
  const getRoundsByCaseId = () =>
    (roundsByCaseIdIdx ??= groupByKey(data.rounds, (row) => row.caseId))
  const getMeteringByCaseId = () =>
    (meteringByCaseIdIdx ??= groupByKey(data.metering, (row) => row.caseId))
  const getApprovalsByCaseId = () =>
    (approvalsByCaseIdIdx ??= groupByKey(data.approvals, (row) => row.caseId))
  const getEventsBySubject = () =>
    (eventsBySubjectIdx ??= groupByKey(data.events, (event) => event.subjectRef))
  const getEmployeeTextsByCaseId = () =>
    (employeeTextsByCaseIdIdx ??= groupByKey(data.employeeTexts, (item) => item.caseId))
  const getFollowupsByTask = () =>
    (followupsByTaskIdx ??= groupByKey(data.followups, (row) => row.taskId))
  const getPendingOutboxSet = () => (pendingOutboxSetIdx ??= new Set(data.pendingOutboxCases))

  // RFC-630: the engine reads call slices and model slices. A test may still seed the RFC-616
  // `usage` rows: each becomes one call slice (its tokens as input tokens) of a default agent and
  // runtime. A task with no model slice of its own gets one per call slice under model '' — what
  // the real store returns for calls without a model row — so model tokens always add up.
  const allCallSlices = (ids: ReadonlySet<string>): CallSlice[] => [
    ...data.callSlices.filter((row) => ids.has(row.taskId)),
    ...data.usage.filter((row) => ids.has(row.taskId)).map(callSliceOfUsage),
  ]
  const allModelSlices = (ids: ReadonlySet<string>): ModelSlice[] => {
    const explicit = data.modelSlices.filter((row) => ids.has(row.taskId))
    const covered = new Set(explicit.map((row) => row.taskId))
    return [
      ...explicit,
      ...allCallSlices(ids)
        .filter((row) => !covered.has(row.taskId))
        .map(modelSliceOfCall),
    ]
  }

  const calls = {
    async callSlices(taskIds: readonly string[]) {
      return allCallSlices(bounded(taskIds))
    },
    async modelSlices(taskIds: readonly string[]) {
      return allModelSlices(bounded(taskIds))
    },
    // Same semantics as the real store: filter, keep the newest `cap`, order, page.
    async callsOf(filter: CallListFilter, page: CallListPage) {
      const scope = filter.scope
      const inScope = (row: CallRow) => {
        if (scope.kind === 'tasks') return row.taskId !== null && scope.taskIds.includes(row.taskId)
        return (
          row.taskId === null &&
          row.startedAt >= scope.from &&
          row.startedAt < scope.to &&
          (scope.kind !== 'owner' || row.ownerUserId === scope.userId)
        )
      }
      const usedModel = (row: CallRow, model: NonNullable<CallListFilter['model']>) => {
        if ((row.runtimeId ?? `builtin:${row.protocol}`) !== model.runtimeKey) return false
        const models = data.callModels.filter((item) => item.callId === row.id)
        return (
          models.some((item) => item.model === model.model) ||
          (model.model === '' && !models.length)
        )
      }
      const any = filter.any
      const matchesAny = (row: CallRow) =>
        any === undefined ||
        (row.nodeRunId !== null && (any.nodeRunIds ?? []).includes(row.nodeRunId)) ||
        (any.callIds ?? []).includes(row.id) ||
        (row.nodeRunId === null &&
          (any.withoutRun ?? []).some(
            (group) =>
              group.taskId === row.taskId &&
              group.purpose === row.purpose &&
              group.systemKind === row.systemKind,
          )) ||
        (any.system === true && row.purpose === 'system') ||
        (any.systemKind !== undefined && row.systemKind === any.systemKind)
      const matched = data.callRows
        .filter(
          (row) =>
            inScope(row) &&
            (filter.agentKey === undefined ||
              (row.agentId ?? `~${row.agentName}`) === filter.agentKey) &&
            (filter.model === undefined || usedModel(row, filter.model)) &&
            matchesAny(row),
        )
        .sort(newestFirst)
      const kept = matched.slice(0, page.cap)
      const ordered = filter.order === 'asc' ? [...kept].reverse() : kept
      const calls = ordered.slice(page.offset, page.offset + page.limit)
      const ids = new Set(calls.map((row) => row.id))
      return {
        calls,
        models: data.callModels.filter((row) => ids.has(row.callId)),
        total: kept.length,
        truncated: matched.length > page.cap,
      }
    },
    async systemCalls(taskIds: readonly string[], kind: string): Promise<SystemCallSlice[]> {
      const ids = bounded(taskIds)
      if (kind !== 'clarify-followup') return []
      const matched = immutable
        ? collectFromIndex(getFollowupsByTask(), ids)
        : data.followups.filter((row) => ids.has(row.taskId))
      return matched.map((row, index) => ({
        ...row,
        id: row.id ?? `followup-${row.taskId}-${index}`,
      }))
    },
    async usageSince() {
      return data.usageSince
    },
    // RFC-633: every seeded call of the tasks, one row each, oldest first (the projection's
    // `call-place` rows are written from these).
    async callIndex(taskIds: readonly string[]): Promise<CallIndexRow[]> {
      const ids = bounded(taskIds)
      return data.callRows
        .filter((row) => row.taskId !== null && ids.has(row.taskId))
        .sort((a, b) => a.startedAt - b.startedAt || byId(a.id, b.id))
        .map((row) => ({
          id: row.id,
          taskId: row.taskId!,
          nodeRunId: row.nodeRunId,
          purpose: row.purpose,
          systemKind: row.systemKind,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
        }))
    },
    async aggregate(filter: CallFilter, group: CallGroup, options?: number | CallBucketOptions) {
      // RFC-630: every aggregate but the per-task totals is read from the seeded call rows.
      if (filter.scope.kind !== 'tasks' || group !== 'task')
        return aggregateCallRows(data.callRows, data.callModels, filter, group, options)
      const ids = bounded(filter.scope.taskIds)
      const totals = new Map<string, CallAggregate>()
      // The per-task totals of every call slice, as the real store sums the same calls.
      for (const row of allCallSlices(ids)) {
        const previous = totals.get(row.taskId)
        totals.set(row.taskId, {
          key: row.taskId,
          label: null,
          calls: (previous?.calls ?? 0) + row.calls,
          endedCalls: (previous?.endedCalls ?? 0) + row.endedCalls,
          incompleteCalls: (previous?.incompleteCalls ?? 0) + row.incompleteCalls,
          failedCalls: (previous?.failedCalls ?? 0) + row.failedCalls,
          input: (previous?.input ?? 0) + row.input,
          cacheRead: (previous?.cacheRead ?? 0) + row.cacheRead,
          cacheWrite: (previous?.cacheWrite ?? 0) + row.cacheWrite,
          output: (previous?.output ?? 0) + row.output,
          reasoning: 0,
          costNano: (previous?.costNano ?? 0) + row.costNano,
          unpricedCalls: (previous?.unpricedCalls ?? 0) + row.unpricedCalls,
          durationMs: (previous?.durationMs ?? 0) + row.durationMs,
          tasks: 1,
          agents: 1,
        })
      }
      return [...totals.values()]
    },
    async aggregateModels(
      filter: CallFilter,
      group: ModelGroup = 'none',
      options?: CallBucketOptions,
    ) {
      return aggregateModelRows(data.callRows, data.callModels, filter, group, options)
    },
  } as unknown as CallStore

  const rowOf = (task: FakeTask): ProcessTaskUnitRow => ({ ...task.row, subjectKind: task.kind })
  const visibleUnits = (
    viewer: ProcessViewer,
    query: { readonly kinds: readonly ProcessTaskUnitKind[]; readonly subjectId?: string | null },
  ) =>
    data.tasks.filter(
      (task) =>
        task.deleted !== true &&
        query.kinds.includes(task.kind) &&
        (query.subjectId === undefined || task.row.subjectId === query.subjectId) &&
        sees(viewer, task.row.ownerUserId, task.collaborators),
    )
  const newestRows = (tasks: readonly FakeTask[], limit: number) =>
    tasks
      .map(rowOf)
      .sort((a, b) =>
        newestFirst(
          { startedAt: a.startedAt, id: a.taskId },
          { startedAt: b.startedAt, id: b.taskId },
        ),
      )
      .slice(0, limit)

  // RFC-630: the case a round belongs to, and the host tasks that are not seeded as units.
  const caseOfRound = (roundId: string) => {
    if (immutable) {
      const round = getRoundById().get(roundId)
      return round === undefined ? undefined : getCaseById().get(round.caseId)
    }
    const round = data.rounds.find((item) => item.roundId === roundId)
    return round === undefined
      ? undefined
      : data.cases.find((item) => item.row.caseId === round.caseId)
  }
  const ownHost = (taskId: string) =>
    immutable
      ? getHostByTaskId().get(taskId)
      : data.hostTasks.find((item) => item.taskId === taskId)
  const hostCaseOf = (host: FakeHostTask): string | null =>
    host.caseId !== undefined ? host.caseId : (caseOfRound(host.roundId)?.row.caseId ?? null)
  const hostOwner = (host: FakeHostTask): string | null =>
    host.ownerUserId !== undefined
      ? host.ownerUserId
      : (caseOfRound(host.roundId)?.row.ownerUserId ?? null)
  const hostVisible = (viewer: ProcessViewer, host: FakeHostTask) =>
    sees(viewer, hostOwner(host), caseOfRound(host.roundId)?.members ?? [])

  // RFC-633: what the projection's reads see of the seeded tasks. A host task that is also a
  // `FakeTask` is that task; a deleted `FakeTask` is gone, as a soft-deleted row is to the lists.
  const isUnitTask = (taskId: string) =>
    immutable ? getTaskById().has(taskId) : data.tasks.some((task) => task.row.taskId === taskId)
  const hostStartedAt = (host: FakeHostTask) =>
    host.startedAt ?? caseOfRound(host.roundId)?.row.createdAt ?? 0
  const hostsOnly = () => {
    if (immutable) {
      if (hostsOnlyIdx === undefined) {
        const seen = new Set<string>()
        const unitTasks = getTaskById()
        hostsOnlyIdx = []
        for (const host of data.hostTasks) {
          if (unitTasks.has(host.taskId) || seen.has(host.taskId)) continue
          seen.add(host.taskId)
          hostsOnlyIdx.push(host)
        }
      }
      return hostsOnlyIdx
    }
    return data.hostTasks.filter(
      (host, index, all) =>
        !isUnitTask(host.taskId) &&
        all.findIndex((other) => other.taskId === host.taskId) === index,
    )
  }
  const listedTasks = () => [
    ...data.tasks
      .filter((task) => task.deleted !== true)
      .map((task) => ({
        taskId: task.row.taskId,
        startedAt: task.row.startedAt,
        status: task.row.status as string,
        finishedAt: task.row.finishedAt,
      })),
    ...hostsOnly().map((host) => ({
      taskId: host.taskId,
      startedAt: hostStartedAt(host),
      status: (host.status ?? 'done') as string,
      finishedAt: host.finishedAt ?? null,
    })),
  ]
  const taskIdsWhere = (
    keep: (status: string) => boolean,
    after: string | null,
    limit: number,
  ): string[] =>
    listedTasks()
      .filter((task) => keep(task.status) && (after === null || task.taskId > after))
      .map((task) => task.taskId)
      .sort(byId)
      .slice(0, room(limit))
  /** The units a seeded descendant row puts above the task. */
  const unitsAbove = (taskId: string) => [
    ...new Set(
      (immutable
        ? (getDescendantsByTask().get(taskId) ?? [])
        : data.descendants.filter((row) => row.taskId === taskId)
      ).map((row) => row.unitTaskId),
    ),
  ]
  const caseIdsWhere = (
    keep: (row: ProcessEmployeeCaseRow) => boolean,
    after: string | null,
    limit: number,
  ): string[] =>
    data.cases
      .filter((item) => keep(item.row) && (after === null || item.row.caseId > after))
      .map((item) => item.row.caseId)
      .sort(byId)
      .slice(0, room(limit))
  const viewerOrder = (left: ProcessUnitViewerRow, right: ProcessUnitViewerRow) => {
    const rank = { owner: 0, collaborator: 1, observer: 2, member: 3 } as const
    return (
      byId(left.unitId, right.unitId) ||
      rank[left.role] - rank[right.role] ||
      byId(left.userId, right.userId)
    )
  }
  const distinctViewers = (rows: readonly ProcessUnitViewerRow[]) =>
    rows
      .filter(
        (row, index) =>
          rows.findIndex(
            (other) =>
              other.unitId === row.unitId && other.userId === row.userId && other.role === row.role,
          ) === index,
      )
      .sort(viewerOrder)

  const sources: ProcessSources = {
    tasks: {
      async units(viewer, query) {
        if (immutable) {
          const out: ProcessTaskUnitRow[] = []
          for (const task of getNonDeletedTasksSorted()) {
            if (
              task.row.startedAt >= query.from &&
              task.row.startedAt < query.to &&
              query.kinds.includes(task.kind) &&
              (query.subjectId === undefined || task.row.subjectId === query.subjectId) &&
              sees(viewer, task.row.ownerUserId, task.collaborators)
            ) {
              out.push(rowOf(task))
              if (out.length >= query.limit) break
            }
          }
          return out
        }
        return newestRows(
          visibleUnits(viewer, query).filter(
            (task) => task.row.startedAt >= query.from && task.row.startedAt < query.to,
          ),
          query.limit,
        )
      },
      async activeUnits(viewer, query) {
        if (immutable) {
          const out: ProcessTaskUnitRow[] = []
          for (const task of getNonDeletedTasksSorted()) {
            const matchPhase =
              query.phase === 'open'
                ? OPEN_TASK_STATUSES.includes(task.row.status)
                : task.row.status === 'interrupted'
            if (
              matchPhase &&
              query.kinds.includes(task.kind) &&
              (query.subjectId === undefined || task.row.subjectId === query.subjectId) &&
              sees(viewer, task.row.ownerUserId, task.collaborators)
            ) {
              out.push(rowOf(task))
              if (out.length >= query.limit) break
            }
          }
          return out
        }
        return newestRows(
          visibleUnits(viewer, query).filter((task) =>
            query.phase === 'open'
              ? OPEN_TASK_STATUSES.includes(task.row.status)
              : task.row.status === 'interrupted',
          ),
          query.limit,
        )
      },
      async unit(viewer, taskId) {
        const task = immutable
          ? getTaskById().get(taskId)
          : data.tasks.find((item) => item.row.taskId === taskId)
        if (task === undefined) {
          // The internal host of a round (or of an action) is not a unit: it names its case.
          const host = ownHost(taskId)
          if (host === undefined || (host.subjectKind ?? 'digital-employee') !== 'digital-employee')
            return null
          return hostVisible(viewer, host)
            ? { employeeHost: { caseId: hostCaseOf(host), roundId: host.roundId } }
            : null
        }
        return task.deleted !== true && sees(viewer, task.row.ownerUserId, task.collaborators)
          ? { unit: rowOf(task) }
          : null
      },
      async lineage(viewer, taskIds) {
        const ids = bounded(taskIds)
        const matchedTasks = immutable
          ? [...ids]
              .map((id) => getTaskById().get(id))
              .filter((task): task is FakeTask => task !== undefined)
          : data.tasks.filter((task) => ids.has(task.row.taskId))
        const rows: ProcessTaskLineageRow[] = matchedTasks.map((task) => {
          // A workflow a digital employee runs as a tool carries its round.
          const host = ownHost(task.row.taskId)
          return {
            taskId: task.row.taskId,
            name: task.row.name,
            subjectKind: task.kind,
            subjectId: task.row.subjectId,
            subjectName: task.row.subjectName,
            subjectRevision: task.row.subjectRevision,
            origin: task.row.origin,
            ownerUserId: task.row.ownerUserId,
            startedAt: task.row.startedAt,
            employeeRoundId: host?.roundId ?? null,
            employeeCaseId: host === undefined ? null : hostCaseOf(host),
            visible: sees(viewer, task.row.ownerUserId, task.collaborators),
            deleted: task.deleted === true,
          }
        })
        const seen = new Set(rows.map((row) => row.taskId))
        const hostCandidates = immutable
          ? [...ids]
              .map((id) => getHostByTaskId().get(id))
              .filter((host): host is FakeHostTask => host !== undefined)
          : data.hostTasks
        for (const host of hostCandidates) {
          if (!ids.has(host.taskId) || seen.has(host.taskId)) continue
          seen.add(host.taskId)
          const caseRow = caseOfRound(host.roundId)
          rows.push({
            taskId: host.taskId,
            name: host.name ?? `task ${host.taskId}`,
            subjectKind: host.subjectKind ?? 'digital-employee',
            subjectId: null,
            subjectName: null,
            subjectRevision: null,
            origin: 'digital-employee',
            ownerUserId: hostOwner(host),
            startedAt: host.startedAt ?? caseRow?.row.createdAt ?? 0,
            employeeRoundId: host.roundId,
            employeeCaseId: hostCaseOf(host),
            visible: hostVisible(viewer, host),
            deleted: false,
          })
        }
        return rows
      },
      async descendants(taskIds) {
        const ids = bounded(taskIds)
        if (immutable) return collectFromIndex(getDescendantsByUnit(), ids)
        return data.descendants.filter((row) => ids.has(row.unitTaskId))
      },
      async executions(taskIds) {
        const ids = bounded(taskIds)
        const grouped = new Map<string, ProcessExecutionRow>()
        const runs = immutable ? collectFromIndex(getNodeRunsByTask(), ids) : data.nodeRuns
        for (const run of runs) {
          if (!immutable && !ids.has(run.taskId)) continue
          const key = [
            run.taskId,
            run.nodeId,
            run.rerunCause,
            run.containerRunId,
            run.wgRound,
          ].join('|')
          const previous = grouped.get(key)
          const ended = run.startedAt !== null && run.finishedAt !== null
          grouped.set(key, {
            taskId: run.taskId,
            nodeId: run.nodeId,
            rerunCause: run.rerunCause,
            containerRunId: run.containerRunId,
            wgRound: run.wgRound,
            runs: (previous?.runs ?? 0) + 1,
            endedRuns: (previous?.endedRuns ?? 0) + (ended ? 1 : 0),
            failedRuns: (previous?.failedRuns ?? 0) + (run.status === 'failed' ? 1 : 0),
            interruptedRuns:
              (previous?.interruptedRuns ?? 0) + (run.status === 'interrupted' ? 1 : 0),
            activeMs: (previous?.activeMs ?? 0) + (ended ? run.finishedAt! - run.startedAt! : 0),
          })
        }
        return [...grouped.values()]
      },
      async wrappers(taskIds, options) {
        const ids = bounded(taskIds)
        const rows = immutable
          ? collectFromIndex(getWrappersByTask(), ids)
          : data.wrappers.filter((row) => ids.has(row.taskId))
        // Like the real reader: without counts nothing inside a wrapper is read.
        return options?.counts === false
          ? rows.map((row) => ({ ...row, rounds: 0, shards: 0 }))
          : rows
      },
      async nodeRuns(taskIds, filter) {
        const ids = bounded(taskIds)
        const base = immutable
          ? collectFromIndex(getNodeRunsByTask(), ids)
          : data.nodeRuns.filter((run) => ids.has(run.taskId))
        return filter?.nodeIds === undefined
          ? base
          : base.filter((run) => filter.nodeIds!.includes(run.nodeId))
      },
      async attempts(taskIds) {
        const ids = bounded(taskIds)
        // The fake has no retry index of its own: the n-th run of a node (and shard) of a task,
        // in mint order, is its n-th execution — what the real ledger records for ordinary runs.
        const seen = new Map<string, number>()
        const matched = immutable
          ? collectFromIndex(getNodeRunsByTask(), ids)
          : data.nodeRuns.filter((run) => ids.has(run.taskId))
        return matched
          .sort((a, b) => (a.taskId === b.taskId ? a.seq - b.seq : a.taskId < b.taskId ? -1 : 1))
          .map((run) => {
            const key = `${run.taskId}\u0000${run.nodeId}\u0000${run.shardKey ?? ''}`
            const retryIndex = seen.get(key) ?? 0
            seen.set(key, retryIndex + 1)
            return { taskId: run.taskId, nodeRunId: run.nodeRunId, nodeId: run.nodeId, retryIndex }
          })
      },
      async definition(taskId) {
        return data.definitions.get(taskId) ?? null
      },
      async reactionHostTasks(roundIds) {
        const ids = bounded(roundIds)
        const rows = immutable
          ? collectFromIndex(getHostsByRoundId(), ids)
          : data.hostTasks.filter((row) => ids.has(row.roundId))
        return rows.map((row) => ({
          roundId: row.roundId,
          taskId: row.taskId,
          subjectKind: row.subjectKind ?? 'digital-employee',
        }))
      },
      // RFC-633: the projection's reads. No viewer; a deleted `FakeTask` is absent.
      async projectionLookup(taskIds) {
        const ids = bounded(taskIds)
        const rows: ProcessTaskProjectionLookup[] = []
        for (const task of data.tasks)
          if (ids.has(task.row.taskId) && task.deleted !== true)
            rows.push({ taskId: task.row.taskId, kind: 'unit', unit: rowOf(task) })
        for (const host of hostsOnly()) {
          if (!ids.has(host.taskId)) continue
          const basics = {
            ownerUserId: hostOwner(host),
            startedAt: hostStartedAt(host),
            status: host.status ?? 'done',
            finishedAt: host.finishedAt ?? null,
          }
          const subjectKind = host.subjectKind ?? 'digital-employee'
          rows.push(
            subjectKind === 'digital-employee'
              ? {
                  taskId: host.taskId,
                  kind: 'employee-host',
                  ...basics,
                  caseId: hostCaseOf(host),
                  roundId: host.roundId,
                }
              : { taskId: host.taskId, kind: 'other', ...basics, subjectKind },
          )
        }
        return rows.sort((left, right) => byId(left.taskId, right.taskId))
      },
      async viewers(taskIds) {
        const ids = bounded(taskIds)
        const rows: ProcessUnitViewerRow[] = []
        for (const task of data.tasks) {
          if (!ids.has(task.row.taskId)) continue
          if (task.row.ownerUserId !== null)
            rows.push({ unitId: task.row.taskId, userId: task.row.ownerUserId, role: 'owner' })
          for (const userId of task.collaborators ?? [])
            rows.push({ unitId: task.row.taskId, userId, role: 'collaborator' })
        }
        // A host task is seen by whom `unit` and `lineage` let see it: its owner and the case members.
        for (const host of hostsOnly()) {
          if (!ids.has(host.taskId)) continue
          const owner = hostOwner(host)
          if (owner !== null) rows.push({ unitId: host.taskId, userId: owner, role: 'owner' })
          for (const userId of caseOfRound(host.roundId)?.members ?? [])
            rows.push({ unitId: host.taskId, userId, role: 'collaborator' })
        }
        return distinctViewers(rows)
      },
      async ancestors(taskIds) {
        const ids = bounded(taskIds)
        const known = (taskId: string) =>
          isUnitTask(taskId) ||
          data.hostTasks.some((host) => host.taskId === taskId) ||
          data.descendants.some((row) => row.taskId === taskId || row.unitTaskId === taskId)
        // Nearest first: an ancestor that has more ancestors of its own sits lower in the chain.
        return [...ids].filter(known).map((taskId) => ({
          taskId,
          ancestorIds: unitsAbove(taskId).sort(
            (left, right) =>
              unitsAbove(right).length - unitsAbove(left).length || byId(left, right),
          ),
        }))
      },
      async page(query) {
        const before = query.before
        return listedTasks()
          .filter(
            (task) =>
              task.startedAt >= query.notBefore &&
              (before === null ||
                task.startedAt < before.startedAt ||
                (task.startedAt === before.startedAt && task.taskId < before.taskId)),
          )
          .sort(
            (left, right) => right.startedAt - left.startedAt || byId(right.taskId, left.taskId),
          )
          .slice(0, room(query.limit))
          .map((task) => ({ taskId: task.taskId, startedAt: task.startedAt }))
      },
      async runningTaskIds(limit, after = null) {
        return taskIdsWhere((status) => status === 'running', after, limit)
      },
      async oldestStartedAt(notBefore) {
        const starts = listedTasks()
          .map((task) => task.startedAt)
          .filter((at) => at >= notBefore)
        return starts.length === 0 ? null : Math.min(...starts)
      },
      async tasksOfNodeRuns(nodeRunIds) {
        if (immutable) {
          const idx = getNodeRunById()
          const seen = new Set<string>()
          const out: Array<{ nodeRunId: string; taskId: string }> = []
          for (const id of nodeRunIds) {
            if (seen.has(id)) continue
            seen.add(id)
            const run = idx.get(id)
            if (run !== undefined) out.push({ nodeRunId: run.nodeRunId, taskId: run.taskId })
          }
          return out
        }
        const ids = new Set(nodeRunIds)
        return data.nodeRuns
          .filter((run) => ids.has(run.nodeRunId))
          .map((run) => ({ nodeRunId: run.nodeRunId, taskId: run.taskId }))
      },
      async unfinishedTaskIds(after, limit) {
        return taskIdsWhere((status) => OPEN_TASK_STATUSES.includes(status), after, limit)
      },
      async interruptedTaskIds(after, limit) {
        return taskIdsWhere((status) => status === 'interrupted', after, limit)
      },
      async terminalBetween(query) {
        const after = query.after
        return listedTasks()
          .flatMap((task) =>
            task.finishedAt !== null &&
            TERMINAL_STATUSES.includes(task.status) &&
            task.finishedAt >= query.from &&
            task.finishedAt < query.to &&
            (after === null ||
              task.finishedAt > after.at ||
              (task.finishedAt === after.at && task.taskId > after.taskId))
              ? [{ taskId: task.taskId, terminalAt: task.finishedAt }]
              : [],
          )
          .sort(
            (left, right) => left.terminalAt - right.terminalAt || byId(left.taskId, right.taskId),
          )
          .slice(0, room(query.limit))
      },
    },
    workgroups: {
      async rosters(taskIds) {
        const ids = bounded(taskIds)
        if (immutable) return collectFromIndex(getRostersByTask(), ids)
        return data.rosters.filter((row) => ids.has(row.taskId))
      },
      async assignments(taskIds) {
        const ids = bounded(taskIds)
        if (immutable) return collectFromIndex(getAssignmentsByTask(), ids)
        return data.assignments.filter((row) => ids.has(row.taskId))
      },
      async gateRuns(taskIds) {
        const ids = bounded(taskIds)
        if (immutable) return collectFromIndex(getGateRunsByTask(), ids)
        return data.gateRuns.filter((row) => ids.has(row.taskId))
      },
      async gateDecisions(taskIds) {
        const ids = bounded(taskIds)
        if (immutable) return collectFromIndex(getGateDecisionsByTask(), ids)
        return data.gateDecisions.filter((row) => ids.has(row.taskId))
      },
      async activity(taskIds) {
        return [...bounded(taskIds)].map((taskId) => ({
          taskId,
          humanMessages: data.humanMessages.get(taskId) ?? 0,
        }))
      },
      async texts(taskIds) {
        const ids = bounded(taskIds)
        if (immutable) return collectFromIndex(getWorkgroupTextsByTask(), ids)
        return data.workgroupTexts.filter((item) => item.taskId !== null && ids.has(item.taskId))
      },
    },
    gates: {
      async rounds(taskIds, options) {
        const ids = bounded(taskIds)
        const base = immutable
          ? collectFromIndex(getGateRoundsByTask(), ids)
          : data.gateRounds.filter((row) => ids.has(row.taskId))
        return options.measures ? base : base.map((row) => ({ ...row, measures: {}, people: [] }))
      },
      async texts(taskIds, wanted) {
        const ids = bounded(taskIds)
        const kinds: readonly ProcessTextSource[] = wanted
        const base = immutable
          ? collectFromIndex(getGateTextsByTask(), ids)
          : data.gateTexts.filter((item) => item.taskId !== null && ids.has(item.taskId))
        return base.filter((item) => kinds.includes(item.source))
      },
    },
    employees: {
      async cases(viewer, query) {
        return data.cases
          .filter(
            (item) =>
              (query.employeeId === undefined || item.row.employeeId === query.employeeId) &&
              item.row.createdAt >= query.from &&
              item.row.createdAt < query.to &&
              sees(viewer, item.row.ownerUserId, item.members),
          )
          .map((item) => item.row)
          .sort((a, b) =>
            newestFirst(
              { startedAt: a.createdAt, id: a.caseId },
              { startedAt: b.createdAt, id: b.caseId },
            ),
          )
          .slice(0, query.limit)
      },
      async activeCases(viewer, query) {
        return data.cases
          .filter(
            (item) =>
              item.row.state !== 'terminal' &&
              (query.employeeId === undefined || item.row.employeeId === query.employeeId) &&
              sees(viewer, item.row.ownerUserId, item.members),
          )
          .map((item) => item.row)
          .sort((a, b) =>
            newestFirst(
              { startedAt: a.createdAt, id: a.caseId },
              { startedAt: b.createdAt, id: b.caseId },
            ),
          )
          .slice(0, query.limit)
      },
      async case(viewer, caseId) {
        const item = immutable
          ? getCaseById().get(caseId)
          : data.cases.find((entry) => entry.row.caseId === caseId)
        return item && sees(viewer, item.row.ownerUserId, item.members) ? item.row : null
      },
      async casesOfRounds(viewer, roundIds) {
        const ids = bounded(roundIds)
        const matchedRounds = immutable
          ? [...ids]
              .map((id) => getRoundById().get(id))
              .filter((r): r is ProcessEmployeeRoundRow => r !== undefined)
          : data.rounds.filter((round) => ids.has(round.roundId))
        return matchedRounds.flatMap((round) => {
          const item = immutable
            ? getCaseById().get(round.caseId)
            : data.cases.find((entry) => entry.row.caseId === round.caseId)
          return item === undefined
            ? []
            : [
                {
                  roundId: round.roundId,
                  caseId: item.row.caseId,
                  employeeId: item.row.employeeId,
                  caseStartedAt: item.row.createdAt,
                  origin: item.row.origin,
                  ownerUserId: item.row.ownerUserId,
                  employeeRevision: item.row.employeeRevision,
                  visible: sees(viewer, item.row.ownerUserId, item.members),
                },
              ]
        })
      },
      async rounds(caseIds) {
        const ids = bounded(caseIds)
        if (immutable) return collectFromIndex(getRoundsByCaseId(), ids)
        return data.rounds.filter((row) => ids.has(row.caseId))
      },
      async metering(caseIds) {
        const ids = bounded(caseIds)
        if (immutable) return collectFromIndex(getMeteringByCaseId(), ids)
        return data.metering.filter((row) => ids.has(row.caseId))
      },
      transitions(events) {
        return [...events]
          .sort((a, b) => a.occurredAt - b.occurredAt)
          .map((event) => {
            const facts = JSON.parse(event.summaryJson) as {
              previousState: 'active' | 'waiting' | 'blocked' | 'terminal' | null
              state: 'active' | 'waiting' | 'blocked' | 'terminal'
            }
            return {
              caseId: event.subjectRef,
              at: event.occurredAt,
              from: facts.previousState,
              to: facts.state,
            }
          })
      },
      async approvals(caseIds) {
        const ids = bounded(caseIds)
        if (immutable) return collectFromIndex(getApprovalsByCaseId(), ids)
        return data.approvals.filter((row) => ids.has(row.caseId))
      },
      async humanFeedbackCounts(caseIds) {
        return [...bounded(caseIds)].map((caseId) => ({
          caseId,
          items: data.feedback.get(caseId) ?? null,
        }))
      },
      async manifest(typeId, typeRevision) {
        return data.manifests.get(`${typeId}@${typeRevision}`) ?? null
      },
      async texts(caseIds) {
        const ids = bounded(caseIds)
        if (immutable) return collectFromIndex(getEmployeeTextsByCaseId(), ids)
        return data.employeeTexts.filter((item) => item.caseId !== null && ids.has(item.caseId))
      },
      // RFC-633: the projection's reads. No viewer.
      async casesByIds(caseIds) {
        const ids = bounded(caseIds)
        return data.cases
          .filter((item) => ids.has(item.row.caseId))
          .map((item) => item.row)
          .sort((left, right) => byId(left.caseId, right.caseId))
      },
      async caseViewers(caseIds) {
        const ids = bounded(caseIds)
        return distinctViewers(
          data.cases
            .filter((item) => ids.has(item.row.caseId))
            .flatMap((item): ProcessUnitViewerRow[] => [
              ...(item.row.ownerUserId === null
                ? []
                : [
                    {
                      unitId: item.row.caseId,
                      userId: item.row.ownerUserId,
                      role: 'owner' as const,
                    },
                  ]),
              ...(item.members ?? []).map((userId) => ({
                unitId: item.row.caseId,
                userId,
                role: 'member' as const,
              })),
            ]),
        )
      },
      async casePage(query) {
        const before = query.before
        return data.cases
          .filter(
            (item) =>
              item.row.createdAt >= query.notBefore &&
              (before === null || item.row.caseId < before),
          )
          .map((item) => ({ caseId: item.row.caseId, createdAt: item.row.createdAt }))
          .sort((left, right) => byId(right.caseId, left.caseId))
          .slice(0, room(query.limit))
      },
      async activeCaseIds(limit, after = null) {
        return caseIdsWhere((row) => row.state === 'active', after, limit)
      },
      async oldestCaseCreatedAt(notBefore) {
        const created = data.cases.map((item) => item.row.createdAt).filter((at) => at >= notBefore)
        return created.length === 0 ? null : Math.min(...created)
      },
      async unfinishedCaseIds(after, limit) {
        return caseIdsWhere((row) => row.state !== 'terminal', after, limit)
      },
      async caseTerminalBetween(query) {
        const after = query.after
        return data.cases
          .flatMap((item) => {
            const at = item.row.terminalAt
            return item.row.state === 'terminal' &&
              at !== null &&
              at >= query.from &&
              at < query.to &&
              (after === null ||
                at > after.at ||
                (at === after.at && item.row.caseId > after.caseId))
              ? [{ caseId: item.row.caseId, terminalAt: at }]
              : []
          })
          .sort(
            (left, right) => left.terminalAt - right.terminalAt || byId(left.caseId, right.caseId),
          )
          .slice(0, room(query.limit))
      },
      async outboxPending(caseIds) {
        const ids = bounded(caseIds)
        if (immutable) {
          const pending = getPendingOutboxSet()
          const out = new Set<string>()
          for (const id of ids) if (pending.has(id)) out.add(id)
          return out
        }
        return new Set(data.pendingOutboxCases.filter((caseId) => ids.has(caseId)))
      },
    },
    events: {
      async history(subjectType, subjectRefs) {
        const ids = bounded(subjectRefs)
        if (subjectType !== 'digital-employee.case') return []
        if (immutable) return collectFromIndex(getEventsBySubject(), ids)
        return data.events.filter((event) => ids.has(event.subjectRef))
      },
    },
    // RFC-630: no viewer, like the real facts; oldest first per task, open ones newest first.
    alerts: {
      async alerts(taskIds) {
        const ids = bounded(taskIds)
        const rows = immutable
          ? collectFromIndex(getAlertsByTask(), ids)
          : data.alerts.filter((row) => ids.has(row.taskId))
        return rows.sort(
          (a, b) =>
            a.taskId.localeCompare(b.taskId) ||
            a.detectedAt - b.detectedAt ||
            a.id.localeCompare(b.id),
        )
      },
      async openAlerts(limit) {
        const open = immutable
          ? getOpenAlertsSorted()
          : data.alerts
              .filter((row) => row.resolvedAt === null)
              .sort((a, b) => b.detectedAt - a.detectedAt || b.id.localeCompare(a.id))
        return { rows: open.slice(0, Math.max(0, Math.floor(limit))), total: open.length }
      },
      async recoveryEvents(taskIds) {
        const ids = bounded(taskIds)
        const rows = immutable
          ? collectFromIndex(getRecoveryEventsByTask(), ids)
          : data.recoveryEvents.filter((row) => ids.has(row.taskId))
        return rows.sort((a, b) => a.taskId.localeCompare(b.taskId) || a.at - b.at)
      },
    },
    calls,
    operations: {
      async latest() {
        return null
      },
      async insert() {},
      async touch() {},
      async bySubjects(subjectKind, subjectIds, actions) {
        const ids = bounded(subjectIds)
        if (immutable) {
          const idx = getOperationsByKey()
          const out: ProcessOperation[] = []
          for (const id of ids) {
            const list = idx.get(`${subjectKind}\u0000${id}`)
            if (list === undefined) continue
            for (const op of list) {
              if (actions === undefined || actions.includes(op.action)) out.push(op)
            }
          }
          return out
        }
        return data.operations.filter(
          (operation) =>
            operation.subjectKind === subjectKind &&
            ids.has(operation.subjectId) &&
            (actions === undefined || actions.includes(operation.action)),
        )
      },
    },
    identities: {
      async identities(userIds) {
        if (immutable) {
          const idx = getIdentitiesById()
          const seen = new Set<string>()
          const matched: Array<{ readonly entry: ProcessIdentity; readonly order: number }> = []
          for (const id of userIds) {
            if (seen.has(id)) continue
            seen.add(id)
            const hit = idx.get(id)
            if (hit !== undefined) matched.push(hit)
          }
          matched.sort((left, right) => left.order - right.order)
          return matched.map((hit) => hit.entry)
        }
        return data.identities.filter((identity) => userIds.includes(identity.id))
      },
    },
    workflowNames: {
      async names(workflowIds) {
        if (workflowIds.length > PROCESS_FACT_ID_BATCH) throw new RangeError('id batch exceeds 500')
        return new Map(
          workflowIds.flatMap((id) => {
            const name = data.workflowNames.get(id)
            return name === undefined ? [] : [[id, name] as const]
          }),
        )
      },
    },
  }
  return { sources, data }
}

export function taskUnit(
  over: Partial<ProcessTaskUnitRow> & { taskId: string },
): ProcessTaskUnitRow {
  return {
    name: `task ${over.taskId}`,
    subjectKind: 'workflow',
    subjectId: 'wf-1',
    subjectName: null,
    subjectRevision: 1,
    engineKind: 'dag',
    status: 'done',
    errorSummary: null,
    origin: 'manual',
    ownerUserId: 'alice',
    startedAt: 0,
    finishedAt: 0,
    autoMs: 0,
    ...over,
  }
}

export function nodeRun(
  over: Partial<ProcessNodeRunRow> & { taskId: string; nodeRunId: string; nodeId: string },
): ProcessNodeRunRow {
  return {
    rerunCause: 'initial',
    containerRunId: null,
    wgRound: null,
    shardKey: null,
    agentOverrideId: null,
    status: 'done',
    failureCode: null,
    startedAt: 0,
    finishedAt: 0,
    seq: 0,
    ...over,
  }
}

/** A row on a wrapper's slot; an ordinary first invocation unless said otherwise. */
export function wrapperRun(
  over: Partial<ProcessWrapperRow> & { taskId: string; runId: string; nodeId: string },
): ProcessWrapperRow {
  return {
    rerunCause: 'wrapper-init',
    containerRunId: null,
    iteration: 0,
    seq: 0,
    status: 'done',
    startedAt: 0,
    finishedAt: 0,
    wentOnLater: false,
    rounds: 1,
    shards: 0,
    ...over,
  }
}

export function gateRound(
  over: Partial<ProcessTaskGateRoundRow> & { taskId: string; gateNodeRunId: string },
): ProcessTaskGateRoundRow {
  return {
    kind: 'review',
    stageNodeId: 'review',
    relatedNodeId: 'design',
    askingShardKey: null,
    instanceKey: over.gateNodeRunId,
    ordinal: 1,
    void: false,
    openedAt: 0,
    closedAt: 0,
    outcome: 'approved',
    deciderUserId: null,
    mindmap: false,
    measures: {},
    people: [],
    ...over,
  }
}

export function usageRow(over: Partial<FakeUsage> & { taskId: string; tokens: number }): FakeUsage {
  return {
    nodeRunId: null,
    purpose: 'task',
    systemKind: null,
    calls: 1,
    incompleteCalls: 0,
    unpricedCalls: 0,
    costNano: over.tokens * 10,
    ...over,
  }
}

/** The agent and runtime a call slice made up from an RFC-616 usage row belongs to. */
export const FAKE_AGENT_KEY = 'agent-1'
export const FAKE_RUNTIME_KEY = 'builtin:opencode'

/** RFC-630: one RFC-616 usage row as a call slice: its tokens are input tokens, every call ended. */
export function callSliceOfUsage(row: FakeUsage): CallSlice {
  return {
    taskId: row.taskId,
    nodeRunId: row.nodeRunId,
    purpose: row.purpose,
    systemKind: row.systemKind,
    agentKey: FAKE_AGENT_KEY,
    agentName: 'agent',
    runtimeKey: FAKE_RUNTIME_KEY,
    calls: row.calls,
    endedCalls: row.calls,
    failedCalls: 0,
    incompleteCalls: row.incompleteCalls,
    unpricedCalls: row.unpricedCalls,
    durationMs: 0,
    input: row.tokens,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    costNano: row.costNano,
  }
}

/** RFC-630: the model slice the store returns for calls without a model row (`model: ''`). */
export function modelSliceOfCall(row: CallSlice): ModelSlice {
  return {
    taskId: row.taskId,
    nodeRunId: row.nodeRunId,
    purpose: row.purpose,
    systemKind: row.systemKind,
    agentKey: row.agentKey,
    runtimeKey: row.runtimeKey,
    runtimeName: null,
    protocol: '',
    model: '',
    calls: row.calls,
    endedCalls: row.endedCalls,
    failedCalls: row.failedCalls,
    durationMs: row.durationMs,
    input: row.input,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    output: row.output,
    costNano: row.costNano,
    unpricedCalls: row.unpricedCalls,
  }
}

/** RFC-630: a call slice; one ended call of the default agent and runtime unless said otherwise. */
export function callSlice(over: Partial<CallSlice> & { taskId: string }): CallSlice {
  return {
    nodeRunId: null,
    purpose: 'task',
    systemKind: null,
    agentKey: FAKE_AGENT_KEY,
    agentName: 'agent',
    runtimeKey: FAKE_RUNTIME_KEY,
    calls: 1,
    endedCalls: 1,
    failedCalls: 0,
    incompleteCalls: 0,
    unpricedCalls: 0,
    durationMs: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    costNano: 0,
    ...over,
  }
}

/** RFC-630: a model slice of the default agent and runtime unless said otherwise. */
export function modelSlice(
  over: Partial<ModelSlice> & { taskId: string; model: string },
): ModelSlice {
  return {
    nodeRunId: null,
    purpose: 'task',
    systemKind: null,
    agentKey: FAKE_AGENT_KEY,
    runtimeKey: FAKE_RUNTIME_KEY,
    runtimeName: 'OpenCode',
    protocol: 'opencode',
    calls: 1,
    endedCalls: 1,
    failedCalls: 0,
    durationMs: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    costNano: 0,
    unpricedCalls: 0,
    ...over,
  }
}

export function person(id: string, role: 'admin' | 'user', permissions?: readonly string[]): Actor {
  const actor = buildActor({
    user: { id, username: id, displayName: id.toUpperCase(), role, status: 'active' },
    source: 'session',
  })
  return permissions === undefined
    ? actor
    : ({ ...actor, permissions: new Set(permissions) } as Actor)
}

/** RFC-630: one recorded call; a finished task call of the default agent and runtime unless said otherwise. */
export function callRow(over: Partial<CallRow> & { id: string; startedAt: number }): CallRow {
  return {
    purpose: 'task',
    taskId: null,
    nodeRunId: null,
    systemKind: null,
    systemLabel: null,
    ownerUserId: null,
    agentId: FAKE_AGENT_KEY,
    agentName: 'agent',
    runtimeId: null,
    runtimeName: null,
    protocol: 'opencode',
    status: 'done',
    endedAt: over.startedAt,
    usageState: 'complete',
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    costNano: 0,
    costState: 'priced',
    ...over,
  }
}

/** RFC-630: one lifecycle alert, open unless said otherwise. */
export function alertRow(
  over: Partial<ProcessAlertRow> & { id: string; taskId: string },
): ProcessAlertRow {
  return { rule: 'stuck', severity: 'warning', detectedAt: 0, resolvedAt: null, ...over }
}

/** RFC-630: a digital employee's case; an active case of `emp-1` owned by alice unless said otherwise. */
export function caseRow(
  over: Partial<ProcessEmployeeCaseRow> & { caseId: string },
): ProcessEmployeeCaseRow {
  return {
    name: `case ${over.caseId}`,
    employeeId: 'emp-1',
    employeeName: 'Reviewer',
    employeeTypeId: 'development',
    employeeTypeRevision: 1,
    employeeRevision: 1,
    typeId: 'development',
    typeRevision: 1,
    origin: 'manual',
    ownerUserId: 'alice',
    state: 'active',
    terminalKind: null,
    blockReason: null,
    createdAt: 0,
    terminalAt: null,
    ...over,
  }
}

/** RFC-630: a completed round of a case. */
export function employeeRound(
  over: Partial<ProcessEmployeeRoundRow> & { caseId: string; roundId: string; workItemRef: string },
): ProcessEmployeeRoundRow {
  return { state: 'completed', attemptOrdinal: 0, createdAt: 0, settledAt: 0, ...over }
}

/** RFC-630: a frozen workflow definition with the given nodes. */
export function workflowDefinition(nodes: readonly Record<string, unknown>[]): WorkflowDefinition {
  return { $schema_version: 7, inputs: [], edges: [], nodes } as unknown as WorkflowDefinition
}

// --- aggregates of the seeded call rows (the real store's grouping, in memory) ----------------

const DAY_MS = 86_400_000

const runtimeKeyOfCall = (row: CallRow) => row.runtimeId ?? `builtin:${row.protocol}`
const agentKeyOfCall = (row: CallRow) => row.agentId ?? `~${row.agentName}`

function callInFilter(row: CallRow, filter: CallFilter): boolean {
  const scope = filter.scope
  if (scope.kind === 'tasks' && (row.taskId === null || !scope.taskIds.includes(row.taskId)))
    return false
  if (scope.kind === 'detached' && row.taskId !== null) return false
  if (scope.kind === 'owner' && (row.taskId !== null || row.ownerUserId !== scope.userId))
    return false
  if (filter.from !== undefined && row.startedAt < filter.from) return false
  if (filter.to !== undefined && row.startedAt >= filter.to) return false
  if (filter.purpose !== undefined && row.purpose !== filter.purpose) return false
  if (filter.systemKind !== undefined && row.systemKind !== filter.systemKind) return false
  return filter.agentKey === undefined || agentKeyOfCall(row) === filter.agentKey
}

/** The model parts of a call: its model rows, or its own totals under `''` when it has none. */
function modelPartsOf(row: CallRow, models: readonly CallModelRow[]) {
  const own = models.filter((model) => model.callId === row.id)
  if (own.length === 0)
    return [
      {
        model: '',
        input: row.input,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        output: row.output,
        reasoning: row.reasoning,
        costNano: row.costNano,
        unpriced: row.costState === 'unpriced' || row.costState === 'partial',
      },
    ]
  return own.map((model) => ({
    model: model.model,
    input: model.input,
    cacheRead: model.cacheRead,
    cacheWrite: model.cacheWrite,
    output: model.output,
    reasoning: model.reasoning,
    costNano: model.costNano ?? 0,
    unpriced:
      (model.costState === 'unpriced' || model.costState === 'partial') &&
      model.input + model.cacheRead + model.cacheWrite + model.output > 0,
  }))
}

function bucketStartKey(startedAt: number, options: CallBucketOptions | undefined): string {
  if (options === undefined || options.bucketMs <= 0)
    throw new RangeError('bucket options are required')
  const offset = options.offsetMinutes * 60_000
  return String(Math.floor((startedAt + offset) / options.bucketMs) * options.bucketMs - offset)
}

function aggregateCallRows(
  rows: readonly CallRow[],
  models: readonly CallModelRow[],
  filter: CallFilter,
  group: CallGroup,
  options?: number | CallBucketOptions,
): CallAggregate[] {
  const keyOf = (row: CallRow): string | null => {
    switch (group) {
      case 'none':
        return null
      case 'purpose':
        return row.purpose
      case 'day': {
        const minutes = typeof options === 'number' ? options : (options?.offsetMinutes ?? 0)
        return String(Math.floor((row.startedAt + minutes * 60_000) / DAY_MS))
      }
      case 'bucket':
        return bucketStartKey(row.startedAt, typeof options === 'number' ? undefined : options)
      case 'task':
        return row.taskId
      case 'agent':
        return agentKeyOfCall(row)
      case 'kind':
        return row.systemKind
    }
  }
  const grouped = new Map<string | null, { rows: CallRow[] }>()
  for (const row of rows) {
    if (!callInFilter(row, filter)) continue
    if (
      filter.model !== undefined &&
      (runtimeKeyOfCall(row) !== filter.model.runtimeKey ||
        !modelPartsOf(row, models).some((part) => part.model === filter.model!.model))
    )
      continue
    const key = keyOf(row)
    const entry = grouped.get(key) ?? { rows: [] }
    entry.rows.push(row)
    grouped.set(key, entry)
  }
  return [...grouped].map(([key, { rows: calls }]): CallAggregate => {
    const total = (pick: (row: CallRow) => number) => calls.reduce((sum, row) => sum + pick(row), 0)
    const label =
      group === 'kind'
        ? (calls.find((row) => row.systemLabel !== null)?.systemLabel ?? null)
        : group === 'agent'
          ? (calls[0]?.agentName ?? null)
          : null
    return {
      key,
      label,
      calls: calls.length,
      endedCalls: calls.filter((row) => row.endedAt !== null).length,
      incompleteCalls: calls.filter((row) => row.usageState !== 'complete').length,
      failedCalls: calls.filter((row) => row.status === 'failed' || row.status === 'interrupted')
        .length,
      input: total((row) => row.input),
      cacheRead: total((row) => row.cacheRead),
      cacheWrite: total((row) => row.cacheWrite),
      output: total((row) => row.output),
      reasoning: total((row) => row.reasoning),
      costNano: total((row) => row.costNano),
      unpricedCalls: calls.filter(
        (row) => row.costState === 'unpriced' || row.costState === 'partial',
      ).length,
      durationMs: total((row) => (row.endedAt === null ? 0 : row.endedAt - row.startedAt)),
      tasks: new Set(calls.flatMap((row) => (row.taskId === null ? [] : [row.taskId]))).size,
      agents: new Set(calls.map(agentKeyOfCall)).size,
    }
  })
}

function aggregateModelRows(
  rows: readonly CallRow[],
  models: readonly CallModelRow[],
  filter: CallFilter,
  group: ModelGroup,
  options?: CallBucketOptions,
): GroupedModelAggregate[] {
  const grouped = new Map<string, GroupedModelAggregate & { ids: Set<string> }>()
  for (const row of rows) {
    if (!callInFilter(row, filter)) continue
    const runtimeKey = runtimeKeyOfCall(row)
    if (filter.model !== undefined && runtimeKey !== filter.model.runtimeKey) continue
    const key =
      group === 'none'
        ? null
        : group === 'task'
          ? row.taskId
          : group === 'kind'
            ? row.systemKind
            : bucketStartKey(row.startedAt, options)
    for (const part of modelPartsOf(row, models)) {
      if (filter.model !== undefined && part.model !== filter.model.model) continue
      const id = JSON.stringify([runtimeKey, part.model, key])
      const entry = grouped.get(id) ?? {
        runtimeId: runtimeKey,
        runtimeName: row.runtimeName,
        protocol: row.protocol,
        model: part.model,
        key,
        calls: 0,
        endedCalls: 0,
        incompleteCalls: 0,
        failedCalls: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        costNano: 0,
        unpricedCalls: 0,
        durationMs: 0,
        ids: new Set<string>(),
      }
      entry.ids.add(row.id)
      grouped.set(id, {
        ...entry,
        runtimeName: entry.runtimeName ?? row.runtimeName,
        calls: entry.ids.size,
        endedCalls: entry.endedCalls + (row.endedAt === null ? 0 : 1),
        // As the store: a call's duration counts under every model it used.
        durationMs: entry.durationMs + (row.endedAt === null ? 0 : row.endedAt - row.startedAt),
        incompleteCalls: entry.incompleteCalls + (row.usageState === 'complete' ? 0 : 1),
        failedCalls:
          entry.failedCalls + (row.status === 'failed' || row.status === 'interrupted' ? 1 : 0),
        input: entry.input + part.input,
        cacheRead: entry.cacheRead + part.cacheRead,
        cacheWrite: entry.cacheWrite + part.cacheWrite,
        output: entry.output + part.output,
        reasoning: entry.reasoning + part.reasoning,
        costNano: entry.costNano + part.costNano,
        unpricedCalls: entry.unpricedCalls + (part.unpriced ? 1 : 0),
      })
    }
  }
  return [...grouped.values()].map(({ ids: _ids, ...row }) => row)
}
