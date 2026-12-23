import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import type { CollaborationTaskRolePolicy } from '../application/ports/collaborationTaskRolePolicy'
import type { HumanGateTaskLockPort, ReviewUpstreamAgentPort } from '../composition/required-ports'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { ContentStore } from '@/platform/content/contentStore'
import type { ReviewArtifactSelection } from '../application/ports/reviewArtifactSelection'
import type { WorkspaceRollbackSnapshotInspector } from '../application/prepareWorkspaceRollbackPlan'
import { DatabaseCommittedReviewArtifactReader } from './committedReviewArtifactReader'
import { createFileReviewArtifactContent } from './local/fileReviewArtifactContent'
// RFC-359 W1-T2c（F-H2-1 之三）—— collaboration 的评审决定命令端口：一份实现，两个引擎。
//
// 此前只有 `createSqliteReviewDecisionCommand`（`legacySqliteReviewDecisionComposition.ts`），
// PostgreSQL daemon 从未注入 `reviewDecisions`，路由一到就 500；决定事务体现在跑在 `DatabaseSession` 上，
// 评论 / 选择 / 决定的五个事务体两个 provider 共用。
//
// 保留动态 import：命令端口在 bootstrap 装配，业务实现仍在调用时才载入。RFC-685：用例在 application
// （`application/review/reviewDecision.ts`），依赖由 `review/reviewDecisionSession.ts` 在根句柄上按调用构造；两者由
// `review/reviewDecisionEntry.ts` 静态绑定，这里只延迟这一个 import——与 HEAD 的 `await import('./review')` 一样只等一次，
// 节点锁在同一轮请求（实现门 N1：分成两个顺序的延迟 import 时晚九个微任务轮次）。与 RFC-684 订正的澄清几处不同，
// 这些模块（与 HEAD 的 `review.ts`）不在启动的静态闭包里，延迟确实推迟载入。

import type { Actor } from '../application/ports/actor'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskActorRole } from '@agent-workflow/shared'
import type { CollaborationCommandContext } from '@/modules/collaboration/public/types'
import type { ReviewDecisionCommandPort } from '@/modules/collaboration/application/ports/reviewDecisionCommand'
import { createCollaborationCommandContext } from './collaborationCommandContext'

export function createReviewDecisionCommand(input: {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  readonly taskRolePolicy: CollaborationTaskRolePolicy
  readonly taskLock: HumanGateTaskLockPort
  readonly historyRestrictions: HistoryRestrictionPort
  readonly content?: ContentStore
  readonly upstreamAgents: ReviewUpstreamAgentPort
  readonly db: PersistenceDb
  readonly reviewArtifacts?: ReviewArtifactSelection
  readonly rollbackSnapshots?: WorkspaceRollbackSnapshotInspector
  readonly appHome: string
}): ReviewDecisionCommandPort {
  return {
    async submit(command) {
      const { submitReviewDecisionCommand } = await import('./review/reviewDecisionEntry')
      const decided = await submitReviewDecisionCommand(
        {
          taskExecutionParticipants: input.taskExecutionParticipants,
          db: input.db,
          taskRolePolicy: input.taskRolePolicy,
          taskLock: input.taskLock,
          historyRestrictions: input.historyRestrictions,
          upstreamAgents: input.upstreamAgents,
          reviewReader:
            input.reviewArtifacts || input.content
              ? new DatabaseCommittedReviewArtifactReader(
                  input.db,
                  input.reviewArtifacts?.content ?? createFileReviewArtifactContent(input.appHome),
                  input.content,
                )
              : undefined,
          rollbackSnapshots: input.rollbackSnapshots,
          appHome: input.appHome,
        },
        {
          nodeRunId: command.nodeRunId,
          decision: command.decision,
          expectedReviewIteration: command.expectedReviewIteration,
          author: command.actor.user.id,
          authorRole: command.authorRole,
          actor: command.actor,
          ...(command.rejectReason === undefined ? {} : { rejectReason: command.rejectReason }),
          ...(command.expectedTaskRevision === undefined
            ? {}
            : { expectedTaskRevision: command.expectedTaskRevision }),
          ...(command.expectedGateRevision === undefined
            ? {}
            : { expectedGateRevision: command.expectedGateRevision }),
          ...(command.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: command.idempotencyKey }),
          ...(command.comments === undefined ? {} : { comments: command.comments }),
          ...(command.selections === undefined ? {} : { selections: command.selections }),
        },
      )
      return {
        taskId: decided.taskId,
        reviewIteration: decided.reviewIteration,
        receipt: decided.receipt,
        commentsAdded: decided.batch?.commentsAdded ?? 0,
        commentsSkippedAsDuplicate: decided.batch?.commentsSkippedAsDuplicate ?? 0,
        selectionsApplied: decided.batch?.selectionsApplied ?? 0,
      }
    },
  }
}

/** Legacy test bridge; production routes use the bootstrap-owned context. */
export function createReviewDecisionCommandContext(input: {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  readonly taskRolePolicy: CollaborationTaskRolePolicy
  readonly taskLock: HumanGateTaskLockPort
  readonly historyRestrictions: HistoryRestrictionPort
  readonly content?: ContentStore
  readonly reviewArtifacts?: ReviewArtifactSelection
  readonly upstreamAgents: ReviewUpstreamAgentPort
  readonly db: DbClient
  readonly appHome: string
  readonly actor: Actor
  readonly authorRole: TaskActorRole
}): CollaborationCommandContext<'reviewDecisions'> {
  return createCollaborationCommandContext({
    taskExecutionParticipants: input.taskExecutionParticipants,
    taskRolePolicy: input.taskRolePolicy,
    taskLock: input.taskLock,
    historyRestrictions: input.historyRestrictions,
    content: input.content,
    reviewArtifacts: input.reviewArtifacts,
    db: input.db,
    appHome: input.appHome,
    reviewDecisions: createReviewDecisionCommand({
      taskExecutionParticipants: input.taskExecutionParticipants,
      db: input.db,
      appHome: input.appHome,
      taskRolePolicy: input.taskRolePolicy,
      taskLock: input.taskLock,
      historyRestrictions: input.historyRestrictions,
      content: input.content,
      reviewArtifacts: input.reviewArtifacts,
      upstreamAgents: input.upstreamAgents,
    }),
  })
}
