import type { Actor } from './auth/actor'
import { appHome } from '@/platform/configuration/installationPaths'
import {
  triggerChangeNarrative as triggerSelectedNarrative,
  type ChangeNarrativeDeps as SelectedChangeNarrativeDeps,
} from '@/modules/workspace-insight/application/changeNarrative'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import { composeChangeNarrativeRunner } from '@/modules/task-execution/composition/changeNarrativeRunner'
import { composeSystemRuntimeSnapshotParticipant } from '@/modules/runtime-management/composition/systemRuntimeSnapshot'
import type { RuntimeRegistryOperations } from '@/modules/runtime-management/application/ports/runtimeRegistry'

/**
 * The fields read from the caller's deps when the use case asks for them. A record over the exact keys, because the
 * object built from it is cast: a dependency the use case gains must not arrive here as `undefined` unnoticed.
 */
const FORWARDED: Readonly<
  Record<keyof Omit<SelectedChangeNarrativeDeps, 'runtimes' | 'runner'>, true>
> = {
  workspace: true,
  // RFC-731: the task's row, and the abort controllers of what runs here.
  records: true,
  running: true,
  runtimeName: true,
  defaultRuntime: true,
  // RFC-713: the application work admission the generation runs as abortable work of.
  work: true,
  now: true,
  pause: true,
  log: true,
}

export type NativeChangeNarrativeDeps = Omit<SelectedChangeNarrativeDeps, 'runtimes' | 'runner'> & {
  /** RFC-453: the tasks route's member gate, which the route runs right before the trigger. */
  requireMember(actor: Actor, taskId: string): Promise<void>
  /**
   * RFC-730: the runtime registry the daemon binds — the system runtime snapshot participant freezes the narrative's
   * runtime from it and the narrative run re-binds a registered runtime's binary from it.
   */
  readonly registry: Pick<RuntimeRegistryOperations, 'resolveRuntimeByName'>
  readonly runFn?: (options: SystemAgentRunOptions) => Promise<SystemAgentRunResult>
}

/** Existing native fixtures project into the narrative as the daemon binds it (RFC-730: runtime-management's system
 * runtime snapshot and task execution's narrative run over the native family, or its fixture). Business fields keep their
 * actual receiver and read point. RFC-453: the member gate moved from the trigger's first statement into the tasks route,
 * right before the call; this helper keeps that order (gate, then trigger) so the gate cases still read as the route runs
 * them. */
export async function triggerChangeNarrative(
  deps: NativeChangeNarrativeDeps,
  taskId: string,
  actor: Actor,
): ReturnType<typeof triggerSelectedNarrative> {
  const binding = composeLocalSystemAgentRunFamilySelection({ appHome })
  const descriptors: PropertyDescriptorMap = {}
  for (const field of Object.keys(FORWARDED) as (keyof typeof FORWARDED)[]) {
    descriptors[field] = { enumerable: true, get: () => deps[field] }
  }
  const selected = Object.defineProperties<object>(
    {
      runtimes: composeSystemRuntimeSnapshotParticipant(deps.registry),
      get runner() {
        const runFn = deps.runFn
        return composeChangeNarrativeRunner({
          registry: deps.registry,
          binding: runFn === undefined ? binding : binding.withFixture(runFn),
        })
      },
    },
    descriptors,
  ) as SelectedChangeNarrativeDeps
  await deps.requireMember(actor, taskId)
  return triggerSelectedNarrative(selected, taskId)
}
