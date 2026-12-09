// RFC-669 (RFC-294 S18 step 2, part one) — the realtime channel Task Execution owns (`/ws/tasks/:id`, one key per task)
// and its key. The composition root builds the topic once per daemon application (`bootstrap/realtimeTopics.ts`) and
// hands the same instance to the channel table and to every publisher of the channel: Task Execution's lifecycle
// projector and node status (drive options, and each drive's run families through their owners), Collaboration's
// committed-event projector, draft and follow-up events and runtime mechanics, and the workgroup room.
import type { TaskWsMessage } from '@agent-workflow/shared'
import { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'

export type TaskRealtimeTopic = RealtimeTopicFamily<TaskWsMessage>

export function createTaskRealtimeTopic(): TaskRealtimeTopic {
  return new RealtimeTopicFamily((taskId) => `task:${taskId}`)
}
