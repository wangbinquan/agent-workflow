// RFC-344 — bootstrap composition for the identity-access operation cohort.

import { ulid } from 'ulid'
import type { AuthRuntime } from '../application/authRuntime'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { hashPassword } from '../infrastructure/passwords'
import type { IdentityAccessModule } from '@/modules/identity-access/composition'
import { createResetUserPassword } from '@/modules/identity-access/application/commands/resetUserPassword'
import { type IdentityUserOperations } from '@/modules/identity-access/public/operations'
import {
  createIdentityUserOperations,
  endAccessOfDisabledUser,
} from '../application/userOperationDescriptors'

export function composeIdentityUserOperations(input: {
  readonly identityAccess: IdentityAccessModule
  readonly auth: AuthRuntime
  /** What else ends with a disabled account (the daemon: its MCP runtime tests; a command line has nothing running). */
  readonly afterDisabled: (userId: string) => Promise<void>
}): IdentityUserOperations {
  return createIdentityUserOperations({
    contexts: input.identityAccess.contexts,
    createManagedUser: input.identityAccess.createManagedUser,
    updateUserAccess: input.identityAccess.updateUserAccess,
    getUserAccess: input.identityAccess.getUserAccess,
    id: ulid,
    hashPassword,
    oidcManagedUserIds: (userIds) => input.auth.listOidcManagedUserIds(userIds),
    isOidcManagedUser: (userId) => input.auth.isOidcManagedUser(userId),
    searchUsers: async (query) => [...(await input.identityAccess.userDirectory.search(query))],
    lookupUsers: async (ids) => [...(await input.identityAccess.userDirectory.lookup(ids))],
    // RFC-506: the password reset use case lives in application; the clock is read at call time.
    resetPassword: createResetUserPassword({
      systemUserId: SYSTEM_USER_ID,
      credentials: input.auth,
      hashPassword,
      now: () => Date.now(),
    }),
    afterDisabled: endAccessOfDisabledUser({
      sessions: input.auth,
      afterRevoked: input.afterDisabled,
    }),
  })
}
