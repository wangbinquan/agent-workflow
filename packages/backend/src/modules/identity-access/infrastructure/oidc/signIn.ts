import type { OidcSignIn } from '../../application/ports/oidcSignIn'
import { resolveEndpoints } from './endpoints'
import { acquireIdentityClaims } from './identity'
import { exchangeCodeForTokens } from './tokens'

export function createOidcSignIn(): OidcSignIn {
  return Object.freeze({
    resolveEndpoints: (provider) => resolveEndpoints(provider),
    exchangeCode: exchangeCodeForTokens,
    acquireIdentity: acquireIdentityClaims,
  } satisfies OidcSignIn)
}
