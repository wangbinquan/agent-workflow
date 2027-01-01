import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
// RFC-359 W1-T1（P0-7）—— task-DAG 调度器消费的 collaboration 投影：一份实现，两个引擎。
//
// 此前 `sqliteTaskDagCollaborationOperations.ts` 与 `postgresqlTaskDagCollaborationOperations.ts`
// 各一份；PostgreSQL 那份的 `autoDispatchDeferredQuestions` 委托给一个从未被 bind 的 holder，
// 生产上每次 tick 抛 `deferred-question-dispatcher-not-bound`（dual-provider-parity-audit P0-7）。
// 派发管线（RFC-689 起是 `application/questions/questionDispatch.ts`）已跑在 `DatabaseSession` 上，这里直接调用它。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  TaskDagCollaborationOperations,
  TaskDagUnsentQuestion,
} from '@/modules/task-execution/public/types'
import { effectiveTarget, entryShard } from '../domain/questionDispatchPlan'
import {
  loadOpenClarifyEvidence,
  loadParkEntries,
  loadRunsWaitingForAnswers,
} from './holdingQuestions'
import { partitionTaskDagParkTargets } from './taskDagCollaborationReads'

/**
 * An answer counts once it is sealed; a question given to another node, once its round is answered. Nobody is told the
 * answers of a round that was called off.
 */
async function loadUnsentQuestions(
  db: PersistenceDb,
  taskId: string,
): Promise<readonly TaskDagUnsentQuestion[]> {
  const { taskQuestions, clarifyRounds } = tablesOf(db)
  const rows = await db
    .select({
      sourceKind: taskQuestions.sourceKind,
      roleKind: taskQuestions.roleKind,
      originNodeRunId: taskQuestions.originNodeRunId,
      defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
      overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
      askingShardKey: clarifyRounds.askingShardKey,
    })
    .from(taskQuestions)
    .leftJoin(clarifyRounds, eq(taskQuestions.originNodeRunId, clarifyRounds.intermediaryNodeRunId))
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        isNull(taskQuestions.dispatchedAt),
        ne(taskQuestions.confirmation, 'confirmed'),
        or(
          eq(taskQuestions.sourceKind, 'manual'),
          and(
            isNotNull(taskQuestions.sealedAt),
            inArray(clarifyRounds.status, ['awaiting_human', 'answered']),
          ),
          and(eq(taskQuestions.roleKind, 'designer'), eq(clarifyRounds.status, 'answered')),
        ),
      ),
    )
  const shardByOrigin = new Map(rows.map((row) => [row.originNodeRunId, row.askingShardKey]))
  return rows.flatMap((row) => {
    const nodeId = effectiveTarget(row)
    return nodeId === null ? [] : [{ nodeId, shardKey: entryShard(row, shardByOrigin) }]
  })
}

async function loadQuestionTargets(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
): ReturnType<typeof partitionTaskDagParkTargets> {
  const entries = await loadParkEntries(db, taskId)
  if (entries.length === 0)
    return { parked: new Set(), queued: new Set(), owed: new Set(), untold: new Set() }

  const runs = await taskExecutionParticipants
    .createRunSelectionReader(db)
    .familyHistory(taskId, {})
  const outputRows =
    runs.length === 0
      ? []
      : await taskExecutionParticipants
          .createNodeOutputQueries(db)
          .runsWithOutput(runs.map((run) => run.id))
          .then((runIds) => [...runIds].map((nodeRunId) => ({ nodeRunId })))
          .then((rows) => rows.map((row) => ({ nodeRunId: row.nodeRunId })))
  return await partitionTaskDagParkTargets(
    entries,
    runs,
    new Set(outputRows.map((row) => row.nodeRunId)),
  )
}

export function createTaskDagCollaborationOperations(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): TaskDagCollaborationOperations {
  return Object.freeze({
    // 保留原动态 import（RFC-683：用例在 application，延后派发的依赖由 `clarify/autoDispatchStore.ts` 在根句柄上
    // 构造）。RFC-684 订正：这并不推迟载入——派发管线经 `composition.ts` → `clarifyContinuationConvergence.ts` 早在启动
    // 的静态闭包里。RFC-689（RFC-685 实现门 N1）：RFC-683 留下的两个顺序的延迟 import 收口为一个——静态绑定用例与依赖
    // 工厂的入口 `clarify/deferredDispatchEntry.ts`（只有入口本身在第一次节拍时载入）。
    autoDispatchDeferredQuestions: async (taskId: string, atWork: ReadonlySet<string>) => {
      const { dispatchDeferredQuestions } = await import('./clarify/deferredDispatchEntry')
      await dispatchDeferredQuestions({ db, taskExecutionParticipants }, taskId, atWork)
    },
    handBackDeferredQuestions: async (taskId: string) => {
      const { leaveDeferredQuestionsToAPerson } = await import('./clarify/deferredDispatchEntry')
      await leaveDeferredQuestionsToAPerson({ db, taskExecutionParticipants }, taskId)
    },
    dispatchQuestionsLeftBehind: async (taskId: string, nodeIds: ReadonlySet<string>) => {
      const { dispatchLeftBehindQuestions } = await import('./clarify/deferredDispatchEntry')
      return await dispatchLeftBehindQuestions({ db, taskExecutionParticipants }, taskId, nodeIds)
    },
    loadOpenClarifyEvidence: (taskId: string) => loadOpenClarifyEvidence(db, taskId),
    loadRunsWaitingForAnswers: (taskId: string) => loadRunsWaitingForAnswers(db, taskId),
    loadQuestionTargets: (taskId: string) =>
      loadQuestionTargets(db, taskExecutionParticipants, taskId),
    loadUnsentQuestions: (taskId: string) => loadUnsentQuestions(db, taskId),
  })
}
