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

interface HeldSocket {
  readonly data: { closing: boolean; revalidating: boolean }
}
interface Revalidating {
  readonly revalidation: WebSocketRevalidation
}

/**
 * Whether a registry still holds each of these sockets: a revocation freezes every socket it holds before anything
 * else, so this starts one and reads the freeze (which skips a closed socket, so each is re-opened for the look). The
 * pass itself may close what is held: look at the end of a case.
 */
export async function holdsSockets(
  connections: Revalidating,
  ...sockets: readonly HeldSocket[]
): Promise<boolean[]> {
  for (const { data } of sockets) {
    data.closing = false
    data.revalidating = false
  }
  const pass = connections.revalidation.revokedAndWait({ reason: 'held-sockets' })
  const held = sockets.map(({ data }) => data.revalidating)
  await pass.catch(() => undefined)
  return held
}

/** One targeted authority pass, waited for: it is over once it has thawed or closed every socket it froze. */
export async function authorityPass(
  connections: Revalidating,
  userId: string,
  revision: number,
  ...sockets: readonly HeldSocket[]
): Promise<void> {
  let failure: unknown
  connections.revalidation.authorityChanged(userId, revision, (error) => {
    failure = error
  })
  while (failure === undefined && sockets.some(({ data }) => data.revalidating && !data.closing))
    await Bun.sleep(1)
  if (failure !== undefined) throw failure
}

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
