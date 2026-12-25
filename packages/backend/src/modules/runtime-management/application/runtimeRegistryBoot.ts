import { errorText } from '@/platform/errors/errorText'
import type { Logger } from '@/platform/logging/logger'
import type {
  RuntimeRegistryOperations,
  RuntimeRegistrySeedConfiguration,
} from './ports/runtimeRegistry'

export interface RuntimeRegistryBootInput {
  readonly operations: Pick<RuntimeRegistryOperations, 'seedBuiltinRuntimes'>
  readonly configuration: {
    read(): RuntimeRegistrySeedConfiguration | Promise<RuntimeRegistrySeedConfiguration>
  }
  readonly log: Pick<Logger, 'warn'>
}

/**
 * Normal boot seeds current built-ins. Epoch-1 repairs belong to conversion. A failed seeding is said in the log and does
 * not stop the start: the rows of the previous start are still there.
 */
export async function initializeRuntimeRegistryBoot(
  input: RuntimeRegistryBootInput,
): Promise<void> {
  const configuration = await input.configuration.read()
  try {
    await input.operations.seedBuiltinRuntimes(configuration)
  } catch (error) {
    input.log.warn('builtin runtime seed on boot failed', { error: errorText(error) })
  }
}
