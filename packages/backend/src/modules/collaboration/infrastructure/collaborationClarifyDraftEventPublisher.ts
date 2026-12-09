import type { TaskWsMessage } from '@agent-workflow/shared'
import type { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'
import type { ClarifyFollowupEvents } from '../application/ports/clarifyFollowup'
import type { CollaborationClarifyDraftEventPublisher } from '../application/ports/collaborationRouteOperations'

/**
 * Immediate task-channel projection for committed collaborative draft edits. RFC-669: on the application's task topic
 * (`realtime`, the one its channel table subscribes on).
 */
export function createCollaborationClarifyDraftEventPublisher(
  realtime: RealtimeTopicFamily<TaskWsMessage>,
): CollaborationClarifyDraftEventPublisher {
  const publisher: CollaborationClarifyDraftEventPublisher = {
    async publish(input): Promise<void> {
      realtime.publish(input.taskId, {
        id: -1,
        type: 'clarify.draft.updated',
        nodeRunId: input.nodeRunId,
        roundId: input.roundId,
        questionId: input.questionId,
        editor: input.editor,
        ts: input.occurredAt,
      })
    },
  }
  return Object.freeze(publisher)
}

/**
 * RFC-372 O8: synthetic task-channel frame; the round detail carries the follow-up state (RFC-669: on `realtime`). Typed
 * with `satisfies` so the RFC-653 gate sees the method implement the port (the HEAD `Object.freeze` literal hid it).
 */
export function createClarifyFollowupEvents(
  realtime: RealtimeTopicFamily<TaskWsMessage>,
): ClarifyFollowupEvents {
  return Object.freeze({
    changed(input: { taskId: string; nodeRunId: string; roundId: string }) {
      realtime.publish(input.taskId, {
        id: -1,
        type: 'clarify.followup.updated',
        nodeRunId: input.nodeRunId,
        roundId: input.roundId,
        ts: Date.now(),
      })
    },
  } satisfies ClarifyFollowupEvents)
}
