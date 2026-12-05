// RFC-639 — the admin "Test connection" probe of an OIDC provider, as a port. The probe resolves the provider's
// endpoints against the IdP and fetches its JWKS, so its implementation is infrastructure/oidc/providerProbe.ts.
import type { OidcProvider } from '@agent-workflow/shared'

/** Where an effective endpoint came from (RFC-220 design §3): the discovery document or the manual fallback. */
export type EndpointSource = 'discovery' | 'manual'

// RFC-220 — admin diagnostic result for POST /:id/test (design §7). Always
// carried on a 200: the per-field diagnosis is MOST valuable when the
// configuration is broken, and a 4xx would strip the structured body in the
// frontend error path.
export interface ProbeResult {
  /**
   * loginReady under the runtime branch rules (§5): authorization + token
   * plus an identity channel that can actually carry a callback —
   * subjectClaim mode requires userinfo (jwks is not an identity channel
   * there); otherwise a configured jwks_uri must probe reachable (an IdP
   * that sends an id_token hard-fails on unreachable JWKS, userinfo cannot
   * rescue it), and with no jwks_uri userinfo must be configured.
   */
  ok: boolean
  discovery: { ok: boolean; error?: string }
  issuer: string
  endpoints: Record<
    'authorizationEndpoint' | 'tokenEndpoint' | 'userinfoEndpoint' | 'jwksUri',
    { url: string; source: EndpointSource } | null
  >
  /** Probed only when jwks participates (subjectClaim NOT configured). */
  jwksReachable?: boolean
  scopesSupported: string[]
}

export interface OidcProviderProbe {
  probe(provider: OidcProvider, fetcher?: typeof fetch): Promise<ProbeResult>
}
