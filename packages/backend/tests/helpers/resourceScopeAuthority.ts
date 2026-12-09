import type { Actor } from './auth/actor'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { composeIdentityAccess } from '../../src/modules/identity-access/composition'
import type { MemoryResourceScopeAccessParticipant } from '../../src/modules/memory/application/ports/resourceScopeAccess'
import type { MemoryScopeAuthority } from '../../src/modules/memory/public/queries'
import { composeResourceScopeAccessParticipant } from '../../src/modules/resource-catalog/composition/resourceScopeAuthorization'
import { composeRepositoryScopeAuthorization } from '../../src/modules/source-control/composition/repositoryScopeAuthorization'
import type { RepositoryScopeAuthorizationInTx } from '../../src/modules/source-control/public/participants'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
/** 生产同一份装配：resource-catalog 的 scope 访问 participant（RFC-359 W4-D4 起两个 provider 同一份）。 */
export const TEST_RESOURCE_SCOPE_AUTHORIZATION: MemoryResourceScopeAccessParticipant<PersistenceTx> =
  composeResourceScopeAccessParticipant()

/** 生产同一份装配：source-control 的仓库 / 仓库组 scope 授权 participant（RFC-648 起由 bootstrap 经 memory 的目录绑定交入）。 */
export const TEST_REPOSITORY_SCOPE_AUTHORIZATION: RepositoryScopeAuthorizationInTx<PersistenceTx> =
  composeRepositoryScopeAuthorization()

/**
 * Test-only exact pair. The fixture runtime mints an opaque local authority;
 * tests may choose the legacy actor projection they are characterizing, but
 * they never cast or serialize the authority handle.
 */
// RFC-359：函数体把 db 直接转手给收 `PersistenceDb` 的 `composeIdentityAccess`，
// 入参写 `DbClient` 是纯类型债——它把这个夹具挡在双引擎用例之外。
export function resourceScopeAuthority(db: PersistenceDb, actor: Actor): MemoryScopeAuthority {
  const identityAccess = composeIdentityAccess(db, composeDisabledOwnerRuntimeTests())
  const context = identityAccess.contexts.fromAuthenticatedPrincipal(
    { userId: actor.user.id, source: actor.source },
    'http',
  )
  return Object.freeze({ authority: context.authority, actor })
}
