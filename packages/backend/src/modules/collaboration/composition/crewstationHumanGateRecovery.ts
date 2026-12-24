import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from './required-ports'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { HumanGateArtifactStore } from '../application/ports/humanGateArtifactStore'
import {
  HumanGateOperationRecovery,
  supersededPreparationInspector,
} from '../application/recoverHumanGateOperations'
import { DatabaseHumanGateOperationPersistence } from '../infrastructure/humanGateOperationPersistence'

/** Runs with the existing continuation owner. No second scheduler or local
 * artifact store is created; every journal mutation checks the current lease. */
export function composeCrewStationHumanGateRecovery(input: {
  readonly taskLock: HumanGateTaskLockPort
  readonly historyRestrictions: HistoryRestrictionPort
  readonly db: PersistenceDb
  readonly fence: CrewStationMutationFence
  readonly artifacts: HumanGateArtifactStore
  readonly now?: () => number
}) {
  const session = databaseSessionFor(input.db)
  const operations = new DatabaseHumanGateOperationPersistence(
    {
      ...session,
      transaction: (body) => {
        const lease = input.fence.current()
        return session.transaction(async (tx) => {
          await input.fence.assertHeld(tx, lease)
          return body(tx)
        })
      },
    },
    input.taskLock,
    { historyRestrictions: input.historyRestrictions },
  )
  return new HumanGateOperationRecovery({
    operations,
    artifacts: input.artifacts,
    now: input.now,
    preparedInspector: supersededPreparationInspector(operations),
  })
}
