// RFC-639 — identity-access's composition root takes no WS import, so `createAuthRuntimeFor` requires the credential
// revocation callback (the daemon bootstrap passes its application's WS revalidation, the standalone CLI a no-op).
// RFC-649: there is no process-wide revalidation left; a runtime built here has no live socket to revalidate, so the
// default is the CLI's no-op. A case that drives sockets passes its own instance's `revalidation.revoked`.
import {
  createAuthRuntimeFor,
  type AuthRuntime,
  type CreateAuthRuntimeInput,
} from '@/modules/identity-access/composition'

export function createTestAuthRuntime(
  input: Omit<CreateAuthRuntimeInput, 'onCredentialRevoked'> &
    Partial<Pick<CreateAuthRuntimeInput, 'onCredentialRevoked'>>,
): AuthRuntime {
  return createAuthRuntimeFor({
    ...input,
    onCredentialRevoked: input.onCredentialRevoked ?? (() => undefined),
    // RFC-651: these cases run on 'ready' fixtures; a 'required' case passes false.
    // RFC-651: the default is the 'ready' fixture's (`createInMemoryDb()`); a 'required' database must pass false.
    legacyDaemonTestAccess: input.legacyDaemonTestAccess ?? true,
  })
}
