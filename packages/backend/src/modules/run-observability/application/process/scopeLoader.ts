// RFC-630 design §5.3 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the
// scope assembly: which units a position holds, and their facts.
//
// A position is "everything", one capability type or one capability. Its units are the tasks
// of the three task kinds (read once, in one query) and the cases of digital employees (read
// once), merged newest first and cut at the limit, which marks the answer partial. The facts are
// read once per loader for every unit of its kind; what differs per capability is only the
// definition (workflows), the roster (workgroups) or the manifest (digital employees), read once
// per capability by the loaders.
//
// Every task counts under its own capability (proposal §6.2): a task started through a call
// node and a workflow a digital employee runs as a tool are units like any other. The internal
// host tasks of a case's rounds are not units: their facts are folded into the case.
//
// Also here: the units that have not ended (no window), one unit, the calls that belong to no
// task, the capability's own name (design §11 "能力已删除"), and references to tasks a unit
// started. Ids are read in chunks of 500 with a turn of the event loop between them (`chunked`).

import {
  OBSERVATION_BUCKET_MS,
  OBSERVATION_NO_CAPABILITY,
  observationModelKey,
  processSystemWorkOfCall,
  type ObservationBucket,
  type ObservationCapabilityRef,
  type ObservationCoverage,
  type ObservationUnitRedirect,
  type ObservationUnitRef,
  type ObservationUnitStatus,
  type ObservationUnitType,
  type ProcessOrigin,
} from '@agent-workflow/shared'
import type {
  ProcessEmployeeCaseRow,
  ProcessTaskUnitKind,
  ProcessTaskUnitRow,
  ProcessViewer,
  ProcessWindow,
} from '@/platform/contracts/processFacts'
import type { PlatformCallTotals, PlatformCalls } from '../../domain/process/measures'
import {
  capabilityGroupKey,
  capabilityKeyOf,
  type ProcessStage,
  type ProcessUnitFacts,
} from '../../domain/process/model'
import { completeStages } from '../../domain/process/stages'
import {
  NO_ROW_EXTRAS,
  unitNumbers,
  type ProcessUnitNumbers,
  type ProcessUnitRowExtras,
} from '../../domain/process/unitSummary'
import type {
  CallAggregate,
  CallFilter,
  CallModelKey,
  CallScope,
  GroupedModelAggregate,
} from '../ports/callStore'
import {
  employeeStagesOf,
  employeeUnitStatus,
  loadEmployeeUnits,
  type EmployeeLoad,
} from './kinds/employee'
import { taskUnitStatus } from './kinds/taskUnits'
import {
  loadWorkflowUnits,
  referencedStages,
  workflowStagesOf,
  type WorkflowLoad,
} from './kinds/workflow'
import { loadWorkgroupUnits, type WorkgroupLoad } from './kinds/workgroup'
import { chunked, workflowNamesOf, type ProcessDepth, type ProcessSources } from './sources'

/** A position that holds units: every type, one type, or one capability of a type. */
export interface ScopeTarget {
  readonly type: ObservationUnitType | null
  /** A capability id of `type` (`-` for units without a source, `~name` for an agent task without an id). */
  readonly capability: string | null
}

/** One unit before assembly: a task of a unit kind, or a digital employee's case. */
export type ScopeRow =
  | { readonly kind: 'task'; readonly row: ProcessTaskUnitRow }
  | { readonly kind: 'case'; readonly row: ProcessEmployeeCaseRow }

export const scopeRowId = (row: ScopeRow): string =>
  row.kind === 'task' ? row.row.taskId : row.row.caseId

export const scopeRowStart = (row: ScopeRow): number =>
  row.kind === 'task' ? row.row.startedAt : row.row.createdAt

export const scopeRowName = (row: ScopeRow): string => row.row.name

export const scopeRowType = (row: ScopeRow): ObservationUnitType =>
  row.kind === 'task' ? row.row.subjectKind : 'digital-employee'

export function scopeRowStatus(row: ScopeRow): ObservationUnitStatus {
  return row.kind === 'task' ? taskUnitStatus(row.row.status) : employeeUnitStatus(row.row)
}

/** The fields a run-attribute filter (origin, owner, version) reads, as the unit carries them. */
export function scopeRowAttributes(row: ScopeRow): {
  readonly origin: ProcessOrigin
  readonly ownerUserId: string | null
  readonly subjectRevision: number | null
} {
  return row.kind === 'task'
    ? {
        origin: row.row.origin,
        ownerUserId: row.row.ownerUserId,
        subjectRevision: row.row.subjectRevision,
      }
    : {
        origin: row.row.origin,
        ownerUserId: row.row.ownerUserId,
        subjectRevision: row.row.employeeRevision,
      }
}

/** The name the row knows its capability by: frozen on a workgroup or agent task, current on a case. */
export const scopeRowSubjectName = (row: ScopeRow): string | null =>
  row.kind === 'task' ? row.row.subjectName : row.row.employeeName

export function scopeRowCapability(row: ScopeRow): string {
  return row.kind === 'task'
    ? capabilityKeyOf({
        type: row.row.subjectKind,
        subjectId: row.row.subjectId,
        subjectName: row.row.subjectName,
      })
    : row.row.employeeId
}

/** Lead time as the unit's numbers give it: to the end, or to now while it has not ended. */
export function scopeRowLeadMs(row: ScopeRow, now: number): number {
  const start = scopeRowStart(row)
  const status = scopeRowStatus(row)
  const ended = status === 'succeeded' || status === 'failed' || status === 'canceled'
  const end = !ended
    ? null
    : row.kind === 'task'
      ? row.row.finishedAt
      : (row.row.terminalAt ?? row.row.createdAt)
  return Math.max(start, end ?? now) - start
}

/** Newest first; ties by id, as the fact readers order them. */
function newestFirst(a: ScopeRow, b: ScopeRow): number {
  const delta = scopeRowStart(b) - scopeRowStart(a)
  if (delta !== 0) return delta
  const left = scopeRowId(a)
  const right = scopeRowId(b)
  return left < right ? 1 : left > right ? -1 : 0
}

export interface ScopeRows {
  readonly rows: readonly ScopeRow[]
  /** More units exist than the limit: only the newest were kept. */
  readonly partial: boolean
}

/**
 * RFC-633 — the in-memory engine now reads one unit's detail and is the oracle the statistics
 * tests compare the projection with; it reads at most this many units of a window (the test
 * fixtures hold far fewer). Page statistics are read from the projection, without a limit.
 */
export const MEMORY_ENGINE_UNIT_LIMIT = 100_000

/** The coverage of an answer computed from the live facts: complete, never behind. */
export const MEMORY_ENGINE_COVERAGE = {
  coveredFrom: 0,
  complete: true,
  backfill: { done: 1, total: 1 },
  lagMs: null,
  failedUnits: 0,
  unfinishedProjected: true,
  version: 0,
} as const satisfies ObservationCoverage

/** The assembled units of a set of rows, in the rows' order, with the loads they came from. */
export interface ScopeLoad {
  readonly rows: readonly ScopeRow[]
  readonly items: readonly ProcessUnitNumbers[]
  readonly workflow: WorkflowLoad
  readonly workgroup: WorkgroupLoad
  readonly employee: EmployeeLoad
  /** The stage catalogue of one capability (`capabilityGroupKey`), completed with what its units refer to. */
  stagesOf(groupKey: string): readonly ProcessStage[]
  /** The listing extras of one unit (workgroup and digital-employee columns). */
  extrasOf(unitId: string): ProcessUnitRowExtras
}

/** A task's unit, or the case to open instead (the internal host of a round), or nothing. */
export type ScopeUnitLookup =
  | { readonly row: ScopeRow }
  | { readonly redirect: ObservationUnitRedirect }
  | null

/** "Only" conditions the call store applies to calls that belong to no task. */
export interface PlatformFilter {
  /** Under platform calls: the system kind the capability is. */
  readonly systemKind?: string
  readonly agentKey?: string
  readonly model?: CallModelKey
}

export interface PlatformLoad {
  readonly calls: PlatformCalls
  /** By the start of the store bucket each fell in (local days for a weekly trend). */
  readonly trend: readonly {
    readonly start: number
    readonly rows: readonly PlatformCallTotals[]
  }[]
}

/** A task a unit started, as the page names and links it. */
export interface TaskReference {
  readonly ref: ObservationUnitRef
  readonly capabilityName: string | null
}

const TASK_KINDS: readonly ProcessTaskUnitKind[] = ['workflow', 'workgroup', 'agent']
const TASK_KIND_SET: ReadonlySet<string> = new Set(TASK_KINDS)

/** Newest tasks read to tell that a capability exists and to find its frozen name. */
const NAME_LOOKUP_UNITS = 20
const EVER: ProcessWindow = { from: 0, to: Number.MAX_SAFE_INTEGER }

const EMPTY_WORKFLOW: WorkflowLoad = {
  facts: [],
  catalog: null,
  definition: null,
  capabilities: new Map(),
  followups: new Map(),
}
const EMPTY_WORKGROUP: WorkgroupLoad = {
  facts: [],
  extras: new Map(),
  stages: [],
  members: new Map(),
  capabilities: new Map(),
}
const EMPTY_EMPLOYEE: EmployeeLoad = {
  facts: [],
  extras: new Map(),
  manifests: new Map(),
  names: new Map(),
}

interface TaskQuery {
  readonly kinds: readonly ProcessTaskUnitKind[]
  /** Absent: every subject; null: tasks without a source id. */
  readonly subjectId?: string | null
  readonly keep: (row: ProcessTaskUnitRow) => boolean
}

/** How the task facts are asked for a target's tasks; null when the target holds none. */
function taskQueryOf(target: ScopeTarget): TaskQuery | null {
  if (target.type === 'digital-employee') return null
  const kinds = target.type === null ? TASK_KINDS : [target.type]
  if (target.capability === null || target.type === null) return { kinds, keep: () => true }
  const type = target.type
  const id = target.capability
  // An agent task without an id is grouped by its frozen name: read those without an id, keep the name.
  const bySource = id !== OBSERVATION_NO_CAPABILITY && !(type === 'agent' && id.startsWith('~'))
  return {
    kinds,
    subjectId: bySource ? id : null,
    keep: (row) =>
      capabilityKeyOf({ type, subjectId: row.subjectId, subjectName: row.subjectName }) === id,
  }
}

/** How the case facts are asked for a target's cases; null when the target holds none. */
function caseQueryOf(target: ScopeTarget): { readonly employeeId?: string } | null {
  if (target.type !== null && target.type !== 'digital-employee') return null
  if (target.capability === null) return {}
  // A case always belongs to an employee: "no source" holds nothing.
  if (target.capability === OBSERVATION_NO_CAPABILITY) return null
  return { employeeId: target.capability }
}

function mergedRows(
  tasks: readonly ProcessTaskUnitRow[],
  cases: readonly ProcessEmployeeCaseRow[],
  limit: number,
  overflow: boolean,
): ScopeRows {
  const rows: ScopeRow[] = [
    ...tasks.map((row): ScopeRow => ({ kind: 'task', row })),
    ...cases.map((row): ScopeRow => ({ kind: 'case', row })),
  ].sort(newestFirst)
  return { rows: rows.slice(0, limit), partial: overflow || rows.length > limit }
}

/** The task-less calls a viewer may see: every owner's, or its own. */
export function tasklessScopeOf(viewer: ProcessViewer): CallScope {
  return viewer.canReadAll ? { kind: 'detached' } : { kind: 'owner', userId: viewer.userId }
}

/** The store bucket a trend bucket is read in: weeks are read as local days and folded. */
export function storeBucketMs(bucket: ObservationBucket): number {
  return bucket === 'week' ? OBSERVATION_BUCKET_MS.day : OBSERVATION_BUCKET_MS[bucket]
}

function totalsOf(
  row: CallAggregate | GroupedModelAggregate,
  fields: Pick<PlatformCallTotals, 'key' | 'label' | 'systemKind' | 'model'>,
): PlatformCallTotals {
  return {
    key: fields.key,
    label: fields.label,
    ...(fields.systemKind === undefined ? {} : { systemKind: fields.systemKind }),
    ...(fields.model === undefined ? {} : { model: fields.model }),
    calls: row.calls,
    endedCalls: row.endedCalls,
    failedCalls: row.failedCalls,
    incompleteCalls: row.incompleteCalls,
    unpricedCalls: row.unpricedCalls,
    durationMs: row.durationMs,
    tokens: {
      input: row.input,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      output: row.output,
    },
    costNano: row.costNano,
  }
}

/** A row grouped by system kind; a call recorded without one is `other`. */
const byKindTotals = (row: CallAggregate | GroupedModelAggregate): PlatformCallTotals =>
  totalsOf(row, {
    key: processSystemWorkOfCall(row.key),
    label: 'label' in row ? row.label : null,
    systemKind: row.key ?? '',
  })

const byModelTotals = (row: GroupedModelAggregate): PlatformCallTotals =>
  totalsOf(row, {
    key: observationModelKey(row.runtimeId ?? '', row.model),
    label: row.model === '' ? null : row.model,
    model: {
      runtimeKey: row.runtimeId ?? '',
      runtimeName: row.runtimeName,
      protocol: row.protocol,
      model: row.model,
    },
  })

export interface ScopeLoader {
  /** The units of the target that started in the window, newest first, at most `limit`. */
  windowRows(
    viewer: ProcessViewer,
    target: ScopeTarget,
    window: ProcessWindow,
    limit: number,
  ): Promise<ScopeRows>
  /**
   * The units of the target that have not ended, whenever they started, newest first, at most
   * `limit`: `open` (queued, running, waiting for people; cases that are not terminal) or
   * `interrupted` (tasks only: a case has no such state).
   */
  activeRows(
    viewer: ProcessViewer,
    target: ScopeTarget,
    phase: 'open' | 'interrupted',
    limit: number,
  ): Promise<ScopeRows>
  /** One visible unit of the type, with no window. */
  unitRow(
    viewer: ProcessViewer,
    type: ObservationUnitType,
    unitId: string,
  ): Promise<ScopeUnitLookup>
  /** Assemble rows of any types and capabilities into unit facts, keeping their order. */
  assemble(
    rows: readonly ScopeRow[],
    depth: ProcessDepth,
    now: number,
    options: { readonly people: boolean },
  ): Promise<ScopeLoad>
  /** `windowRows` and `assemble` together. */
  load(
    viewer: ProcessViewer,
    target: ScopeTarget,
    window: ProcessWindow,
    depth: ProcessDepth,
    now: number,
    options: { readonly people: boolean; readonly limit: number },
  ): Promise<ScopeLoad & { readonly partial: boolean }>
  /** A load with no unit. */
  empty(): ScopeLoad
  /**
   * Calls that belong to no task in the window, the viewer's own unless it may read every task,
   * by system kind (and, with `breakdown`, by agent and by model), and by trend bucket.
   */
  platformCalls(
    viewer: ProcessViewer,
    window: ProcessWindow,
    filter: PlatformFilter,
    options: {
      readonly breakdown: boolean
      readonly trend?: { readonly bucket: ObservationBucket; readonly tzOffset: number }
    },
  ): Promise<PlatformLoad>
  /**
   * The capability with its name, or null when it has no visible unit at any time (a workflow
   * with a live name exists too). `seenNames` are the names the units read so far know it by
   * (newest first; empty when none was read).
   */
  capabilityRef(
    viewer: ProcessViewer,
    type: ObservationUnitType,
    id: string,
    seenNames: readonly (string | null)[],
  ): Promise<ObservationCapabilityRef | null>
  /** References to tasks; one the viewer may not see, a deleted one, or one that is not a unit is absent. */
  taskReferences(
    viewer: ProcessViewer,
    taskIds: readonly string[],
  ): Promise<Map<string, TaskReference>>
}

export function createScopeLoader(sources: ProcessSources): ScopeLoader {
  /** A digital employee's work items, completed like the employee summary completes them. */
  function employeeStages(load: EmployeeLoad, facts: readonly ProcessUnitFacts[]): ProcessStage[] {
    const typeKey = facts
      .map((item) => load.extras.get(item.unit.id)?.typeKey)
      .find((key) => key !== undefined)
    const manifest = typeKey === undefined ? null : (load.manifests.get(typeKey) ?? null)
    const stages = employeeStagesOf(manifest)
    const known = new Set(stages.map((stage) => stage.key))
    let order = stages.length
    for (const unit of facts)
      for (const execution of unit.executions) {
        if (known.has(execution.stageKey)) continue
        known.add(execution.stageKey)
        // A work item the manifest does not list keeps its reference (employeeSummary's rule).
        stages.push({
          key: execution.stageKey,
          label: execution.stageKey,
          kind: 'work-item-system',
          parentKey: null,
          order: 1e9 + order++,
          removed: manifest !== null,
        })
      }
    return completeStages(stages, referencedStages(facts), manifest !== null)
  }

  function loadOf(
    rows: readonly ScopeRow[],
    items: readonly ProcessUnitNumbers[],
    workflow: WorkflowLoad,
    workgroup: WorkgroupLoad,
    employee: EmployeeLoad,
  ): ScopeLoad {
    const catalogues = new Map<string, readonly ProcessStage[]>()
    return {
      rows,
      items,
      workflow,
      workgroup,
      employee,
      stagesOf(groupKey) {
        const cached = catalogues.get(groupKey)
        if (cached !== undefined) return cached
        const facts = items
          .filter((item) => capabilityGroupKey(item.facts.unit) === groupKey)
          .map((item) => item.facts)
        const type = groupKey.slice(0, groupKey.indexOf(':'))
        let stages: readonly ProcessStage[] = []
        // A capability without a unit in the load has no catalogue: never borrow another's.
        if ((type === 'workflow' || type === 'agent') && workflow.capabilities.has(groupKey))
          stages = workflowStagesOf(workflow, facts, groupKey)
        else if (type === 'workgroup') stages = workgroup.capabilities.get(groupKey)?.stages ?? []
        else if (type === 'digital-employee' && facts.length > 0)
          stages = employeeStages(employee, facts)
        catalogues.set(groupKey, stages)
        return stages
      },
      extrasOf(unitId) {
        return workgroup.extras.get(unitId) ?? employee.extras.get(unitId) ?? NO_ROW_EXTRAS
      },
    }
  }

  async function windowRows(
    viewer: ProcessViewer,
    target: ScopeTarget,
    window: ProcessWindow,
    limit: number,
  ): Promise<ScopeRows> {
    const taskQuery = taskQueryOf(target)
    const caseQuery = caseQueryOf(target)
    const [tasks, cases] = await Promise.all([
      taskQuery === null
        ? Promise.resolve<readonly ProcessTaskUnitRow[]>([])
        : sources.tasks.units(viewer, {
            from: window.from,
            to: window.to,
            kinds: taskQuery.kinds,
            ...(taskQuery.subjectId === undefined ? {} : { subjectId: taskQuery.subjectId }),
            limit: limit + 1,
          }),
      caseQuery === null
        ? Promise.resolve<readonly ProcessEmployeeCaseRow[]>([])
        : sources.employees.cases(viewer, {
            from: window.from,
            to: window.to,
            ...caseQuery,
            limit: limit + 1,
          }),
    ])
    return mergedRows(
      tasks.filter((row) => taskQuery?.keep(row) ?? true),
      cases,
      limit,
      tasks.length > limit || cases.length > limit,
    )
  }

  async function activeRows(
    viewer: ProcessViewer,
    target: ScopeTarget,
    phase: 'open' | 'interrupted',
    limit: number,
  ): Promise<ScopeRows> {
    const taskQuery = taskQueryOf(target)
    const caseQuery = phase === 'open' ? caseQueryOf(target) : null
    const [tasks, cases] = await Promise.all([
      taskQuery === null
        ? Promise.resolve<readonly ProcessTaskUnitRow[]>([])
        : sources.tasks.activeUnits(viewer, {
            kinds: taskQuery.kinds,
            ...(taskQuery.subjectId === undefined ? {} : { subjectId: taskQuery.subjectId }),
            phase,
            limit: limit + 1,
          }),
      caseQuery === null
        ? Promise.resolve<readonly ProcessEmployeeCaseRow[]>([])
        : sources.employees.activeCases(viewer, { ...caseQuery, limit: limit + 1 }),
    ])
    return mergedRows(
      tasks.filter((row) => taskQuery?.keep(row) ?? true),
      cases,
      limit,
      tasks.length > limit || cases.length > limit,
    )
  }

  async function assemble(
    rows: readonly ScopeRow[],
    depth: ProcessDepth,
    now: number,
    options: { readonly people: boolean },
  ): Promise<ScopeLoad> {
    const flows: ProcessTaskUnitRow[] = []
    const groups: ProcessTaskUnitRow[] = []
    const cases: ProcessEmployeeCaseRow[] = []
    for (const row of rows) {
      if (row.kind === 'case') cases.push(row.row)
      else if (row.row.subjectKind === 'workgroup') groups.push(row.row)
      else flows.push(row.row)
    }
    // One read of each kind's facts for every unit of that kind, whatever its capability.
    const [workflow, workgroup, employee] = await Promise.all([
      flows.length === 0
        ? Promise.resolve(EMPTY_WORKFLOW)
        : loadWorkflowUnits(sources, flows, depth),
      groups.length === 0
        ? Promise.resolve(EMPTY_WORKGROUP)
        : loadWorkgroupUnits(sources, groups, depth, { people: options.people }),
      cases.length === 0
        ? Promise.resolve(EMPTY_EMPLOYEE)
        : loadEmployeeUnits(sources, cases, depth),
    ])
    const facts = new Map<string, ProcessUnitFacts>()
    for (const item of [...workflow.facts, ...workgroup.facts, ...employee.facts])
      facts.set(item.unit.id, item)
    const items = rows.flatMap((row) => {
      const found = facts.get(scopeRowId(row))
      return found === undefined ? [] : [unitNumbers(found, now)]
    })
    return loadOf(rows, items, workflow, workgroup, employee)
  }

  /** The newest visible tasks of one capability, whenever they started. */
  async function newestTasks(
    viewer: ProcessViewer,
    type: ProcessTaskUnitKind,
    id: string,
  ): Promise<ProcessTaskUnitRow[]> {
    const query = taskQueryOf({ type, capability: id })!
    const rows = await sources.tasks.units(viewer, {
      ...EVER,
      kinds: query.kinds,
      ...(query.subjectId === undefined ? {} : { subjectId: query.subjectId }),
      limit: NAME_LOOKUP_UNITS,
    })
    return rows.filter(query.keep)
  }

  return {
    windowRows,
    activeRows,
    assemble,

    async load(viewer, target, window, depth, now, options) {
      const found = await windowRows(viewer, target, window, options.limit)
      return {
        ...(await assemble(found.rows, depth, now, options)),
        partial: found.partial,
      }
    },

    empty() {
      return loadOf([], [], EMPTY_WORKFLOW, EMPTY_WORKGROUP, EMPTY_EMPLOYEE)
    },

    async unitRow(viewer, type, unitId) {
      if (type === 'digital-employee') {
        const row = await sources.employees.case(viewer, unitId)
        return row === null ? null : { row: { kind: 'case', row } }
      }
      const lookup = await sources.tasks.unit(viewer, unitId)
      if (lookup === null) return null
      if ('employeeHost' in lookup) {
        // The internal host of a round is observed through its case. The launch context usually
        // names the case; otherwise the round does. The host of an agent or script action has a
        // round reference but no case: it is no unit and belongs to none.
        const { caseId, roundId } = lookup.employeeHost
        if (caseId !== null) return { redirect: { type: 'digital-employee', unitId: caseId } }
        if (roundId === null) return null
        const [round] = await sources.employees.casesOfRounds(viewer, [roundId])
        return round === undefined || !round.visible
          ? null
          : { redirect: { type: 'digital-employee', unitId: round.caseId } }
      }
      // A unit of another type than the one asked for is not found.
      return lookup.unit.subjectKind === type ? { row: { kind: 'task', row: lookup.unit } } : null
    },

    async platformCalls(viewer, window, filter, options) {
      const base: CallFilter = {
        scope: tasklessScopeOf(viewer),
        from: window.from,
        to: window.to,
        ...(filter.systemKind === undefined
          ? {}
          : { purpose: 'system' as const, systemKind: filter.systemKind }),
        ...(filter.agentKey === undefined ? {} : { agentKey: filter.agentKey }),
      }
      const model = filter.model
      const withModel: CallFilter = model === undefined ? base : { ...base, model }
      // Under a model filter only `aggregateModels` gives the model's own share of the calls.
      const byKind = (
        model === undefined
          ? await sources.calls.aggregate(base, 'kind')
          : await sources.calls.aggregateModels(withModel, 'kind')
      ).map(byKindTotals)
      let byAgent: PlatformCallTotals[] = []
      let byModel: PlatformCallTotals[] = []
      if (options.breakdown) {
        if (model === undefined) {
          byAgent = (await sources.calls.aggregate(base, 'agent')).flatMap((row) =>
            row.key === null ? [] : [totalsOf(row, { key: row.key, label: row.label })],
          )
        } else {
          // The model aggregate has no agent group: the agents that used the model, then each
          // agent's share of it. Task-less calls come from a handful of system agents.
          const agents = await sources.calls.aggregate(withModel, 'agent')
          for (const agent of agents) {
            if (agent.key === null) continue
            const [share] = await sources.calls.aggregateModels(
              { ...withModel, agentKey: agent.key },
              'none',
            )
            if (share !== undefined)
              byAgent.push(totalsOf(share, { key: agent.key, label: agent.label }))
          }
        }
        byModel = (await sources.calls.aggregateModels(withModel, 'none')).map(byModelTotals)
      }
      const trend: { start: number; rows: PlatformCallTotals[] }[] = []
      if (options.trend !== undefined) {
        const bucketOptions = {
          offsetMinutes: options.trend.tzOffset,
          bucketMs: storeBucketMs(options.trend.bucket),
        }
        const rows =
          model === undefined
            ? await sources.calls.aggregate(base, 'bucket', bucketOptions)
            : await sources.calls.aggregateModels(withModel, 'bucket', bucketOptions)
        for (const row of rows) {
          const start = row.key === null ? Number.NaN : Number(row.key)
          if (!Number.isFinite(start)) continue
          trend.push({ start, rows: [totalsOf(row, { key: String(start), label: null })] })
        }
      }
      return { calls: { byKind, byAgent, byModel }, trend }
    },

    async capabilityRef(viewer, type, id, seenNames) {
      const sourceless = id === OBSERVATION_NO_CAPABILITY
      const seen = seenNames.length > 0
      const known = seenNames.find((name) => name !== null && name !== '') ?? null
      if (type === 'digital-employee') {
        // A case always belongs to an employee: "no source" names nothing.
        if (sourceless) return null
        let name = known
        if (!seen) {
          const [newest] = await sources.employees.cases(viewer, {
            ...EVER,
            employeeId: id,
            limit: 1,
          })
          if (newest === undefined) return null
          name = newest.employeeName
        }
        return { type, id, name, deleted: name === null }
      }
      if (type === 'workflow') {
        // A task does not freeze its workflow's name: it is read live, like the task list does.
        const name = sourceless ? null : ((await sources.workflowNames.names([id])).get(id) ?? null)
        if (!seen && name === null && (await newestTasks(viewer, type, id)).length === 0)
          return null
        return { type, id, name, deleted: !sourceless && name === null }
      }
      // Workgroup and agent names are frozen on their tasks; a task of a deleted one still has it.
      const frozen = type === 'agent' && id.startsWith('~') ? id.slice(1) : null
      let name = sourceless ? null : (frozen ?? known)
      if (!seen || (name === null && !sourceless)) {
        const rows = await newestTasks(viewer, type, id)
        if (!seen && rows.length === 0) return null
        if (!sourceless)
          name ??=
            rows.find((row) => row.subjectName !== null && row.subjectName !== '')?.subjectName ??
            null
      }
      return { type, id, name, deleted: !sourceless && frozen === null && name === null }
    },

    async taskReferences(viewer, taskIds) {
      const rows = (await chunked(taskIds, (chunk) => sources.tasks.lineage(viewer, chunk))).filter(
        (row) => row.visible && !row.deleted && TASK_KIND_SET.has(row.subjectKind),
      )
      const names = await workflowNamesOf(
        sources,
        rows.filter((row) => row.subjectKind === 'workflow').map((row) => row.subjectId),
      )
      return new Map(
        rows.map((row) => [
          row.taskId,
          {
            ref: { type: row.subjectKind as ProcessTaskUnitKind, id: row.taskId, name: row.name },
            capabilityName:
              row.subjectKind === 'workflow'
                ? row.subjectId === null
                  ? null
                  : (names.get(row.subjectId) ?? null)
                : row.subjectName,
          },
        ]),
      )
    },
  }
}
