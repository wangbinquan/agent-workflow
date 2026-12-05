// RFC-639 — the OIDC provider administration as the daemon's HTTP assembly builds it: persistence plus the real
// connectivity probe (the module root takes the probe as an input so that it never loads the OIDC adapters).
import { createOidcProvidersFor } from '@/modules/identity-access/composition'
import { createOidcProviderProbe } from '@/modules/identity-access/composition/routes'

export function createTestOidcProviders(
  input: Omit<Parameters<typeof createOidcProvidersFor>[0], 'prober'>,
): ReturnType<typeof createOidcProvidersFor> {
  return createOidcProvidersFor({ ...input, prober: createOidcProviderProbe() })
}
