// RFC-640 — the request principal as the platform's HTTP and operation mechanisms read it. identity-access's
// authentication middleware mints the full principal (its public `AuthenticatedAuthoritySnapshot`) and puts it on the
// Hono context under REQUEST_PRINCIPAL_KEY; the route gate, the route operation record, the bound operation invoker and
// the token delete confirmation read only these facts. A request principal is an HTTP transport concept, so it lives
// here rather than in platform/contracts (RFC-294 design §3.4 keeps actors and business DTOs out of the contracts).
//
// RFC-642 — the two accessors are generic so a binding can name the full principal it consumes
// (`requestPrincipalOf<Actor>(c)`, `Actor` being its context's port alias of that snapshot) without this file
// importing a module. Same key, same cast and same 401 as the retired `auth/actor.ts` `actorOf` / `tryActorOf`.
import type { Context } from 'hono'
import type { PatPurpose, Permission } from '@agent-workflow/shared'
import { UnauthorizedError } from '@/platform/errors/domainErrors'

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

/** The principal on the context; a request that reached here without one is unauthenticated (401). */
export function requestPrincipalOf<P extends RequestPrincipal = RequestPrincipal>(c: Context): P {
  const principal = c.get(REQUEST_PRINCIPAL_KEY) as P | undefined
  if (!principal) throw new UnauthorizedError('no actor on context')
  return principal
}

/** The principal on the context, or null before authentication (a public route answers without one). */
export function tryRequestPrincipalOf<P extends RequestPrincipal = RequestPrincipal>(
  c: Context,
): P | null {
  return (c.get(REQUEST_PRINCIPAL_KEY) as P | undefined) ?? null
}

/** RFC-663: the transport a request arrived on — the bound MCP invoker marks its requests; everything else is HTTP. */
export function requestTransportOf(c: Context): 'http' | 'mcp' {
  return c.get('operationTransport') === 'mcp' ? 'mcp' : 'http'
}
