// RFC-650 — the outbound authority fence's judgement (RFC-305 / RFC-317 T41), moved out of the WebSocket transport.
//
// The transport asks one synchronous question per frame: is this account still active, and is its authority revision
// still the one the connection resolved? Identity-access owns `users.status` / `users.access_revision`, so it answers:
// `current` (deliver), `closed` (the account is gone or no longer active: the socket closes as expired) or
// `{ stale }` (freeze and refresh the account's sockets to the committed revision). A read that throws propagates; the
// transport fails closed on it exactly like `closed`.
import type { UserAccessFenceReader } from './ports/userAccessRepository'

export type AuthorityFenceVerdict = 'current' | 'closed' | { readonly stale: number }

export interface AuthorityFencePrincipal {
  readonly user: { readonly id: string }
  readonly authorityRevision?: number
}

export interface AuthorityFence {
  verdict(principal: AuthorityFencePrincipal): AuthorityFenceVerdict
}

export function createAuthorityFence(reader: UserAccessFenceReader): AuthorityFence {
  return Object.freeze({
    verdict(principal: AuthorityFencePrincipal): AuthorityFenceVerdict {
      const fence = reader.readAuthorityFence(principal.user.id)
      if (fence === null || fence.status !== 'active') return 'closed'
      if (fence.accessRevision === (principal.authorityRevision ?? 0)) return 'current'
      return Object.freeze({ stale: fence.accessRevision })
    },
  })
}
