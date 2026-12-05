// RFC-639 — identity-access's composition root takes no WS import, so `createAuthRuntimeFor` requires the credential
// revocation callback (the daemon bootstrap passes its WS revalidation hook, the standalone CLI a no-op). Tests that relied
// on the old default build their runtime here, with that same default.
import {
  createAuthRuntimeFor,
  type AuthRuntime,
  type CreateAuthRuntimeInput,
} from '@/modules/identity-access/composition'
import { triggerRevalidation } from '@/ws/revalidationHook'

export function createTestAuthRuntime(
  input: Omit<CreateAuthRuntimeInput, 'onCredentialRevoked'> &
    Partial<Pick<CreateAuthRuntimeInput, 'onCredentialRevoked'>>,
): AuthRuntime {
  return createAuthRuntimeFor({
    ...input,
    onCredentialRevoked: input.onCredentialRevoked ?? ((reason) => triggerRevalidation(reason)),
  })
}
