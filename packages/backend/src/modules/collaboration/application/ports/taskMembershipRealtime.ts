/**
 * RFC-649 — collaboration announces a committed task membership change and waits until live realtime sessions
 * have been re-checked against it (RFC-244: the audience broadcast that follows must not reach a socket still
 * holding the old membership). The composition root binds it to the WebSocket connections' awaited revalidation
 * (reason `task-members-changed`), so this module no longer imports `ws/` for it.
 */
export interface TaskMembershipRealtimeRevalidation {
  membersChanged(): Promise<void>
}
