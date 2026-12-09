/** Closed identity projection used by task visibility participants. */
export interface TaskAuthorizationSubject {
  readonly userId: string
  readonly canReadAllTasks: boolean
}

export interface TaskAuthorizationLookupInput {
  readonly subject: TaskAuthorizationSubject
  readonly taskId: string
}

export interface VisibleTaskIdsInput {
  readonly subject: TaskAuthorizationSubject
  readonly taskIds: readonly string[]
}

/**
 * Provider-neutral, Promise-shaped task visibility read port. RFC-676: visibility only — the acting member check
 * (`canActOnTask` before) is collaboration's own `hasActingMembership`, and the implementation composes collaboration's
 * member task ids subquery (`infrastructure/taskAuthorization.ts`).
 */
export interface TaskAuthorizationQueries {
  canViewTask(input: TaskAuthorizationLookupInput): Promise<boolean>
  visibleTaskIds(input: VisibleTaskIdsInput): Promise<ReadonlySet<string>>
}

/**
 * SQLite transaction-bound twin. It is intentionally synchronous so a caller
 * can revalidate visibility inside the exact `DbTxSync` commit boundary.
 */
export interface TaskAuthorizationParticipantInTx {
  canViewTask(input: TaskAuthorizationLookupInput): boolean
  visibleTaskIds(input: VisibleTaskIdsInput): ReadonlySet<string>
}

/** PostgreSQL transaction-bound twin for one already-reserved connection. */
export interface AsyncTaskAuthorizationParticipantInTx {
  canViewTask(input: TaskAuthorizationLookupInput): Promise<boolean>
  visibleTaskIds(input: VisibleTaskIdsInput): Promise<ReadonlySet<string>>
}
