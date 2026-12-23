import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import {
  createResourceScopeAccessParticipant,
  type ResourceScopeAccessParticipant,
} from '../application/participants/resourceAuthorization'
import { resourceScopeAccessReads } from '../infrastructure/aggregateAdapters/resourceScopeAuthorization'

/** Bootstrap-only composition seam for memory's atomic resource-scope access port（两个 provider 同一份）。 */
export function composeResourceScopeAccessParticipant(): ResourceScopeAccessParticipant<PersistenceTx> {
  return createResourceScopeAccessParticipant(resourceScopeAccessReads)
}
