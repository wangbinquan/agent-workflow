// RFC-668 (RFC-294 S18 step 1) — the realtime channel Integration publishes on (RFC-159 scheduled tasks) and its key. The
// composition root builds the topic once per daemon application (`bootstrap/realtimeTopics.ts`) and hands the same
// instance to the scheduled-task notifications and to the channel table.
import type { ScheduledTaskWsMessage } from '@agent-workflow/shared'
import { RealtimeTopic } from '@/platform/websocket/broadcaster'

export type ScheduledTasksRealtimeTopic = RealtimeTopic<ScheduledTaskWsMessage>

export function createScheduledTasksRealtimeTopic(): ScheduledTasksRealtimeTopic {
  return new RealtimeTopic('scheduled-tasks')
}
