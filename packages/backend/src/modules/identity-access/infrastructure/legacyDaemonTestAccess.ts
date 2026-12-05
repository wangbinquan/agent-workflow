// RFC-221 compatibility seam: the exact database object a pre-RFC-221 test fixture registered keeps daemon-token admin
// access; production clients are never registered. RFC-639: read here because a composition root must not import `db/`
// (the auth runtime's assembly hands its `db` input straight through), and in a file of its own because importing
// `db/client` marks a file as SQLite-owning for the transaction guards (RFC-629 S-10), which the neutral auth persistence
// is not.
import { allowsLegacyDaemonTestAccess } from '@/db/client'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function legacyDaemonTestAccessFor(db: PersistenceDb): boolean {
  return allowsLegacyDaemonTestAccess(db)
}
