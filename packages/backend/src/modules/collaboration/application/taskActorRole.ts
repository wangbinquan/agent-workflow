import type { TaskActorRole } from '@agent-workflow/shared'
import { ForbiddenError } from '@/platform/errors/domainErrors'

/**
 * RFC-099: taking part in a task's collaboration — answering, deciding, asking for more — belongs to its members and to
 * whoever may act for every task. Someone who only sees the task has no role in it.
 */
export function requireTaskActorRole(role: TaskActorRole | null): TaskActorRole {
  if (role !== null) return role
  throw new ForbiddenError(
    'not-task-member',
    'only task members or an actor with the required global task authority can do this',
  )
}
