import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { createRepositoryScopeAuthorizationInTx } from '../application/repositoryScopeAuthorization'
import { repositoryScopeExistenceReads } from '../infrastructure/repositoryScopeAuthorization'
import type { RepositoryScopeAuthorizationInTx } from '../public/participants'

/** RFC-648: the repository / repository-group scope authorization memory's catalog takes from bootstrap. */
export function composeRepositoryScopeAuthorization(): RepositoryScopeAuthorizationInTx<PersistenceTx> {
  return createRepositoryScopeAuthorizationInTx(repositoryScopeExistenceReads)
}
