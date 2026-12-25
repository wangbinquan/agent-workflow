import { isTerminalTaskStatus, type TaskStatus } from '@agent-workflow/shared'

import type { EventObservationParticipant } from '@/modules/event-center/public/participants'
import type { CommittedEventConsumerDefinition } from '@/platform/events/committed/types'
import { taskLifecycleObservation } from './taskLifecycleEvents'
import {
  decodeTaskLifecycleCommittedEvent,
  TASK_LIFECYCLE_COMMITTED_EVENT_TYPES,
} from '../domain/taskLifecycleCommittedEvent'

export const taskLifecycleCommittedEventCodec = {
  eventTypes: TASK_LIFECYCLE_COMMITTED_EVENT_TYPES,
  decode: decodeTaskLifecycleCommittedEvent,
} as const

/**
 * RFC-359 W8 —— 这一跳是不是多段式续跑准入的**内部交棒**（`status` 是中转态，不是结局）。
 * 语义与来源见 `domain/taskLifecycleCommittedEvent.ts` 的 `continuationHandoff` 字段说明。
 */
function isContinuationHandoff(
  event: ReturnType<typeof decodeTaskLifecycleCommittedEvent>,
): boolean {
  return (
    event.type === 'task.lifecycle-transitioned.v1' && event.payload.continuationHandoff === true
  )
}

/** RFC-633 §2.3 / §5.1: how urgent a task event's change is for the statistics projection. */
export type TaskStatisticsMarkUrgency = 'transition' | 'live'

/**
 * RFC-633 §2.3: the urgency of one task event — creation and a lifecycle transition (an end, a
 * reopening, a continuation handoff) are transitions, a batch of node status changes is live.
 */
export function taskStatisticsMarkUrgency(
  type: ReturnType<typeof decodeTaskLifecycleCommittedEvent>['type'],
): TaskStatisticsMarkUrgency {
  return type === 'task.node-statuses-transitioned.v1' ? 'live' : 'transition'
}

export function createTaskLifecycleDurableConsumerDefinitions(input: {
  /** False for a trial run of a check or of an evaluation: no event, no distillation and no statistics come of it. */
  readonly isProductionTask: (taskId: string) => Promise<boolean>
  readonly events: EventObservationParticipant
  /** Closes the reviews and questions a finished task leaves open; the reason says how the task ended. */
  readonly terminalGates: {
    run(input: { readonly taskId: string; readonly cause: string }): Promise<unknown>
  }
  readonly notifyChildBudget: (taskId: string, status: TaskStatus) => Promise<void>
  readonly notifyExecutionWatch: (taskId: string, status: TaskStatus) => Promise<void>
  /** The workspace of a task that is still driven is left alone: its driver finalizes it. */
  readonly workspaces: {
    isTaskActive(taskId: string): boolean
    finalizeClaimedWorkspace(taskId: string): Promise<unknown>
  }
  /** RFC-366: enqueue a `task-run` distill for a task that just settled. */
  readonly enqueueTaskRunDistill: (taskId: string) => Promise<void>
  /**
   * RFC-633 §2.3: mark the tasks for the statistics projection, durably (bootstrap binds run
   * observation's marks in a transaction of their own).
   */
  readonly markStatistics: (
    taskIds: readonly string[],
    urgency: TaskStatisticsMarkUrgency,
  ) => Promise<void>
}): readonly CommittedEventConsumerDefinition[] {
  return [
    {
      id: 'event-center.task-lifecycle',
      eventTypes: ['task.created.v1', 'task.lifecycle-transitioned.v1'],
      deliveryClass: 'critical',
      settle: 'durable-effect-recorded',
      async handle(value) {
        const event = decodeTaskLifecycleCommittedEvent(value)
        if (event.type === 'task.node-statuses-transitioned.v1') return
        if (!(await input.isProductionTask(event.payload.taskId))) return
        await input.events.observe(
          taskLifecycleObservation({
            taskId: event.payload.taskId,
            revision: event.payload.lifecycleRevision,
            previousStatus: event.payload.previousStatus,
            status: event.payload.status,
            occurredAt: Date.parse(event.occurredAt),
          }),
        )
      },
    },
    {
      id: 'task-terminal-gate-close',
      eventTypes: ['task.lifecycle-transitioned.v1'],
      deliveryClass: 'critical',
      settle: 'durable-effect-recorded',
      async handle(value) {
        const event = decodeTaskLifecycleCommittedEvent(value)
        if (
          event.type === 'task.lifecycle-transitioned.v1' &&
          (event.payload.status === 'done' || event.payload.status === 'canceled')
        ) {
          const { taskId, status } = event.payload
          await input.terminalGates.run({ taskId, cause: `task-${status}` })
        }
      },
    },
    {
      id: 'task-child-budget',
      eventTypes: ['task.created.v1', 'task.lifecycle-transitioned.v1'],
      deliveryClass: 'rebuildable',
      settle: 'delivery-accepted',
      async handle(value) {
        const event = decodeTaskLifecycleCommittedEvent(value)
        if (event.type === 'task.node-statuses-transitioned.v1') return
        // RFC-359 W8: the continuation handoff is not an outcome — the task is
        // mid-retry and will be back in `pending` a moment later. Feeding the
        // handoff status in un-counts the task and re-scans the waiter queue, so a
        // queued sibling child launch gets admitted over the configured budget for
        // the length of the handoff window. SQLite's one-stage retry lands on
        // `pending` and never releases the unit; skipping here makes the two match.
        if (isContinuationHandoff(event)) return
        await input.notifyChildBudget(event.payload.taskId, event.payload.status)
      },
    },
    {
      id: 'task-execution-watch',
      eventTypes: ['task.lifecycle-transitioned.v1'],
      deliveryClass: 'rebuildable',
      settle: 'delivery-accepted',
      async handle(value) {
        const event = decodeTaskLifecycleCommittedEvent(value)
        if (
          event.type === 'task.lifecycle-transitioned.v1' &&
          isTerminalTaskStatus(event.payload.status) &&
          // RFC-359 W8: `interrupted` here is PostgreSQL's two-stage retry handing
          // the task to `children.resume`, not the task settling. Resolving the
          // watch on it wakes RFC-243's parent call node with "the child finished"
          // while the child is about to go back to `pending` and keep running —
          // the parent then walks on with an outcome that never happened. SQLite
          // never produces this frame (its admission CAS lands on `pending`).
          !event.payload.continuationHandoff
        ) {
          await input.notifyExecutionWatch(event.payload.taskId, event.payload.status)
        }
      },
    },
    {
      // RFC-366 —— 任务执行结束的记忆提炼信号源。
      //
      // 只认 done / failed（D4）：canceled 是人为中止、interrupted 是 daemon 重启
      // 残留，两者都不代表一次跑完的执行，提不出「这次做完学到了什么」。
      //
      // `continuationHandoff` 必须跳过，理由与同文件上面三个消费者逐字相同：
      // PostgreSQL 的两段式 retry 会先把任务推到一个可 resume 的终态再 CAS 回
      // pending，这一跳的 status 是中转态不是结局。不跳的话，一次重试就会按
      // 「任务结束」提炼一遍，而任务其实还在跑。
      id: 'task-terminal-distill-enqueue',
      eventTypes: ['task.lifecycle-transitioned.v1'],
      deliveryClass: 'rebuildable',
      settle: 'durable-effect-recorded',
      async handle(value) {
        const event = decodeTaskLifecycleCommittedEvent(value)
        if (event.type !== 'task.lifecycle-transitioned.v1') return
        if (event.payload.status !== 'done' && event.payload.status !== 'failed') return
        if (event.payload.continuationHandoff) return
        if (!(await input.isProductionTask(event.payload.taskId))) return
        await input.enqueueTaskRunDistill(event.payload.taskId)
      },
    },
    {
      id: 'task-workspace-prune-nudge',
      eventTypes: ['task.lifecycle-transitioned.v1'],
      deliveryClass: 'rebuildable',
      settle: 'delivery-accepted',
      async handle(value) {
        const event = decodeTaskLifecycleCommittedEvent(value)
        if (
          event.type === 'task.lifecycle-transitioned.v1' &&
          event.payload.workspacePruneClaim !== null &&
          !input.workspaces.isTaskActive(event.payload.taskId)
        ) {
          await input.workspaces.finalizeClaimedWorkspace(event.payload.taskId)
        }
      },
    },
    {
      id: 'task-node-reconcile',
      eventTypes: ['task.node-statuses-transitioned.v1'],
      deliveryClass: 'rebuildable',
      settle: 'delivery-accepted',
      handle() {
        // The node rows are already durable. This receipt records that the
        // periodic/read-model recovery path may now treat the nudge as seen.
      },
    },
    {
      // RFC-633 §2.3 / §5.1 —— 运行观测的统计投影按任务置待重算标记。只按事件里的任务 id 标记、
      // 不读别的表（祖先与交办由投影自己沿事实端口找）；标记写在投影自有的表里，写成之后才接受投递，
      // 所以结算方式是 `durable-effect-recorded`。PostgreSQL 两段式重试的中转态照样标记：投影会重读
      // 真实状态，多标一次无害，少标一次才会让统计停在旧值上。
      id: 'observation-projection-task',
      eventTypes: [
        'task.created.v1',
        'task.lifecycle-transitioned.v1',
        'task.node-statuses-transitioned.v1',
      ],
      deliveryClass: 'rebuildable',
      settle: 'durable-effect-recorded',
      async handle(value) {
        const event = decodeTaskLifecycleCommittedEvent(value)
        if (!(await input.isProductionTask(event.payload.taskId))) return
        await input.markStatistics([event.payload.taskId], taskStatisticsMarkUrgency(event.type))
      },
    },
  ]
}
