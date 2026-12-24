// RFC-355 T4b（RFC-294 W4-E4a）—— intent 会话事件投到进程内 WS 广播面。
//
// 端口在 `ports/intentSessionEvents.ts`，实现只有这一处：把 intent 声明的五种事件原样播到
// `intent-sessions` 频道。intent 的 application / inbound 此前各自 import `@/ws/broadcaster`
// （四条 `legacy-outbound` 例外），现在只剩这一个专职投影文件——与本仓既有形态一致
// （`task-execution/infrastructure/taskLifecycleWsProjector.ts`、
// `collaboration/infrastructure/collaborationClarifyDraftEventPublisher.ts`）。
//
// wire 面逐字不变：频道键与 payload 字段与迁位前完全相同，前端一行不用改。
//
// RFC-668 (RFC-294 S18 step 1): the channel's key and topic type live here; the composition root builds the topic once
// per daemon application (`bootstrap/realtimeTopics.ts`) and hands the same instance to this publisher and the table.

import type { IntentSessionWsMessage } from '@agent-workflow/shared'
import { RealtimeTopic } from '@/platform/websocket/broadcaster'
import type {
  IntentSessionEvent,
  IntentSessionEventPublisher,
} from '../application/ports/intentSessionEvents'

/** RFC-234. */
export type IntentSessionsRealtimeTopic = RealtimeTopic<IntentSessionWsMessage>

export function createIntentSessionsRealtimeTopic(): IntentSessionsRealtimeTopic {
  return new RealtimeTopic('intent-sessions')
}

export function createIntentSessionWsPublisher(
  realtime: IntentSessionsRealtimeTopic,
): IntentSessionEventPublisher {
  return Object.freeze({
    publish(event: IntentSessionEvent): void {
      realtime.publish(event)
    },
  })
}
