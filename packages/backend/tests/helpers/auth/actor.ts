// RFC-642 — test-side actor fixtures. Production retired `src/auth/actor.ts`:
//   - each context declares `Actor` once in its own `application/ports/actor.ts` (identity-access's public
//     `AuthenticatedAuthoritySnapshot`);
//   - bindings read the request principal with platform/http's `requestPrincipalOf<Actor>(c)`;
//   - production no longer shares an actor builder.
// Tests keep the old names here so a fixture reads the same as before; only the import path moved. `buildActor` is the
// retired builder verbatim (permissions from role + grants, a PAT narrowed by its matrix, purpose defaulting to
// `mcp_only`, everything frozen); memory's `actorFromAccount` is held equal to it by
// `rfc642-legacy-actor-retirement-boundary.test.ts`.
import type { Context } from 'hono'
import {
  resolveEffectiveAccountPermissions,
  resolveTokenPermissions,
  type PatPurpose,
  type Permission,
} from '@agent-workflow/shared'
import type { AuthenticatedAuthoritySnapshot } from '@/modules/identity-access/public/participants'
import { requestPrincipalOf, tryRequestPrincipalOf } from '@/platform/http/requestPrincipal'

export type Actor = AuthenticatedAuthoritySnapshot
export type ActorSource = Actor['source']

export function buildActor(opts: {
  user: Actor['user']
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

/** The request principal a route handler under test sees (production: `requestPrincipalOf<Actor>(c)`). */
export function actorOf(c: Context): Actor {
  return requestPrincipalOf<Actor>(c)
}

export function tryActorOf(c: Context): Actor | null {
  return tryRequestPrincipalOf<Actor>(c)
}
