import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import type { CollaborationTaskRolePolicy } from '../application/ports/collaborationTaskRolePolicy'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from '../composition/required-ports'
// RFC-359 W1-T2b（F-H2-1 之二）—— collaboration 的快速澄清决定命令端口：一份实现，两个引擎。
//
// 此前只有 `createSqliteClarifyDecisionCommand`（`legacySqliteClarifyDecisionComposition.ts`），
// PostgreSQL daemon 从未注入该端口，路由一到 `clarifyDecisions` 就 500。决定链路
// （seal → clarify decision participant → autoDispatch）现在跑在 `DatabaseSession` 上，
// 这里对两个 provider 是同一段代码。
//
// 保留动态 import：命令端口在 bootstrap 装配。RFC-683：用例在 application（`application/clarify/autoDispatch.ts`），
// 读端口与依赖由 `clarify/autoDispatchStore.ts` 在根句柄上构造。RFC-684 订正 RFC-683 的原注：这并不推迟载入——两个
// 模块经 `composition.ts` → `clarifyContinuationConvergence.ts` 早在启动的静态闭包里（HEAD 的 `clarify/autoDispatch.ts`
// 亦然），也不是为了 `backend-value-scc`。RFC-689（RFC-685 实现门 N1）：RFC-683 在这里留下的两个顺序的延迟 import
// 收口为一个——静态绑定用例与依赖工厂的入口 `clarify/clarifyDecisionEntry.ts`，用例在调用里就开始（等待次数同 RFC-683
// 之前只 `await import('./clarify/autoDispatch')` 一次的写法）；只有入口本身在第一次决定时载入。

import type { Actor } from '../application/ports/actor'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ClarifyDecisionCommandPort } from '@/modules/collaboration/application/ports/clarifyDecisionCommand'
import type { CollaborationCommandContext } from '@/modules/collaboration/public/types'
import type { CollaborationMemoryDistillPort } from '../application/ports/taskFeedbackMemoryDistill'
import type { ClarifyFollowupActivity } from '../application/ports/clarifyFollowup'
import type { TaskActorRole } from '@agent-workflow/shared'
import { createCollaborationCommandContext } from './collaborationCommandContext'

export function createClarifyDecisionCommand(
  db: PersistenceDb,
  memoryDistillEnqueuer: CollaborationMemoryDistillPort,
  taskLock: HumanGateTaskLockPort,
  options: {
    readonly historyRestrictions: HistoryRestrictionPort
    readonly taskExecutionParticipants: TaskExecutionParticipantBindings
    /** RFC-697: the application's follow-up registry; the quick channel's seal refuses while a generation runs. */
    readonly clarifyFollowups: ClarifyFollowupActivity
  },
): ClarifyDecisionCommandPort {
  return {
    async submit(command) {
      const { submitClarifyDecisionCommand } = await import('./clarify/clarifyDecisionEntry')
      const decided = await submitClarifyDecisionCommand(
        {
          db,
          taskExecutionParticipants: options.taskExecutionParticipants,
          memoryDistillEnqueuer,
          clarifyFollowups: options.clarifyFollowups,
        },
        {
          taskLock,
          historyRestrictions: options?.historyRestrictions,
          originNodeRunId: command.nodeRunId,
          answers: [...command.answers],
          directive: command.directive,
          ...(command.questionSetKey ? { questionSetKey: command.questionSetKey } : {}),
          actor: { userId: command.actor.user.id, role: command.actorRole },
          ...(command.ifMatchIteration === undefined
            ? {}
            : { ifMatchIteration: command.ifMatchIteration }),
          decision: {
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
        },
      )
      return {
        taskId: decided.taskId,
        roundKind: decided.kind,
        sealedQuestionIds: decided.sealedQuestionIds,
        roundFullySealed: decided.roundFullySealed,
        receipt: decided.receipt,
        reruns: decided.dispatch.reruns,
        dispatchedEntryIds: decided.dispatch.dispatchedEntryIds,
        deferred: decided.dispatch.deferred,
        ...(decided.dispatchDeferredReason === undefined
          ? {}
          : { dispatchDeferredReason: decided.dispatchDeferredReason }),
      }
    },
  }
}

/** Legacy test bridge; production routes use the bootstrap-owned context. */
export function createClarifyDecisionCommandContext(input: {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  readonly taskRolePolicy: CollaborationTaskRolePolicy
  readonly taskLock: HumanGateTaskLockPort
  readonly historyRestrictions: HistoryRestrictionPort
  readonly db: DbClient
  readonly actor: Actor
  readonly role: TaskActorRole
  readonly memoryDistillEnqueuer: CollaborationMemoryDistillPort
  readonly clarifyFollowups: ClarifyFollowupActivity
}): CollaborationCommandContext<'clarifyDecisions'> {
  return createCollaborationCommandContext({
    taskExecutionParticipants: input.taskExecutionParticipants,
    taskRolePolicy: input.taskRolePolicy,
    taskLock: input.taskLock,
    historyRestrictions: input.historyRestrictions,
    db: input.db,
    clarifyDecisions: createClarifyDecisionCommand(
      input.db,
      input.memoryDistillEnqueuer,
      input.taskLock,
      {
        taskExecutionParticipants: input.taskExecutionParticipants,
        historyRestrictions: input.historyRestrictions,
        clarifyFollowups: input.clarifyFollowups,
      },
    ),
  })
}
