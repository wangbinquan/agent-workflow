// RFC-668 (RFC-294 S18 step 1) — the three realtime channels Resource Catalog publishes on: their keys, message and
// delivery-context types. The composition root builds each topic once per daemon application
// (`bootstrap/realtimeTopics.ts`) and hands the same instance to these publishers and to the channel table.
import type {
  McpRuntimeTestWsMessage,
  WorkflowsWsMessage,
  WorkgroupsWsMessage,
} from '@agent-workflow/shared'
import { RealtimeTopic } from '@/platform/websocket/broadcaster'
import type {
  McpRuntimeTestBroadcastContext,
  WorkflowsBroadcastContext,
  WorkgroupsBroadcastContext,
} from '../application/ports/realtimeContexts'

export type WorkflowsRealtimeTopic = RealtimeTopic<WorkflowsWsMessage, WorkflowsBroadcastContext>
export type WorkgroupsRealtimeTopic = RealtimeTopic<WorkgroupsWsMessage, WorkgroupsBroadcastContext>
/** RFC-238. */
export type McpRuntimeTestsRealtimeTopic = RealtimeTopic<
  McpRuntimeTestWsMessage,
  McpRuntimeTestBroadcastContext
>

export function createWorkflowsRealtimeTopic(): WorkflowsRealtimeTopic {
  return new RealtimeTopic('workflows')
}

export function createWorkgroupsRealtimeTopic(): WorkgroupsRealtimeTopic {
  return new RealtimeTopic('workgroups')
}

export function createMcpRuntimeTestsRealtimeTopic(): McpRuntimeTestsRealtimeTopic {
  return new RealtimeTopic('mcp-runtime-tests')
}
