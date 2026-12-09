// RFC-668 (moved from `platform/websocket/broadcaster.ts`) — the process-local delivery contexts this context's realtime
// frames carry beside them. They are never serialized to clients; the realtime channel table (runtime-management) reads
// them in its frame gates through `public/types`.

/**
 * Process-local authorization snapshot for a deleted workflow. The delete service captures it in the same transaction as
 * the deleted row so a cold WebSocket connection can still be gated after that row is gone.
 */
export interface WorkflowDeletedAudienceContext {
  kind: 'workflow.deleted-audience'
  workflowId: string
  visibility: 'public' | 'private'
  ownerUserId: string | null
  grantedUserIds: ReadonlySet<string>
}

export type WorkflowsBroadcastContext = WorkflowDeletedAudienceContext

export interface WorkgroupDeletedAudienceContext {
  kind: 'workgroup.deleted-audience'
  workgroupId: string
  visibility: 'public' | 'private'
  ownerUserId: string | null
  grantedUserIds: ReadonlySet<string>
}

export type WorkgroupsBroadcastContext = WorkgroupDeletedAudienceContext

/** Owner identity is authorization metadata and is never serialized on wire. */
export interface McpRuntimeTestBroadcastContext {
  kind: 'mcp-runtime-test-owner'
  ownerUserId: string
}
