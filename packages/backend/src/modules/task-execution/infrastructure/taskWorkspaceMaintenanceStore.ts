import { taskMountWorktreePath } from '../domain/taskMountPath'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { type RawRowCodecs, rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  isTerminalTaskStatus,
  TERMINAL_TASK_STATUSES,
  type TaskStatus,
} from '@agent-workflow/shared'
import { and, eq, isNull, sql, type SQLWrapper } from 'drizzle-orm'
import {
  storedRepositoryRef,
  storedWorkspaceRef,
  workspaceRefFromStored,
  type WorkspaceRef,
} from '@/modules/source-control/public/types'
import {
  taskMountReadColumns,
  taskReadColumns,
  taskWorkspaceRootMatchesSql,
  taskWorkspaceUnboundSql,
} from './taskRepositorySql'

import type {
  TaskWorkspaceGcQueries,
  TaskWorkspacePruneCommands,
  WorkspaceGcMount,
  WorkspaceGcTask,
} from '../application/ports/taskWorkspaceMaintenance'
import { needsNodeFolders } from '../domain/nodeFolders'
import { existingTaskIds } from './existingTaskIds'
import { nodeRunReadColumns } from './nodeRunQueries'

interface RawWorkspaceTaskRow extends Record<string, unknown> {
  readonly id: string
  readonly status: string
  readonly repo_path: string
  readonly worktree_path: string
  readonly branch: string
  readonly base_branch: string
  readonly space_kind: string
  readonly started_at: number
  readonly finished_at: number | null
  readonly workspace_pruning_at: number | null
  readonly workspace_prune_cause: string | null
  readonly workspace_pruned_at: number | null
  readonly lifecycle_event_revision: number
}

interface RawWorkspaceRepositoryRow extends Record<string, unknown> {
  readonly mount_path: string
  readonly repo_path: string
  readonly workspace_root_ref: string | null
  readonly branch: string
  readonly base_branch: string
}

const taskProjection = (db: object) => {
  const { tasks } = tablesOf(db)
  return sql`
  ${tasks.id} AS id,
  ${tasks.status} AS status,
  ${taskReadColumns(db).repoPath} AS repo_path,
  ${taskReadColumns(db).worktreePath} AS worktree_path,
  ${taskReadColumns(db).branch} AS branch,
  ${taskReadColumns(db).baseBranch} AS base_branch,
  ${taskReadColumns(db).spaceKind} AS space_kind,
  ${tasks.startedAt} AS started_at,
  ${tasks.finishedAt} AS finished_at,
  ${tasks.workspacePruningAt} AS workspace_pruning_at,
  ${tasks.workspacePruneCause} AS workspace_prune_cause,
  ${tasks.workspacePrunedAt} AS workspace_pruned_at,
  ${tasks.lifecycleEventRevision} AS lifecycle_event_revision
`
}

const terminalStatuses = sql.join(
  TERMINAL_TASK_STATUSES.map((status) => sql`${status}`),
  sql`, `,
)

function ids(values: readonly string[]): SQLWrapper {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )
}

// RFC-726: the row mapper brands the stored references (the root decodes to `null` when unbound, as before; the
// repository path keeps its stored spelling).
function mapTask(row: RawWorkspaceTaskRow): WorkspaceGcTask {
  return {
    taskId: row.id,
    status: row.status,
    workspaceRootRef: workspaceRefFromStored(row.worktree_path),
    primary: {
      repoPath: storedRepositoryRef(row.repo_path),
      branch: row.branch,
      baseBranch: row.base_branch,
    },
    spaceKind: row.space_kind,
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    prune: {
      pruningAt: row.workspace_pruning_at === null ? null : Number(row.workspace_pruning_at),
      cause: row.workspace_prune_cause,
      prunedAt: row.workspace_pruned_at === null ? null : Number(row.workspace_pruned_at),
    },
    lifecycleRevision: Number(row.lifecycle_event_revision),
  }
}

function mapRepository(row: RawWorkspaceRepositoryRow): WorkspaceGcMount {
  return {
    mountPath: row.mount_path,
    repoPath: storedRepositoryRef(row.repo_path),
    worktreePath: taskMountWorktreePath(storedWorkspaceRef(row.workspace_root_ref), row.mount_path),
    branch: row.branch,
    baseBranch: row.base_branch,
  }
}

/** Shared logical SQL projection. Each provider supplies its own fenced client. */
export class TaskWorkspaceMaintenanceStore
  implements TaskWorkspaceGcQueries, TaskWorkspacePruneCommands
{
  constructor(private readonly database: PersistenceDb) {}

  private async all<T extends Record<string, unknown>>(
    query: SQLWrapper,
    codecs?: RawRowCodecs<T>,
  ): Promise<readonly T[]> {
    return await rawRows<T>(this.database, query, codecs)
  }

  async listGcCandidates(): Promise<readonly WorkspaceGcTask[]> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<RawWorkspaceTaskRow>(
      sql`
      SELECT ${taskProjection(persistenceDb)}
      FROM ${tasks}
      WHERE ${tasks.status} IN (${terminalStatuses})
        AND ${taskReadColumns(persistenceDb).spaceKind} <> 'internal'
        AND ${taskReadColumns(persistenceDb).spaceKind} <> 'inherited'
        AND ${tasks.workspacePruneCause} IS NULL
        AND ${tasks.workspacePrunedAt} IS NULL
    `,
      {
        started_at: 'int',
        finished_at: 'int',
        workspace_pruning_at: 'int',
        workspace_pruned_at: 'int',
        lifecycle_event_revision: 'int',
      },
    )
    return rows.map(mapTask)
  }

  async listTasks(taskIds: readonly string[]): Promise<readonly WorkspaceGcTask[]> {
    const persistenceDb = this.database

    if (taskIds.length === 0) return []
    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<RawWorkspaceTaskRow>(
      sql`
      SELECT ${taskProjection(persistenceDb)}
      FROM ${tasks}
      WHERE ${tasks.id} IN (${ids(taskIds)})
    `,
      {
        started_at: 'int',
        finished_at: 'int',
        workspace_pruning_at: 'int',
        workspace_pruned_at: 'int',
        lifecycle_event_revision: 'int',
      },
    )
    return rows.map(mapTask)
  }

  async listMounts(taskId: string): Promise<readonly WorkspaceGcMount[]> {
    const persistenceDb = this.database

    const { taskRepositoryMounts: taskRepos } = tablesOf(persistenceDb)
    const rows = await this.all<RawWorkspaceRepositoryRow>(sql`
      SELECT
        ${taskRepos.mountPath} AS mount_path,
        ${taskRepos.repoPath} AS repo_path,
        ${taskMountReadColumns(persistenceDb).workspaceRootRef} AS workspace_root_ref,
        ${taskMountReadColumns(persistenceDb).branch} AS branch,
        ${taskMountReadColumns(persistenceDb).baseBranch} AS base_branch
      FROM ${taskRepos}
      WHERE ${taskRepos.taskId} = ${taskId}
      ORDER BY ${taskRepos.ordinal}
    `)
    return rows.map(mapRepository)
  }

  async existingTaskIds(taskIds: readonly string[]): Promise<ReadonlySet<string>> {
    return await existingTaskIds(this.database, taskIds)
  }

  async hasLiveOrRevivableChild(taskId: string): Promise<boolean> {
    const persistenceDb = this.database

    const { nodeRuns } = tablesOf(persistenceDb)
    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<{ readonly status: string } & Record<string, unknown>>(sql`
      SELECT ${tasks.status} AS status
      FROM ${tasks}
      WHERE ${tasks.id} IN (
        SELECT ${nodeRuns.childTaskId}
        FROM ${nodeRuns}
        WHERE ${nodeRuns.taskId} = ${taskId}
          AND ${nodeRuns.childTaskId} IS NOT NULL
      )
    `)
    return rows.some(
      ({ status }) => !isTerminalTaskStatus(status as TaskStatus) || status === 'interrupted',
    )
  }

  async needsNodeFolders(taskId: string): Promise<boolean> {
    const { nodeRuns } = tablesOf(this.database)
    const run = nodeRunReadColumns(this.database)
    return needsNodeFolders(
      await this.database
        .select({
          id: run.id,
          seq: run.seq,
          nodeId: run.nodeId,
          containerRunId: run.containerRunId,
          iteration: run.iteration,
          parentNodeRunId: run.parentNodeRunId,
          role: run.role,
          status: run.status,
          mergeState: run.mergeState,
          rerunCause: run.rerunCause,
          wrapperProgressJson: run.wrapperProgressJson,
          supersededByReview: run.supersededByReview,
        })
        .from(nodeRuns)
        .where(
          and(
            eq(nodeRuns.taskId, taskId),
            eq(nodeRuns.recordMode, 'executable'),
            isNull(nodeRuns.containerRunId),
          ),
        ),
    )
  }

  async claim(taskId: string, now: number, staleClaimBefore: number): Promise<boolean> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<{ readonly id: string } & Record<string, unknown>>(sql`
      UPDATE ${tasks}
      SET ${sql.identifier(tasks.workspacePruningAt.name)} = ${now}
      WHERE ${tasks.id} = ${taskId}
        AND ${tasks.status} IN (${terminalStatuses})
        AND ${tasks.workspacePruneCause} IS NULL
        AND ${tasks.workspacePrunedAt} IS NULL
        AND (
          ${tasks.workspacePruningAt} IS NULL
          OR ${tasks.workspacePruningAt} < ${staleClaimBefore}
        )
      RETURNING ${tasks.id} AS id
    `)
    return rows.length === 1
  }

  async claimIsolation(taskId: string, now: number): Promise<boolean> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<{ readonly id: string } & Record<string, unknown>>(sql`
      UPDATE ${tasks}
      SET ${sql.identifier(tasks.workspacePruningAt.name)} = ${now}
      WHERE ${tasks.id} = ${taskId}
        AND ${tasks.status} IN (${terminalStatuses})
        AND ${tasks.workspacePruningAt} IS NULL
        AND ${tasks.workspacePruneCause} IS NULL
        AND ${tasks.workspacePrunedAt} IS NULL
      RETURNING ${tasks.id} AS id
    `)
    return rows.length === 1
  }

  async reclaimWebhook(taskId: string, expectedAt: number, now: number): Promise<boolean> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<{ readonly id: string } & Record<string, unknown>>(sql`
      UPDATE ${tasks}
      SET ${sql.identifier(tasks.workspacePruningAt.name)} = ${now}
      WHERE ${tasks.id} = ${taskId}
        AND ${tasks.workspacePruningAt} = ${expectedAt}
        AND ${tasks.workspacePruneCause} = 'webhook-terminal'
        AND ${tasks.workspacePrunedAt} IS NULL
      RETURNING ${tasks.id} AS id
    `)
    return rows.length === 1
  }

  async finalize(taskId: string, now: number): Promise<boolean> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<{ readonly id: string } & Record<string, unknown>>(sql`
      UPDATE ${tasks}
      SET ${sql.identifier(tasks.workspacePrunedAt.name)} = ${now}
      WHERE ${tasks.id} = ${taskId}
        AND ${tasks.workspacePruningAt} IS NOT NULL
        AND ${tasks.workspacePrunedAt} IS NULL
      RETURNING ${tasks.id} AS id
    `)
    if (rows.length === 1) return true
    const current = (await this.listTasks([taskId]))[0]
    return current !== undefined && current.prune.prunedAt !== null
  }

  async releaseIsolation(taskId: string, expectedAt?: number): Promise<boolean> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const expected =
      expectedAt === undefined ? sql`1 = 1` : sql`${tasks.workspacePruningAt} = ${expectedAt}`
    const rows = await this.all<{ readonly id: string } & Record<string, unknown>>(sql`
      UPDATE ${tasks}
      SET ${sql.identifier(tasks.workspacePruningAt.name)} = NULL
      WHERE ${tasks.id} = ${taskId}
        AND ${expected}
        AND ${tasks.workspacePruneCause} IS NULL
        AND ${tasks.workspacePrunedAt} IS NULL
      RETURNING ${tasks.id} AS id
    `)
    if (rows.length === 1) return true
    const current = (await this.listTasks([taskId]))[0]
    return (
      current === undefined ||
      current.prune.prunedAt !== null ||
      (current.prune.pruningAt === null && current.prune.cause === null)
    )
  }

  async healMissing(
    taskId: string,
    now: number,
    expected: { workspaceRootRef: string; lifecycleRevision: number },
  ): Promise<boolean> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<{ readonly id: string } & Record<string, unknown>>(sql`
      UPDATE ${tasks}
      SET ${sql.identifier(tasks.workspacePrunedAt.name)} = ${now}
      WHERE ${tasks.id} = ${taskId}
        AND ${tasks.workspacePrunedAt} IS NULL
        AND ${tasks.workspacePruningAt} IS NULL
        AND ${tasks.status} IN (${terminalStatuses})
        AND ${tasks.deletedAt} IS NULL
        AND ${taskWorkspaceRootMatchesSql(tasks.workspaceRootRef, expected.workspaceRootRef)}
        AND ${tasks.lifecycleEventRevision} = ${expected.lifecycleRevision}
      RETURNING ${tasks.id} AS id
    `)
    return rows.length === 1
  }

  async listUnstampedTerminalWorkspaces(): Promise<
    readonly { taskId: string; workspaceRootRef: WorkspaceRef | ''; lifecycleRevision: number }[]
  > {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<
      {
        readonly id: string
        readonly worktree_path: string
        readonly lifecycle_event_revision: number
      } & Record<string, unknown>
    >(
      sql`
      SELECT ${tasks.id} AS id, ${taskReadColumns(persistenceDb).worktreePath} AS worktree_path,
        ${tasks.lifecycleEventRevision} AS lifecycle_event_revision
      FROM ${tasks}
      WHERE ${tasks.status} IN (${terminalStatuses})
        AND ${tasks.workspacePrunedAt} IS NULL
        AND ${tasks.workspacePruningAt} IS NULL
        AND not ${taskWorkspaceUnboundSql(tasks.workspaceRootRef)}
    `,
      { lifecycle_event_revision: 'int' },
    )
    return rows.map((row) => ({
      taskId: row.id,
      workspaceRootRef: storedWorkspaceRef(row.worktree_path),
      lifecycleRevision: Number(row.lifecycle_event_revision),
    }))
  }

  async listStaleWebhookClaims(
    staleBefore: number,
  ): Promise<readonly { taskId: string; pruningAt: number }[]> {
    const persistenceDb = this.database

    const { tasks } = tablesOf(persistenceDb)
    const rows = await this.all<
      {
        readonly id: string
        readonly workspace_pruning_at: number
      } & Record<string, unknown>
    >(
      sql`
      SELECT
        ${tasks.id} AS id,
        ${tasks.workspacePruningAt} AS workspace_pruning_at
      FROM ${tasks}
      WHERE ${tasks.status} IN ('done', 'canceled')
        AND (${taskReadColumns(persistenceDb).eventSubscriptionId} IS NOT NULL OR ${taskReadColumns(persistenceDb).webhookTriggerId} IS NOT NULL)
        AND ${taskReadColumns(persistenceDb).spaceKind} IN ('remote', 'scratch')
        AND ${tasks.workspacePruningAt} IS NOT NULL
        AND ${tasks.workspacePruningAt} < ${staleBefore}
        AND ${tasks.workspacePruneCause} = 'webhook-terminal'
        AND ${tasks.workspacePrunedAt} IS NULL
    `,
      { workspace_pruning_at: 'int' },
    )
    return rows.map((row) => ({
      taskId: row.id,
      pruningAt: Number(row.workspace_pruning_at),
    }))
  }
}
