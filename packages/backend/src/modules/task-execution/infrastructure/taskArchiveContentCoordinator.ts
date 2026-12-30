import { createSha256DigestBuilder } from '@/platform/contracts/hash'
import {
  TASK_ARCHIVE_SCHEMA_VERSION,
  TASK_ARCHIVE_V3_TABLES,
} from '@/platform/contracts/taskArchive'
import {
  encodeTaskArchiveValue,
  taskArchiveManifestDigest,
  taskArchiveV3Sections,
} from './taskArchiveWire'
import {
  createContentPublicationLedger,
  readDatabaseContent,
} from '@/platform/content/infrastructure/contentStore'
import { lockTaskAggregateRoots } from './taskDefinitionWriteParticipant'
import type { TaskArchiveCollaborationSectionsPort } from '../application/ports/taskArchiveSections'
import type { TaskRecoveryEventRowsFactory } from '../application/ports/taskRecoveryEvents'
import type { TaskArchiveTaskSection } from '@/platform/contracts/taskArchive'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type {
  TaskArchiveNodeRunSectionReader,
  TaskArchiveTaskSectionReader,
} from '../application/ports/taskArchiveSections'
// RFC-359 W8-A —— 终态任务树归档出库（RFC-311 T19）：**一份实现，两个 provider 共用**。
//
// 合一前是一对：SQLite 侧 `sqliteTaskArchiveMaintenanceCommand.ts`（66 行薄壳，逐方法转发给
// `services/taskArchive.ts` 的 1018 行 legacy 归档器）与 `postgresqlTaskArchiveMaintenanceCommand.ts`
// （747 行自带一份同样的导出 / 删库 / 恢复流程）。两侧共用同一个中立的终态维护认领 store
// （W7 已合的 `DrizzleTerminalMaintenancePersistence`），归档管线本身却是逐段同构的两份：
// 同一个 `ARCHIVE_SCHEMA_VERSION = 2`、同一份 manifest 形状、同一套 `.tmp-*` 崩溃恢复分支，
// 连导出表的**顺序**都逐个对齐（manifest 的 `rows` 键序进 digest，两侧因此本来就同摘要）。
//
// 对拍先行：`tests/rfc359-w8-task-archive-conformance.test.ts` 先在两个旧实现上各跑一遍，
// 11 组断言里只照出**一处**真差异（见下），其余（manifest / JSONL 行数 / runs·logs 挪移 /
// 审计行口径 / 两条崩溃分支 / `interrupted` 是终态 / maxTrees 上界）逐字一致。
//
// 合一按**强侧**抬齐的两处
// ------------------------
//  1. **恢复的归档根围栏（RFC-359 判据缺口 10）**。认领里冻结的
//     `cleanupPlanJson` 记着这次归档用的 archive / runs / logs 根。恢复被指到**另一个**根上时，
//     那条认领不归本次恢复管——它盘上的产物在旧根下，按新根判「盘上有没有」得到的结论必然是错的。
//     SQLite 侧读 plan 并按 archiveRoot 围栏跳过；PostgreSQL 侧从不读 `cleanupPlanJson`，于是把它
//     判成「盘上什么都没有」并把一条只差删库的 `io-complete` 认领**降级**回 `recovery-required`
//     （对拍实测：`io-complete` → `recovery-required`）。这里取 SQLite 的围栏，且重做导出时用
//     plan 里的 runs / logs 根，而不是本次调用传进来的。
//  2. **事务原语**。PG 侧原来是裸 `db.transaction` + `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`
//     + 自己数重试次数；这里改成中立的 `databaseSessionFor(db).serializable`——它自带 40001 重放、
//     **可重入**（外层已开事务时复用同一句柄，不会再开一层从而让外层回滚带不走内层的写），
//     SQLite 上与 `BEGIN IMMEDIATE` 是同一条边界。认领行的事务内 CAS 直接复用中立参与者
//     `terminalMaintenanceClaim.ts`，同一张状态转移表只此一份。
//
// IN-list 分块用 `SQL_IN_CHUNK`（500）而不是 PG 侧原来的 2000：SQLite 有
// `SQLITE_MAX_VARIABLE_NUMBER` 上限且随构建而变（`platform/persistence/sqlChunk.ts`），中立实现按最保守构建取值。
// JSONL 的写批次仍是 2000 行一段——那只关乎 `appendFileSync` 的粒度，与绑定参数无关。

import { readNodeRunLegacyEvidence } from './nodeRunLegacyEvidence'
import { projectNodeRunDisplayValues } from '../domain/nodeRunDisplayProjection'
import { insertOne } from '@/platform/persistence/singleInsert'
import { and, asc, eq, inArray, isNull, lte, or } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { TaskArchiveContentPort } from '../application/ports/taskArchiveContent'

import { TERMINAL_TASK_STATUSES } from '@agent-workflow/shared'

import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { createLogger } from '@/platform/logging/logger'
import { chunkedAll, SQL_IN_CHUNK } from '@/platform/persistence/sqlChunk'
import type {
  ArchivedTaskTreeReceipt,
  TaskArchiveConfig,
  TaskArchiveMaintenanceCommand,
  TaskArchiveMaintenanceOptions,
  TaskArchiveManualRequest,
  TaskArchivePreviewTree,
  TaskArchiveRecoveryReceipt,
  TaskArchiveSweepReceipt,
} from '../application/ports/taskArchiveMaintenanceCommand'
import type { TerminalMaintenanceStore } from '../application/ports/terminalMaintenanceStore'
import type { TaskArchiveObservationPort } from '../application/ports/taskStatisticsProjection'
import type { TerminalMaintenanceClaim } from '../domain/ownership'
import { sweepArchiveTempDirectories } from './archiveTempDirectorySweep'
import {
  assertTerminalMaintenanceClaimTx,
  transitionTerminalMaintenanceClaimTx,
} from './terminalMaintenanceClaim'
import { DrizzleTerminalMaintenancePersistence } from './terminalMaintenancePersistence'
import { isTerminalMaintenanceConflict } from '../application/taskExecutionError'
import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'

const log = createLogger('task-archive')

const ARCHIVE_SCHEMA_VERSION = TASK_ARCHIVE_SCHEMA_VERSION
/** JSONL 落盘的写批次（行数），与 SQL 绑定参数无关。 */
const WRITE_BATCH = 2_000
/** 一棵树最多下潜多少层（同 MAX_TREE_DEPTH 口径）。 */
const MAX_TREE_DEPTH = 64
// RFC-350：与 shared 的 `TERMINAL_TASK_STATUSES` 对齐。此前两侧各抄了一份三元素字面量，
// 漏掉了 `interrupted`——而 orphan reaper 把 daemon 重启时在跑的任务翻成 interrupted 时
// **是写了 finished_at 的**。漏掉的后果是：每次 daemon 重启残留的那批任务既不能被取消
// （cancel 事件的 allowed-from 不含 interrupted），又永远等不到归档，成为库里唯一一类永久居民。
const TERMINAL = TERMINAL_TASK_STATUSES

type ArchiveReader = PersistenceDb | PersistenceTx
/** The section readers one archive uses: task execution's own (system operations' recovery events in it) and collaboration's. */
interface ArchiveSectionReaders {
  readonly task: TaskArchiveTaskSectionReader
  readonly collaboration: TaskArchiveCollaborationSectionsPort
}
type ArchiveOptions = TaskArchiveMaintenanceOptions & {
  readonly source?: 'sweep' | 'manual'
  /** RFC-633 §7.3: the run statistics projection's half of the archive (absent: none). */
  readonly observation?: TaskArchiveObservationPort
}

/** 一棵树的全部任务 id（root 优先，去重，深度有界）。 */
async function collectTree(db: ArchiveReader, rootTaskId: string): Promise<string[]> {
  const out = [rootTaskId]
  const seen = new Set(out)
  let frontier = [rootTaskId]
  for (let depth = 0; frontier.length > 0 && depth < MAX_TREE_DEPTH; depth += 1) {
    const children = await chunkedAll(frontier, async (chunk) => {
      const { tasks } = tablesOf(db)
      return await db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.parentTaskId, chunk))
    })
    const next: string[] = []
    for (const child of children) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      next.push(child.id)
    }
    frontier = next
    out.push(...next)
  }
  return out
}

interface TreeCandidate {
  readonly rootTaskId: string
  readonly taskIds: readonly string[]
  readonly lastFinishedAt: number
  readonly tasks: readonly {
    readonly taskId: string
    readonly startedAt: number
    readonly finishedAt: number
  }[]
}

/** RFC-633 §7.3: whether the selection also asks the statistics projection, and as a dry run or not. */
interface ArchiveReadiness {
  readonly observation: TaskArchiveObservationPort
  readonly preview: boolean
}

/**
 * 可归档的树：整树全终态，且 max(finishedAt) 早于 cutoff。
 *
 * RFC-633 §7.3：接了统计投影时，扫描方式与上限不变（按结束时间从最老取 `4 × limit` 个根、整树判据），
 * 之后去掉投影说「统计还不是当前的」那些根，再取前 `limit` 棵。被去掉的根由投影置 archive 标记优先处理
 * （预览是演练，不置标记），下一轮即可归档。
 */
async function findArchivableTrees(
  db: PersistenceDb,
  cutoff: number,
  limit: number,
  readiness?: ArchiveReadiness,
): Promise<readonly TreeCandidate[]> {
  const { tasks } = tablesOf(db)
  const roots = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        isNull(tasks.parentTaskId),
        inArray(tasks.status, [...TERMINAL]),
        lte(tasks.finishedAt, cutoff),
      ),
    )
    .orderBy(asc(tasks.finishedAt))
    .limit(limit * 4)
  const out: TreeCandidate[] = []
  for (const root of roots) {
    const taskIds = await collectTree(db, root.id)
    const rows = await chunkedAll(taskIds, async (chunk) => {
      return await db
        .select({
          id: tasks.id,
          status: tasks.status,
          startedAt: tasks.startedAt,
          finishedAt: tasks.finishedAt,
        })
        .from(tasks)
        .where(inArray(tasks.id, chunk))
    })
    // 整树判据：任一成员消失 / 非终态 / 未完成 / 仍在保留期内 ⇒ 整树跳过。
    if (
      rows.length !== taskIds.length ||
      rows.some(
        (row) =>
          !(TERMINAL as readonly string[]).includes(row.status) ||
          row.finishedAt === null ||
          row.finishedAt > cutoff,
      )
    ) {
      continue
    }
    out.push({
      rootTaskId: root.id,
      taskIds,
      lastFinishedAt: Math.max(...rows.map((row) => row.finishedAt ?? 0)),
      tasks: rows.map((row) => ({
        taskId: row.id,
        startedAt: Number(row.startedAt),
        finishedAt: Number(row.finishedAt),
      })),
    })
    // 不接投影时前 `limit` 棵即答案；接了投影时其中一些会被去掉，所以把整个扫描窗口留下。
    if (readiness === undefined && out.length >= limit) break
  }
  if (readiness === undefined || out.length === 0) return out
  const notReady = await readiness.observation.notReadyRoots(db, out, {
    preview: readiness.preview,
  })
  return out.filter((tree) => !notReady.has(tree.rootTaskId)).slice(0, limit)
}

async function writeJsonl(
  content: TaskArchiveContentPort,
  path: string,
  rows: readonly unknown[],
): Promise<{ count: number; digest: string }> {
  const hash = createSha256DigestBuilder()
  // Empty tables have an explicit file in v3.
  await content.writeText(path, '')
  for (let offset = 0; offset < rows.length; offset += WRITE_BATCH) {
    const text =
      rows
        .slice(offset, offset + WRITE_BATCH)
        .map((row) => JSON.stringify(encodeTaskArchiveValue(row)))
        .join('\n') + '\n'
    hash.update(text)
    await content.appendText(path, text)
  }
  return { count: rows.length, digest: hash.digestHex() }
}

/**
 * 归档目录里逐表导出的全部行。
 *
 * 对账口径：凡 `references(() => tasks.id, onDelete: 'cascade')` 的表都会随删库消失，所以它们**必须**在这里
 * 各占一行，否则就是「没导出却被删掉」的静默丢失（`rfc311-task-archive` 拿级联闭包对账；唯一的例外
 * `runtime_session_leases` 与理由记在那里）。`review_comments` 是**两跳**级联后代（`review_comments` → `doc_versions` → `tasks`），
 * 按 doc_version id 归属回到 task 维度；`collaboration_gate_artifacts` 同理按 operation id。
 * lineage 表是软引用，必须按每一种可能的 task / effect 锚各查一遍（RFC-328 D12）。
 *
 * 键序进 manifest 的 `rows`，`rows` 又进 digest —— **不要重排**。
 *
 * RFC-665：`recovery_events` 归 system-operations，这一段经端口在同一个快照事务上读（语句原样搬过去，分块不变）。
 */
export function createTaskArchiveTaskSectionReader(
  recoveryEvents: TaskRecoveryEventRowsFactory,
): TaskArchiveTaskSectionReader {
  return {
    async load(db, taskIds): Promise<TaskArchiveTaskSection> {
      const byTask = <T>(load: (ids: string[]) => Promise<T[]>) => chunkedAll(taskIds, load)
      const hostedBindings = await byTask(async (ids) => {
        const { hostedExecutionBindings } = tablesOf(db)
        return await db
          .select()
          .from(hostedExecutionBindings)
          .where(inArray(hostedExecutionBindings.taskId, ids))
      })
      const hostedExecutionIds = hostedBindings.map((row) => row.executionId)
      const effectRows = await byTask(async (ids) => {
        const { taskExecutionEffects } = tablesOf(db)
        return await db
          .select()
          .from(taskExecutionEffects)
          .where(inArray(taskExecutionEffects.taskId, ids))
      })
      const effectIds = effectRows.map((row) => row.id)
      const attemptRows = await chunkedAll(effectIds, async (ids) => {
        const { taskExecutionEffectAttempts } = tablesOf(db)
        return await db
          .select()
          .from(taskExecutionEffectAttempts)
          .where(inArray(taskExecutionEffectAttempts.effectId, ids))
      })
      const attemptIds = attemptRows.map((row) => row.id)
      const lineage = new Map<
        string,
        PersistenceTables['taskExecutionLineageOperationRecords']['$inferSelect']
      >()
      for (const row of await byTask(async (ids) => {
        const { taskExecutionLineageOperationRecords } = tablesOf(db)
        return await db
          .select()
          .from(taskExecutionLineageOperationRecords)
          .where(
            or(
              inArray(taskExecutionLineageOperationRecords.rootAnchorTaskId, ids),
              inArray(taskExecutionLineageOperationRecords.ancestorAnchorTaskId, ids),
              inArray(taskExecutionLineageOperationRecords.currentAnchorTaskId, ids),
              inArray(taskExecutionLineageOperationRecords.sourceTaskId, ids),
            ),
          )
      })) {
        lineage.set(row.id, row)
      }
      for (const row of await chunkedAll(effectIds, async (ids) => {
        const { taskExecutionLineageOperationRecords } = tablesOf(db)
        return await db
          .select()
          .from(taskExecutionLineageOperationRecords)
          .where(inArray(taskExecutionLineageOperationRecords.sourceEffectId, ids))
      })) {
        lineage.set(row.id, row)
      }

      return {
        owner: 'T',
        rows: {
          tasks: await byTask(async (ids) => {
            const { tasks } = tablesOf(db)
            return await db.select().from(tasks).where(inArray(tasks.id, ids))
          }),
          task_space_nodes: await byTask(async (ids) => {
            const { taskSpaceNodes } = tablesOf(db)
            return await db.select().from(taskSpaceNodes).where(inArray(taskSpaceNodes.taskId, ids))
          }),
          lifecycle_alerts: await byTask(async (ids) => {
            const { lifecycleAlerts } = tablesOf(db)
            return await db
              .select()
              .from(lifecycleAlerts)
              .where(inArray(lifecycleAlerts.taskId, ids))
          }),
          recovery_events: await byTask(async (ids) => [
            ...(await recoveryEvents(db).listForTasks(ids)),
          ]),
          workgroup_task_state: await byTask(async (ids) => {
            const { workgroupTaskState } = tablesOf(db)
            return await db
              .select()
              .from(workgroupTaskState)
              .where(inArray(workgroupTaskState.taskId, ids))
          }),
          workgroup_assignments: await byTask(async (ids) => {
            const { workgroupAssignments } = tablesOf(db)
            return await db
              .select()
              .from(workgroupAssignments)
              .where(inArray(workgroupAssignments.taskId, ids))
          }),
          workgroup_messages: await byTask(async (ids) => {
            const { workgroupMessages } = tablesOf(db)
            return await db
              .select()
              .from(workgroupMessages)
              .where(inArray(workgroupMessages.taskId, ids))
          }),
          workgroup_member_cursors: await byTask(async (ids) => {
            const { workgroupMemberCursors } = tablesOf(db)
            return await db
              .select()
              .from(workgroupMemberCursors)
              .where(inArray(workgroupMemberCursors.taskId, ids))
          }),
          task_execution_owners: await byTask(async (ids) => {
            const { taskExecutionOwners } = tablesOf(db)
            return await db
              .select()
              .from(taskExecutionOwners)
              .where(inArray(taskExecutionOwners.taskId, ids))
          }),
          task_execution_intents: await byTask(async (ids) => {
            const { taskExecutionIntents } = tablesOf(db)
            return await db
              .select()
              .from(taskExecutionIntents)
              .where(inArray(taskExecutionIntents.taskId, ids))
          }),
          task_execution_effects: effectRows,
          task_execution_effect_attempts: attemptRows,
          task_execution_effect_fences: await chunkedAll(attemptIds, async (ids) => {
            const { taskExecutionEffectFences } = tablesOf(db)
            return await db
              .select()
              .from(taskExecutionEffectFences)
              .where(inArray(taskExecutionEffectFences.effectAttemptId, ids))
          }),
          task_execution_lineage_operation_records: [...lineage.values()].sort((left, right) =>
            left.id.localeCompare(right.id),
          ),
          hosted_task_artifacts: await byTask(async (ids) => {
            const { hostedTaskArtifacts } = tablesOf(db)
            return await db
              .select()
              .from(hostedTaskArtifacts)
              .where(inArray(hostedTaskArtifacts.taskId, ids))
          }),
          hosted_execution_bindings: hostedBindings,
          hosted_execution_events: await chunkedAll(hostedExecutionIds, async (ids) => {
            const { hostedExecutionEvents } = tablesOf(db)
            return await db
              .select()
              .from(hostedExecutionEvents)
              .where(inArray(hostedExecutionEvents.executionId, ids))
          }),
          task_definitions: await byTask(async (ids) => {
            const { taskDefinitions } = tablesOf(db)
            return await db
              .select()
              .from(taskDefinitions)
              .where(inArray(taskDefinitions.taskId, ids))
          }),
          task_launch_contexts: await byTask(async (ids) => {
            const { taskLaunchContexts } = tablesOf(db)
            return await db
              .select()
              .from(taskLaunchContexts)
              .where(inArray(taskLaunchContexts.taskId, ids))
          }),
          task_workspaces: await byTask(async (ids) => {
            const { taskWorkspaces } = tablesOf(db)
            return await db.select().from(taskWorkspaces).where(inArray(taskWorkspaces.taskId, ids))
          }),
          task_repository_mounts: await byTask(async (ids) => {
            const { taskRepositoryMounts } = tablesOf(db)
            return await db
              .select()
              .from(taskRepositoryMounts)
              .where(inArray(taskRepositoryMounts.taskId, ids))
          }),
          task_execution_generations: await byTask(async (ids) => {
            const { taskExecutionGenerations } = tablesOf(db)
            return await db
              .select()
              .from(taskExecutionGenerations)
              .where(inArray(taskExecutionGenerations.taskId, ids))
          }),
        },
      }
    },
  }
}

/** N owns the complete run section; caller supplies one snapshot for every owner section. */
export function createTaskArchiveNodeRunSectionReader(): TaskArchiveNodeRunSectionReader {
  return {
    async load(tx, taskIds) {
      const runRows = await chunkedAll(taskIds, async (ids) => {
        const { nodeRuns } = tablesOf(tx)
        return tx.select().from(nodeRuns).where(inArray(nodeRuns.taskId, ids))
      })
      const runIds = runRows.map((run) => run.id)
      const legacyEvidence = await chunkedAll(taskIds, async (ids) => {
        const { executionLegacyEvidence } = tablesOf(tx)
        return tx
          .select()
          .from(executionLegacyEvidence)
          .where(inArray(executionLegacyEvidence.taskId, ids))
      })
      const evidenceByRun = new Map(
        legacyEvidence
          .filter((row) => row.recordKind === 'node-run')
          .map((row) => [row.recordId, row]),
      )
      for (const run of runRows) {
        const source = await readNodeRunLegacyEvidence(run, evidenceByRun.get(run.id) ?? null, {
          read: (ref) => readDatabaseContent(tx, ref),
        })
        projectNodeRunDisplayValues(
          { retryIndex: run.attemptIndex, scopePath: run.scopePath },
          source,
          run.id,
        )
      }
      return {
        owner: 'N',
        rows: {
          node_runs: runRows,
          node_run_configs: await chunkedAll(runIds, async (ids) => {
            const { nodeRunConfigs } = tablesOf(tx)
            return tx.select().from(nodeRunConfigs).where(inArray(nodeRunConfigs.nodeRunId, ids))
          }),
          node_run_runtime_states: await chunkedAll(runIds, async (ids) => {
            const { nodeRunRuntimeStates } = tablesOf(tx)
            return tx
              .select()
              .from(nodeRunRuntimeStates)
              .where(inArray(nodeRunRuntimeStates.nodeRunId, ids))
          }),
          node_run_results: await chunkedAll(runIds, async (ids) => {
            const { nodeRunResults } = tablesOf(tx)
            return tx.select().from(nodeRunResults).where(inArray(nodeRunResults.nodeRunId, ids))
          }),
          node_run_inputs: await chunkedAll(taskIds, async (ids) => {
            const { nodeRunInputs } = tablesOf(tx)
            return tx.select().from(nodeRunInputs).where(inArray(nodeRunInputs.taskId, ids))
          }),
          node_run_selections: await chunkedAll(taskIds, async (ids) => {
            const { nodeRunSelections } = tablesOf(tx)
            return tx.select().from(nodeRunSelections).where(inArray(nodeRunSelections.taskId, ids))
          }),
          node_run_repo_checkpoints: await chunkedAll(taskIds, async (ids) => {
            const { nodeRunRepoCheckpoints } = tablesOf(tx)
            return tx
              .select()
              .from(nodeRunRepoCheckpoints)
              .where(inArray(nodeRunRepoCheckpoints.taskId, ids))
          }),
          node_run_outputs: await chunkedAll(runIds, async (ids) => {
            const { nodeRunOutputs } = tablesOf(tx)
            return tx.select().from(nodeRunOutputs).where(inArray(nodeRunOutputs.nodeRunId, ids))
          }),
          node_run_events: await chunkedAll(runIds, async (ids) => {
            const { nodeRunEvents } = tablesOf(tx)
            return tx.select().from(nodeRunEvents).where(inArray(nodeRunEvents.nodeRunId, ids))
          }),
          node_run_seq_allocations: await chunkedAll(taskIds, async (ids) => {
            const { nodeRunSeqAllocations } = tablesOf(tx)
            return tx
              .select()
              .from(nodeRunSeqAllocations)
              .where(inArray(nodeRunSeqAllocations.taskId, ids))
          }),
          execution_legacy_evidence: legacyEvidence,
          node_execution_event_sources: await chunkedAll(runIds, async (ids) => {
            const { nodeExecutionEventSources } = tablesOf(tx)
            return tx
              .select()
              .from(nodeExecutionEventSources)
              .where(inArray(nodeExecutionEventSources.nodeRunId, ids))
          }),
        },
      }
    },
  }
}

async function loadArchiveRows(
  db: PersistenceDb,
  readers: ArchiveSectionReaders,
  taskIds: readonly string[],
): Promise<Readonly<Record<string, readonly unknown[]>>> {
  const task = await readers.task.load(db, taskIds)
  const runs = await createTaskArchiveNodeRunSectionReader().load(db, taskIds)
  const collaborationSection = await readers.collaboration.load(db, taskIds)
  const sections = { task, nodeRuns: runs, collaboration: collaborationSection }
  const rows: Record<string, readonly unknown[]> = {}
  for (const section of ['task', 'nodeRuns', 'collaboration'] as const) {
    const owned: Readonly<Record<string, readonly unknown[]>> = sections[section].rows
    for (const table of Object.keys(TASK_ARCHIVE_V3_TABLES[section])) rows[table] = owned[table]!
  }
  rows.clarify_disposition_evidence = collaborationSection.dispositionEvidence ?? []
  return rows
}

/**
 * 删库：一笔事务、认领的事务内 CAS 与删除同生共死。
 *
 * `claim` 是入参、返回新 revision，因此整笔重放（PG 的 40001 序列化失败重放 / SQLite 的写者争用
 * 重试）每次都从同一个 revision 起算。
 */
async function finalizeDatabase(
  db: PersistenceDb,
  collaboration: TaskArchiveCollaborationSectionsPort,
  rootTaskId: string,
  taskIds: readonly string[],
  claim: TerminalMaintenanceClaim,
  now: number,
  observation?: TaskArchiveObservationPort,
): Promise<TerminalMaintenanceClaim> {
  return await databaseSessionFor(db).serializable(async (tx) => {
    await assertTerminalMaintenanceClaimTx(tx, { claim, expectedState: 'io-complete' })
    const currentIds = (await collectTree(tx, rootTaskId)).sort()
    const expectedIds = [...taskIds].sort()
    if (JSON.stringify(currentIds) !== JSON.stringify(expectedIds)) {
      throw new Error(`archive task tree changed after claim '${claim.claimId}'`)
    }
    await lockTaskAggregateRoots(tx, expectedIds)
    // RFC-633 §7.3：归档后照常计入——投影行是这棵树仅剩的统计记录，与删库同一笔事务写下「已归档」。
    await observation?.markArchivedInTx(tx, expectedIds)
    const publications = createContentPublicationLedger(tx)
    for (const taskId of expectedIds)
      for (const owner of ['node-run-output', 'node-run-prompt'])
        await publications.release(tx, { owner, scope: taskId }, now)
    for (let offset = 0; offset < expectedIds.length; offset += SQL_IN_CHUNK) {
      const chunk = expectedIds.slice(offset, offset + SQL_IN_CHUNK)
      const { tasks } = tablesOf(tx)
      // `task_feedback` 不是 FK 级联后代，由 collaboration 显式先删（RFC-654）；`tasks` 的删除带走其余级联族。
      await collaboration.deleteFeedback(tx, chunk)
      await tx.delete(tasks).where(inArray(tasks.id, chunk))
    }
    return await transitionTerminalMaintenanceClaimTx(tx, { claim, to: 'db-finalized', now })
  })
}

/**
 * 导出并收尾一棵**已认领**的树。重放同一条耐久认领时，崩溃前已经挪走的 runs / logs 目录原样
 * 保留，只重建可复现的 DB JSONL。
 */
async function archiveClaimed(
  db: PersistenceDb,
  readers: ArchiveSectionReaders,
  maintenance: TerminalMaintenanceStore,
  rootTaskId: string,
  taskIds: readonly string[],
  initialClaim: TerminalMaintenanceClaim,
  options: ArchiveOptions,
  content: TaskArchiveContentPort,
): Promise<ArchivedTaskTreeReceipt> {
  const now = options.now ?? Date.now()
  const tmpDir = content.resolve(options.archiveDir, `.tmp-${rootTaskId}`)
  const finalDir = content.resolve(options.archiveDir, rootTaskId)
  if (await content.exists(finalDir)) {
    throw new Error(`archive destination already exists for task '${rootTaskId}'`)
  }
  await content.remove(content.resolve(tmpDir, 'db'), true)
  await content.remove(content.resolve(tmpDir, 'manifest.json'))
  await content.createDirectory(content.resolve(tmpDir, 'db'))

  const { rows, claimRow, memberRows } = await databaseSessionFor(db).snapshotRead(async (tx) => {
    const rows = await loadArchiveRows(tx, readers, taskIds)
    const { taskExecutionMaintenanceClaims: claims, taskExecutionMaintenanceMembers: members } =
      tablesOf(tx)
    const [claimRow] = await tx
      .select()
      .from(claims)
      .where(eq(claims.id, initialClaim.claimId))
      .limit(1)
    if (claimRow === undefined)
      throw new Error(`archive claim '${initialClaim.claimId}' disappeared`)
    const memberRows = await tx
      .select()
      .from(members)
      .where(eq(members.claimId, initialClaim.claimId))
      .orderBy(asc(members.taskId))
    return { rows, claimRow, memberRows }
  })
  const counts: Record<string, number> = {}
  const tableDigests: Record<string, string> = {}
  for (const [name, tableRows] of Object.entries(rows)) {
    const written = await writeJsonl(
      content,
      content.resolve(tmpDir, 'db', `${name}.jsonl`),
      tableRows,
    )
    counts[name] = written.count
    tableDigests[name] = written.digest
  }
  // runs / logs 整体**挪入**（而不是复制+删除：大目录复制会把归档变成一次长 IO）。
  for (const [kind, root] of [
    ['runs', options.runsDir],
    ['logs', options.logsDir],
  ] as const) {
    let moved = 0
    for (const taskId of taskIds) {
      const source = content.resolve(root, taskId)
      const destination = content.resolve(tmpDir, kind, taskId)
      if (await content.exists(destination)) {
        moved += 1
        continue
      }
      if (!(await content.exists(source))) continue
      await content.createDirectory(content.resolve(tmpDir, kind))
      await content.move(source, destination)
      moved += 1
    }
    counts[`${kind}_dirs`] = moved
  }

  const manifest = {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    rootTaskId,
    taskIds,
    exportedAt: new Date(now).toISOString(),
    sections: taskArchiveV3Sections(),
    rows: counts,
    tableDigests,
    terminalMaintenance: { claim: claimRow, members: memberRows },
  }
  await content.writeText(
    content.resolve(tmpDir, 'manifest.json'),
    JSON.stringify({ ...manifest, digest: taskArchiveManifestDigest(manifest) }, null, 2),
  )
  // 全部落盘成功后才 rename；rename 之后库里的行才允许删。
  await content.move(tmpDir, finalDir)

  const ioClaim = await maintenance.transition({ claim: initialClaim, to: 'io-complete', now })
  const finalized = await finalizeDatabase(
    db,
    readers.collaboration,
    rootTaskId,
    taskIds,
    ioClaim,
    now,
    options.observation,
  )
  // The rows are gone: release what the store keeps per task (a hosted task's
  // volume). Before completing the claim, so a crash repeats it on recovery.
  await content.releaseTaskStorage(taskIds)
  await maintenance.complete({ claim: finalized, now })

  log.info('archived task tree', { rootTaskId, tasks: taskIds.length, dir: finalDir })
  return { rootTaskId, taskIds: [...taskIds], rows: counts, dir: finalDir }
}

/**
 * 归档一棵树。maintenance claim 在任何 mkdir / rename 之前提交；任一步失败都保留 exact claim 与
 * cleanup plan，boot / sweeper 可从同一 revision 继续。
 *
 * 定时保留扫描与操作者手动归档共用同一份导出实现，但各留一个耐久的权威：恢复 / 审计据此说清
 * 这棵树因为什么离开了在线库。
 */
async function archiveTree(
  db: PersistenceDb,
  readers: ArchiveSectionReaders,
  maintenance: TerminalMaintenanceStore,
  rootTaskId: string,
  options: ArchiveOptions,
  content: TaskArchiveContentPort,
): Promise<ArchivedTaskTreeReceipt> {
  const members = await maintenance.snapshotTree(rootTaskId)
  const taskIds = members.map((member) => member.taskId)
  const claim = await maintenance.claim({
    rootTaskId,
    operation: options.source === 'manual' ? 'archive' : 'retention',
    members,
    cleanupPlanJson: JSON.stringify({
      v: 2,
      rootTaskId,
      archiveRoot: options.archiveDir,
      runsRoot: options.runsDir,
      logsRoot: options.logsDir,
    }),
    now: options.now,
  })
  return await archiveClaimed(
    db,
    readers,
    maintenance,
    rootTaskId,
    taskIds,
    claim,
    options,
    content,
  )
}

interface ArchiveCleanupPlanV2 {
  readonly v: 2
  readonly rootTaskId: string
  readonly archiveRoot: string
  readonly runsRoot: string
  readonly logsRoot: string
}

function parseArchiveCleanupPlan(value: string): ArchiveCleanupPlanV2 | null {
  try {
    const parsed = JSON.parse(value) as Partial<ArchiveCleanupPlanV2>
    return parsed.v === 2 &&
      typeof parsed.rootTaskId === 'string' &&
      typeof parsed.archiveRoot === 'string' &&
      typeof parsed.runsRoot === 'string' &&
      typeof parsed.logsRoot === 'string'
      ? (parsed as ArchiveCleanupPlanV2)
      : null
  } catch {
    return null
  }
}

type RecoverableArchive = Awaited<ReturnType<TerminalMaintenanceStore['listRecoverable']>>[number]

/**
 * 续做崩溃留下的 RFC-328 耐久归档认领。一条认领做不下去不挡别的（RFC-747）：它留着，下一次再续；
 * 第一条做不下去的写进 `failure`。
 */
async function recoverClaimedArchives(
  db: PersistenceDb,
  readers: ArchiveSectionReaders,
  maintenance: TerminalMaintenanceStore,
  options: ArchiveOptions,
  content: TaskArchiveContentPort,
): Promise<{
  readonly promoted: readonly string[]
  readonly claimedRoots: ReadonlySet<string>
  readonly failure?: MaintenancePieceFailure
}> {
  const promoted: string[] = []
  const claimedRoots = new Set<string>()
  let failure: MaintenancePieceFailure | undefined
  const recoverable = [
    ...(await maintenance.listRecoverable({ operation: 'archive' })),
    ...(await maintenance.listRecoverable({ operation: 'retention' })),
  ]
  for (const item of recoverable) {
    claimedRoots.add(item.rootTaskId)
    try {
      if (await recoverClaimedArchive(db, readers, maintenance, item, options, content))
        promoted.push(item.rootTaskId)
    } catch (error) {
      log.warn('archive recovery failed; the claim is kept for the next run', {
        rootTaskId: item.rootTaskId,
        claimId: item.claim.claimId,
        error: error instanceof Error ? error.message : String(error),
      })
      if (!isTerminalMaintenanceConflict(error))
        failure ??= maintenancePieceFailure(item.rootTaskId, error)
    }
  }
  return { promoted, claimedRoots, failure }
}

/**
 * 续做一条认领，答这棵树的归档目录是不是这一次放上去的。**认领里冻结的 cleanupPlan 是归档根的唯一权威**：
 * plan 读不出来、或它记的 archiveRoot 与本次恢复的根不同，这条认领就不归本次恢复管——直接跳过，
 * 不改它的状态（判据缺口 10 的强侧行为）。
 */
async function recoverClaimedArchive(
  db: PersistenceDb,
  readers: ArchiveSectionReaders,
  maintenance: TerminalMaintenanceStore,
  item: RecoverableArchive,
  options: ArchiveOptions,
  content: TaskArchiveContentPort,
): Promise<boolean> {
  const plan = parseArchiveCleanupPlan(item.cleanupPlanJson)
  if (plan === null || plan.archiveRoot !== options.archiveDir) return false
  const claimOptions: ArchiveOptions = {
    ...options,
    archiveDir: plan.archiveRoot,
    runsDir: plan.runsRoot,
    logsDir: plan.logsRoot,
  }
  let claim = item.claim
  let state = item.state
  let promoted = false
  const tmpDir = content.resolve(plan.archiveRoot, `.tmp-${item.rootTaskId}`)
  const finalDir = content.resolve(plan.archiveRoot, item.rootTaskId)
  const { tasks } = tablesOf(db)
  const rootRows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, item.rootTaskId))
    .limit(1)
  const rootExists = rootRows[0] !== undefined
  const members = item.members.map((member) => member.taskId)

  if (state === 'recovery-required') {
    if (await content.exists(finalDir)) {
      claim = await maintenance.transition({
        claim,
        to: rootExists ? 'io-complete' : 'db-finalized',
      })
      state = rootExists ? 'io-complete' : 'db-finalized'
    } else if (rootExists) {
      claim = await maintenance.transition({ claim, to: 'claimed' })
      state = 'claimed'
    } else {
      return false
    }
  }
  if (state === 'claimed' && !(await content.exists(finalDir))) {
    if (!rootExists) return false
    await archiveClaimed(
      db,
      readers,
      maintenance,
      item.rootTaskId,
      members,
      claim,
      claimOptions,
      content,
    )
    return true
  }
  if (state === 'claimed') {
    claim = await maintenance.transition({ claim, to: 'io-complete' })
    state = 'io-complete'
  }
  if (state === 'io-complete') {
    // 崩在 rename 与删库之间时 tmp 里已有完整 manifest，提升为正式目录。
    if (
      !(await content.exists(finalDir)) &&
      (await content.exists(content.resolve(tmpDir, 'manifest.json')))
    ) {
      await content.move(tmpDir, finalDir)
      promoted = true
    }
    if (!(await content.exists(finalDir))) {
      await maintenance.transition({ claim, to: 'recovery-required' })
      return promoted
    }
    claim = rootExists
      ? await finalizeDatabase(
          db,
          readers.collaboration,
          item.rootTaskId,
          members,
          claim,
          Date.now(),
          options.observation,
        )
      : await maintenance.transition({ claim, to: 'db-finalized' })
    state = 'db-finalized'
  }
  if (state === 'db-finalized' || state === 'cleanup-pending') {
    if (!(await content.exists(finalDir))) {
      await maintenance.transition({ claim, to: 'recovery-required' })
      return promoted
    }
    await content.releaseTaskStorage(members)
    await maintenance.complete({ claim })
  }
  return promoted
}

/**
 * 写一行归档审计。**不进任务级联族**（见 schema 注释）：被记录的任务行马上就要被删掉，审计必须
 * 活得比它们久，否则「谁归档了多少」随归档一起消失。
 */
async function writeArchiveAudit(
  db: PersistenceDb,
  row: {
    readonly source: 'sweep' | 'manual'
    readonly actorUserId: string | null
    readonly retentionDays: number
    readonly archived: readonly ArchivedTaskTreeReceipt[]
    readonly skipped: number
    readonly now: number
  },
): Promise<void> {
  const { taskArchiveAudit } = tablesOf(db)
  await insertOne(db, taskArchiveAudit, {
    id: ulid(),
    source: row.source,
    actorUserId: row.actorUserId,
    retentionDays: row.retentionDays,
    treeCount: row.archived.length,
    taskCount: row.archived.reduce((sum, tree) => sum + tree.taskIds.length, 0),
    skippedCount: row.skipped,
    rootTaskIdsJson: JSON.stringify(row.archived.map((tree) => tree.rootTaskId)),
    createdAt: row.now,
  })
}

async function archiveCandidates(
  db: PersistenceDb,
  readers: ArchiveSectionReaders,
  maintenance: TerminalMaintenanceStore,
  candidates: readonly TreeCandidate[],
  options: ArchiveOptions,
  content: TaskArchiveContentPort,
): Promise<TaskArchiveSweepReceipt> {
  const archived: ArchivedTaskTreeReceipt[] = []
  let skipped = 0
  let failure: MaintenancePieceFailure | undefined
  for (const candidate of candidates) {
    try {
      archived.push(
        await archiveTree(db, readers, maintenance, candidate.rootTaskId, options, content),
      )
    } catch (error) {
      // 落盘失败（磁盘满 / 权限）⇒ 库内不删，留待下一轮；不阻塞其它树。
      skipped += 1
      log.warn('archive failed; database left intact', {
        rootTaskId: candidate.rootTaskId,
        error: error instanceof Error ? error.message : String(error),
      })
      if (!isTerminalMaintenanceConflict(error))
        failure ??= maintenancePieceFailure(candidate.rootTaskId, error)
    }
  }
  return { archived, skipped, failure }
}

/**
 * 终态任务树归档出库：一份实现，SQLite / PostgreSQL 共用。
 *
 * RFC-633 §7.3：`observation` 是运行观测统计投影的那一半（维护 Worker、手动归档、预览三处都接）：
 * 挑选时去掉统计尚不是当前的树（预览只读、不置标记），删库的事务里写「已归档」。缺席时行为与此前逐字相同。
 */
export function createTaskArchiveContentCoordinator(
  db: PersistenceDb,
  collaboration: TaskArchiveCollaborationSectionsPort,
  /** RFC-665: system operations' recovery event rows (the task section's `recovery_events`), required. */
  recoveryEvents: TaskRecoveryEventRowsFactory,
  content: TaskArchiveContentPort,
  observation?: TaskArchiveObservationPort,
): TaskArchiveMaintenanceCommand {
  const maintenance: TerminalMaintenanceStore = new DrizzleTerminalMaintenancePersistence(db)
  const readers: ArchiveSectionReaders = Object.freeze({
    task: createTaskArchiveTaskSectionReader(recoveryEvents),
    collaboration,
  })
  const readiness = (preview: boolean): ArchiveReadiness | undefined =>
    observation === undefined ? undefined : { observation, preview }
  const withObservation = observation === undefined ? {} : { observation }
  return Object.freeze({
    /** 一轮归档扫描。默认关闭；`enabled=false` 或 `retentionDays<=0` 直接返回。 */
    async runSweep(
      config: TaskArchiveConfig,
      options: TaskArchiveMaintenanceOptions,
    ): Promise<TaskArchiveSweepReceipt> {
      if (!config.enabled || config.retentionDays <= 0) return { archived: [], skipped: 0 }
      const now = options.now ?? Date.now()
      const effective = { ...options, now, source: 'sweep' as const, ...withObservation }
      const recovered = await recoverClaimedArchives(db, readers, maintenance, effective, content)
      const candidates = await findArchivableTrees(
        db,
        now - config.retentionDays * 86_400_000,
        config.maxTreesPerSweep ?? 50,
        readiness(false),
      )
      const { archived, skipped, failure } = await archiveCandidates(
        db,
        readers,
        maintenance,
        candidates,
        effective,
        content,
      )
      // hourly sweeper 只在真动了数据时写审计，否则默认开启后每小时一行空审计会把这张表撑成噪音。
      if (archived.length > 0 || skipped > 0) {
        await writeArchiveAudit(db, {
          source: 'sweep',
          actorUserId: null,
          retentionDays: config.retentionDays,
          archived,
          skipped,
          now,
        })
      }
      return { archived, skipped, failure: recovered.failure ?? failure }
    },
    /** 供 CLI / admin API 使用：按条件预览可归档的树，不动任何数据。 */
    async preview(
      input: Parameters<TaskArchiveMaintenanceCommand['preview']>[0],
    ): Promise<readonly TaskArchivePreviewTree[]> {
      if (input.retentionDays <= 0) return []
      const now = input.now ?? Date.now()
      const candidates = await findArchivableTrees(
        db,
        now - input.retentionDays * 86_400_000,
        input.maxTrees,
        // 预览是演练：同一个判定，但不置 archive 标记。
        readiness(true),
      )
      return candidates.map((candidate) => ({
        rootTaskId: candidate.rootTaskId,
        taskCount: candidate.taskIds.length,
        lastFinishedAt: candidate.lastFinishedAt,
      }))
    },
    /**
     * 手动批量归档（admin API / 设置页维护区）。与 sweeper 走同一条管线，区别只有两点：
     * **忽略 `enabled` 开关**（手动入口的意义就是开关关着也能清一次）、审计行 source='manual'
     * 且带操作者——而且**每次都留痕**（哪怕一棵树都没归档：「某人在某时对全库执行了一次归档」
     * 本身就是要留的事实；dry-run 预览不走这里，自然也不写）。
     */
    async runManual(
      input: TaskArchiveManualRequest,
      options: TaskArchiveMaintenanceOptions,
    ): Promise<TaskArchiveSweepReceipt> {
      const now = input.now ?? options.now ?? Date.now()
      const effective = { ...options, now, source: 'manual' as const, ...withObservation }
      await recoverClaimedArchives(db, readers, maintenance, effective, content)
      const candidates = await findArchivableTrees(
        db,
        now - input.retentionDays * 86_400_000,
        input.maxTrees,
        readiness(false),
      )
      const { archived, skipped } = await archiveCandidates(
        db,
        readers,
        maintenance,
        candidates,
        effective,
        content,
      )
      await writeArchiveAudit(db, {
        source: 'manual',
        actorUserId: input.actorUserId,
        retentionDays: input.retentionDays,
        archived,
        skipped,
        now,
      })
      return { archived, skipped }
    },
    /** boot 时续做崩溃留下的 archive / retention 认领，再按同一份规则收尾 `.tmp-*` 残留。 */
    async recover(options: TaskArchiveMaintenanceOptions): Promise<TaskArchiveRecoveryReceipt> {
      const claims = await recoverClaimedArchives(
        db,
        readers,
        maintenance,
        { ...options, ...withObservation },
        content,
      )
      const swept = await sweepArchiveTempDirectories({
        content,
        archiveRoot: options.archiveDir,
        runsDir: options.runsDir,
        logsDir: options.logsDir,
        claimedRoots: claims.claimedRoots,
        taskExists: async (taskId) => {
          const { tasks } = tablesOf(db)
          return (
            (
              await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).limit(1)
            )[0] !== undefined
          )
        },
      })
      const promoted = [...claims.promoted, ...swept.promoted]
      const discarded = [...swept.discarded]
      if (promoted.length > 0 || discarded.length > 0) {
        log.info('recovered interrupted archives', { promoted, discarded })
      }
      return { promoted, discarded }
    },
  })
}
