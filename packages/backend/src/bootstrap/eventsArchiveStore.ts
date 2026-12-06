// RFC-665 (RFC-294 S17 batch 9): the node-event archive's store comes from two owners — task execution owns the events and
// runs it counts, reads and deletes, system operations the maintenance state that holds the archive's watermarks.
// Bootstrap joins the halves into the one platform port on the same handle; neither owner knows the other (the shape of
// `processAlertFacts.ts`). Both maintenance Worker adapters build their store here.
import { createMaintenanceStateStore } from '@/modules/system-operations/composition/maintenanceState'
import { createTaskNodeEventArchiveStore } from '@/modules/task-execution/composition'
import type { EventsArchiveStore } from '@/platform/background/eventsArchiveStorePort'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function composeEventsArchiveStore(db: PersistenceDb): EventsArchiveStore {
  return Object.freeze({
    ...createTaskNodeEventArchiveStore(db),
    ...createMaintenanceStateStore(db),
  })
}
