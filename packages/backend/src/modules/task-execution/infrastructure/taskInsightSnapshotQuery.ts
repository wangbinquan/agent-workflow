// RFC-730 (RFC-294 W4-E5 step one) — the task insight snapshot: one implementation, both providers. The task row and its
// mounts are read exactly as the code-workspace read it replaces (the same projections, a mount-less task's surface
// through the platform projection); the node runs exactly as that read's node-run list (the run selection's family
// history in the API timeline order, joined to the node-run rows); the narrative's subject from the task detail's
// workflow snapshot projection (a platform-built host snapshot laid out as the detail shows it), decoded here.

import { asc, eq } from 'drizzle-orm'
import { storedWorkspaceRef } from '@/modules/source-control/public/types'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { TERMINAL_TASK_STATUSES } from '@agent-workflow/shared'
import type {
  TaskInsightNarrativeSubject,
  TaskInsightNodeRun,
  TaskInsightSnapshot,
  TaskInsightSnapshotQuery,
} from '../application/ports/taskInsightSnapshot'
import { projectWorkflowSnapshotForRead } from '../domain/builtinWorkflowLayout'
import { taskNodeIntents } from '../domain/taskNodeIntents'
import { readWrapperGitBaseline } from '../domain/wrapperProgress'
import { readNodeRunRows } from './nodeRunQueries'
import { createRunSelectionReader } from './runSelection/table/reader'
import { projectTaskMountReadRow, taskMountReadColumns, taskReadColumns } from './taskRepositorySql'
import { projectStoredTaskRepositorySurface } from '../domain/storedTaskRepositorySurface'

const TERMINAL = new Set<string>(TERMINAL_TASK_STATUSES)

/** The terminal generation of a task (its `finishedAt`); null while it runs. */
function terminalGeneration(status: string, finishedAt: number | null): string | null {
  if (!TERMINAL.has(status)) return null
  return finishedAt === null ? null : String(finishedAt)
}

function parseStoredWorkflowSnapshot(raw: string | null): unknown {
  if (raw === null || raw === '') return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

type NodeRunRow = Awaited<ReturnType<typeof readNodeRunRows>>[number]

const insightNodeRun = (row: NodeRunRow): TaskInsightNodeRun => ({
  id: row.run.id,
  seq: row.run.seq,
  startedAt: row.run.startedAt,
  checkpoints: row.checkpoints,
  wrapperBaseline: readWrapperGitBaseline(row.runtime?.wrapperProgressJson ?? null),
})

/** The task's node runs in the API timeline order, or the one named (a run of another task is not this task's). */
async function nodeRunsOf(
  db: PersistenceDb,
  taskId: string,
  wanted: true | { readonly id: string },
): Promise<TaskInsightNodeRun[]> {
  if (wanted !== true)
    return (await readNodeRunRows(db, { taskId, runIds: [wanted.id], limit: 1 })).map(
      insightNodeRun,
    )
  const history = await createRunSelectionReader(db).familyHistory(
    taskId,
    {},
    { order: 'api-timeline' },
  )
  const rows = new Map((await readNodeRunRows(db, { taskId })).map((row) => [row.run.id, row]))
  return history.flatMap(({ id }) => {
    const row = rows.get(id)
    return row ? [insightNodeRun(row)] : []
  })
}

async function narrativeSubjectOf(
  db: PersistenceDb,
  taskId: string,
): Promise<TaskInsightNarrativeSubject> {
  const { tasks } = tablesOf(db)
  const columns = taskReadColumns(db)
  const [row] = await db
    .select({
      name: tasks.name,
      workflowSnapshot: columns.workflowSnapshot,
      definitionOrigin: columns.definitionOrigin,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
  return {
    name: row?.name ?? null,
    nodeIntents: taskNodeIntents(
      projectWorkflowSnapshotForRead(
        parseStoredWorkflowSnapshot(row?.workflowSnapshot ?? null),
        row?.definitionOrigin === 'platform',
      ),
    ),
  }
}

export function createTaskInsightSnapshotQuery(db: PersistenceDb): TaskInsightSnapshotQuery {
  return Object.freeze<TaskInsightSnapshotQuery>({
    async find(taskId, include = {}): Promise<TaskInsightSnapshot | null> {
      const { tasks, taskRepositoryMounts: taskRepos } = tablesOf(db)
      const columns = taskReadColumns(db)
      const rows = await db
        .select({
          id: tasks.id,
          status: tasks.status,
          spaceKind: columns.spaceKind,
          worktreePath: columns.worktreePath,
          baseCommit: columns.baseCommit,
          finishedAt: tasks.finishedAt,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
      const task = rows[0]
      if (task === undefined) return null
      const repos = await db
        .select({
          mountPath: taskRepos.mountPath,
          workspaceRootRef: taskMountReadColumns(db).workspaceRootRef,
          baseCommit: taskRepos.baseCommit,
        })
        .from(taskRepos)
        .where(eq(taskRepos.taskId, taskId))
        .orderBy(asc(taskRepos.ordinal))
        .then((mounts) => mounts.map(projectTaskMountReadRow))
      // RFC-726: a mount-less task's surface comes back through the platform projection as strings; branded here in the
      // stored spelling the task read projects.
      return Object.freeze({
        taskId: task.id,
        status: task.status,
        spaceKind: task.spaceKind,
        generation: terminalGeneration(task.status, task.finishedAt),
        worktreePath: task.worktreePath,
        baseCommit: task.baseCommit,
        repos:
          repos.length > 0
            ? repos.map(({ mountPath, worktreePath, baseCommit }) => ({
                mountPath,
                worktreePath,
                baseCommit,
              }))
            : projectStoredTaskRepositorySurface(task).repos.map(
                ({ mountPath, worktreePath, baseCommit }) => ({
                  mountPath,
                  worktreePath: storedWorkspaceRef(worktreePath),
                  baseCommit,
                }),
              ),
        ...(include.nodeRuns === undefined || include.nodeRuns === false
          ? {}
          : { nodeRuns: await nodeRunsOf(db, taskId, include.nodeRuns) }),
        ...(include.narrative === true ? { narrative: await narrativeSubjectOf(db, taskId) } : {}),
      })
    },
  })
}
