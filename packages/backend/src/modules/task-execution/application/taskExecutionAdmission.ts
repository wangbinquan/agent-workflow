import type { DelegatedRequestAuthorityFactory } from '@/modules/identity-access/public/participants'
import type {
  TaskExecutionResourceAuthority,
  TaskExecutionResourceBinding,
} from './ports/taskExecutionResourceSnapshots'
import type { TaskRunPorts } from './ports/taskRun'

type AdmissionRequest = Parameters<TaskRunPorts<unknown>['admission']['admit']>[0]

/**
 * May the task still run in its owner's name, and with which resources: null when it may not. A workflow frozen for a
 * review only says where the resources come from; it is not part of the question.
 */
export async function admitTaskExecution<Resources>(
  identity: Readonly<{
    delegatedRequests: DelegatedRequestAuthorityFactory
    taskExecutionResources: TaskExecutionResourceBinding
  }>,
  request: AdmissionRequest,
  open: (authority: TaskExecutionResourceAuthority, frozenReview: string | undefined) => Resources,
): Promise<Resources | null> {
  const granted = await identity.delegatedRequests.forTaskExecution({
    taskId: request.taskId,
    ownerUserId: request.ownerUserId,
  })
  if (granted === null) return null
  return open(
    Object.freeze({
      authority: granted.authority,
      actor: granted.actor,
      resources: identity.taskExecutionResources,
    }),
    request.frozenReview,
  )
}
