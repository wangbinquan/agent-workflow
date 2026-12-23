// RFC-036 — pure provisioning policy decision tree. Lifted out of the
// callback handler so the 6-path table is unit-testable without any HTTP /
// DB plumbing; callers translate the returned action into actual DB writes.
// The names a profile gets from its claims (RFC-335) stand below it.

import type { OidcProvider } from '@agent-workflow/shared'
import { OidcTokenError } from './oidcTokenError'

export interface IdTokenClaims {
  sub: string
  email?: string | null
  email_verified?: boolean | null
  name?: string | null
  preferred_username?: string | null
  /** RFC-335 internal projection of the configured Git name selector. */
  git_name?: string | null
}

export interface ExistingIdentity {
  userId: string
}

export interface ExistingInvitedUser {
  id: string
  email: string | null
  status: 'active' | 'disabled' | 'invited'
}

export type ProvisioningDecision =
  | { action: 'login'; userId: string }
  | { action: 'create' }
  | { action: 'bindInvited'; userId: string }
  | { action: 'reject'; reason: string }

/**
 * RFC-220 D3 — per-provider email trust: when the admin explicitly declared
 * the IdP's emails trustworthy, a present email counts as verified on BOTH
 * identity paths (pure OAuth2 userinfo rarely carries email_verified, and
 * plenty of OIDC IdPs omit it too). Pure; applied by the callback before
 * decideProvisioning so the decision tree itself stays untouched.
 */
export function applyEmailTrust(claims: IdTokenClaims, trustEmailVerified: boolean): IdTokenClaims {
  if (trustEmailVerified && claims.email) return { ...claims, email_verified: true }
  return claims
}

/**
 * Pure function — given the persisted provider config, the IdP-issued id_token
 * claims, and any pre-existing user_identities / invited users matched by
 * email, decide what the framework should do next.
 *
 * Branch table (matches design.md §5.5):
 *   existingIdentity present                       → login
 *   provisioning='auto'                            → create (no email check)
 *   provisioning='allowlist' + email domain match  → create
 *   provisioning='allowlist' + miss                → reject('email-domain-not-allowed')
 *   provisioning='invite' + email_verified + match → bindInvited
 *   provisioning='invite' + miss                   → reject('not-invited')
 */
export function decideProvisioning(
  provider: Pick<OidcProvider, 'provisioning' | 'allowedEmailDomains'>,
  claims: IdTokenClaims,
  existingIdentity: ExistingIdentity | null,
  existingInvitedUser: ExistingInvitedUser | null,
): ProvisioningDecision {
  if (existingIdentity) {
    return { action: 'login', userId: existingIdentity.userId }
  }
  if (provider.provisioning === 'auto') {
    return { action: 'create' }
  }
  if (provider.provisioning === 'allowlist') {
    const email = claims.email?.toLowerCase()
    if (!email || !claims.email_verified) {
      return { action: 'reject', reason: 'email-not-verified' }
    }
    const ok = provider.allowedEmailDomains.some((d) => email.endsWith(d.toLowerCase()))
    return ok ? { action: 'create' } : { action: 'reject', reason: 'email-domain-not-allowed' }
  }
  // 'invite'
  if (existingInvitedUser && claims.email_verified) {
    return { action: 'bindInvited', userId: existingInvitedUser.id }
  }
  return { action: 'reject', reason: 'not-invited' }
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
