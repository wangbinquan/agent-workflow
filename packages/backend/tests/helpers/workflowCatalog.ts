import { createScheduledTaskReferenceFacts } from '@/modules/integration/composition/scheduledTaskReferenceFacts'
import { composeSubjectTaskReferencePort } from '@/modules/task-execution/composition'
// RFC-359 —— 双引擎测试用的工作流目录装配：一份中立装配，两个 provider 共用；用例体本身看不见 provider。

import { buildActor } from './auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { AuthorityClaimRegistry } from '@/modules/identity-access/application/operationContext'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import { composeDatabaseWorkflowCatalog } from '@/modules/resource-catalog/composition/workflowOperations'
import type { WorkflowOperationContext } from '@/modules/resource-catalog/public/participants'
import type { WorkflowCatalogModule } from '@/modules/resource-catalog/application/catalogModules'
import { QUIET_ACL_CHANGE_NOTICE } from './webSocketRevalidation'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import {
  createWorkflowsRealtimeTopic,
  type WorkflowsRealtimeTopic,
} from '@/modules/resource-catalog/composition'

export function workflowCatalogFor(
  db: PersistenceDb,
  /** RFC-668: the topic the catalog's frames go to (a case that observes them passes its own). */
  realtime: WorkflowsRealtimeTopic = createWorkflowsRealtimeTopic(),
): WorkflowCatalogModule {
  return composeDatabaseWorkflowCatalog({
    realtime,
    aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
    taskReferences: composeSubjectTaskReferencePort,
    scheduleReferences: createScheduledTaskReferenceFacts,
    db,
    resourceCatalog: composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db,
    }),
    skillContent: { isAvailable: async () => true },
  })
}

export function workflowAuthorityFor(
  userId: string,
  role: 'admin' | 'user' = 'admin',
): WorkflowOperationContext {
  const actor = buildActor({
    user: { id: userId, username: `u-${userId}`, displayName: userId, role, status: 'active' },
    source: 'session',
  })
  return new AuthorityClaimRegistry().mintDirectAuthority(
    { userId: actor.user.id, source: actor.source },
    { ...actor, userId: actor.user.id },
  ).actor
}
