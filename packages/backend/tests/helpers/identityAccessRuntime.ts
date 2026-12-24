// Identity Access as a test composes it: the disabled account's runtime tests end with the account as in the daemon, and
// nobody listens for a changed authority or for who is online unless the test gives a listener.
import {
  createIdentityAccessRuntime,
  type CreateIdentityAccessRuntimeInput,
  type IdentityAccessRuntime,
} from '@/modules/identity-access/composition'
import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function composeTestIdentityAccess(
  db: PersistenceDb,
  given: Partial<Omit<CreateIdentityAccessRuntimeInput, 'db'>> = {},
): IdentityAccessRuntime {
  return createIdentityAccessRuntime({
    db,
    runtimeTests: composeDisabledOwnerRuntimeTests(),
    events: { authorityRevisionChanged() {} },
    presenceProjection: { publish() {} },
    ...given,
  })
}
