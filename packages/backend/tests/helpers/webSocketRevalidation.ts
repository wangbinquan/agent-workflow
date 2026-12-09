// RFC-649 — the WebSocket revalidation is an instance the composition root builds (ws/connections.ts). Cases that
// compose a write point without any WebSocket hand it one of these: a quiet port where nothing can be live, or a
// recording one where the case asserts that the write point announced itself.
import type { ResourceAclChangeNotice } from '@/modules/resource-catalog/application/ports/resourceAclChangeNotice'
import type { TaskMembershipRealtimeRevalidation } from '@/modules/collaboration/application/ports/taskMembershipRealtime'
import type { WebSocketRevalidation } from '@/platform/websocket/revalidation'

/** No live connection can exist in the case: every announcement is a no-op. */
export const QUIET_REVALIDATION: WebSocketRevalidation = Object.freeze({
  revoked() {},
  async revokedAndWait() {},
  authorityChanged() {},
})

export const QUIET_ACL_CHANGE_NOTICE: ResourceAclChangeNotice = Object.freeze({ aclChanged() {} })

export const QUIET_MEMBERSHIP_REALTIME: TaskMembershipRealtimeRevalidation = Object.freeze({
  async membersChanged() {},
  // RFC-671: the membership change's task list frame; nothing reads it in a case without WebSocket.
  announceMembersChanged() {},
})

/** Records every ACL change announcement. */
export function recordingAclChangeNotice(): ResourceAclChangeNotice & {
  readonly count: () => number
} {
  let count = 0
  return Object.freeze({
    aclChanged() {
      count += 1
    },
    count: () => count,
  })
}
