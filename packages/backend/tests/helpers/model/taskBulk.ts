// RFC-632: High-throughput bulk fixture seeder inside `helpers/model/` (exempt from
// `rfc395-fixture-direct-writes.test.ts`) that populates the exact same 7 Epoch-2 normalized
// tables as `taskFixture` + `taskRepoFixture` via chunked multi-row Drizzle `.values(chunk)`
// inserts inside one transaction, turning ~185k serial round-trips into ~240 bulk statements.
import { inArray } from 'drizzle-orm'
import {
  splitTaskCreation,
  taskMountAtCreation,
} from '@/modules/task-execution/domain/taskCreation'
import { taskDefinitionOrigin } from '@/modules/task-execution/domain/taskSubject'
import { decodeTaskSubject } from '@/modules/task-execution/infrastructure/migration/task/subject'
import { taskRepositoryNodePaths } from '@/modules/task-execution/domain/taskRepository'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import {
  encodeFixture,
  fixtureJson,
  fixtureTransaction,
  physicalFixtureValues,
  type FixtureHandle,
} from './core'
import type { TaskFixtureSpec } from './task.spec'
import { taskRepoFixtureMount, type TaskRepoFixtureSpec } from './taskRepo'

const DEFAULT_BULK_CHUNK_SIZE = 300

async function insertInChunks<TTable extends Parameters<FixtureHandle['insert']>[0], TRow>(
  tx: FixtureHandle,
  table: TTable,
  rows: readonly TRow[],
  chunkSize: number,
  onConflictDoNothing = false,
): Promise<void> {
  if (rows.length === 0) return
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const slice = rows.slice(offset, offset + chunkSize)
    const query = tx.insert(table).values(slice as never)
    if (onConflictDoNothing) {
      await query.onConflictDoNothing()
    } else {
      await query
    }
  }
}

export async function bulkSeedTasksWithReposFixture(
  db: FixtureHandle,
  taskSpecs: readonly TaskFixtureSpec[],
  repoSpecs: readonly TaskRepoFixtureSpec[] = [],
  options: { readonly chunkSize?: number } = {},
): Promise<void> {
  if (taskSpecs.length === 0) return
  const chunkSize = options.chunkSize ?? DEFAULT_BULK_CHUNK_SIZE

  await fixtureTransaction(db, async (tx) => {
    const tables = tablesOf(tx)
    const workflowIds = [...new Set(taskSpecs.map((spec) => spec.workflowId))]
    const workflowBuiltinMap = new Map<string, boolean>()
    if (workflowIds.length > 0) {
      const workflowRows = await tx
        .select({ id: tables.workflows.id, builtin: tables.workflows.builtin })
        .from(tables.workflows)
        .where(inArray(tables.workflows.id, workflowIds))
      for (const wf of workflowRows) {
        workflowBuiltinMap.set(wf.id, wf.builtin === true)
      }
    }

    const reposByTaskId = new Map<string, TaskRepoFixtureSpec[]>()
    for (const repoSpec of repoSpecs) {
      const existing = reposByTaskId.get(repoSpec.taskId)
      if (existing) existing.push(repoSpec)
      else reposByTaskId.set(repoSpec.taskId, [repoSpec])
    }

    const taskInsertRows: PersistenceTables['tasks']['$inferInsert'][] = []
    const definitionInsertRows: PersistenceTables['taskDefinitions']['$inferInsert'][] = []
    const launchContextInsertRows: PersistenceTables['taskLaunchContexts']['$inferInsert'][] = []
    const workspaceInsertRows: PersistenceTables['taskWorkspaces']['$inferInsert'][] = []
    const generationInsertRows: PersistenceTables['taskExecutionGenerations']['$inferInsert'][] = []
    const mountInsertRows: PersistenceTables['taskRepositoryMounts']['$inferInsert'][] = []
    const spaceNodeInsertRows: PersistenceTables['taskSpaceNodes']['$inferInsert'][] = []
    const workgroupStateInsertRows: PersistenceTables['workgroupTaskState']['$inferInsert'][] = []

    for (const spec of taskSpecs) {
      if (spec.parentTaskId) {
        throw new Error(
          `bulkSeedTasksWithReposFixture supports root tasks only (got parentTaskId=${spec.parentTaskId} on ${spec.id}); use taskFixture for child tasks`,
        )
      }
      const subject = decodeTaskSubject(spec)
      const runtimeConfigJson =
        spec.workgroupConfigJson === undefined ? null : fixtureJson(spec.workgroupConfigJson)
      let launchConfigJson = runtimeConfigJson
      if (runtimeConfigJson !== null) {
        try {
          JSON.parse(runtimeConfigJson)
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          launchConfigJson = null
        }
      }

      const values = splitTaskCreation({
        subject,
        core: {
          id: spec.id,
          name: spec.name ?? 'task-' + spec.id.slice(-10),
          status: spec.status,
          startedAt: spec.startedAt,
          ownerUserId: spec.ownerUserId ?? null,
          catalogVisibility: spec.catalogVisibility ?? 'public',
          executionPurpose: spec.executionPurpose,
          relaunchSourceTaskId: spec.relaunchSourceTaskId,
          branchStartedAt: spec.branchStartedAt ?? spec.startedAt,
          parentTaskId: spec.parentTaskId,
          parentNodeRunId: spec.parentNodeRunId,
          invocationDepth: spec.invocationDepth,
          finishedAt: spec.finishedAt,
          errorSummary: spec.errorSummary,
          errorMessage: spec.errorMessage,
          workspacePrunedAt: spec.workspacePrunedAt,
        },
        definition: {
          definitionOrigin: taskDefinitionOrigin(
            subject,
            workflowBuiltinMap.get(spec.workflowId) === true,
          ),
          workflowSnapshot: fixtureJson(spec.workflowSnapshot) ?? 'null',
          workflowVersion: spec.workflowVersion ?? null,
          inputs: fixtureJson(spec.inputs) ?? 'null',
          maxDurationMs: spec.maxDurationMs,
          maxTotalTokens: spec.maxTotalTokens,
          workgroupConfigJson: launchConfigJson,
          refClosureJson:
            spec.refClosureJson === undefined ? null : fixtureJson(spec.refClosureJson),
        },
        launch: { kind: 'root', launchOrigin: spec.launchOrigin ?? 'manual' },
        launchContext: {
          ...spec,
          triggerContextJson:
            spec.triggerContextJson === undefined ? null : fixtureJson(spec.triggerContextJson),
          platformInputPathsJson:
            spec.platformInputPathsJson === undefined
              ? null
              : fixtureJson(spec.platformInputPathsJson),
        },
        workspace: {
          ...spec,
          baseCommit: spec.baseCommit ?? null,
          spaceKind: spec.spaceKind ?? 'remote',
        },
        repos: (spec.repos ?? []).map((repo) => taskRepoFixtureMount({ ...repo, taskId: spec.id })),
        nodePaths: [],
      })

      const extra = encodeFixture('tasks', spec)
      const extraTask = physicalFixtureValues(tables.tasks, extra)
      const taskRow = physicalFixtureValues(tables.tasks, {
        ...extraTask,
        ...values.task,
        ...(spec.rootTaskId === undefined ? {} : { rootTaskId: spec.rootTaskId }),
      })
      taskInsertRows.push(taskRow as PersistenceTables['tasks']['$inferInsert'])

      delete extra.workgroupConfigJson
      const extraDefinition = physicalFixtureValues(tables.taskDefinitions, extra)
      definitionInsertRows.push({
        ...values.definition,
        ...extraDefinition,
      } as PersistenceTables['taskDefinitions']['$inferInsert'])

      const launchContext = {
        ...values.launchContext,
        parentNodeRunId: spec.parentNodeRunId ?? null,
        ...(spec.executionLineageId === undefined
          ? {}
          : { executionLineageId: spec.executionLineageId }),
        ...(spec.lineageSlotPathJson === undefined
          ? {}
          : { lineageSlotPathJson: fixtureJson(spec.lineageSlotPathJson) }),
      }
      launchContextInsertRows.push(
        physicalFixtureValues(
          tables.taskLaunchContexts,
          launchContext,
        ) as PersistenceTables['taskLaunchContexts']['$inferInsert'],
      )

      workspaceInsertRows.push(
        values.workspace as PersistenceTables['taskWorkspaces']['$inferInsert'],
      )
      generationInsertRows.push(
        values.generation as PersistenceTables['taskExecutionGenerations']['$inferInsert'],
      )
      if (runtimeConfigJson !== null) {
        workgroupStateInsertRows.push({
          taskId: spec.id,
          runtimeConfigJson,
          updatedAt: spec.startedAt,
        })
      }

      // Deduplicate mounts by ordinal (mirrors `taskFixture` followed by `taskRepoFixture`,
      // preserving existing `repoKey` when `repoSpecs` updates `ordinal: 0`).
      const mountsByOrdinal = new Map<
        number,
        PersistenceTables['taskRepositoryMounts']['$inferInsert']
      >()
      for (const mount of values.mounts) {
        mountsByOrdinal.set(
          mount.ordinal,
          mount as PersistenceTables['taskRepositoryMounts']['$inferInsert'],
        )
      }
      for (const repoSpec of reposByTaskId.get(spec.id) ?? []) {
        const computed = taskMountAtCreation(spec.id, taskRepoFixtureMount(repoSpec))
        const prior = mountsByOrdinal.get(repoSpec.repoIndex)
        const merged = prior
          ? (physicalFixtureValues(tables.taskRepositoryMounts, {
              ...computed,
              repoKey: prior.repoKey,
            }) as PersistenceTables['taskRepositoryMounts']['$inferInsert'])
          : (computed as PersistenceTables['taskRepositoryMounts']['$inferInsert'])
        mountsByOrdinal.set(repoSpec.repoIndex, merged)
      }

      const finalMounts = [...mountsByOrdinal.values()]
      for (const mount of finalMounts) {
        mountInsertRows.push(mount)
      }

      const nodePaths = taskRepositoryNodePaths(
        finalMounts.map((mount) => mount.mountPath ?? ''),
        [],
      )
      for (const nodePath of nodePaths) {
        spaceNodeInsertRows.push({
          taskId: spec.id,
          nodePath,
          schemaVersion: 1,
        })
      }
    }

    await insertInChunks(tx, tables.tasks, taskInsertRows, chunkSize)
    await insertInChunks(tx, tables.taskDefinitions, definitionInsertRows, chunkSize)
    await insertInChunks(tx, tables.taskLaunchContexts, launchContextInsertRows, chunkSize)
    await insertInChunks(tx, tables.taskWorkspaces, workspaceInsertRows, chunkSize)
    await insertInChunks(tx, tables.taskExecutionGenerations, generationInsertRows, chunkSize)
    await insertInChunks(tx, tables.taskRepositoryMounts, mountInsertRows, chunkSize)
    await insertInChunks(tx, tables.taskSpaceNodes, spaceNodeInsertRows, chunkSize, true)
    await insertInChunks(tx, tables.workgroupTaskState, workgroupStateInsertRows, chunkSize)
  })
}
