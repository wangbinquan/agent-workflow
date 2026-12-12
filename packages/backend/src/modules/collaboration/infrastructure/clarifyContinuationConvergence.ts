import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CollaborationMemoryDistillPort } from '../application/ports/taskFeedbackMemoryDistill'
import type { ClarifyFollowupActivity } from '../application/ports/clarifyFollowup'
import { finishCommittedClarifyAutoDispatch } from '../application/clarify/autoDispatch'
import { createClarifyAutoDispatchDependencies } from './clarify/autoDispatchStore'
import type {
  ClarifyContinuationConvergence,
  ClarifyContinuationConvergenceRequest,
} from '../application/ports/clarifyContinuationConvergence'

/**
 * 澄清续跑收敛端口的**唯一**实现，两个 provider 共用。
 *
 * RFC-359 W9：类型面从 `DbClient`（bun:sqlite 同步客户端）改成 `PersistenceDb`。
 * 这里从来只做一件事——把请求转给早已中立的 `finishCommittedClarifyAutoDispatch`
 * （它的 `db` 就是 `PersistenceDb`；RFC-683 起用例在 application，依赖由 `clarify/autoDispatchStore.ts`
 * 在根句柄上构造）；`DbClient` 是这条链上唯一残留的引擎断言，
 * RFC-382 核对发现：PostgreSQL 会话原来直接构造协调器，并未经过 services/task 的默认
 * pre-drive 绑定。现在两边会话都由 daemon task-execution 模块组显式绑定此端口；每次调用的
 * 旧协调器保持原有默认绑定。提交边中断后的收敛由 RFC-382 双引擎回归覆盖。
 * RFC-359 W12：实现与调用方统一改为中立名称。
 */
export function createClarifyContinuationConvergence(input: {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  readonly db: PersistenceDb
  readonly memoryDistillEnqueuer: CollaborationMemoryDistillPort
  /**
   * RFC-697: the application's follow-up registry. The committed convergence never seals (the decision's seal is already
   * committed), but its dependencies carry the seal store, which reads the application's registry.
   */
  readonly clarifyFollowups: ClarifyFollowupActivity
}): ClarifyContinuationConvergence {
  return Object.freeze({
    async finish(request: ClarifyContinuationConvergenceRequest) {
      await finishCommittedClarifyAutoDispatch(
        createClarifyAutoDispatchDependencies({
          db: input.db,
          taskExecutionParticipants: input.taskExecutionParticipants,
          memoryDistillEnqueuer: input.memoryDistillEnqueuer,
          clarifyFollowups: input.clarifyFollowups,
        }),
        request,
      )
    },
    // RFC-654: moved verbatim from task-execution's pre-drive persistence (it read this table directly).
    async hasUndispatchedWork(request: {
      readonly taskId: string
      readonly originNodeRunId: string
    }) {
      const { taskQuestions } = tablesOf(input.db)
      const rows = await input.db
        .select({ id: taskQuestions.id })
        .from(taskQuestions)
        .where(
          and(
            eq(taskQuestions.taskId, request.taskId),
            eq(taskQuestions.originNodeRunId, request.originNodeRunId),
            eq(taskQuestions.confirmation, 'open'),
            isNotNull(taskQuestions.sealedAt),
            isNull(taskQuestions.dispatchedAt),
          ),
        )
        .limit(1)
      return rows[0] !== undefined
    },
  })
}
