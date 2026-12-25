import type { RuntimeExecutionQueries } from '@/modules/runtime-management/public/queries'
import type {
  ChangeNarrativeRunParticipant,
  ChangeNarrativeRunRequest,
  ChangeNarrativeRunResult,
} from '../application/ports/changeNarrativeRun'
import type {
  SystemAgentRunFamily,
  SystemAgentRunRequest,
} from '../application/ports/systemAgentRunFamily'

/** The narrative's system agent (its observation feature and kind too). */
const AGENT_NAME = 'change-narrative'

/**
 * RFC-730 (RFC-294 W4-E5 step one) — the change narrative's model run, moved from workspace-insight's generation with the
 * family it used: one system agent run per accepted generation, recorded by run observation as system work of kind
 * `change-narrative` attached to the task, on the family's default budget (a 120 s one cancelled every hosted narrative,
 * whose Agent container takes about three minutes per turn on a busy cluster, RFC-370). The frozen runtime's values go
 * to the run as they were frozen; a registered runtime's binary is re-bound here from its frozen name. What the run
 * retained is retired through the family's original `forget` (captured before the run), and a failed retirement — or its
 * failed diagnostic — never replaces the run's outcome. It matches task execution's offered participant; bootstrap binds
 * it.
 */
export function createChangeNarrativeGeneration(input: {
  readonly registry: Pick<RuntimeExecutionQueries, 'resolveRuntimeByName'>
  readonly family: SystemAgentRunFamily
  readonly bindRuntime: <T extends { readonly binaryPath: string | null }>(
    profile: T,
  ) => Omit<T, 'binaryPath'> & {
    readonly runtimeBinding: SystemAgentRunRequest['runtimeBinding']
  }
}): ChangeNarrativeRunParticipant {
  return Object.freeze({
    async run(request: ChangeNarrativeRunRequest): Promise<ChangeNarrativeRunResult> {
      const runtime = request.runtime
      // A registered runtime's binary is re-bound from its registration (by the frozen name); an unregistered protocol
      // fallback (no observation identity) runs the protocol's default binary, as its resolution did.
      const binaryPath =
        runtime.observationIdentity === undefined
          ? null
          : (await input.registry.resolveRuntimeByName(runtime.name)).binaryPath
      const binding = input.bindRuntime({ binaryPath })
      const systemAgents = input.family
      let forgetRetainedContents: (() => void) | undefined
      try {
        const retainedContents = systemAgents.retainedContents
        const forget = retainedContents.forget
        const result = await systemAgents.run({
          feature: 'change-narrative',
          observationDemand: {
            kind: 'change-narrative',
            originalId: request.taskId,
            originalAttempt: request.attempt,
            name: '变更导读',
            parentTaskId: request.taskId,
            purpose: 'system',
          },
          ...(runtime.observationIdentity
            ? { runtimeObservationIdentity: runtime.observationIdentity }
            : {}),
          agentName: AGENT_NAME,
          systemPrompt: request.systemPrompt,
          prompt: request.prompt,
          protocol: runtime.protocol,
          runtimeBinding: binding.runtimeBinding,
          configDirEnv: runtime.configDir.env,
          configDirName: runtime.configDir.name,
          model: runtime.model,
          isSandbox: runtime.isSandbox,
          workspaceScope: systemAgents.workspaces.capture({ namespace: 'shared' }),
          abortSignal: request.signal,
          log: request.log,
        })
        const retainedRef = result.retainedRef
        forgetRetainedContents = () => forget.call(retainedContents, { retainedRef })
        if (result.status !== 'ok') {
          // RFC-731: a run that never got to a runtime error (it did not start, or died) explains itself on stderr only.
          const reason = result.resultError ?? result.stderrTail
          return {
            ok: false,
            status: result.status,
            ...(reason === '' ? {} : { resultError: reason }),
          }
        }
        return { ok: true, text: result.eventText }
      } finally {
        try {
          forgetRetainedContents?.()
        } catch (error) {
          try {
            request.log?.warn('narrative-retained-reference-forget-failed', {
              taskId: request.taskId,
              err: error instanceof Error ? error.message : String(error),
            })
          } catch {
            // Reference retirement diagnostics must not replace the generation outcome.
          }
        }
      }
    },
  })
}
