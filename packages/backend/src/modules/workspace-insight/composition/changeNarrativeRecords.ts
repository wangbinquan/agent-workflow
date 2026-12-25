// RFC-731 — binds the change narrative's record to the selected database, and the start-up step that ends what an
// earlier process left running (it needs the database and a clock only, so it does not go through the route surface).
import type { Logger } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { interruptChangeNarrativesAtBoot } from '../application/changeNarrativeInterrupt'
import type { ChangeNarrativeRecords } from '../application/ports/changeNarrativeRecords'
import { createChangeNarrativeRecords } from '../infrastructure/changeNarrativeRecords'

export function composeChangeNarrativeRecords(db: PersistenceDb): ChangeNarrativeRecords {
  return createChangeNarrativeRecords(db)
}

export function composeChangeNarrativeInterrupt(input: {
  readonly db: PersistenceDb
  readonly log: Pick<Logger, 'info'>
}): () => Promise<void> {
  const records = createChangeNarrativeRecords(input.db)
  return () => interruptChangeNarrativesAtBoot(records, input.log, Date.now)
}
