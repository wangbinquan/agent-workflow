// RFC-715 — what every assembly that drives a restore binds: the owners' restore normalization participants (the
// same set the hosted restore Job runs) and the live schema a PostgreSQL verification opens its client with.
// RFC-717: and the archive members (the owners' backup / restore participants).
import type { LocalRestoreDrivers } from '@/modules/system-operations/composition'
import type { RestoreNormalizationParticipant } from '@/modules/system-operations/composition/required-ports'
import { createRestoreTaskNormalization } from '@/modules/task-execution/composition'
import { composeBackupArchiveMembers } from './backupArchiveMembers'
import { persistenceSchemaBinding } from './persistenceSchema'

/** The owner participants of every restore — hosted and standalone, SQLite and PostgreSQL. */
export function composeRestoreNormalization(): readonly RestoreNormalizationParticipant[] {
  return [createRestoreTaskNormalization()]
}

export function composeRestoreDrivers(): LocalRestoreDrivers {
  return Object.freeze({
    liveSchema: persistenceSchemaBinding,
    normalization: composeRestoreNormalization(),
    members: composeBackupArchiveMembers(),
  })
}
