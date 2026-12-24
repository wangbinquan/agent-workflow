// RFC-737 (RFC-294 design §3): who may see and change a resource, decided over one database's grant rows. This module's
// adapters and its composition ask the same instance, one for each database handle.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createResourceAuthorizationApplication,
  type ResourceAuthorizationApplication,
} from '../application/resourceAuthorization'
import { createResourceGrantReadPort } from './resourceVisibility'

const authorizations = new WeakMap<PersistenceDb, ResourceAuthorizationApplication>()

export function resourceAuthorizationFor(db: PersistenceDb): ResourceAuthorizationApplication {
  const current = authorizations.get(db)
  if (current !== undefined) return current
  const created = createResourceAuthorizationApplication(createResourceGrantReadPort(db))
  authorizations.set(db, created)
  return created
}
