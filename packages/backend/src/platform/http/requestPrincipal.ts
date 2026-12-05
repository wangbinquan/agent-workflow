// RFC-640 — the request principal as the platform's HTTP and operation mechanisms read it. identity-access's
// authentication middleware mints the full principal (the legacy `Actor`) and puts it on the Hono context under
// REQUEST_PRINCIPAL_KEY; the route gate, the route operation record, the bound operation invoker and the token delete
// confirmation read only these facts. A request principal is an HTTP transport concept, so it lives here rather than in
// platform/contracts (RFC-294 design §3.4 keeps actors and business DTOs out of the contracts).
import type { Context } from 'hono'
import type { PatPurpose, Permission } from '@agent-workflow/shared'

/** The Hono context key the authentication middleware and the bound operation invoker set the principal under. */
export const REQUEST_PRINCIPAL_KEY = 'actor'

/** Where an authenticated request came from: a session cookie, a personal access token or the daemon token. */
export type RequestPrincipalSource = 'session' | 'pat' | 'daemon'

export interface RequestPrincipal {
  readonly user: { readonly id: string }
  readonly source: RequestPrincipalSource
  /** Already-resolved effective permissions, narrowed by the token's matrix for a personal access token. */
  readonly permissions: ReadonlySet<Permission>
  /** Present only for `source: 'pat'`. */
  readonly purpose?: PatPurpose
}

/** The principal on the context, or null before authentication (a public route answers without one). */
export function tryRequestPrincipalOf(c: Context): RequestPrincipal | null {
  return (c.get(REQUEST_PRINCIPAL_KEY) as RequestPrincipal | undefined) ?? null
}
