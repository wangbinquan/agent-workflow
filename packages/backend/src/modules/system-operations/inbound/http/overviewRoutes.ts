// RFC-190 — GET /api/overview: aggregate per-actor-visible resource counts +
// 7-day task stats for the homepage capability portal. Read-only; sits behind
// the global /api/* multiAuth only (no coarse permission gate) — per-key
// permission granularity is expressed as nulls by system-operations/application/overview.ts.
import type { Hono } from 'hono'

import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { registerRoute } from '@/platform/http/routeRegistry'
import type { DirectAuthorityBinding } from '@/modules/identity-access/public/participants'
import type { SystemOverviewQuery } from '../../application/overview'

export interface OverviewRouteAuthorization {
  readonly directAuthority: DirectAuthorityBinding
}

export type OverviewRouteQuery = SystemOverviewQuery

export function mountOverviewRoutes(
  app: Hono,
  authorization: OverviewRouteAuthorization,
  query: OverviewRouteQuery,
): void {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/overview',
      permissions: [],
      publicReason:
        'no single coarse point: each aggregate key is independently permission-gated and nulls unauthorized counts. Identity is still required because this path is not in multiAuth PUBLIC_PATH_PREFIXES.',
      tokenAccess: 'allow',
      summary: 'Home page aggregate counters',
    },
    async (c) => {
      const actor = requestPrincipalOf<Actor>(c)
      return c.json(
        await query.execute({
          actor,
          authority: authorization.directAuthority.authorityForLegacyProjection(actor),
        }),
      )
    },
  )
}
