// RFC-616 — in-memory fact sources for the process metrics use cases.
// RFC-630 — also the open units and cases, task lineage (with the host tasks of
// digital-employee rounds) and the case of a round, lifecycle alerts and recovery
// events; usage is served as call slices and model slices (RFC-616 `usage` rows are
// still accepted and turned into call slices), and the per-task call totals are
// summed from those slices. Aggregates of calls that belong to no task (and every
// other aggregate but the per-task totals) are computed from the seeded call rows,
// the same rows `callsOf` lists.
//
// The use cases only ever talk to ports. These fakes implement every port over
// plain arrays, so the assemblers of the three subject kinds can be tested
// without a database and with numbers small enough to check by hand. The real
// implementations have their own dual-provider tests.
import type { ProcessIdentity, ProcessTextSource, WorkflowDefinition } from '@agent-workflow/shared'
import { buildActor, type Actor } from '@/auth/actor'
import type {
  CallAggregate,
  CallBucketOptions,
  CallFilter,
  CallGroup,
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
  type ProcessTaskUnitKind,
  type ProcessTaskUnitRow,
  type ProcessTextItem,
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
}

const OPEN_TASK_STATUSES: readonly string[] = [
  'pending',
  'running',
  'awaiting_review',
  'awaiting_human',
]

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
}

/** Every id-list method of a real port refuses more than 500 ids; the fakes do too. */
function bounded(ids: readonly string[]): Set<string> {
  if (ids.length > PROCESS_FACT_ID_BATCH) throw new RangeError('id batch exceeds 500')
  return new Set(ids)
}

function sees(viewer: ProcessViewer, owner: string | null, others: readonly string[] = []) {
  return viewer.canReadAll || owner === viewer.userId || others.includes(viewer.userId)
}

export function fakeProcessSources(seed: Partial<FakeProcessData> = {}): {
  readonly sources: ProcessSources
  readonly data: FakeProcessData
} {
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
    ...seed,
  }
  const newestFirst = (
    a: { startedAt: number; id: string },
    b: { startedAt: number; id: string },
  ) => b.startedAt - a.startedAt || b.id.localeCompare(a.id)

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
      return kind === 'clarify-followup'
        ? data.followups
            .filter((row) => ids.has(row.taskId))
            .map((row, index) => ({ ...row, id: row.id ?? `followup-${row.taskId}-${index}` }))
        : []
    },
    async usageSince() {
      return data.usageSince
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
    const round = data.rounds.find((item) => item.roundId === roundId)
    return round === undefined
      ? undefined
      : data.cases.find((item) => item.row.caseId === round.caseId)
  }
  const ownHost = (taskId: string) => data.hostTasks.find((item) => item.taskId === taskId)
  const hostCaseOf = (host: FakeHostTask): string | null =>
    host.caseId !== undefined ? host.caseId : (caseOfRound(host.roundId)?.row.caseId ?? null)
  const hostOwner = (host: FakeHostTask): string | null =>
    host.ownerUserId !== undefined
      ? host.ownerUserId
      : (caseOfRound(host.roundId)?.row.ownerUserId ?? null)
  const hostVisible = (viewer: ProcessViewer, host: FakeHostTask) =>
    sees(viewer, hostOwner(host), caseOfRound(host.roundId)?.members ?? [])

  const sources: ProcessSources = {
    tasks: {
      async units(viewer, query) {
        return newestRows(
          visibleUnits(viewer, query).filter(
            (task) => task.row.startedAt >= query.from && task.row.startedAt < query.to,
          ),
          query.limit,
        )
      },
      async activeUnits(viewer, query) {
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
        const task = data.tasks.find((item) => item.row.taskId === taskId)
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
        const rows: ProcessTaskLineageRow[] = data.tasks
          .filter((task) => ids.has(task.row.taskId))
          .map((task) => {
            // A workflow a digital employee runs as a tool carries its round.
            const host = data.hostTasks.find((item) => item.taskId === task.row.taskId)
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
        for (const host of data.hostTasks) {
          if (!ids.has(host.taskId) || rows.some((row) => row.taskId === host.taskId)) continue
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
        return data.descendants.filter((row) => ids.has(row.unitTaskId))
      },
      async executions(taskIds) {
        const ids = bounded(taskIds)
        const grouped = new Map<string, ProcessExecutionRow>()
        for (const run of data.nodeRuns) {
          if (!ids.has(run.taskId)) continue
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
        const rows = data.wrappers.filter((row) => ids.has(row.taskId))
        // Like the real reader: without counts nothing inside a wrapper is read.
        return options?.counts === false
          ? rows.map((row) => ({ ...row, rounds: 0, shards: 0 }))
          : rows
      },
      async nodeRuns(taskIds, filter) {
        const ids = bounded(taskIds)
        return data.nodeRuns.filter(
          (run) =>
            ids.has(run.taskId) &&
            (filter?.nodeIds === undefined || filter.nodeIds.includes(run.nodeId)),
        )
      },
      async attempts(taskIds) {
        const ids = bounded(taskIds)
        // The fake has no retry index of its own: the n-th run of a node (and shard) of a task,
        // in mint order, is its n-th execution — what the real ledger records for ordinary runs.
        const seen = new Map<string, number>()
        return [...data.nodeRuns]
          .filter((run) => ids.has(run.taskId))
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
        return data.hostTasks
          .filter((row) => ids.has(row.roundId))
          .map((row) => ({
            roundId: row.roundId,
            taskId: row.taskId,
            subjectKind: row.subjectKind ?? 'digital-employee',
          }))
      },
    },
    workgroups: {
      async rosters(taskIds) {
        const ids = bounded(taskIds)
        return data.rosters.filter((row) => ids.has(row.taskId))
      },
      async assignments(taskIds) {
        const ids = bounded(taskIds)
        return data.assignments.filter((row) => ids.has(row.taskId))
      },
      async gateRuns(taskIds) {
        const ids = bounded(taskIds)
        return data.gateRuns.filter((row) => ids.has(row.taskId))
      },
      async gateDecisions(taskIds) {
        const ids = bounded(taskIds)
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
        return data.workgroupTexts.filter((item) => item.taskId !== null && ids.has(item.taskId))
      },
    },
    gates: {
      async rounds(taskIds, options) {
        const ids = bounded(taskIds)
        return data.gateRounds
          .filter((row) => ids.has(row.taskId))
          .map((row) => (options.measures ? row : { ...row, measures: {}, people: [] }))
      },
      async texts(taskIds, wanted) {
        const ids = bounded(taskIds)
        const kinds: readonly ProcessTextSource[] = wanted
        return data.gateTexts.filter(
          (item) => item.taskId !== null && ids.has(item.taskId) && kinds.includes(item.source),
        )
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
        const item = data.cases.find((entry) => entry.row.caseId === caseId)
        return item && sees(viewer, item.row.ownerUserId, item.members) ? item.row : null
      },
      async casesOfRounds(viewer, roundIds) {
        const ids = bounded(roundIds)
        return data.rounds
          .filter((round) => ids.has(round.roundId))
          .flatMap((round) => {
            const item = data.cases.find((entry) => entry.row.caseId === round.caseId)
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
        return data.rounds.filter((row) => ids.has(row.caseId))
      },
      async metering(caseIds) {
        const ids = bounded(caseIds)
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
        return data.employeeTexts.filter((item) => item.caseId !== null && ids.has(item.caseId))
      },
    },
    events: {
      async history(subjectType, subjectRefs) {
        const ids = bounded(subjectRefs)
        return subjectType === 'digital-employee.case'
          ? data.events.filter((event) => ids.has(event.subjectRef))
          : []
      },
    },
    // RFC-630: no viewer, like the real facts; oldest first per task, open ones newest first.
    alerts: {
      async alerts(taskIds) {
        const ids = bounded(taskIds)
        return data.alerts
          .filter((row) => ids.has(row.taskId))
          .sort(
            (a, b) =>
              a.taskId.localeCompare(b.taskId) ||
              a.detectedAt - b.detectedAt ||
              a.id.localeCompare(b.id),
          )
      },
      async openAlerts(limit) {
        const open = data.alerts
          .filter((row) => row.resolvedAt === null)
          .sort((a, b) => b.detectedAt - a.detectedAt || b.id.localeCompare(a.id))
        return { rows: open.slice(0, Math.max(0, Math.floor(limit))), total: open.length }
      },
      async recoveryEvents(taskIds) {
        const ids = bounded(taskIds)
        return data.recoveryEvents
          .filter((row) => ids.has(row.taskId))
          .sort((a, b) => a.taskId.localeCompare(b.taskId) || a.at - b.at)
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
