// RFC-344/RFC-347 — process-edge bootstrap adapter for the user CLI binding.

import { userCommand, type UserCommandDeps } from '@/cli/user'

/**
 * RFC-639 — the first-administrator calls this command makes. The bootstrap root hands in identity-access's auth
 * runtime, which satisfies it structurally (`cli/` imports no composition root).
 */
export interface FirstAdministratorBootstrap {
  isBootstrapRequired(): Promise<boolean>
  completeBootstrap(input: {
    readonly username: string
    readonly displayName: string
    readonly email?: string
    readonly passwordHash: string
  }): Promise<{ readonly id: string; readonly username: string }>
}

export type UserCommandIdentityHandle = Pick<
  UserCommandDeps,
  'operations' | 'commandContext' | 'queryContext'
>

export interface UserCommandBootstrapInput {
  readonly auth: FirstAdministratorBootstrap
  readonly identity: UserCommandIdentityHandle
  /** RFC-639: identity-access's password hasher, injected by the bootstrap root. */
  readonly hashPassword: (plaintext: string) => Promise<string>
  readonly shutdown?: () => void | Promise<void>
}

export async function runUserCommand(
  args: string[],
  bootstrap: UserCommandBootstrapInput,
): Promise<{ output: string; status: 'ok' | 'error' }> {
  try {
    const bootstrapRequired =
      args[0] === 'create' ? await bootstrap.auth.isBootstrapRequired() : false
    return await userCommand(args, {
      ...bootstrap.identity,
      bootstrap: {
        isRequired: () => bootstrapRequired,
        async createFirstAdministrator(input) {
          return await bootstrap.auth.completeBootstrap({
            username: input.username,
            displayName: input.displayName,
            ...(input.email === undefined ? {} : { email: input.email }),
            passwordHash: await bootstrap.hashPassword(input.password),
          })
        },
      },
    })
  } finally {
    await bootstrap.shutdown?.()
  }
}
