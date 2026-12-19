// RFC-679 (RFC-294 S15 batch 3) — what every room use case does inside its transaction before deciding: load the task the
// caller may see (404 otherwise) with the room's state, count the message round, mint a committed-event identity; and the
// document / submission codecs. Moved from `infrastructure/workgroupTaskRoom.ts` and `workgroupTaskSubmission.ts`
// (HEAD 0f5f7719) unchanged; the statements behind them are the session's.
import { NotFoundError } from '@/platform/errors/domainErrors'
import type { TaskCommandContext } from '../ports/taskCommandContext'
import type { WorkgroupRuntimeConfig } from '@agent-workflow/shared'
import { deriveBudgetUsed, roundedModeOf } from '../../domain/workgroup/roomProjection'
import { parseConfig } from '../../domain/workgroup/roomRules'
import type {
  WorkgroupOperationContext,
  WorkgroupTaskRoomEventIdentity,
  WorkgroupTaskRoomSession,
  WorkgroupTaskRoomTaskParticipantInTx,
} from '../ports/workgroupTaskRoom'
import type { WorkgroupTaskJsonDocument, WorkgroupTaskJsonSubmission } from './taskRoomContracts'

// RFC-349 —— 两个 provider 共用同一份「提交体怎么解」判据。
//
// 这一段曾经在 SQLite / PostgreSQL 两个 adapter 里各写了一遍，并且**已经漂了**：
// SQLite 侧走 `parseJsonDocument`，畸形 JSON 直接抛，HTTP 边界把它映成
// `internal-error` **500**；PostgreSQL 侧 `JSON.parse` 失败回落成 `{}`，随后被
// `XxxSchema.safeParse` 判成 `workgroup-*-invalid` **400**。
//
// 也就是说同一份畸形请求体在两种部署上得到两种结果，而两侧的 action 其实都做了
// `safeParse`——SQLite 那次抛是**先于**校验发生的，把本该 400 的东西变成了 500。
// 对齐到 PostgreSQL 的形状：解不出来就交给各自的 schema 去判，用户拿到的是说明白
// 哪个字段不对的校验错误，而不是一句 internal server error。
//
// 判据只留这一份。RFC-352 在 memory 侧撞到过同形状的漂移（`canManage` 在两个 provider
// 上一个是「只有 owner」、一个是 `write|own`），凡是「两个 provider 各抄一遍业务判据」
// 的地方都有同样的风险。
export function workgroupTaskSubmissionBody(submission: WorkgroupTaskJsonSubmission): unknown {
  try {
    return JSON.parse(submission.body)
  } catch {
    return {}
  }
}

export function document(value: unknown): WorkgroupTaskJsonDocument {
  return Object.freeze({ kind: 'json-document' as const, body: JSON.stringify(value) })
}

export async function loadVisibleTask(
  room: WorkgroupTaskRoomSession,
  participant: WorkgroupTaskRoomTaskParticipantInTx,
  authority: WorkgroupOperationContext,
  taskId: string,
) {
  const task = await participant.loadVisible(authority, taskId)
  const parsed = parseConfig(task?.workgroupConfig?.runtime)
  if (task === null || task.subject.kind !== 'workgroup' || parsed === null) {
    throw new NotFoundError('workgroup-task-not-found', `workgroup task '${taskId}' not found`)
  }
  return { task, ...parsed, state: await room.loadState(taskId) }
}

/**
 * The identity of the committed event a room command appends: a fresh event group per call (the room never replays a
 * group), and — RFC-722, RFC-663's convention — the command context's correlation id and, as the cause, its operation id
 * (before RFC-722 the correlation was the fresh group id).
 */
export function identity(
  operationRef: string,
  nextId: () => string,
  context: TaskCommandContext,
): WorkgroupTaskRoomEventIdentity {
  const eventGroupId = nextId()
  return Object.freeze({
    operationRef,
    eventGroupId,
    eventGroupOrdinal: 0,
    correlationRef: context.operation.correlationId,
    causationRef: context.operation.operationId,
  })
}

export async function messageRound(
  participant: WorkgroupTaskRoomTaskParticipantInTx,
  taskId: string,
  mode: WorkgroupRuntimeConfig['mode'],
): Promise<number> {
  const rounded = roundedModeOf(mode)
  if (rounded !== 'leader_worker') return 0
  return deriveBudgetUsed(rounded, await participant.listHostRuns(taskId))
}
