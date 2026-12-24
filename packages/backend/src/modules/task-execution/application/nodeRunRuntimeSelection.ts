import type {
  FrozenRuntimeRef,
  NodeRunRuntimeSelectionCapabilityInTx,
  RuntimeSelectionParticipantInTx,
} from '@/modules/runtime-management/public/participants'
import type { ResolvedRuntimeProfile } from '@/modules/runtime-management/public/types'
import type { FrozenNodeRunRuntime } from './ports/nodeRunRuntimePersistence'

/** Runtime Management's selection, offered on one live transaction. */
export interface RuntimeSelectionBinding {
  readonly capability: NodeRunRuntimeSelectionCapabilityInTx
  readonly participant: RuntimeSelectionParticipantInTx
  readSnapshot(reference: FrozenRuntimeRef): ResolvedRuntimeProfile
}

/** What a run is frozen with: the runtime chosen for it, in the words of the run's own row. */
export function selectNodeRunRuntime(binding: RuntimeSelectionBinding) {
  return async (
    agentRuntime: string | null | undefined,
    defaultRuntime: string | null | undefined,
  ): Promise<FrozenNodeRunRuntime> => {
    const reference = await binding.participant.freeze(binding.capability, {
      agentRuntime,
      defaultRuntime,
    })
    const runtime = binding.readSnapshot(reference)
    return {
      protocol: runtime.protocol,
      binary: runtime.binaryPath,
      params: {
        model: runtime.model,
        variant: runtime.variant,
        temperature: runtime.temperature,
        steps: runtime.steps,
        maxSteps: runtime.maxSteps,
        isSandbox: runtime.isSandbox,
        extraArgs: runtime.extraArgs ?? null,
      },
      configDir: runtime.configDir,
      ...(runtime.observationIdentity ? { observationIdentity: runtime.observationIdentity } : {}),
    }
  }
}
