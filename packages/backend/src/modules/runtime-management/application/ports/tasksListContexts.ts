// RFC-671 (RFC-294 S18 step 2, part two; moved from `platform/websocket/broadcaster.ts`) — the process-local delivery
// contexts the tasks-list channel's frames carry beside them. They are never serialized to clients: the channel table's
// tasks-list frame gate (this context's `infrastructure/realtimeWebSocketChannels.ts`) reads them, so they are declared
// here and reach the channel's publishers through `public/types` (Task Execution) or the composition root (the task
// membership and employee case frames, whose audiences Collaboration and Digital Employee compute).

export interface TaskMembersChangedAudienceContext {
  kind: 'task.members-changed-audience'
  taskId: string
  /** Union of the before/after owner + collaborator audiences. */
  visibleUserIds: ReadonlySet<string>
}

export interface TaskDeletedAudienceContext {
  kind: 'task.deleted-audience'
  taskId: string
  /** Owner + collaborators frozen before the task row disappears. */
  visibleUserIds: ReadonlySet<string>
}

/** RFC-330 —— employee case owner / members changed; before ∪ after audience. */
export interface EmployeeCaseMembersChangedAudienceContext {
  kind: 'employee-case.members-changed-audience'
  caseId: string
  visibleUserIds: ReadonlySet<string>
}

export type TasksListBroadcastContext =
  | TaskMembersChangedAudienceContext
  | TaskDeletedAudienceContext
  | EmployeeCaseMembersChangedAudienceContext
