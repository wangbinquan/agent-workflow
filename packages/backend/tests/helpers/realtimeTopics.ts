// RFC-668 — the realtime topics are instances the composition root builds once per daemon application
// (`bootstrap/realtimeTopics.ts`). A case that composes a publisher or a channel table without a whole application
// builds a fresh set here (no reset between cases: nothing outlives the set), and subscribes or publishes on the same
// topic it hands the publisher or the table.
import { createRealtimeTopics } from '../../src/bootstrap/realtimeTopics'
import type { RealtimeWebSocketTopics } from '../../src/modules/runtime-management/composition'
import type { MemoryRealtimeTopics } from '../../src/modules/memory/composition'

export { createRealtimeTopics as testRealtimeTopics }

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
