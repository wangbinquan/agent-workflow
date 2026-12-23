import { projectTaskMountReadRow } from './taskRepositorySql'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { taskAggregateWrite } from './taskDefinitionWriteParticipant'
import { taskMountReadColumns, taskReadColumns } from './taskRepositorySql'
// RFC-359 W4-B1 —— TaskEngine drive 快照读取 + 工作区 profile 更新：一份实现，两个 provider 共用。

import { first } from '@/platform/persistence/queryHelpers'

import { and, asc, eq } from 'drizzle-orm'
import { taskSubjectFromDefinition } from '../domain/taskSubject'
import { projectStoredTaskRepositorySurface } from '../domain/storedTaskRepositorySurface'
import { taskWorkgroupConfigFromRow } from './taskWorkgroupConfig'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { boundWorkspaceRef, storedRepositoryRef } from '@/modules/source-control/public/types'

import type {
  TaskEngineApplicationPersistence,
  TaskEngineDriveSnapshot,
} from '../application/ports/taskEngineApplicationPersistence'
import { fenceTaskWrite, withTaskExecutionWrite } from './ownedTaskExecution'
import type { TaskMembershipFactsPort } from '../composition/required-ports'
import { decodeTaskRepositoryMount } from '../domain/taskRepositoryCodec'

export class DrizzleTaskEngineApplicationPersistence implements TaskEngineApplicationPersistence {
  constructor(
    private readonly db: PersistenceDb,
    /** RFC-654: the task's membership rows are collaboration's; a child task inherits them, so this is required. */
    private readonly members: Pick<TaskMembershipFactsPort, 'taskMembers'>,
  ) {}

  async load(taskId: string): Promise<TaskEngineDriveSnapshot | null> {
    const { tasks, taskRepositoryMounts: taskRepos } = tablesOf(this.db)
    const task = await first(
      this.db.select(taskReadColumns(this.db)).from(tasks).where(eq(tasks.id, taskId)).limit(1),
    )
    if (task === undefined) return null
    const repositories = await this.db
      .select(taskMountReadColumns(this.db))
      .from(taskRepos)
      .where(eq(taskRepos.taskId, taskId))
      .orderBy(asc(taskRepos.ordinal))
      .then((rows) => rows.map(projectTaskMountReadRow))
    const collaborators = await this.members.taskMembers(taskId)
    const mounts = repositories.map(decodeTaskRepositoryMount)
    const {
      repos: _repos,
      spaceNodes: _spaceNodes,
      ...repository
    } = projectStoredTaskRepositorySurface(task, mounts, [], 'stored')
    return {
      // RFC-727: the engine's task root and mounts carry the brand from here on — bound: a drive runs only after its
      // repository preparation answered `ready` (`application/drive/taskDriveCoordinator.ts`: a bound task root), and
      // every mount worktree derives from that root.
      task: {
        ...task,
        ...repository,
        worktreePath: boundWorkspaceRef(repository.worktreePath),
        subject: taskSubjectFromDefinition(task),
        workgroupConfig: taskWorkgroupConfigFromRow(task),
      },
      repositories: mounts.map((mount) => ({
        ...mount,
        repoPath: storedRepositoryRef(mount.repoPath),
        worktreePath: boundWorkspaceRef(mount.worktreePath),
      })),
      collaborators,
    }
  }

  async findStatus(taskId: string) {
    const { tasks } = tablesOf(this.db)
    return (
      (
        await first(
          this.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).limit(1),
        )
      )?.status ?? null
    )
  }

  async updateWorkspaceProfile(
    input: Parameters<TaskEngineApplicationPersistence['updateWorkspaceProfile']>[0],
  ): Promise<boolean> {
    return await withTaskExecutionWrite(this.db, async (transaction) => {
      await fenceTaskWrite(transaction, {
        taskId: input.taskId,
        context: input.executionContext,
        now: input.now,
      })
      await taskAggregateWrite.lockTaskAggregateRoot(transaction, input.taskId)
      const { taskRepositoryMounts: taskRepos } = tablesOf(transaction)
      const rows = await transaction
        .update(taskRepos)
        .set({
          workspaceProfileVersion: input.version,
          workspaceProfileDigest: input.digest,
        })
        .where(and(eq(taskRepos.taskId, input.taskId), eq(taskRepos.ordinal, input.repoIndex)))
        .returning({ repoIndex: taskRepos.ordinal })
      return rows.length === 1
    })
  }
}
