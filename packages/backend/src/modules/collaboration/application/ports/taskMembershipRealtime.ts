/**
 * RFC-649 — collaboration announces a committed task membership change and waits until live realtime sessions
 * have been re-checked against it (RFC-244: the audience broadcast that follows must not reach a socket still
 * holding the old membership). The composition root binds it to the WebSocket connections' awaited revalidation with
 * this module's trigger (`TASK_MEMBERS_REVALIDATION`, RFC-719), so this module does not import the transport for it.
 *
 * RFC-671 — and then announces the change on the task list: the composition root binds `announceMembersChanged` to the
 * application's tasks-list topic (`task.members.changed` with the before ∪ after audience beside it). Collaboration
 * computes the audience; the frame and its delivery context are the channel's, so this module names neither.
 */
export interface TaskMembershipRealtimeRevalidation {
  membersChanged(): Promise<void>
  /** Called after `membersChanged()` settled (RFC-244 order): who saw the task before or sees it after the change. */
  announceMembersChanged(taskId: string, visibleUserIds: ReadonlySet<string>): void
}
