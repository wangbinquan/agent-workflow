// RFC-341 — task-execution-owned closed committed-event vocabulary.

import {
  NodeRunStatusSchema,
  TaskStatusSchema,
  type NodeRunStatus,
  type TaskStatus,
} from '@agent-workflow/shared'
import { z } from 'zod'

import type {
  CommittedEventEnvelopeV1,
  DurableCommittedEventConsumer,
} from '@/platform/events/committed/types'

export const TASK_LIFECYCLE_COMMITTED_EVENT_TYPES = [
  'task.created.v1',
  'task.lifecycle-transitioned.v1',
  'task.node-statuses-transitioned.v1',
] as const
export type TaskLifecycleCommittedEventType = (typeof TASK_LIFECYCLE_COMMITTED_EVENT_TYPES)[number]

export type TaskNodeTransitionReasonV1 =
  | 'task-cancel'
  | 'source-termination'
  | 'terminal-reconcile'
  | 'human-gate'
  | 'scheduler'

export type TaskNodeChangeV1 = Readonly<{
  nodeRunId: string
  nodeId: string
  status: NodeRunStatus
  cause: string | null
}>

export type TaskCreatedPayloadV1 = Readonly<{
  taskId: string
  lifecycleRevision: 1
  previousStatus: null
  status: 'pending' | 'failed'
  createdAt: string
  errorSummary: string | null
}>

export type TaskLifecycleTransitionedPayloadV1 = Readonly<{
  taskId: string
  lifecycleRevision: number
  previousStatus: TaskStatus
  status: TaskStatus
  updatedAt: string
  errorSummary: string | null
  nodeChanges: readonly TaskNodeChangeV1[]
  workspacePruneClaim: Readonly<{ claimedAt: string; cause: string }> | null
  sourceTerminationEffectRef: string | null
  /**
   * RFC-359 W8 —— 这一跳是**多段式续跑准入的内部交棒**，`status` 是中转态而不是任务的结局。
   *
   * 唯一的生产来源是 PostgreSQL 的两段式 `retry` / `syncWorkflow`：第一段把任务推到一个
   * **可 resume 的终态**（`interrupted`），第二段 `children.resume` 的 `admitResume` 再 CAS 到
   * `pending`。中转态非落在终态上不可——`pending` 不在 `RESUMABLE_TASK_STATUSES` 里，硬改会被
   * `assertResumeAdmission` 当场拒掉整条重试。
   *
   * 于是「状态值是终态」与「任务真的结束了」在这一跳上分了家，而三个消费者只认前者：
   * 唤醒会话的终态看门（RFC-243 的父任务就等在上面；RFC-535 起每会话一份）、放掉子任务并发预算的名额、
   * 广播一帧 `task.done`。三条都会在 PostgreSQL 上把「重试进行中」谎报成「任务已结束」，
   * 而 SQLite 一段式直接落 `pending`、一条都不会发生 —— 同一个操作两个引擎产出不同的
   * 用户可见结果。这个字段就是把这条分家显式化：**事件照旧落库、照旧投递**（durable 投递
   * 本来就不看有没有 publish，靠「不发布」是遮不住的），只是终态性判据一律跳过它。
   *
   * 只有内部交棒才置 true。真终态（含重试自己失败后的 `failed` 升级）一律 false，该唤醒的
   * 照唤醒——见 `rfc359-w8-task-route-capability-parity.test.ts` 的 ⑥ 两条用例。
   */
  continuationHandoff: boolean
}>

export type TaskNodeStatusesTransitionedPayloadV1 = Readonly<{
  taskId: string
  reason: TaskNodeTransitionReasonV1
  nodeChanges: readonly TaskNodeChangeV1[]
  updatedAt: string
}>

export type TaskLifecycleCommittedV1 =
  | CommittedEventEnvelopeV1<'task.created.v1', TaskCreatedPayloadV1>
  | CommittedEventEnvelopeV1<'task.lifecycle-transitioned.v1', TaskLifecycleTransitionedPayloadV1>
  | CommittedEventEnvelopeV1<
      'task.node-statuses-transitioned.v1',
      TaskNodeStatusesTransitionedPayloadV1
    >

const nodeChangeSchema = z
  .object({
    nodeRunId: z.string().min(1),
    nodeId: z.string().min(1),
    status: NodeRunStatusSchema,
    cause: z.string().nullable(),
  })
  .strict()

const taskEnvelopeBase = z
  .object({
    eventId: z.string().min(1),
    eventGroupId: z.string().min(1),
    eventGroupOrdinal: z.number().int().nonnegative(),
    schemaVersion: z.literal(1),
    producer: z.literal('task-execution'),
    family: z.literal('task-lifecycle'),
    aggregate: z
      .object({ kind: z.literal('task'), id: z.string().min(1), seq: z.number().int().positive() })
      .strict(),
    operationRef: z.string().min(1),
    correlationRef: z.string().nullable(),
    causationRef: z.string().nullable(),
    occurredAt: z.string().datetime(),
  })
  .strict()

const taskCreatedEventSchema = taskEnvelopeBase
  .extend({
    type: z.literal('task.created.v1'),
    payload: z
      .object({
        taskId: z.string().min(1),
        lifecycleRevision: z.literal(1),
        previousStatus: z.null(),
        status: z.enum(['pending', 'failed']),
        createdAt: z.string().datetime(),
        errorSummary: z.string().nullable(),
      })
      .strict(),
  })
  .strict()

const taskLifecycleTransitionedEventSchema = taskEnvelopeBase
  .extend({
    type: z.literal('task.lifecycle-transitioned.v1'),
    payload: z
      .object({
        taskId: z.string().min(1),
        lifecycleRevision: z.number().int().positive(),
        previousStatus: TaskStatusSchema,
        status: TaskStatusSchema,
        updatedAt: z.string().datetime(),
        errorSummary: z.string().nullable(),
        nodeChanges: z.array(nodeChangeSchema),
        workspacePruneClaim: z
          .object({ claimedAt: z.string().datetime(), cause: z.string().min(1) })
          .strict()
          .nullable(),
        sourceTerminationEffectRef: z.string().min(1).nullable(),
        // 存量事件（本字段之前落库的）没有这个键，`.default(false)` 让它们按「真转移」解码——
        // 那正是它们当时的语义。新事件一律显式带上。
        continuationHandoff: z.boolean().default(false),
      })
      .strict(),
  })
  .strict()

const taskNodeStatusesTransitionedEventSchema = taskEnvelopeBase
  .extend({
    type: z.literal('task.node-statuses-transitioned.v1'),
    payload: z
      .object({
        taskId: z.string().min(1),
        reason: z.enum([
          'task-cancel',
          'source-termination',
          'terminal-reconcile',
          'human-gate',
          'scheduler',
        ]),
        nodeChanges: z.array(nodeChangeSchema).min(1),
        updatedAt: z.string().datetime(),
      })
      .strict(),
  })
  .strict()

const taskLifecycleCommittedEventSchema = z
  .discriminatedUnion('type', [
    taskCreatedEventSchema,
    taskLifecycleTransitionedEventSchema,
    taskNodeStatusesTransitionedEventSchema,
  ])
  .superRefine((event, context) => {
    if (event.aggregate.id !== event.payload.taskId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'task event aggregate mismatch' })
    }
  })

export function decodeTaskLifecycleCommittedEvent(value: unknown): TaskLifecycleCommittedV1 {
  return taskLifecycleCommittedEventSchema.parse(value) as TaskLifecycleCommittedV1
}

export const TASK_LIFECYCLE_DURABLE_CONSUMER_MANIFEST = [
  {
    id: 'event-center.task-lifecycle',
    eventTypes: ['task.created.v1', 'task.lifecycle-transitioned.v1'],
    deliveryClass: 'critical',
  },
  {
    id: 'task-terminal-gate-close',
    eventTypes: ['task.lifecycle-transitioned.v1'],
    deliveryClass: 'critical',
  },
  {
    id: 'task-child-budget',
    eventTypes: ['task.created.v1', 'task.lifecycle-transitioned.v1'],
    deliveryClass: 'rebuildable',
  },
  {
    id: 'task-execution-watch',
    eventTypes: ['task.lifecycle-transitioned.v1'],
    deliveryClass: 'rebuildable',
  },
  {
    id: 'task-workspace-prune-nudge',
    eventTypes: ['task.lifecycle-transitioned.v1'],
    deliveryClass: 'rebuildable',
  },
  {
    // RFC-366 —— 任务执行结束的记忆提炼信号源。与 collaboration 侧的
    // `review-distill-enqueue` 同形：**必须登记在这张表里**，因为提交
    // `task.lifecycle-transitioned.v1` 时写进事件行的投递名单正是
    // `taskLifecycleDurableConsumers(eventType)`（`taskLifecycleCommittedEvents.ts`）。
    // 只加消费者定义、不加这一条，事件照常提交、dispatcher 照常跑，但这条消费者
    // 永远收不到投递——任务跑完了队列里却什么都不多，且没有任何报错。
    id: 'task-terminal-distill-enqueue',
    eventTypes: ['task.lifecycle-transitioned.v1'],
    deliveryClass: 'rebuildable',
  },
  {
    id: 'task-node-reconcile',
    eventTypes: ['task.node-statuses-transitioned.v1'],
    deliveryClass: 'rebuildable',
  },
  {
    // RFC-633 §2.3 —— 运行观测的统计投影置标记。与上面那条 RFC-366 同理：**必须登记在这里**，
    // 只建消费者定义而不登记，事件照常提交、这条永远收不到投递（`committed-event-consumer-delivery-parity`）。
    id: 'observation-projection-task',
    eventTypes: [
      'task.created.v1',
      'task.lifecycle-transitioned.v1',
      'task.node-statuses-transitioned.v1',
    ],
    deliveryClass: 'rebuildable',
  },
] as const satisfies readonly Readonly<{
  id: string
  eventTypes: readonly TaskLifecycleCommittedEventType[]
  deliveryClass: DurableCommittedEventConsumer['deliveryClass']
}>[]

export function taskLifecycleDurableConsumers(
  eventType: TaskLifecycleCommittedEventType,
): readonly DurableCommittedEventConsumer[] {
  return TASK_LIFECYCLE_DURABLE_CONSUMER_MANIFEST.filter((consumer) =>
    (consumer.eventTypes as readonly string[]).includes(eventType),
  ).map(({ id, deliveryClass }) => ({ id, deliveryClass }))
}
