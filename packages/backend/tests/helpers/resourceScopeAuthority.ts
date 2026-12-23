import { AuthorityClaimRegistry } from '@/modules/identity-access/application/operationContext'
import type { Actor } from './auth/actor'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { MemoryResourceScopeAccessParticipant } from '../../src/modules/memory/application/ports/resourceScopeAccess'
import type { MemoryScopeAuthority } from '../../src/modules/memory/public/queries'
import { composeResourceScopeAccessParticipant } from '../../src/modules/resource-catalog/composition/resourceScopeAuthorization'
import { composeRepositoryScopeAuthorization } from '../../src/modules/source-control/composition/repositoryScopeAuthorization'
import type { RepositoryScopeAuthorizationInTx } from '../../src/modules/source-control/public/participants'

/** 生产同一份装配：resource-catalog 的 scope 访问 participant（RFC-359 W4-D4 起两个 provider 同一份）。 */
export const TEST_RESOURCE_SCOPE_AUTHORIZATION: MemoryResourceScopeAccessParticipant<PersistenceTx> =
  composeResourceScopeAccessParticipant()

/** 生产同一份装配：source-control 的仓库 / 仓库组 scope 授权 participant（RFC-648 起由 bootstrap 经 memory 的目录绑定交入）。 */
export const TEST_REPOSITORY_SCOPE_AUTHORIZATION: RepositoryScopeAuthorizationInTx<PersistenceTx> =
  composeRepositoryScopeAuthorization()

/**
 * Test-only exact pair. The claim registry mints an opaque local authority;
 * tests may choose the legacy actor projection they are characterizing, but
 * they never cast or serialize the authority handle.
 */
export function resourceScopeAuthority(actor: Actor): MemoryScopeAuthority {
  const authority = new AuthorityClaimRegistry().mintLocalAuthority({
    userId: actor.user.id,
    source: actor.source,
  })
  return Object.freeze({ authority, actor })
}
