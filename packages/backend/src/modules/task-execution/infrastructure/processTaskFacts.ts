// RFC-616 §5.1 — task facts offered to process metrics through the neutral
// platform contract (`platform/contracts/processFacts.ts`). Task execution owns
// tasks and node runs; process metrics never read these tables.
// RFC-630 §3.2 — units of the three task kinds (workflow, workgroup, single
// agent), the open and interrupted units of any start time, a digital
// employee's internal host task pointing at its case, and each task's lineage.
// RFC-633 §4–§6 — what the statistics projection reads without a viewer: where
// each task belongs, who may see it, the tasks above it, and the task lists the
// backfill, the sweep and the start-up marking walk.
//
// Nothing here classifies: rows keep their raw rerun cause, status and
// timestamps, and the engine decides what counts as an execution (design §4.1).

import {
  CANCELABLE_TASK_STATUSES,
  SETTINGS_NUMERIC_BOUNDS,
  TASK_STATUS,
  TERMINAL_TASK_STATUSES,
  WorkflowDefinitionSchema,
  isTerminalTaskStatus,
  migrateWorkflowDefinitionToLatest,
  type ProcessOrigin,
  type TaskStatus,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'

import {
  PROCESS_FACT_ID_BATCH,
  type ProcessDescendantRow,
  type ProcessExecutionRow,
  type ProcessNodeRunRow,
  type ProcessTaskFacts,
  type ProcessTaskLineageRow,
  type ProcessTaskProjectionLookup,
  type ProcessTaskUnitKind,
  type ProcessTaskUnitRow,
  type ProcessUnitViewerRow,
  type ProcessViewer,
  type ProcessWrapperRow,
} from '@/platform/contracts/processFacts'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { chunkedAll, SQL_IN_CHUNK } from '@/platform/persistence/sqlChunk'
import { callHumanWaitMs, decodeCallHumanWait } from '../domain/resourceLimitUsage'
import { runsByPlace } from '../domain/runsByPlace'
import { WRAPPER_GOES_ON, wrapperBodyRunId, type RunWithCause } from '../domain/wrapperBody'
import type { TaskWorkgroupLaunchConfig } from '@agent-workflow/shared'
import { createNodeRunQueries } from './nodeRunQueries'
import {
  readTaskAudiences,
  taskVisibilityCondition,
  visibleTaskIdsFor,
  type TaskMembershipRowsRead,
  type TaskMembershipSubquery,
} from './taskAuthorization'
import { taskWorkgroupLaunchSelection } from './taskWorkgroupConfig'

/**
 * How far a call chain is followed. A call node cannot nest deeper than the
 * upper bound of the `maxInvocationDepth` setting, so every real descendant is
 * found; the bound only keeps a corrupt parent chain from looping.
 */
const MAX_DESCENDANT_LEVELS = SETTINGS_NUMERIC_BOUNDS.maxInvocationDepth.max

const UNIT_KINDS: readonly ProcessTaskUnitKind[] = ['workflow', 'workgroup', 'agent']

/** A digital employee's internal host task: not a unit, it belongs to its case. */
const EMPLOYEE_HOST_KIND = 'digital-employee'

/**
 * The statuses of a task that has not ended, by the phase `activeUnits` asks for. An open task is
 * one that can still move on its own or by an answer — the lifecycle table's set of tasks that can
 * be canceled, not a second list kept here.
 */
const ACTIVE_STATUSES: Readonly<Record<'open' | 'interrupted', readonly TaskStatus[]>> = {
  open: CANCELABLE_TASK_STATUSES,
  interrupted: ['interrupted'],
}

/**
 * RFC-633 — the statuses of a task that has not reached a terminal status (`interrupted` is
 * terminal in the shared lifecycle), as a positive list: the status index serves an IN list,
 * not a NOT IN.
 */
const UNFINISHED_STATUSES: readonly TaskStatus[] = TASK_STATUS.filter(
  (status) => !isTerminalTaskStatus(status),
)

/**
 * RFC-633 — how far an ancestor chain is followed: the bound the archive walk puts on one task
 * tree (MAX_TREE_DEPTH in taskArchiveContentCoordinator.ts). Real chains are much shorter; the
 * bound only stops a corrupt parent chain.
 */
const MAX_ANCESTOR_DEPTH = 64

/** A list read with no room reads nothing: drizzle leaves a negative LIMIT out, which reads every row. */
const noRoom = (limit: number): boolean => !(limit > 0)

function isUnitKind(kind: string): kind is ProcessTaskUnitKind {
  return (UNIT_KINDS as readonly string[]).includes(kind)
}

/**
 * The contract's rule for every id list, shared by both fact providers: at most
 * PROCESS_FACT_ID_BATCH ids per call (callers chunk), each id read once.
 */
export function processFactIds(ids: readonly string[]): string[] {
  if (ids.length > PROCESS_FACT_ID_BATCH)
    throw new RangeError(`process fact id batch exceeds ${PROCESS_FACT_ID_BATCH}`)
  return [...new Set(ids)]
}

const tally = (condition: SQL) =>
  sql<number>`coalesce(sum(case when ${condition} then 1 else 0 end), 0)`.mapWith(Number)

/**
 * Rows that are not a wrapper invocation. A history row whose identity the
 * upgrade could not prove is stored without a role; it is read as a leaf run,
 * or the executions of old tasks would vanish from the facts.
 */
function leafRun(db: object): SQL | undefined {
  const { nodeRuns } = tablesOf(db)
  return or(isNull(nodeRuns.role), ne(nodeRuns.role, 'container'))
}

interface TaskClock {
  readonly status: TaskStatus
  readonly runningMs: number
  readonly runningSince: number | null
}

/**
 * The effective running time of `readTaskResourceUsage` (application/
 * taskResourceUsage.ts), for a task whose call-node human wait is already
 * summed: time accumulated in status `running`, plus the open running stretch,
 * minus the time call nodes waited for people inside child tasks.
 */
function effectiveRunningMs(task: TaskClock, humanWaitMs: number, now: number): number | null {
  const runningMs = Number(task.runningMs)
  const ended = task.status === 'done' || task.status === 'failed' || task.status === 'canceled'
  // An ended task that never accumulated running time was not measured: it
  // predates the running clock or never reached `running`. Zero would read as "instant".
  if (ended && runningMs === 0) return null
  const elapsed =
    runningMs + (task.runningSince === null ? 0 : Math.max(0, now - Number(task.runningSince)))
  return Math.max(0, elapsed - humanWaitMs)
}

interface UnitSource extends TaskClock {
  readonly taskId: string
  readonly name: string
  readonly errorSummary: string | null
  readonly ownerUserId: string | null
  readonly startedAt: number
  readonly finishedAt: number | null
  readonly parentTaskId: string | null
  readonly subjectKind: string
  readonly subjectId: string | null
  readonly sourceName: string | null
  readonly subjectRevision: number | null
  readonly engineKind: string
  readonly launch: TaskWorkgroupLaunchConfig | null
  readonly launchOrigin: ProcessOrigin | null
  readonly employeeRoundId: string | null
  readonly employeeCaseId: string | null
}

// Built per query: schema columns are provider projections and must not be captured at load time.
function unitFields(db: object) {
  const { tasks, taskDefinitions, taskLaunchContexts } = tablesOf(db)
  return {
    taskId: tasks.id,
    name: tasks.name,
    status: tasks.status,
    errorSummary: tasks.errorSummary,
    ownerUserId: tasks.ownerUserId,
    startedAt: tasks.startedAt,
    finishedAt: tasks.finishedAt,
    runningMs: tasks.runningMs,
    runningSince: tasks.runningSince,
    parentTaskId: tasks.parentTaskId,
    subjectKind: taskDefinitions.subjectKind,
    subjectId: taskDefinitions.sourceId,
    sourceName: taskDefinitions.sourceName,
    subjectRevision: taskDefinitions.sourceRevision,
    engineKind: taskDefinitions.engineKind,
    launch: taskWorkgroupLaunchSelection(db),
    launchOrigin: taskLaunchContexts.launchOrigin,
    employeeRoundId: taskLaunchContexts.digitalEmployeeRoundId,
    employeeCaseId: taskLaunchContexts.digitalEmployeeCaseId,
  }
}

/**
 * Where a unit came from. A digital employee's host task and a called task both
 * carry a launch origin too (a child inherits its parent's), so the derived
 * origins are decided first. A task without a launch context was started by hand.
 */
function originOf(
  row: Pick<UnitSource, 'employeeRoundId' | 'employeeCaseId' | 'parentTaskId' | 'launchOrigin'>,
): ProcessOrigin {
  if (row.employeeRoundId !== null || row.employeeCaseId !== null) return 'digital-employee'
  if (row.parentTaskId !== null) return 'subtask'
  return row.launchOrigin ?? 'manual'
}

/**
 * The name frozen on the task at launch: a workgroup's from its launch document,
 * a single agent's from the definition; a workflow's name is read live elsewhere.
 * The launch document is read like the task list reads it: field by field, so one
 * corrupt document cannot fail a whole window of units.
 */
function subjectNameOf(
  row: Pick<UnitSource, 'subjectKind' | 'sourceName' | 'launch'>,
): string | null {
  if (row.subjectKind === 'workgroup') return row.launch?.workgroupName ?? null
  if (row.subjectKind === 'agent') return row.sourceName
  return null
}

function unitRow(
  row: UnitSource & { readonly subjectKind: ProcessTaskUnitKind },
  humanWaitMs: number,
  now: number,
): ProcessTaskUnitRow {
  return {
    taskId: row.taskId,
    name: row.name,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    subjectName: subjectNameOf(row),
    subjectRevision: row.subjectRevision === null ? null : Number(row.subjectRevision),
    engineKind: row.engineKind,
    status: row.status,
    errorSummary: row.errorSummary,
    origin: originOf(row),
    ownerUserId: row.ownerUserId,
    startedAt: Number(row.startedAt),
    finishedAt: row.finishedAt === null ? null : Number(row.finishedAt),
    autoMs: effectiveRunningMs(row, humanWaitMs, now),
  }
}

/**
 * Mint order within each task. Rows are sorted here, on the values read: ranking
 * node runs in SQL is reserved to the owner query (the run-selection boundary).
 */
function inMintOrder<T extends { readonly taskId: string; readonly seq: number }>(rows: T[]): T[] {
  return rows.sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : a.seq - b.seq))
}

/** A run with which a wrapper went on after it had finished, and the run that had started the body. */
interface Takeover {
  readonly bodyRunId: string
  readonly runId: string
  readonly seq: number
}

/**
 * The takeovers among the runs of wrappers, the newest first. The body stays in the frame of the run that had started
 * it, so the frame alone does not tell who drove a run in it: from each of these on it is that one, up to the next.
 */
function takeoversOf(
  runs: readonly (RunWithCause & { readonly taskId: string })[],
): readonly Takeover[] {
  const goOn = runs.filter(({ rerunCause }) => rerunCause === WRAPPER_GOES_ON)
  // Task by task: two tasks of one workflow have their wrappers at the same places.
  return [...new Set(goOn.map(({ taskId }) => taskId))]
    .flatMap((taskId) => {
      const places = runsByPlace(runs.filter((run) => run.taskId === taskId))
      return goOn
        .filter((run) => run.taskId === taskId)
        .map((run) => ({
          bodyRunId: wrapperBodyRunId(run, places),
          runId: run.id,
          seq: run.seq,
        }))
    })
    .sort((left, right) => right.seq - left.seq)
}

/** The wrapper run that drove what was minted in this frame at this point. */
const driverOf = (takeovers: readonly Takeover[], frame: string | null, seq: number) =>
  takeovers.find((takeover) => takeover.bodyRunId === frame && takeover.seq < seq)?.runId ?? frame

/** Same reading as the engine's own: schema first, then the upgrade to the current version. */
function decodeDefinition(snapshot: string | undefined): WorkflowDefinition | null {
  if (snapshot === undefined || snapshot.length === 0) return null
  try {
    const parsed = WorkflowDefinitionSchema.safeParse(JSON.parse(snapshot))
    return parsed.success ? migrateWorkflowDefinitionToLatest(parsed.data) : null
  } catch {
    return null
  }
}

/** A descendant's place in one unit: the unit and the call node the branch started from. */
interface DescendantBranch {
  readonly unitTaskId: string
  readonly callNodeId: string | null
  readonly callNodeRunId: string | null
}

/**
 * RFC-676 — Collaboration's membership facts the viewer reads compose: the member task ids subquery (units, open units,
 * one unit, lineage) and the member rows of tasks (viewers). Bootstrap hands over the owner's implementations.
 */
export interface ProcessTaskMembershipFacts {
  readonly memberTaskIds: TaskMembershipSubquery
  readonly memberships: TaskMembershipRowsRead
}

/**
 * `clock` exists for the open running stretch and open human-wait ledgers,
 * which are measured against the present.
 */
export function createProcessTaskFacts(
  db: PersistenceDb,
  membership: ProcessTaskMembershipFacts,
  clock: () => number = Date.now,
): ProcessTaskFacts {
  const visible = (viewer: ProcessViewer) =>
    taskVisibilityCondition(db, membership.memberTaskIds, {
      userId: viewer.userId,
      canReadAllTasks: viewer.canReadAll,
    })

  /**
   * The human-wait ledgers of the tasks' call nodes, summed per task. One
   * query per 500 tasks instead of one per task: a subject summary reads
   * thousands of units.
   */
  async function humanWaitByTask(
    taskIds: readonly string[],
    now: number,
  ): Promise<Map<string, number>> {
    const rows = await chunkedAll(taskIds, (chunk) => {
      const { nodeRuns, nodeRunRuntimeStates } = tablesOf(db)
      return db
        .select({ taskId: nodeRuns.taskId, ledger: nodeRunRuntimeStates.wrapperProgressJson })
        .from(nodeRuns)
        .innerJoin(nodeRunRuntimeStates, eq(nodeRunRuntimeStates.nodeRunId, nodeRuns.id))
        .where(
          and(
            inArray(nodeRuns.taskId, chunk),
            isNotNull(nodeRuns.childTaskId),
            isNotNull(nodeRunRuntimeStates.wrapperProgressJson),
          ),
        )
    })
    const waits = new Map<string, number>()
    for (const row of rows)
      waits.set(
        row.taskId,
        (waits.get(row.taskId) ?? 0) + callHumanWaitMs(decodeCallHumanWait(row.ledger), now),
      )
    return waits
  }

  /** The takeovers in these tasks; most lists have none. */
  async function takeoversIn(ids: readonly string[]): Promise<readonly Takeover[]> {
    const { nodeRuns } = tablesOf(db)
    const withOne = db
      .select({ taskId: nodeRuns.taskId })
      .from(nodeRuns)
      .where(and(inArray(nodeRuns.taskId, ids), eq(nodeRuns.rerunCause, WRAPPER_GOES_ON)))
    const rows = await db
      .select({
        id: nodeRuns.id,
        taskId: nodeRuns.taskId,
        nodeId: nodeRuns.nodeId,
        containerRunId: nodeRuns.containerRunId,
        parentNodeRunId: nodeRuns.historicalParentId,
        iteration: nodeRuns.iteration,
        rerunCause: nodeRuns.rerunCause,
        seq: nodeRuns.seq,
      })
      .from(nodeRuns)
      .where(and(inArray(nodeRuns.taskId, withOne), eq(nodeRuns.role, 'container')))
    return takeoversOf(rows.map((row) => ({ ...row, seq: Number(row.seq) })))
  }

  /** Unit rows of the tasks read; the queries already keep to the unit kinds. */
  async function unitRows(rows: readonly UnitSource[]): Promise<ProcessTaskUnitRow[]> {
    const units = rows.filter((row): row is UnitSource & { subjectKind: ProcessTaskUnitKind } =>
      isUnitKind(row.subjectKind),
    )
    if (!units.length) return []
    const now = clock()
    const waits = await humanWaitByTask(
      units.map((row) => row.taskId),
      now,
    )
    return units.map((row) => unitRow(row, waits.get(row.taskId) ?? 0, now))
  }

  /** `undefined`: every subject; `null`: tasks without a source id. */
  function subjectFilter(subjectId: string | null | undefined): SQL | undefined {
    const { taskDefinitions } = tablesOf(db)
    if (subjectId === undefined) return undefined
    return subjectId === null
      ? isNull(taskDefinitions.sourceId)
      : eq(taskDefinitions.sourceId, subjectId)
  }

  /** Direct children of the tasks, each with the parent's call node run that launched it. */
  async function calledTasks(parentTaskIds: readonly string[]) {
    const children = await chunkedAll(parentTaskIds, (chunk) => {
      const { tasks, taskLaunchContexts, nodeRuns } = tablesOf(db)
      return db
        .select({
          taskId: tasks.id,
          parentTaskId: tasks.parentTaskId,
          callNodeId: nodeRuns.nodeId,
          callNodeRunId: nodeRuns.id,
        })
        .from(tasks)
        .leftJoin(taskLaunchContexts, eq(taskLaunchContexts.taskId, tasks.id))
        .leftJoin(
          nodeRuns,
          and(
            eq(nodeRuns.id, taskLaunchContexts.parentNodeRunId),
            // A reference to a run of some other task says nothing about this parent's nodes.
            eq(nodeRuns.taskId, tasks.parentTaskId),
          ),
        )
        .where(
          and(
            inArray(tasks.parentTaskId, chunk),
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
          ),
        )
        .orderBy(asc(tasks.startedAt), asc(tasks.id))
    })
    // A child whose launch context names no run of the parent is still bound
    // from the other side: the parent's call run records the task it started.
    const unbound = children.filter((child) => child.callNodeRunId === null)
    if (!unbound.length) return children
    const bindings = await chunkedAll(
      unbound,
      (chunk) => {
        const chunkParentIds = [
          ...new Set(
            chunk.map((child) => child.parentTaskId).filter((id): id is string => id !== null),
          ),
        ]
        const chunkChildIds = [...new Set(chunk.map((child) => child.taskId))]
        if (!chunkParentIds.length || !chunkChildIds.length) return Promise.resolve([])
        const { nodeRuns } = tablesOf(db)
        // Bound both `task_id` and `child_task_id`: only a run of the child's own parent may place
        // it, and scoping by `task_id` keeps SQLite on `idx_node_runs_task*` even when `ANALYZE`
        // records mostly-NULL `child_task_id` statistics on large tables (avoiding a full scan of
        // `node_runs`).
        return db
          .select({
            childTaskId: nodeRuns.childTaskId,
            taskId: nodeRuns.taskId,
            callNodeId: nodeRuns.nodeId,
            callNodeRunId: nodeRuns.id,
            seq: nodeRuns.seq,
          })
          .from(nodeRuns)
          .where(
            and(
              inArray(nodeRuns.taskId, chunkParentIds),
              inArray(nodeRuns.childTaskId, chunkChildIds),
            ),
          )
      },
      Math.floor(SQL_IN_CHUNK / 2),
    )
    // The run that recorded the child first is the one that started it.
    const firstBinding = new Map<string, (typeof bindings)[number]>()
    for (const binding of bindings) {
      // Keyed by parent too: only a run of the child's own parent may place it.
      const key = `${binding.taskId}\u0000${binding.childTaskId}`
      const known = firstBinding.get(key)
      if (known === undefined || Number(binding.seq) < Number(known.seq))
        firstBinding.set(key, binding)
    }
    return children.map((child) => {
      const binding = firstBinding.get(`${child.parentTaskId}\u0000${child.taskId}`)
      return binding === undefined || child.callNodeRunId !== null
        ? child
        : { ...child, callNodeId: binding.callNodeId, callNodeRunId: binding.callNodeRunId }
    })
  }

  /**
   * RFC-633 — not deleted tasks in the statuses, any age, by id after `after`. The statuses lead
   * the task list's status indexes; the id order is a sort of the matching tasks.
   */
  async function taskIdsInStatus(
    statuses: readonly TaskStatus[],
    after: string | null,
    limit: number,
  ): Promise<string[]> {
    if (noRoom(limit)) return []
    const { tasks } = tablesOf(db)
    const rows = await db
      .select({ taskId: tasks.id })
      .from(tasks)
      .where(
        and(
          inArray(tasks.status, [...statuses]),
          after === null ? undefined : gt(tasks.id, after),
          eq(tasks.executionPurpose, 'production'),
          isNull(tasks.deletedAt),
        ),
      )
      .orderBy(asc(tasks.id))
      .limit(limit)
    return rows.map((row) => row.taskId)
  }

  return {
    async units(viewer, query) {
      const kinds = [...new Set(query.kinds)]
      if (!kinds.length) return []
      const { tasks, taskDefinitions, taskLaunchContexts } = tablesOf(db)
      // Neither `catalog_visibility` nor `parent_task_id` narrows the result:
      // internal host tasks and called tasks are runs of the subject like any other.
      const rows = await db
        .select(unitFields(db))
        .from(tasks)
        .innerJoin(taskDefinitions, eq(taskDefinitions.taskId, tasks.id))
        .leftJoin(taskLaunchContexts, eq(taskLaunchContexts.taskId, tasks.id))
        .where(
          and(
            inArray(taskDefinitions.subjectKind, kinds),
            subjectFilter(query.subjectId),
            gte(tasks.startedAt, query.from),
            lt(tasks.startedAt, query.to),
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
            visible(viewer),
          ),
        )
        .orderBy(desc(tasks.startedAt), desc(tasks.id))
        .limit(query.limit)
      return await unitRows(rows)
    },

    async activeUnits(viewer, query) {
      const kinds = [...new Set(query.kinds)]
      if (!kinds.length) return []
      const { tasks, taskDefinitions, taskLaunchContexts } = tablesOf(db)
      // No window: a task that started long ago and still runs is open now. The
      // status list and the start-time order are the task list's own index
      // (`idx_tasks_list_status_started_id`).
      const rows = await db
        .select(unitFields(db))
        .from(tasks)
        .innerJoin(taskDefinitions, eq(taskDefinitions.taskId, tasks.id))
        .leftJoin(taskLaunchContexts, eq(taskLaunchContexts.taskId, tasks.id))
        .where(
          and(
            inArray(tasks.status, [...ACTIVE_STATUSES[query.phase]]),
            inArray(taskDefinitions.subjectKind, kinds),
            subjectFilter(query.subjectId),
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
            visible(viewer),
          ),
        )
        .orderBy(desc(tasks.startedAt), desc(tasks.id))
        .limit(query.limit)
      return await unitRows(rows)
    },

    async unit(viewer, taskId) {
      const { tasks, taskDefinitions, taskLaunchContexts } = tablesOf(db)
      const rows = await db
        .select(unitFields(db))
        .from(tasks)
        .innerJoin(taskDefinitions, eq(taskDefinitions.taskId, tasks.id))
        .leftJoin(taskLaunchContexts, eq(taskLaunchContexts.taskId, tasks.id))
        .where(
          and(
            eq(tasks.id, taskId),
            inArray(taskDefinitions.subjectKind, [...UNIT_KINDS, EMPLOYEE_HOST_KIND]),
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
            visible(viewer),
          ),
        )
        .limit(1)
      const row = rows[0]
      if (row === undefined) return null
      // An internal host task serves a round of a case; an agent or script action's
      // host carries only its round reference. A workflow an employee runs as a
      // tool is a workflow task and stays a unit of that workflow.
      if (row.subjectKind === EMPLOYEE_HOST_KIND)
        return { employeeHost: { caseId: row.employeeCaseId, roundId: row.employeeRoundId } }
      const [unit] = await unitRows([row])
      return unit === undefined ? null : { unit }
    },

    async lineage(viewer, taskIds) {
      const ids = processFactIds(taskIds)
      if (!ids.length) return []
      const { tasks, taskDefinitions, taskLaunchContexts } = tablesOf(db)
      // Every task row answers, whatever its kind and whether it is deleted: the
      // reader attributes consumption of tasks that are not units too.
      const rows = await db
        .select({
          taskId: tasks.id,
          name: tasks.name,
          subjectKind: taskDefinitions.subjectKind,
          subjectId: taskDefinitions.sourceId,
          sourceName: taskDefinitions.sourceName,
          subjectRevision: taskDefinitions.sourceRevision,
          launch: taskWorkgroupLaunchSelection(db),
          ownerUserId: tasks.ownerUserId,
          startedAt: tasks.startedAt,
          parentTaskId: tasks.parentTaskId,
          launchOrigin: taskLaunchContexts.launchOrigin,
          employeeRoundId: taskLaunchContexts.digitalEmployeeRoundId,
          employeeCaseId: taskLaunchContexts.digitalEmployeeCaseId,
          deletedAt: tasks.deletedAt,
        })
        .from(tasks)
        .leftJoin(taskDefinitions, eq(taskDefinitions.taskId, tasks.id))
        .leftJoin(taskLaunchContexts, eq(taskLaunchContexts.taskId, tasks.id))
        .where(inArray(tasks.id, ids))
        .orderBy(asc(tasks.id))
      if (!rows.length) return []
      const readable = await visibleTaskIdsFor(
        db,
        membership.memberTaskIds,
        { userId: viewer.userId, canReadAllTasks: viewer.canReadAll },
        rows.map((row) => row.taskId),
      )
      return rows.map((row): ProcessTaskLineageRow => {
        // A task without a definition row says nothing about its subject: the historical unknown kind.
        const subjectKind = row.subjectKind ?? 'unknown'
        return {
          taskId: row.taskId,
          name: row.name,
          subjectKind,
          subjectId: row.subjectId,
          subjectName: subjectNameOf({ ...row, subjectKind }),
          subjectRevision: row.subjectRevision === null ? null : Number(row.subjectRevision),
          origin: originOf(row),
          ownerUserId: row.ownerUserId,
          startedAt: Number(row.startedAt),
          employeeRoundId: row.employeeRoundId,
          employeeCaseId: row.employeeCaseId,
          visible: readable.has(row.taskId),
          deleted: row.deletedAt !== null,
        }
      })
    },

    async descendants(taskIds) {
      const units = processFactIds(taskIds)
      if (!units.length) return []
      const found: ProcessDescendantRow[] = []
      const placed = new Set<string>()
      /** Record the task under the branch; false when that pair is already known. */
      const place = (taskId: string, branch: DescendantBranch): boolean => {
        const key = `${branch.unitTaskId}\u0000${taskId}`
        if (taskId === branch.unitTaskId || placed.has(key)) return false
        placed.add(key)
        found.push({ ...branch, taskId })
        return true
      }
      // A queried unit may itself be called by another queried unit, so a task
      // can sit on several branches at once: the frontier keeps all of them.
      let frontier = new Map<string, DescendantBranch[]>()
      const reach = (
        next: Map<string, DescendantBranch[]>,
        taskId: string,
        branch: DescendantBranch,
      ) => {
        if (!place(taskId, branch)) return
        const branches = next.get(taskId)
        if (branches) branches.push(branch)
        else next.set(taskId, [branch])
      }
      for (const child of await calledTasks(units)) {
        if (child.parentTaskId === null) continue
        reach(frontier, child.taskId, {
          unitTaskId: child.parentTaskId,
          callNodeId: child.callNodeId,
          callNodeRunId: child.callNodeRunId,
        })
      }
      for (let level = 1; level < MAX_DESCENDANT_LEVELS && frontier.size > 0; level++) {
        const parents = frontier
        const next = new Map<string, DescendantBranch[]>()
        const children = await chunkedAll([...parents.keys()], (chunk) => {
          const { tasks } = tablesOf(db)
          return db
            .select({ taskId: tasks.id, parentTaskId: tasks.parentTaskId })
            .from(tasks)
            .where(
              and(
                inArray(tasks.parentTaskId, chunk),
                eq(tasks.executionPurpose, 'production'),
                isNull(tasks.deletedAt),
              ),
            )
            .orderBy(asc(tasks.startedAt), asc(tasks.id))
        })
        // Below the first level a task belongs to the call node its top-level ancestor hangs under.
        for (const child of children)
          for (const branch of parents.get(child.parentTaskId ?? '') ?? [])
            reach(next, child.taskId, branch)
        frontier = next
      }
      return found
    },

    async executions(taskIds) {
      const ids = processFactIds(taskIds)
      if (!ids.length) return []
      const { nodeRuns } = tablesOf(db)
      const takeovers = await takeoversIn(ids)
      const drivenBy =
        takeovers.length === 0
          ? nodeRuns.containerRunId
          : sql<string | null>`case ${sql.join(
              takeovers.map(
                ({ bodyRunId, runId, seq }) =>
                  sql`when ${nodeRuns.containerRunId} = ${bodyRunId} and ${nodeRuns.seq} > ${seq} then ${runId}`,
              ),
              sql` `,
            )} else ${nodeRuns.containerRunId} end`.as('driven_by')
      const rows = await db
        .select({
          taskId: nodeRuns.taskId,
          nodeId: nodeRuns.nodeId,
          rerunCause: nodeRuns.rerunCause,
          containerRunId: drivenBy,
          wgRound: nodeRuns.wgRound,
          runs: count(),
          endedRuns: tally(
            sql`${nodeRuns.startedAt} is not null and ${nodeRuns.finishedAt} is not null`,
          ),
          failedRuns: tally(sql`${nodeRuns.status} = 'failed'`),
          interruptedRuns: tally(sql`${nodeRuns.status} = 'interrupted'`),
          // A row minted already finished (a manual retry's placeholder) is
          // stamped with a finish time taken before its start time, so each
          // row contributes at least zero.
          activeMs:
            sql<number>`coalesce(sum(case when ${nodeRuns.finishedAt} > ${nodeRuns.startedAt} then ${nodeRuns.finishedAt} - ${nodeRuns.startedAt} else 0 end), 0)`.mapWith(
              Number,
            ),
        })
        .from(nodeRuns)
        .where(and(inArray(nodeRuns.taskId, ids), leafRun(db)))
        .groupBy(nodeRuns.taskId, nodeRuns.nodeId, nodeRuns.rerunCause, drivenBy, nodeRuns.wgRound)
      return rows.map(
        (row): ProcessExecutionRow => ({
          ...row,
          wgRound: row.wgRound === null ? null : Number(row.wgRound),
        }),
      )
    },

    async wrappers(taskIds, options) {
      const ids = processFactIds(taskIds)
      if (!ids.length) return []
      const counts = options?.counts ?? true
      const { nodeRuns } = tablesOf(db)
      const invocations = await db
        .select({
          taskId: nodeRuns.taskId,
          id: nodeRuns.id,
          nodeId: nodeRuns.nodeId,
          rerunCause: nodeRuns.rerunCause,
          containerRunId: nodeRuns.containerRunId,
          parentNodeRunId: nodeRuns.historicalParentId,
          iteration: nodeRuns.iteration,
          seq: nodeRuns.seq,
          status: nodeRuns.status,
          startedAt: nodeRuns.startedAt,
          finishedAt: nodeRuns.finishedAt,
        })
        .from(nodeRuns)
        .where(and(inArray(nodeRuns.taskId, ids), eq(nodeRuns.role, 'container')))
      if (!invocations.length) return []
      // Rounds and shards mean reading every row inside a wrapper: only for a caller that shows them.
      const inner = counts
        ? await db
            .select({
              containerRunId: nodeRuns.containerRunId,
              lastIteration: max(nodeRuns.iteration),
              shards: countDistinct(nodeRuns.shardKey),
            })
            .from(nodeRuns)
            .where(and(inArray(nodeRuns.taskId, ids), isNotNull(nodeRuns.containerRunId)))
            .groupBy(nodeRuns.containerRunId)
        : []
      const insideOf = new Map(inner.map((row) => [row.containerRunId, row]))
      const runs = invocations.map((row) => ({ ...row, seq: Number(row.seq) }))
      const takeovers = takeoversOf(runs)
      const bodyOf = new Map(takeovers.map(({ runId, bodyRunId }) => [runId, bodyRunId]))
      return inMintOrder(
        runs.map(({ id: runId, parentNodeRunId: _, ...row }): ProcessWrapperRow => {
          const bodyRunId = bodyOf.get(runId) ?? runId
          const inside = insideOf.get(bodyRunId)
          const lastIteration = inside?.lastIteration ?? null
          return {
            ...row,
            runId,
            containerRunId: driverOf(takeovers, row.containerRunId, row.seq),
            iteration: Number(row.iteration),
            startedAt: row.startedAt === null ? null : Number(row.startedAt),
            finishedAt: row.finishedAt === null ? null : Number(row.finishedAt),
            wentOnLater: takeovers.some(
              (takeover) => takeover.bodyRunId === bodyRunId && takeover.seq > row.seq,
            ),
            rounds: lastIteration === null ? 0 : Number(lastIteration) + 1,
            shards: Number(inside?.shards ?? 0),
          }
        }),
      )
    },

    async nodeRuns(taskIds, filter) {
      const ids = processFactIds(taskIds)
      // A run filter by node id, not wrapper membership (which only the scope index reads).
      const { nodeIds: only } = filter ?? {}
      const nodeIds = only === undefined ? undefined : processFactIds(only)
      if (!ids.length || nodeIds?.length === 0) return []
      const { nodeRuns, nodeRunConfigs } = tablesOf(db)
      const rows = await db
        .select({
          taskId: nodeRuns.taskId,
          nodeRunId: nodeRuns.id,
          nodeId: nodeRuns.nodeId,
          rerunCause: nodeRuns.rerunCause,
          containerRunId: nodeRuns.containerRunId,
          wgRound: nodeRuns.wgRound,
          shardKey: nodeRuns.shardKey,
          agentOverrideId: nodeRunConfigs.agentOverrideId,
          status: nodeRuns.status,
          failureCode: nodeRuns.failureCode,
          startedAt: nodeRuns.startedAt,
          finishedAt: nodeRuns.finishedAt,
          seq: nodeRuns.seq,
        })
        .from(nodeRuns)
        // Only runs with a recorded configuration have a config row.
        .leftJoin(nodeRunConfigs, eq(nodeRunConfigs.nodeRunId, nodeRuns.id))
        .where(
          and(
            inArray(nodeRuns.taskId, ids),
            nodeIds === undefined ? undefined : inArray(nodeRuns.nodeId, nodeIds),
            leafRun(db),
          ),
        )
      const takeovers = rows.some((row) => row.containerRunId !== null)
        ? await takeoversIn(ids)
        : []
      return inMintOrder(
        rows.map((row): ProcessNodeRunRow => {
          const seq = Number(row.seq)
          return {
            ...row,
            containerRunId: driverOf(takeovers, row.containerRunId, seq),
            wgRound: row.wgRound === null ? null : Number(row.wgRound),
            startedAt: row.startedAt === null ? null : Number(row.startedAt),
            finishedAt: row.finishedAt === null ? null : Number(row.finishedAt),
            seq,
          }
        }),
      )
    },

    async attempts(taskIds) {
      const ids = processFactIds(taskIds)
      if (!ids.length) return []
      // The history reader, not the table: a run converted from older data has no attempt
      // index of its own and answers with the one its history recorded.
      const rows = await createNodeRunQueries(db).listHistoryFields(
        { taskIds: ids, order: 'seq-asc' },
        ['id', 'taskId', 'nodeId', 'retryIndex'],
      )
      return rows.map((row) => ({
        taskId: row.taskId,
        nodeRunId: row.id,
        nodeId: row.nodeId,
        retryIndex: row.retryIndex ?? null,
      }))
    },

    async definition(taskId) {
      const { taskDefinitions } = tablesOf(db)
      const rows = await db
        .select({ snapshot: taskDefinitions.workflowSnapshot })
        .from(taskDefinitions)
        .where(eq(taskDefinitions.taskId, taskId))
        .limit(1)
      return decodeDefinition(rows[0]?.snapshot)
    },

    async reactionHostTasks(roundIds) {
      const ids = processFactIds(roundIds)
      if (!ids.length) return []
      const { tasks, taskDefinitions, taskLaunchContexts } = tablesOf(db)
      const rows = await db
        .select({
          roundId: taskLaunchContexts.digitalEmployeeRoundId,
          taskId: tasks.id,
          subjectKind: taskDefinitions.subjectKind,
        })
        .from(taskLaunchContexts)
        .innerJoin(tasks, eq(tasks.id, taskLaunchContexts.taskId))
        // A host task without a definition row is still a host task of its round.
        .leftJoin(taskDefinitions, eq(taskDefinitions.taskId, tasks.id))
        .where(
          and(
            inArray(taskLaunchContexts.digitalEmployeeRoundId, ids),
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
          ),
        )
        .orderBy(
          // The filter above leaves no NULL round; the explicit form keeps both providers' order equal.
          engineOf(db).ascNullsFirst(taskLaunchContexts.digitalEmployeeRoundId),
          asc(tasks.startedAt),
          asc(tasks.id),
        )
      return rows.flatMap((row) =>
        row.roundId === null
          ? []
          : [
              {
                roundId: row.roundId,
                taskId: row.taskId,
                subjectKind: row.subjectKind ?? 'unknown',
              },
            ],
      )
    },

    async projectionLookup(taskIds) {
      const ids = processFactIds(taskIds)
      if (!ids.length) return []
      const { tasks, taskDefinitions, taskLaunchContexts } = tablesOf(db)
      // No viewer and any status. A task without a definition row is of the historical unknown kind.
      const rows = await db
        .select(unitFields(db))
        .from(tasks)
        .leftJoin(taskDefinitions, eq(taskDefinitions.taskId, tasks.id))
        .leftJoin(taskLaunchContexts, eq(taskLaunchContexts.taskId, tasks.id))
        .where(
          and(
            inArray(tasks.id, ids),
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
          ),
        )
        .orderBy(asc(tasks.id))
      // The rows of the unit kinds become the very rows `units` lists.
      const sources = rows.flatMap((row) => {
        const { subjectKind, engineKind } = row
        return subjectKind !== null && engineKind !== null && isUnitKind(subjectKind)
          ? [{ ...row, subjectKind, engineKind }]
          : []
      })
      const units = new Map((await unitRows(sources)).map((unit) => [unit.taskId, unit]))
      return rows.map((row): ProcessTaskProjectionLookup => {
        const unit = units.get(row.taskId)
        if (unit !== undefined) return { taskId: row.taskId, kind: 'unit', unit }
        const basics = {
          ownerUserId: row.ownerUserId,
          startedAt: Number(row.startedAt),
          status: row.status,
          finishedAt: row.finishedAt === null ? null : Number(row.finishedAt),
        }
        // The internal host task answers with the case and round `unit` points at; the host of an
        // agent or script action carries only its round reference.
        if (row.subjectKind === EMPLOYEE_HOST_KIND)
          return {
            taskId: row.taskId,
            kind: 'employee-host',
            ...basics,
            caseId: row.employeeCaseId,
            roundId: row.employeeRoundId,
          }
        return {
          taskId: row.taskId,
          kind: 'other',
          ...basics,
          subjectKind: row.subjectKind ?? 'unknown',
        }
      })
    },

    async viewers(taskIds) {
      const ids = processFactIds(taskIds)
      if (!ids.length) return []
      // The visibility rule's own inverse, kept next to it in taskAuthorization.ts (the member rows are Collaboration's).
      return (await readTaskAudiences(db, membership.memberships, ids)).map(
        (row): ProcessUnitViewerRow => ({ unitId: row.taskId, userId: row.userId, role: row.role }),
      )
    },

    async ancestors(taskIds) {
      const ids = processFactIds(taskIds)
      if (!ids.length) return []
      // One read per level of every chain at once. Soft deletion does not cut a chain: the parent
      // reference is structural, and the caller looks the ancestors up for itself.
      const parentOf = new Map<string, string | null>()
      let frontier: string[] = ids
      for (let level = 0; frontier.length > 0 && level < MAX_ANCESTOR_DEPTH; level++) {
        const rows = await chunkedAll(frontier, (chunk) => {
          const { tasks } = tablesOf(db)
          return db
            .select({ taskId: tasks.id, parentTaskId: tasks.parentTaskId })
            .from(tasks)
            .where(inArray(tasks.id, chunk))
        })
        for (const row of rows) parentOf.set(row.taskId, row.parentTaskId)
        frontier = [
          ...new Set(
            rows.flatMap((row) =>
              row.parentTaskId === null || parentOf.has(row.parentTaskId) ? [] : [row.parentTaskId],
            ),
          ),
        ]
      }
      return ids.flatMap((taskId) => {
        if (!parentOf.has(taskId)) return []
        const ancestorIds: string[] = []
        // A task met twice is a corrupt cycle: the chain ends before it repeats.
        const seen = new Set([taskId])
        for (
          let parent = parentOf.get(taskId) ?? null;
          parent !== null && !seen.has(parent) && ancestorIds.length < MAX_ANCESTOR_DEPTH;
          parent = parentOf.get(parent) ?? null
        ) {
          ancestorIds.push(parent)
          seen.add(parent)
        }
        return [{ taskId, ancestorIds }]
      })
    },

    async page(query) {
      if (noRoom(query.limit)) return []
      const { tasks } = tablesOf(db)
      // `idx_tasks_list_started_id` serves the order and the cursor. The cursor is a row-value
      // comparison: spelled out as an OR, SQLite sorts the whole table under bound parameters (RFC-311).
      const rows = await db
        .select({ taskId: tasks.id, startedAt: tasks.startedAt })
        .from(tasks)
        .where(
          and(
            gte(tasks.startedAt, query.notBefore),
            query.before === null
              ? undefined
              : sql`(${tasks.startedAt}, ${tasks.id}) < (${query.before.startedAt}, ${query.before.taskId})`,
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
          ),
        )
        .orderBy(desc(tasks.startedAt), desc(tasks.id))
        .limit(query.limit)
      return rows.map((row) => ({ taskId: row.taskId, startedAt: Number(row.startedAt) }))
    },

    async runningTaskIds(limit, after = null) {
      return await taskIdsInStatus(['running'], after, limit)
    },

    async oldestStartedAt(notBefore) {
      const { tasks } = tablesOf(db)
      // `idx_tasks_list_started_id` leads with the start time: the first row of the range.
      const [row] = await db
        .select({ startedAt: tasks.startedAt })
        .from(tasks)
        .where(
          and(
            gte(tasks.startedAt, notBefore),
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
          ),
        )
        .orderBy(asc(tasks.startedAt), asc(tasks.id))
        .limit(1)
      return row === undefined ? null : Number(row.startedAt)
    },

    async tasksOfNodeRuns(nodeRunIds) {
      const ids = [...new Set(nodeRunIds)]
      if (ids.length === 0) return []
      const { nodeRuns } = tablesOf(db)
      return await chunkedAll(ids, (chunk) =>
        db
          .select({ nodeRunId: nodeRuns.id, taskId: nodeRuns.taskId })
          .from(nodeRuns)
          .where(inArray(nodeRuns.id, chunk)),
      )
    },

    async unfinishedTaskIds(after, limit) {
      return await taskIdsInStatus(UNFINISHED_STATUSES, after, limit)
    },

    async interruptedTaskIds(after, limit) {
      return await taskIdsInStatus(['interrupted'], after, limit)
    },

    async terminalBetween(query) {
      if (noRoom(query.limit)) return []
      const { tasks } = tablesOf(db)
      // `idx_tasks_status_finished` serves the statuses and the range.
      const rows = await db
        .select({ taskId: tasks.id, terminalAt: tasks.finishedAt })
        .from(tasks)
        .where(
          and(
            inArray(tasks.status, [...TERMINAL_TASK_STATUSES]),
            gte(tasks.finishedAt, query.from),
            lt(tasks.finishedAt, query.to),
            query.after === null
              ? undefined
              : sql`(${tasks.finishedAt}, ${tasks.id}) > (${query.after.at}, ${query.after.taskId})`,
            eq(tasks.executionPurpose, 'production'),
            isNull(tasks.deletedAt),
          ),
        )
        .orderBy(engineOf(db).ascNullsFirst(tasks.finishedAt), asc(tasks.id))
        .limit(query.limit)
      // The range leaves no NULL finish time; the guard only narrows the type.
      return rows.flatMap((row) =>
        row.terminalAt === null ? [] : [{ taskId: row.taskId, terminalAt: Number(row.terminalAt) }],
      )
    },
  }
}
