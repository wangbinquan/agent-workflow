import { RUNTIME_KINDS } from '../domain/runtimeProfile'
import { getRuntimeDriver, CLAUDE_PLATFORM_OWNED_FLAGS } from './drivers'
import type { RuntimeRegistryEffects } from '../application/ports/runtimeRegistryEffects'

export function createRuntimeRegistryEffects(): RuntimeRegistryEffects {
  return {
    protocols: RUNTIME_KINDS,
    ownedExtraArgFlags: CLAUDE_PLATFORM_OWNED_FLAGS,
    driver: (protocol) => getRuntimeDriver(protocol),
  }
}
