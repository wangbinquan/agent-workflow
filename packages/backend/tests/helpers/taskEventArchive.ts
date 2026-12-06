// RFC-395 II-b package O3: exercise archive mechanics through the injected Task-owned store.
// RFC-665: the store is the bootstrap join of task execution's events half and system operations' watermark half.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeEventsArchiveStore } from '@/bootstrap/eventsArchiveStore'
import { archiveEventsWithStore } from '@/platform/persistence/sqlite/systemEventsArchive'

export function archiveEvents(
  db: PersistenceDb,
  ...args: Parameters<typeof archiveEventsWithStore> extends [unknown, ...infer Args] ? Args : never
) {
  return archiveEventsWithStore(composeEventsArchiveStore(db), ...args)
}
