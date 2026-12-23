// RFC-668 — the realtime topics are instances the composition root builds once per daemon application
// (`bootstrap/realtimeTopics.ts`). A case that composes a publisher or a channel table without a whole application
// builds a fresh set here (no reset between cases: nothing outlives the set), and subscribes or publishes on the same
// topic it hands the publisher or the table.
import { createRealtimeTopics } from '../../src/bootstrap/realtimeTopics'
import type { RealtimeWebSocketTopics } from '../../src/modules/runtime-management/composition'
import type { MemoryRealtimeTopics } from '../../src/modules/memory/infrastructure/realtimeTopics'
import {
  createTaskRealtimeTopic,
  createTasksListRealtimeTopic,
} from '../../src/modules/task-execution/composition'
import type { TaskRealtimeTopic } from '../../src/modules/task-execution/infrastructure/realtimeTopics'
import type { TaskWsMessage } from '@agent-workflow/shared'

export { createRealtimeTopics as testRealtimeTopics }
/**
 * RFC-669: a fresh task topic, for a case that composes task-channel publishers (a projector harness, the collaboration
 * mechanics, a test topology) without a whole application; the case subscribes on the one it hands them.
 */
export { createTaskRealtimeTopic as testTaskRealtimeTopic }
/**
 * RFC-671: a fresh tasks-list topic, for a case that composes tasks-list publishers (a projector harness, a deletion, a
 * membership change) without a whole application; the case reads it with `captureTopic`.
 */
export { createTasksListRealtimeTopic as testTasksListRealtimeTopic }

/** Memory's two topics out of an application's set (the catalog and the distill work store publish on them). */
export function memoryRealtimeOf(
  topics: RealtimeWebSocketTopics = createRealtimeTopics(),
): MemoryRealtimeTopics {
  return Object.freeze({ memories: topics.memories, distillJobs: topics.memoryDistillJobs })
}

/** Collects what a fixed-key topic delivers, until `stop()`. */
export function captureTopic<M, C>(topic: {
  readonly key: string
  subscribe(key: string, listener: (msg: M, context: C | undefined) => void): () => void
}): { readonly messages: M[]; readonly contexts: (C | undefined)[]; stop(): void } {
  const messages: M[] = []
  const contexts: (C | undefined)[] = []
  const stop = topic.subscribe(topic.key, (msg, context) => {
    messages.push(msg)
    contexts.push(context)
  })
  return { messages, contexts, stop }
}

/** RFC-669: collects what a task topic delivers for one task, until `stop()`. */
export function captureTaskFrames(
  topic: TaskRealtimeTopic,
  taskId: string,
): { readonly messages: TaskWsMessage[]; stop(): void } {
  const messages: TaskWsMessage[] = []
  const stop = topic.subscribe(topic.keyOf(taskId), (msg) => messages.push(msg))
  return { messages, stop }
}
