// RFC-730 (RFC-294 W4-E5 step one) — the system runtime snapshot participant. `change-narrative` keeps the rule the
// narrative's bootstrap closure applied: the configured runtime name, else the default runtime (`??`: an empty configured
// name is not replaced by the default), resolved by name with the registry's fail-safe fallback.

import type { RuntimeRegistryOperations } from './ports/runtimeRegistry'
import type {
  FrozenSystemRuntime,
  SystemRuntimeSnapshotParticipant,
} from './ports/systemRuntimeSnapshot'

export function createSystemRuntimeSnapshotParticipant(
  registry: Pick<RuntimeRegistryOperations, 'resolveRuntimeByName'>,
): SystemRuntimeSnapshotParticipant {
  return Object.freeze<SystemRuntimeSnapshotParticipant>({
    async freeze(selection) {
      const runtime = await registry.resolveRuntimeByName(
        selection.runtimeName ?? selection.defaultRuntime,
      )
      const frozen: FrozenSystemRuntime = {
        purpose: selection.purpose,
        name: runtime.name,
        protocol: runtime.protocol,
        model: runtime.model,
        isSandbox: runtime.isSandbox,
        configDir: runtime.configDir,
        ...(runtime.observationIdentity === undefined
          ? {}
          : { observationIdentity: runtime.observationIdentity }),
      }
      return Object.freeze(frozen)
    },
  })
}
