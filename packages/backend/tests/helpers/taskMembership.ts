// RFC-674: task membership exactly as the daemon composes it (`composeTaskMembershipOperations` over the test participant
// bindings, the role policy and identity-access's account reads), for the cases that used to call the use cases in
// `infrastructure/taskCollab.ts` directly; and the answer-rights decision (owner / collaborator / global task authority,
// never an observer) that review, clarify and change-narrative take through `CollaborationTaskAccessPort.resolveTask`,
// which replaced the dead `requireTaskMember`.
import {
  composeTaskMembershipOperations,
  createCollaborationTaskAccessPort,
} from '@/modules/collaboration/composition'
import type { TaskMembershipRealtimeRevalidation } from '@/modules/collaboration/composition/required-ports'
import { createAccountDirectoryReads } from '@/modules/identity-access/composition/accountDirectoryReads'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskActorRole } from '@agent-workflow/shared'
import type { Actor } from './auth/actor'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import { QUIET_MEMBERSHIP_REALTIME } from './webSocketRevalidation'

/** The five membership operations task-execution's routes take (realtime defaults to the quiet port). */
export function taskMembershipFor(
  db: PersistenceDb,
  realtime: TaskMembershipRealtimeRevalidation = QUIET_MEMBERSHIP_REALTIME,
) {
  return composeTaskMembershipOperations(
    db,
    composeCollaborationTaskRolePolicy(),
    taskExecutionParticipants,
    realtime,
    createAccountDirectoryReads(db),
  )
}

/** The actor's answer-rights role on the task (`null`: not a member with answer rights; the callers' 403). */
export async function taskActorRole(
  db: PersistenceDb,
  actor: Actor,
  taskId: string,
): Promise<TaskActorRole | null> {
  const access = await createCollaborationTaskAccessPort(
    db,
    taskExecutionParticipants,
    composeCollaborationTaskRolePolicy(),
  ).resolveTask(actor, taskId)
  if (access.task === null) throw new Error(`task '${taskId}' not found`)
  return access.actorRole
}
