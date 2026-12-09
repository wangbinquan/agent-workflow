// RFC-668 (RFC-294 S18 step 1) — the realtime topics the channel table subscribes on, typed per channel; the three
// channels with no module publisher are declared here (the silent authority channel, presence and run observation,
// whose frames bootstrap relays from identity-access's presence projection and run observation's projection).
//
// The composition root builds every topic once per daemon application (`bootstrap/realtimeTopics.ts`), each by its
// owner's factory, and hands the same instance to the owner's publishers and to `buildRealtimeWebSocketChannels`.
import type {
  IntentSessionWsMessage,
  McpRuntimeTestWsMessage,
  MemoryDistillJobWsMessage,
  MemoryWsMessage,
  ObservationWsMessage,
  PresenceWsMessage,
  RepoImportWsMessage,
  ScheduledTaskWsMessage,
  TasksListWsMessage,
  TaskWsMessage,
  WorkflowsWsMessage,
  WorkgroupsWsMessage,
  WsControlMessage,
} from '@agent-workflow/shared'
import type {
  McpRuntimeTestBroadcastContext,
  WorkflowsBroadcastContext,
  WorkgroupsBroadcastContext,
} from '@/modules/resource-catalog/public/types'
import { RealtimeTopic, type RealtimeTopicFamily } from '@/platform/websocket/broadcaster'
import type { TasksListBroadcastContext } from '../application/ports/tasksListContexts'

/**
 * RFC-633 §9 / §10 —— the accounts watching a statistic job: an `observation.job` frame reaches only them. Delivered
 * beside the frame, never serialized (bootstrap builds it from the projection's audience).
 */
export interface ObservationJobWatchersContext {
  kind: 'observation.job-watchers'
  userIds: ReadonlySet<string>
}

export type ObservationBroadcastContext = ObservationJobWatchersContext

/** Silent product channel: revision notifications are sent directly by the revalidation pass. */
export type AuthorityRealtimeTopic = RealtimeTopic<WsControlMessage>
/** RFC-312 —— 在线状态。只广播 presence.changed；snapshot 在 onOpenExtra 里点对点发。 */
export type PresenceRealtimeTopic = RealtimeTopic<PresenceWsMessage>
/** RFC-633 —— 运行观测的统计版本变化与统计任务进度（bootstrap 把投影的帧转进来）。 */
export type ObservationRealtimeTopic = RealtimeTopic<
  ObservationWsMessage,
  ObservationBroadcastContext
>

export function createAuthorityRealtimeTopic(): AuthorityRealtimeTopic {
  return new RealtimeTopic('authority')
}

export function createPresenceRealtimeTopic(): PresenceRealtimeTopic {
  return new RealtimeTopic('presence')
}

export function createObservationRealtimeTopic(): ObservationRealtimeTopic {
  return new RealtimeTopic('observation')
}

/** The thirteen topics the channel table subscribes on, one per channel. */
export interface RealtimeWebSocketTopics {
  readonly authority: AuthorityRealtimeTopic
  readonly workflows: RealtimeTopic<WorkflowsWsMessage, WorkflowsBroadcastContext>
  readonly workgroups: RealtimeTopic<WorkgroupsWsMessage, WorkgroupsBroadcastContext>
  readonly repoImport: RealtimeTopicFamily<RepoImportWsMessage>
  readonly memories: RealtimeTopic<MemoryWsMessage>
  readonly memoryDistillJobs: RealtimeTopic<MemoryDistillJobWsMessage>
  readonly scheduledTasks: RealtimeTopic<ScheduledTaskWsMessage>
  readonly intentSessions: RealtimeTopic<IntentSessionWsMessage>
  readonly mcpRuntimeTests: RealtimeTopic<McpRuntimeTestWsMessage, McpRuntimeTestBroadcastContext>
  readonly presence: PresenceRealtimeTopic
  readonly observation: ObservationRealtimeTopic
  /** RFC-669 — Task Execution's per-task channel (`task:<taskId>`); its factory is that module's. */
  readonly task: RealtimeTopicFamily<TaskWsMessage>
  /**
   * RFC-671 — the task list channel (`tasks-list`); its factory is Task Execution's, the delivery contexts its frame gate
   * reads are declared here (`application/ports/tasksListContexts.ts`).
   */
  readonly tasksList: RealtimeTopic<TasksListWsMessage, TasksListBroadcastContext>
}
