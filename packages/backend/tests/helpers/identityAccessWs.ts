import type { Actor } from './auth/actor'
import type { IdentityAccessRuntime } from '../../src/modules/identity-access/composition'
import type {
  DirectAuthenticatedAuthority,
  DirectRequestAuthority,
} from '../../src/modules/identity-access/public/participants'
import { createAuthorityFence } from '../../src/modules/identity-access/application/authorityFence'
import type { RealtimePresence } from '../../src/modules/runtime-management/application/ports/realtimePresence'
import type { WebSocketAccountFence } from '../../src/platform/websocket/ports'
import { admitTestDirectAuthority } from './identityAccessAuthority'

export const TEST_DIRECT_AUTHORITY = Object.freeze({}) as DirectRequestAuthority

/** RFC-650 — what a fixture connection takes from identity-access: the account fence and presence. */
export interface IdentityAccessWsFixture {
  readonly accountFence: WebSocketAccountFence<Actor>
  readonly presence: RealtimePresence
}

export const STUB_PRESENCE: RealtimePresence = Object.freeze({
  connections: { open: () => null },
  query: { snapshot: () => [] },
})

/** An always-active account at `revision`, judged by identity-access's real fence. */
export function stubIdentityAccessWs(revision = 0): IdentityAccessWsFixture {
  return Object.freeze({
    accountFence: createAuthorityFence({
      readAuthorityFence: () => ({ status: 'active' as const, accessRevision: revision }),
    }),
    presence: STUB_PRESENCE,
  })
}

export function bindIdentityAccessWs(runtime: IdentityAccessRuntime): IdentityAccessWsFixture {
  return Object.freeze({
    accountFence: runtime.accountFence,
    presence: { connections: runtime.presenceConnections, query: runtime.presenceQuery },
  })
}

export async function admitWsIdentity(
  runtime: IdentityAccessRuntime,
  userId: string,
  source: 'session' | 'pat' | 'daemon' = 'session',
): Promise<{
  readonly actor: Actor
  readonly authority: DirectRequestAuthority
  readonly identityAccess: IdentityAccessWsFixture
}> {
  const identity = await admitTestDirectAuthority(runtime.directAuthority, { userId, source })
  if (identity === null) throw new Error(`test identity '${userId}' is not active`)
  return Object.freeze({
    actor: identity.actor as DirectAuthenticatedAuthority as Actor,
    authority: identity.authority,
    identityAccess: bindIdentityAccessWs(runtime),
  })
}
