// RFC-630 §3.2 / RFC-656: run observation's alert facts come from two owners — task execution owns the lifecycle
// alerts, system operations the recovery events. Bootstrap joins the halves into the one platform contract; neither
// owner knows the other or the consumer.
import { createProcessRecoveryEventFacts } from '@/modules/system-operations/composition/processRecoveryEventFacts'
import { createProcessLifecycleAlertFacts } from '@/modules/task-execution/composition/processFacts'
import type { ProcessAlertFacts } from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function composeProcessAlertFacts(db: PersistenceDb): ProcessAlertFacts {
  const alerts = createProcessLifecycleAlertFacts(db)
  const recovery = createProcessRecoveryEventFacts(db)
  return {
    alerts: alerts.alerts,
    openAlerts: alerts.openAlerts,
    recoveryEvents: recovery.recoveryEvents,
  }
}
