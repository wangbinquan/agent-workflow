// RFC-036 — Actor type + helpers. Resolved by the HTTP authentication
// middleware (identity-access `inbound/http/authentication.ts` over the selected
// credential adapter) and stored on the Hono context under REQUEST_PRINCIPAL_KEY (`platform/http/requestPrincipal.ts`).
// Services / route handlers call actorOf(c) to access the current identity.

import type { Context } from 'hono'
import {
  resolveEffectiveAccountPermissions,
  resolveTokenPermissions,
  type PatPurpose,
  type Permission,
  type Role,
} from '@agent-workflow/shared'
import { UnauthorizedError } from '@/platform/errors/domainErrors'
import { REQUEST_PRINCIPAL_KEY } from '@/platform/http/requestPrincipal'

export interface ActorUser {
  id: string
  username: string
  displayName: string
  role: Role
  status: 'active' | 'disabled' | 'invited'
}

export type ActorSource = 'session' | 'pat' | 'daemon'

export interface Actor {
  user: ActorUser
  source: ActorSource
  /** Already-resolved effective account permissions, narrowed by PAT scopes for PAT actors. */
  permissions: ReadonlySet<Permission>
  /**
   * RFC-247 D2 — present only for `source: 'pat'`. Kept on the actor rather than
   * re-read per request so the purpose gate is a field comparison instead of
   * another DB round trip on every call.
   */
  purpose?: PatPurpose
  /**
   * RFC-247 D16 — which token this is, for the call audit. Present only for
   * `source: 'pat'`. The audit is keyed on the TOKEN rather than the user: two
   * of someone's tokens doing different things is precisely the distinction an
   * operator is trying to make when they open the log.
   */
  patId?: string
  /** RFC-305 OCC/revalidation fence for role + per-account grants. */
  authorityRevision?: number
}

export function buildActor(opts: {
  user: ActorUser
  source: ActorSource
  patScopes?: ReadonlyArray<Permission>
  patPurpose?: PatPurpose
  patId?: string
  additionalPermissions?: ReadonlyArray<Permission>
  authorityRevision?: number
}): Actor {
  const accountPermissions = resolveEffectiveAccountPermissions({
    role: opts.user.role,
    additionalPermissions: opts.additionalPermissions ?? [],
  })
  const permissions =
    opts.source === 'pat'
      ? resolveTokenPermissions({
          accountPermissions,
          matrix: opts.patScopes ?? [],
        })
      : accountPermissions
  return Object.freeze({
    user: Object.freeze({ ...opts.user }),
    source: opts.source,
    permissions,
    ...(opts.source === 'pat'
      ? {
          purpose: opts.patPurpose ?? ('mcp_only' as const),
          ...(opts.patId === undefined ? {} : { patId: opts.patId }),
        }
      : {}),
    authorityRevision: opts.authorityRevision ?? 0,
  })
}

/** Restore the exact context already retained by a durable operation. Do not
 * recalculate its permission set or fill absent optional fields on restart. */
export function restoreActorSnapshot(
  snapshot: Omit<Actor, 'permissions'> & { readonly permissions: readonly Permission[] },
): Actor {
  return Object.freeze({
    ...snapshot,
    user: Object.freeze({ ...snapshot.user }),
    permissions: new Set(snapshot.permissions),
  })
}

export function actorOf(c: Context): Actor {
  const actor = c.get(REQUEST_PRINCIPAL_KEY) as Actor | undefined
  if (!actor) throw new UnauthorizedError('no actor on context')
  return actor
}

/** Optional variant — handlers that may be called outside an auth scope (none yet, but exposed for tests). */
export function tryActorOf(c: Context): Actor | null {
  return (c.get(REQUEST_PRINCIPAL_KEY) as Actor | undefined) ?? null
}
