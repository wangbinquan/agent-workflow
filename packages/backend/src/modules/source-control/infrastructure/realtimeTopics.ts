// RFC-668 (RFC-294 S18 step 1) — the realtime channel Source Control publishes on (RFC-033: one key per `/repos` batch
// import) and its key. The composition root builds the topic once per daemon application (`bootstrap/realtimeTopics.ts`)
// and hands the same instance to the cached-repository operations and to the channel table.
import type { RepoImportWsMessage } from '@agent-workflow/shared'
import { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'

export type RepoImportRealtimeTopic = RealtimeTopicFamily<RepoImportWsMessage>

export function createRepoImportRealtimeTopic(): RepoImportRealtimeTopic {
  return new RealtimeTopicFamily((batchId) => `repo-import:${batchId}`)
}
