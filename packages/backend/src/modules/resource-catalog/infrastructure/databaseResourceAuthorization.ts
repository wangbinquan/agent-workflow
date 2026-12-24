// RFC-737 (RFC-294 design §3): who may see and change a resource, decided over one database's grant rows. This module's
// adapters and its composition bind the rules here; the rules keep no state, so a binding is made where it is asked.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createResourceAuthorizationApplication,
  type ResourceAuthorizationApplication,
} from '../application/resourceAuthorization'
import { createResourceGrantReadPort } from './resourceVisibility'

export const resourceAuthorizationFor = (db: PersistenceDb): ResourceAuthorizationApplication =>
  createResourceAuthorizationApplication(createResourceGrantReadPort(db))
