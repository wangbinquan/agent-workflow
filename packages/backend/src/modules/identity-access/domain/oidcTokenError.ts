/** Why a sign-in at an identity provider failed; the callback page shows the text that belongs to the code. */
export class OidcTokenError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'token-exchange-failed'
      | 'id-token-verify-failed'
      // RFC-220 — the userinfo identity source and the fallbacks between the two sources.
      | 'userinfo-fetch-failed'
      | 'userinfo-shape-invalid'
      | 'userinfo-unavailable'
      | 'jwks-unavailable'
      // RFC-320 — configured profile selectors are strict and a userinfo
      // profile must bind to the verified id-token subject.
      | 'oidc-email-claim-invalid'
      | 'oidc-display-name-claim-invalid'
      | 'oidc-git-name-claim-invalid'
      | 'userinfo-subject-mismatch',
  ) {
    super(message)
    this.name = 'OidcTokenError'
  }
}
