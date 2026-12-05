// RFC-639 — the admin "Test connection" probe (RFC-220 design §7), split out of the OIDC provider service because it
// resolves the provider's endpoints with `forceFresh` and fetches the JWKS. The method body is the former
// `createOidcProvidersService(...).probe` verbatim; it shares the endpoint caches with the login route through the one
// `./endpoints` module.
import type { OidcProvider } from '@agent-workflow/shared'
import { timeoutSignal } from '@/platform/contracts/timeoutSignal'
import type {
  EndpointSource,
  OidcProviderProbe,
  ProbeResult,
} from '../../application/ports/oidcProviderProbe'
import { resolveEndpoints } from './endpoints'

export function createOidcProviderProbe(): OidcProviderProbe {
  return {
    async probe(
      provider: OidcProvider,
      fetcher: typeof fetch = globalThis.fetch,
    ): Promise<ProbeResult> {
      // forceFresh: an admin pressing "Test connection" wants the IdP's
      // CURRENT state, not up to an hour of positive cache — and the fresh
      // result backfills both caches through the resolver's own rules.
      const eff = await resolveEndpoints(provider, { fetcher, forceFresh: true })
      const endpointOf = (
        url: string | null,
        source: EndpointSource | 'none',
      ): { url: string; source: EndpointSource } | null =>
        url !== null && source !== 'none' ? { url, source } : null
      const subjectMode = provider.subjectClaim !== null
      const userinfoProfileMode =
        provider.usernameClaim !== null ||
        provider.gitNameClaim !== null ||
        provider.emailClaim !== null
      let jwksReachable: boolean | undefined
      if (!subjectMode && eff.jwksUri !== null) {
        // RFC-254: ref'd timeout — the platform timeout signal never fires on Windows
        // Bun when the loop is otherwise idle (see platform/contracts/timeoutSignal.ts).
        const deadline = timeoutSignal(10_000)
        try {
          const res = await fetcher(eff.jwksUri, {
            method: 'GET',
            signal: deadline.signal,
          })
          // A 200 with an HTML/empty/malformed body would still fail every
          // id-token verification — "reachable" means "serves a JWKS", so the
          // body must parse to a `{ keys: [...] }` document (impl-gate P2;
          // the pre-RFC-220 probe consumed the body too).
          if (!res.ok) {
            jwksReachable = false
          } else {
            const jwksBody = (await res.json()) as { keys?: unknown }
            jwksReachable =
              typeof jwksBody === 'object' && jwksBody !== null && Array.isArray(jwksBody.keys)
          }
        } catch {
          jwksReachable = false
        } finally {
          deadline.cancel()
        }
      }
      const identityChannelReady = subjectMode
        ? eff.userinfoEndpoint !== null
        : userinfoProfileMode
          ? eff.userinfoEndpoint !== null && (eff.jwksUri === null || jwksReachable === true)
          : eff.jwksUri !== null
            ? jwksReachable === true
            : eff.userinfoEndpoint !== null
      return {
        ok:
          eff.authorizationEndpoint !== null && eff.tokenEndpoint !== null && identityChannelReady,
        discovery: {
          ok: eff.discoveryOk,
          ...(eff.discoveryError !== undefined ? { error: eff.discoveryError } : {}),
        },
        issuer: eff.issuer,
        endpoints: {
          authorizationEndpoint: endpointOf(
            eff.authorizationEndpoint,
            eff.sources.authorizationEndpoint,
          ),
          tokenEndpoint: endpointOf(eff.tokenEndpoint, eff.sources.tokenEndpoint),
          userinfoEndpoint: endpointOf(eff.userinfoEndpoint, eff.sources.userinfoEndpoint),
          jwksUri: endpointOf(eff.jwksUri, eff.sources.jwksUri),
        },
        ...(jwksReachable !== undefined ? { jwksReachable } : {}),
        scopesSupported: eff.scopesSupported,
      }
    },
  }
}
