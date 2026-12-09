// RFC-668 (RFC-294 S18 step 1) — the two realtime channels Memory publishes on and their keys. The composition root
// builds each topic once per daemon application (`bootstrap/realtimeTopics.ts`) and hands the same instance to the
// catalog, the distill work store and the channel table.
import type { MemoryDistillJobWsMessage, MemoryWsMessage } from '@agent-workflow/shared'
import { RealtimeTopic } from '@/platform/websocket/broadcaster'

/** RFC-041: the platform-wide memory candidate / promotion stream. */
export type MemoriesRealtimeTopic = RealtimeTopic<MemoryWsMessage>
/** RFC-041 / RFC-305: the capability-gated distill queue monitor. */
export type MemoryDistillJobsRealtimeTopic = RealtimeTopic<MemoryDistillJobWsMessage>

export interface MemoryRealtimeTopics {
  readonly memories: MemoriesRealtimeTopic
  readonly distillJobs: MemoryDistillJobsRealtimeTopic
}

export function createMemoriesRealtimeTopic(): MemoriesRealtimeTopic {
  return new RealtimeTopic('memories')
}

export function createMemoryDistillJobsRealtimeTopic(): MemoryDistillJobsRealtimeTopic {
  return new RealtimeTopic('memory-distill-jobs')
}
