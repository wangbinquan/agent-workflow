import { AuthorityClaimRegistry } from '@/modules/identity-access/application/operationContext'
import type { Actor } from './auth/actor'

/**
 * Test-only: the opaque authority handle of the actor the case applies as.
 *
 * RFC-359 —— 此前这里还交出一个 `resourceApply`（legacy SQLite 资源会话）。两台 apply
 * 引擎合一后资源会话由 `composeIntentApplyOperations` 自己按 `db` + `appHome` 装配，
 * 调用方只需要把 authority 递进去。
 */
export function intentApplyResourceBinding(actor: Actor) {
  const authority = new AuthorityClaimRegistry().mintLocalAuthority({
    userId: actor.user.id,
    source: actor.source,
  })
  return Object.freeze({ authority })
}
