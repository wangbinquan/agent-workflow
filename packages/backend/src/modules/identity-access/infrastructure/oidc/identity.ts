// RFC-220 — claims acquisition (design §5): the single decision point that
// turns a token response into identity claims. Pure and injectable so the
// whole D4/D6 branch matrix is unit-lockable without HTTP.
//
// Invariants (rfc220-identity-acquisition.test.ts):
//   - An UNVERIFIED id_token is never a claims source: fallback branches only
//     ignore it, they never parse it.
//   - The verify/fallback decision looks at CONFIG state only (is a jwks_uri
//     resolved?). Runtime JWKS fetch failures stay hard failures — deciding on
//     runtime state would let an attacker downgrade signature verification by
//     taking the JWKS endpoint down.
//   - subjectClaim (D6) is a MODE SWITCH: when configured, identity always
//     comes from userinfo, even when a verifiable id_token is present. Two
//     subject namespaces on one provider would let a custom field value
//     collide with someone else's `sub` (login as another account).
//   - Subjects are never silently re-sourced: the configured field either
//     yields the subject or the login fails loud.

import type { JWTPayload } from 'jose'
import type { IdTokenClaims } from '../../domain/oidcProvisioning'
import type { EffectiveEndpoints } from './endpoints'
import { getJwksInstance } from './endpoints'
import {
  OidcTokenError,
  fetchUserinfo,
  verifyIdToken,
  type TokenResponse,
  type VerifyIdTokenInput,
} from './tokens'

/**
 * Single-field reader shared by both selectors and the userinfo defaults:
 * own-property only (schema-level poison-key blocklist is the first line,
 * this is the second — a `__proto__`-ish key must never read inherited
 * values), non-empty strings, and SAFE-integer numbers. Larger numbers are
 * rejected outright: JSON.parse has already rounded them, and a lossy
 * normalization on an identity key folds adjacent IdP users into one local
 * subject (design-gate round 1 P1).
 */
export function readClaimField(source: Record<string, unknown>, key: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return null
  const value = source[key]
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return null
}

/**
 * D7 — compose the presented name from a space-separated claim-name list:
 * values joined in configured order, absent fields skipped (signature-style
 * fields come and go), all absent → null. Validation happens after composition
 * so an overlong configured value fails instead of being silently truncated.
 */
export function composePreferred(
  source: Record<string, unknown>,
  claimList: string,
): string | null {
  const parts = claimList
    .split(' ')
    .map((key) => readClaimField(source, key))
    .filter((v): v is string => v !== null)
  return parts.length > 0 ? parts.join(' ') : null
}

function readConfiguredName(
  source: Record<string, unknown>,
  claimList: string,
  code: 'oidc-display-name-claim-invalid' | 'oidc-git-name-claim-invalid',
): string {
  const composed = composePreferred(source, claimList)?.trim() ?? ''
  if (composed.length === 0 || composed.length > 128) {
    throw new OidcTokenError('configured userinfo name claim is invalid', code)
  }
  return composed
}

/** RFC-335 — resolve the two durable profile names after claims acquisition.
 * Explicit selectors have already been read from bound userinfo, but this
 * function reasserts their contract and owns the legacy standard-claim
 * fallback in one pure, unit-tested place. */
export function resolveOidcProfileNames(
  provider: { usernameClaim: string | null; gitNameClaim: string | null },
  claims: IdTokenClaims,
): { displayName: string; gitName: string } {
  const displayName =
    provider.usernameClaim !== null
      ? requireResolvedName(claims.preferred_username, 'oidc-display-name-claim-invalid')
      : firstValidResolvedName([claims.preferred_username, claims.name, claims.email, 'OIDC User'])
  const gitName =
    provider.gitNameClaim !== null
      ? requireResolvedName(claims.git_name, 'oidc-git-name-claim-invalid')
      : displayName
  return { displayName, gitName }
}

function firstValidResolvedName(values: ReadonlyArray<string | null | undefined>): string {
  for (const value of values) {
    if (typeof value !== 'string') continue
    const normalized = value.trim()
    if (normalized.length > 0 && normalized.length <= 128) return normalized
  }
  return 'OIDC User'
}

function requireResolvedName(
  value: string | null | undefined,
  code: 'oidc-display-name-claim-invalid' | 'oidc-git-name-claim-invalid',
): string {
  const normalized = value?.trim() ?? ''
  if (normalized.length === 0 || normalized.length > 128) {
    throw new OidcTokenError('configured OIDC profile name is invalid', code)
  }
  return normalized
}

/**
 * preferred_username resolution shared by both identity sources. The DEFAULT
 * path stays string-only — today's callback accepts the standard claim only
 * as a string, and the unconfigured path must remain byte-equivalent
 * (design-gate round 3 P3); number tolerance belongs to explicit selectors.
 * A configured selector is authoritative: on a miss we return null (username
 * derivation falls back to email/subject) instead of silently re-reading the
 * standard claim, which would mask a misconfigured field name.
 */
function readPreferred(
  source: Record<string, unknown>,
  usernameClaim: string | null,
): string | null {
  if (usernameClaim !== null) {
    return readConfiguredName(source, usernameClaim, 'oidc-display-name-claim-invalid')
  }
  const value = source['preferred_username']
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function extractUserinfoClaims(
  json: unknown,
  opts: {
    subjectClaim: string | null
    usernameClaim: string | null
    /** RFC-335 compatibility: omitted by pre-RFC direct callers = display fallback. */
    gitNameClaim?: string | null
    /** RFC-320 compatibility: omitted by pre-RFC direct callers = standard email. */
    emailClaim?: string | null
  },
): IdTokenClaims {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new OidcTokenError('userinfo-shape-invalid', 'userinfo-shape-invalid')
  }
  const source = json as Record<string, unknown>
  let sub: string | null
  if (opts.subjectClaim !== null) {
    // D6 — the configured field is the identity key, no fallback of any kind.
    sub = readClaimField(source, opts.subjectClaim)
  } else {
    // Default: standard `sub`, string-only, NO implicit `id` fallback — a
    // per-user fallback chain is namespace mixing (one user resolving via
    // `sub`, another via `id`) and can collide identities (round 4 P1).
    const value = source['sub']
    sub = typeof value === 'string' && value.length > 0 ? value : null
  }
  if (sub === null) {
    throw new OidcTokenError('userinfo-shape-invalid missing-subject', 'userinfo-shape-invalid')
  }
  return {
    sub,
    email: readEmail(source, opts.emailClaim ?? null),
    email_verified: source.email_verified === true,
    name: typeof source.name === 'string' ? source.name : null,
    preferred_username: readPreferred(source, opts.usernameClaim),
    git_name:
      opts.gitNameClaim == null
        ? null
        : readConfiguredName(source, opts.gitNameClaim, 'oidc-git-name-claim-invalid'),
  }
}

function normalizeEmail(value: string | null, strict: boolean): string | null {
  if (value === null) {
    if (strict) {
      throw new OidcTokenError(
        'configured userinfo email claim is missing',
        'oidc-email-claim-invalid',
      )
    }
    return null
  }
  const normalized = value.trim().toLowerCase()
  if (normalized.length === 0 || normalized.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(normalized)) {
    throw new OidcTokenError('userinfo email claim is invalid', 'oidc-email-claim-invalid')
  }
  return normalized
}

function readEmail(source: Record<string, unknown>, emailClaim: string | null): string | null {
  const value =
    emailClaim === null
      ? typeof source.email === 'string'
        ? source.email
        : null
      : readClaimField(source, emailClaim)
  return normalizeEmail(value, emailClaim !== null)
}

function claimsFromIdToken(payload: JWTPayload, usernameClaim: string | null): IdTokenClaims {
  const source = payload as Record<string, unknown>
  const sub = subjectFromVerifiedIdToken(payload)
  return {
    sub,
    email: normalizeEmail(typeof source.email === 'string' ? source.email : null, false),
    email_verified: source.email_verified === true,
    name: typeof source.name === 'string' ? source.name : null,
    preferred_username: readPreferred(source, usernameClaim),
    git_name: null,
  }
}

function subjectFromVerifiedIdToken(payload: JWTPayload): string {
  const rawSub = payload.sub
  // Empty-subject rejection (behavior change #4): the pre-RFC callback
  // stringified a missing sub into '' and happily created a subject-less
  // identity row.
  if (typeof rawSub !== 'string' || rawSub.length === 0) {
    throw new OidcTokenError('id-token-verify-failed empty-sub', 'id-token-verify-failed')
  }
  return rawSub
}

function assertUserinfoSubjectBinding(json: unknown, verifiedSubject: string): void {
  // Leave top-level shape reporting to extractUserinfoClaims. Once the
  // response is an object, however, a configured profile selector requires a
  // usable standard `sub` that exactly binds it to the verified id token.
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return
  const rawSub = (json as Record<string, unknown>)['sub']
  if (typeof rawSub !== 'string' || rawSub.length === 0 || rawSub !== verifiedSubject) {
    throw new OidcTokenError(
      'userinfo sub does not match verified id-token sub',
      'userinfo-subject-mismatch',
    )
  }
}

export interface AcquireIdentityInput {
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
  fetcher?: typeof fetch
  /** Test injection; production default = getJwksInstance(effective.jwksUri). */
  jwks?: VerifyIdTokenInput['jwks']
}

/** Design §5 branch matrix — see module header for the invariants. */
export async function acquireIdentityClaims(input: AcquireIdentityInput): Promise<IdTokenClaims> {
  const subjectClaim = input.subjectClaim ?? null
  const usernameClaim = input.usernameClaim ?? null
  const gitNameClaim = input.gitNameClaim ?? null
  const emailClaim = input.emailClaim ?? null
  const { tokens, effective } = input
  const subjectMode = subjectClaim !== null
  const profileSelectorsConfigured =
    usernameClaim !== null || gitNameClaim !== null || emailClaim !== null

  if (!subjectMode && typeof tokens.id_token === 'string' && effective.jwksUri !== null) {
    const payload = await verifyIdToken({
      idToken: tokens.id_token,
      jwks: input.jwks ?? getJwksInstance(effective.jwksUri),
      issuer: effective.issuer,
      audience: input.clientId,
      nonce: input.nonce,
    })
    if (!profileSelectorsConfigured) return claimsFromIdToken(payload, usernameClaim)
    // With explicit profile selectors the verified token owns only the
    // canonical subject. Profile values (including email) are authoritative
    // from userinfo, so malformed optional profile claims in the id_token must
    // not pre-empt that bound source.
    const verifiedSubject = subjectFromVerifiedIdToken(payload)
    if (effective.userinfoEndpoint === null) {
      throw new OidcTokenError('userinfo-unavailable', 'userinfo-unavailable')
    }
    const raw = await fetchUserinfo({
      userinfoEndpoint: effective.userinfoEndpoint,
      accessToken: tokens.access_token,
      requestStyle: input.userinfoRequestStyle ?? 'get_bearer',
      clientId: input.clientId,
      ...(input.scopes !== undefined ? { scope: input.scopes } : {}),
      ...(input.fetcher ? { fetcher: input.fetcher } : {}),
    })
    assertUserinfoSubjectBinding(raw, verifiedSubject)
    return extractUserinfoClaims(raw, {
      subjectClaim: null,
      usernameClaim,
      gitNameClaim,
      emailClaim,
    })
  }

  if (effective.userinfoEndpoint !== null) {
    const raw = await fetchUserinfo({
      userinfoEndpoint: effective.userinfoEndpoint,
      accessToken: tokens.access_token,
      requestStyle: input.userinfoRequestStyle ?? 'get_bearer',
      clientId: input.clientId,
      ...(input.scopes !== undefined ? { scope: input.scopes } : {}),
      ...(input.fetcher ? { fetcher: input.fetcher } : {}),
    })
    return extractUserinfoClaims(raw, { subjectClaim, usernameClaim, gitNameClaim, emailClaim })
  }

  if (!subjectMode && typeof tokens.id_token === 'string') {
    // id_token present, but no JWKS is CONFIGURED and there is no userinfo
    // endpoint either — nothing can establish identity. The unverified token
    // is not parsed.
    throw new OidcTokenError('jwks-unavailable', 'jwks-unavailable')
  }
  throw new OidcTokenError('userinfo-unavailable', 'userinfo-unavailable')
}
