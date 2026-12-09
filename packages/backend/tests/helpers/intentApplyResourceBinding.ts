import type { Actor } from './auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeIdentityAccess } from '../../src/modules/identity-access/composition'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
/**
 * Test-only composition of the same exact authority used by the HTTP bootstrap.
 *
 * RFC-359 —— 此前这里还交出一个 `resourceApply`（legacy SQLite 资源会话）。两台 apply
 * 引擎合一后资源会话由 `composeIntentApplyOperations` 自己按 `db` + `appHome` 装配，
 * 调用方只需要把 authority 递进去。
 */
export function intentApplyResourceBinding(db: PersistenceDb, actor: Actor) {
  const identityAccess = composeIdentityAccess(db, composeDisabledOwnerRuntimeTests())
  const context = identityAccess.contexts.fromAuthenticatedPrincipal(
    { userId: actor.user.id, source: actor.source },
    'http',
  )
  return Object.freeze({ authority: context.authority })
}
