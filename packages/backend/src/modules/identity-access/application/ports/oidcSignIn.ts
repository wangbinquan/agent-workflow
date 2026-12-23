// RFC-735 — what the two public sign-in routes need of an identity provider and of the daemon's table of started sign-ins. The
// adapters are in `infrastructure/oidc/`; the routes get them from the assembly.
import type { OidcProvider } from '@agent-workflow/shared'
import type { IdTokenClaims } from '../../domain/oidcProvisioning'
import type { EndpointSource } from './oidcProviderProbe'

export interface EffectiveEndpoints {
  authorizationEndpoint: string | null
  tokenEndpoint: string | null
  userinfoEndpoint: string | null
  jwksUri: string | null
  /**
   * Expected `iss` for id_token verification: the discovery document's issuer
   * when present, otherwise provider.issuerUrl VERBATIM. No trailing-slash
   * trimming — OIDC issuer comparison is exact, and trimming would reject
   * every token of a provider configured as `https://x/` (the trim only ever
   * applies to the discovery request URL, in discovery.ts).
   */
  issuer: string
  sources: Record<
    'authorizationEndpoint' | 'tokenEndpoint' | 'userinfoEndpoint' | 'jwksUri',
    EndpointSource | 'none'
  >
  /** Discovery `scopes_supported` passthrough (runtime-validated), else []. */
  scopesSupported: string[]
  discoveryOk: boolean
  discoveryError?: string
}

export interface TokenResponse {
  access_token: string
  /** RFC-220 — optional: pure OAuth 2.0 servers issue no id_token; identity
   * then comes from the userinfo endpoint (infrastructure/oidc/identity.ts). */
  id_token?: string
  refresh_token?: string
  token_type?: string
  expires_in?: number
  scope?: string
}

export interface OidcCodeExchange {
  tokenEndpoint: string
  clientId: string
  clientSecret: string
  code: string
  codeVerifier: string
  redirectUri: string
}

export interface OidcIdentityRequest {
  tokens: TokenResponse
  effective: EffectiveEndpoints
  clientId: string
  nonce: string
  usernameClaim?: string | null
  gitNameClaim?: string | null
  emailClaim?: string | null
  subjectClaim?: string | null
  /** RFC-220 D8 — userinfo invocation style + the scope string the post_json
   * body carries (provider.scopes verbatim). */
  userinfoRequestStyle?: 'get_bearer' | 'post_json'
  scopes?: string
}

export interface OidcSignIn {
  /** The discovery document merged over the endpoints an administrator typed in; what neither names is null. */
  readonly resolveEndpoints: (provider: OidcProvider) => Promise<EffectiveEndpoints>
  /** Throws an `OidcTokenError`. */
  readonly exchangeCode: (input: OidcCodeExchange) => Promise<TokenResponse>
  /** Who signed in, from the id token or the userinfo endpoint. Throws an `OidcTokenError`. */
  readonly acquireIdentity: (input: OidcIdentityRequest) => Promise<IdTokenClaims>
}

export interface PendingFlow {
  providerId: string
  /** Caller-facing redirect_uri sent to the IdP — verified again at callback. */
  redirectUri: string
  codeVerifier: string
  nonce: string
  expiresAt: number
  /** Set when the flow is "link an additional identity to an already-signed-in user". */
  linkUserId?: string
  /** Optional post-login redirect for the SPA (defaults to '/' if unset). */
  postLoginRedirect?: string
}

export interface StartFlowResult extends PendingFlow {
  state: string
  codeChallenge: string
}

/** The login flows a daemon has started and not yet consumed, keyed by the state parameter (RFC-698). */
export interface OidcLoginFlows {
  start(
    providerId: string,
    opts: {
      redirectUri: string
      linkUserId?: string
      postLoginRedirect?: string
      now?: number
    },
  ): StartFlowResult
  /** Idempotent one-shot consume. Returns null on miss / expired (and deletes anyway). */
  consume(state: string, now?: number): PendingFlow | null
  /** Removes expired-but-never-consumed entries. No production caller schedules it (RFC-036's hourly GC was never wired). */
  sweepExpired(now?: number): number
}
