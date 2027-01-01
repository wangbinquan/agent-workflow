import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
// RFC-359 W4-D19c —— 工作组回合的测试驱动入口。
//
// 合一之前这些套件直接调 legacy engine 的 `runWorkgroupEngine`——也就是说它们锁的是**那一份**
// 实现，而生产上 PostgreSQL 跑的是另一份（中立的 `workgroupTurnsDriver`），后者几乎没有行为覆盖。
// 这个 shim 保持 `runWorkgroupEngine` 的调用形状（db + taskId + log + hooks），把它接到两个 provider
// 真正在跑的那条路上，于是同一批断言在两个引擎上各跑一遍。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import { createWorkgroupClarifyAskGate } from '@/modules/collaboration/composition'
import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { composeWorkgroupTurnsOperations } from '@/modules/task-execution/composition/workgroupTurns'
import { composeWorkgroupHostLedgerParticipantFactory } from '@/modules/task-execution/composition/workgroupHostLedger'
import { publishNodeStatus } from '@/modules/task-execution/infrastructure/nodeStatusEvents'
import { createWorkgroupTurnsPersistence } from '@/modules/task-execution/infrastructure/workgroupTurnsPersistence'
import type { TaskRealtimeTopic } from '@/modules/task-execution/infrastructure/realtimeTopics'
import { testTaskRealtimeTopic } from './realtimeTopics'
import type { NodeRunStatus } from '@agent-workflow/shared'
import type {
  WorkgroupTurnHostRequest,
  WorkgroupTurnHostResult,
  WorkgroupTurnLogger,
  WorkgroupTurnsOutcome,
} from '@/modules/task-execution/application/ports/workgroupTurnsOperations'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

/** For hosts whose runs all end within one drive: an earlier drive has left no answer behind. */
export const noEarlierAnswers = {
  finishedTurn: (nodeRunId: string): Promise<never> =>
    Promise.reject(new Error(`no earlier drive has ended the run ${nodeRunId}`)),
}

/** What the production host answers (`workgroupEngineSupport`), read from the same rows. */
export const questionsOf = (db: PersistenceDb, taskId: string) => {
  const reads = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
  return {
    unsentQuestions: () => reads.loadUnsentQuestions(taskId),
    owesAnswer: async (nodeId: string): Promise<boolean> =>
      (await reads.loadQuestionTargets(taskId)).owed.has(nodeId),
  }
}

export interface WorkgroupTurnsTestHooks {
  runHostNode: (request: WorkgroupTurnHostRequest) => Promise<WorkgroupTurnHostResult>
  finishedTurn?: (nodeRunId: string) => Promise<WorkgroupTurnHostResult>
  broadcastNodeStatus?: (nodeRunId: string, nodeId: string, status: string) => void
  getCanonicalFilesChanged?: () => Promise<number>
}

/** 两个 provider 都用的回合操作；装配与两个 bootstrap 完全同一条。 */
export function composeTestWorkgroupTurns(db: PersistenceDb) {
  return composeWorkgroupTurnsOperations(
    db,
    composeWorkgroupHostLedgerParticipantFactory({
      collaboration: composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
    }),
    createWorkgroupClarifyAskGate(db, taskExecutionParticipants),
    createAgentExecutionQueries,
  )
}

/** The store those operations work on, for a suite that reads it as they do or steps in between two of its reads. */
export const composeTestWorkgroupTurnsPersistence = (db: PersistenceDb) =>
  createWorkgroupTurnsPersistence({
    db,
    createAgentExecutionQueries,
    hostLedgerFactory: composeWorkgroupHostLedgerParticipantFactory({
      collaboration: composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
    }),
    clarifyAskGate: createWorkgroupClarifyAskGate(db, taskExecutionParticipants),
  })

/** 与 legacy `runWorkgroupEngine(args)` 同形的调用面，跑的是中立回合驱动。 */
export async function runWorkgroupTurns(args: {
  db: PersistenceDb
  taskId: string
  log: WorkgroupTurnLogger
  signal?: AbortSignal
  hooks: WorkgroupTurnsTestHooks
  /** RFC-669: the task topic the default broadcast publishes on (a case that reads the frames passes its own). */
  realtime?: TaskRealtimeTopic
}): Promise<WorkgroupTurnsOutcome> {
  const realtime = args.realtime ?? testTaskRealtimeTopic()
  return await composeTestWorkgroupTurns(args.db).drive({
    taskId: args.taskId,
    log: args.log,
    ...(args.signal === undefined ? {} : { signal: args.signal }),
    host: {
      runHost: (request) => args.hooks.runHostNode(request),
      finishedTurn: args.hooks.finishedTurn ?? noEarlierAnswers.finishedTurn,
      ...questionsOf(args.db, args.taskId),
      // 默认接的是**生产**那一条广播（`buildNodeExecutionWorkgroupHooks` 用的同一个函数）：
      // 合一前 legacy 引擎自己直连 `taskBroadcaster`，套件不给这个 hook 也能收到帧；中立驱动把
      // 广播收成了宿主的可选能力，测试要照生产形态接上，断言才还锁得住「每次真 mint 一帧 pending」。
      // RFC-669：发到交入的 task 主题（生产上是驱动选项里应用的那一个）。
      broadcastNodeStatus:
        args.hooks.broadcastNodeStatus ??
        ((nodeRunId, nodeId, status) =>
          publishNodeStatus(realtime, args.taskId, nodeRunId, nodeId, status as NodeRunStatus)),
      ...(args.hooks.getCanonicalFilesChanged === undefined
        ? {}
        : { getCanonicalFilesChanged: args.hooks.getCanonicalFilesChanged }),
    },
  })
}
