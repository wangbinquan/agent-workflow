// RFC-669 (RFC-294 S18 step 2, part one) — the realtime channel Task Execution owns (`/ws/tasks/:id`, one key per task)
// and its key. The composition root builds the topic once per daemon application (`bootstrap/realtimeTopics.ts`) and
// hands the same instance to the channel table and to every publisher of the channel: Task Execution's lifecycle
// projector and node status (drive options, and each drive's run families through their owners), Collaboration's
// committed-event projector, draft and follow-up events and runtime mechanics, and the workgroup room.
//
// RFC-671 (part two) — the task list channel (`/ws/tasks`, key `tasks-list`) the same way. Its publishers: this module's
// lifecycle projector, the deletion and its boot recovery, the two lifecycle alert frame writers
// (`taskLifecycleAlertNotices.ts`: the diagnose / repair routes and the automatic repair through the notices built over
// them, the session's maintenance deltas directly), and through the composition root Collaboration's membership change
// and Digital Employee's case frames. The delivery contexts its frame gate reads are runtime-management's
// (`TasksListBroadcastContext`, the channel table's contract).
import type { TasksListWsMessage, TaskWsMessage } from '@agent-workflow/shared'
import type { TasksListBroadcastContext } from '@/modules/runtime-management/public/types'
import { RealtimeTopic, RealtimeTopicFamily } from '@/platform/websocket/broadcaster'

export type TaskRealtimeTopic = RealtimeTopicFamily<TaskWsMessage>

export function createTaskRealtimeTopic(): TaskRealtimeTopic {
  return new RealtimeTopicFamily((taskId) => `task:${taskId}`)
}

export type TasksListRealtimeTopic = RealtimeTopic<TasksListWsMessage, TasksListBroadcastContext>

export function createTasksListRealtimeTopic(): TasksListRealtimeTopic {
  return new RealtimeTopic('tasks-list')
}
