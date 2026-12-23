import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import type { CollaborationTaskRolePolicy } from '../application/ports/collaborationTaskRolePolicy'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from '../composition/required-ports'
// RFC-359 W1-T2a（F-H2-1 之一）—— collaboration 的问题派发命令端口：一份实现，两个引擎。
//
// 此前只有 `createSqliteQuestionDispatchCommand`，且 PostgreSQL daemon 从未注入该端口，
// 路由一到 `requireQuestionDispatchCommand` 就 500。派发管线已跑在 `DatabaseSession` 上，这里对两个
// provider 都是同一段代码。
//
// RFC-689：派发的用例在 application（`application/questions/questionDispatch.ts`），依赖由
// `questions/questionDispatchStore.ts` 在根句柄上构造；这里照 HEAD 只延迟一个 import——静态绑定两者的入口
// `questions/questionDispatchEntry.ts`（RFC-685 实现门 N1：两个顺序的延迟 import 会让用例晚几个微任务轮次才开始）。
// 这处延迟并不推迟派发的载入（用例与依赖工厂经 `composition.ts` → `clarifyContinuationConvergence.ts` →
// `clarify/autoDispatchStore.ts` 早在启动的静态闭包里），只有入口本身在第一次派发时载入。

import type { Actor } from '../application/ports/actor'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CollaborationCommandContext } from '@/modules/collaboration/public/types'
import type { QuestionDispatchCommandPort } from '@/modules/collaboration/application/ports/questionDispatchCommand'
import type { TaskActorRole } from '@agent-workflow/shared'
import { createCollaborationCommandContext } from './collaborationCommandContext'

export function createQuestionDispatchCommand(
  db: PersistenceDb,
  taskLock: HumanGateTaskLockPort,
  options: {
    readonly historyRestrictions: HistoryRestrictionPort
    readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  },
): QuestionDispatchCommandPort {
  return {
    async dispatch(command) {
      const { dispatchQuestionsWithDecision } = await import('./questions/questionDispatchEntry')
      const dispatched = await dispatchQuestionsWithDecision(
        { db, taskExecutionParticipants: options.taskExecutionParticipants },
        command.taskId,
        [...command.entryIds],
        { userId: command.actor.user.id, role: command.actorRole },
        {
          ...(command.expectedTaskRevision === undefined
            ? {}
            : { expectedTaskRevision: command.expectedTaskRevision }),
          ...(command.expectedGateRevision === undefined
            ? {}
            : { expectedGateRevision: command.expectedGateRevision }),
          ...(command.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: command.idempotencyKey }),
        },
        taskLock,
        { historyRestrictions: options?.historyRestrictions },
      )
      return {
        taskId: dispatched.taskId,
        receipt: dispatched.receipt,
        reruns: dispatched.reruns,
        dispatchedEntryIds: dispatched.dispatchedEntryIds,
        deferred: dispatched.deferred,
      }
    },
  }
}

/** Legacy test bridge; production routes use the bootstrap-owned context. */
export function createQuestionDispatchCommandContext(input: {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  readonly taskRolePolicy: CollaborationTaskRolePolicy
  readonly taskLock: HumanGateTaskLockPort
  readonly historyRestrictions: HistoryRestrictionPort
  readonly db: DbClient
  readonly actor: Actor
  readonly role: TaskActorRole
}): CollaborationCommandContext<'questionDispatches'> {
  return createCollaborationCommandContext({
    taskExecutionParticipants: input.taskExecutionParticipants,
    taskRolePolicy: input.taskRolePolicy,
    taskLock: input.taskLock,
    historyRestrictions: input.historyRestrictions,
    db: input.db,
    questionDispatches: createQuestionDispatchCommand(input.db, input.taskLock, {
      taskExecutionParticipants: input.taskExecutionParticipants,
      historyRestrictions: input.historyRestrictions,
    }),
  })
}
