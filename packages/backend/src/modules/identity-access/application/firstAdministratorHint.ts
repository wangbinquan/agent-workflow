import type { Logger } from '@/platform/logging/logger'
import type { AuthRuntime } from './authRuntime'

/** RFC-739: until there is an administrator nobody can sign in with an account; the start says how to create one. */
export async function hintFirstAdministratorAtBoot(
  auth: Pick<AuthRuntime, 'isBootstrapRequired'>,
  log: Pick<Logger, 'info'>,
): Promise<void> {
  if (await auth.isBootstrapRequired())
    log.info(
      'first multi-user run? create your admin via `agent-workflow user create --admin --username <name>`',
    )
}
