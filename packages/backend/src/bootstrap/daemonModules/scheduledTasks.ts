import { createDigitalEmployeeIntegrationTriggerParticipantIn } from '@/modules/digital-employee/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeScheduledTaskRuntimeFor } from '@/modules/integration/composition/scheduledTasks'
import { composeIntegrationTriggerSnapshots } from '@/modules/resource-catalog/composition/integrationTrigger'
import { createForeignResourceGrantRows } from '@/modules/resource-catalog/composition/foreignResourceGrantRows'
import { assertNotBuiltin } from '@/modules/resource-catalog/public/types'
import { assertWorkflowSnapshotLaunchable } from '@/modules/resource-catalog/composition/agentLaunchResources'
import type { WebSocketRevalidation } from '@/platform/websocket/revalidation'
import { RESOURCE_ACL_REVALIDATION } from '@/modules/resource-catalog/composition/resourceAcl'

/** RFC-381: save and dispatch admission use the same candidate-aware launch gate. */
export function composeDaemonScheduledTaskModules(input: {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (the provider core's factory reference). */
  readonly accounts: Parameters<typeof composeScheduledTaskRuntimeFor>[0]['accounts']
  readonly assertAgentIntegrity: Parameters<
    typeof composeScheduledTaskRuntimeFor
  >[0]['validation']['assertAgentIntegrity']
  /** RFC-649: the application's WebSocket revalidation (a schedule ACL write wakes live sockets). */
  readonly revalidation: Pick<WebSocketRevalidation, 'revoked'>
  /** RFC-668: the application's `/ws/scheduled-tasks` topic. */
  readonly realtime: Parameters<typeof composeScheduledTaskRuntimeFor>[0]['realtime']
}) {
  const resourceSnapshots = composeIntegrationTriggerSnapshots(
    { assertNotBuiltin },
    createDigitalEmployeeIntegrationTriggerParticipantIn,
  )
  const scheduledTaskRuntime = composeScheduledTaskRuntimeFor({
    db: input.db,
    accounts: input.accounts,
    // RFC-660: Resource Catalog's grant rows for the schedules' grants (the ACL write binds its transaction).
    grantRows: createForeignResourceGrantRows,
    resourceSnapshots,
    validation: Object.freeze({
      assertWorkflowLaunchable: (
        workflow: Parameters<typeof assertWorkflowSnapshotLaunchable>[1],
      ) => assertWorkflowSnapshotLaunchable(input.db, workflow),
      assertAgentIntegrity: input.assertAgentIntegrity,
    }),
    // RFC-719: a schedule ACL write uses Resource Catalog's grant rows, so it triggers Resource Catalog's revalidation.
    resourceAclChanged: () => input.revalidation.revoked(RESOURCE_ACL_REVALIDATION),
    realtime: input.realtime,
  })
  return Object.freeze({ resourceSnapshots, scheduledTaskRuntime })
}
export type DaemonScheduledTaskModules = ReturnType<typeof composeDaemonScheduledTaskModules>
