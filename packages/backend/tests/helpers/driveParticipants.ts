// What a drive's composition asks for and a case does not look at: nobody hears of the settled agent runs, and there is
// no code-host connection. Production always binds both (RFC-737: neither has a stand-in there any more).
import type { AgentRunSettledObserver } from '@/modules/task-execution/application/ports/agentRunSettledObserver'
import type { CodeHostRequestPort } from '@/modules/task-execution/application/ports/codeHostNodeExecution'

export const UNWATCHED_AGENT_RUNS: AgentRunSettledObserver = Object.freeze({
  async onAgentRunSettled() {},
})

/** What a recovery learns about a call that was cut off while no connection is configured: nothing, it stays open. */
export const NO_CODE_HOST_ANSWER = async () =>
  ({
    kind: 'unknown',
    proofCode: 'code-host-not-configured',
    responseStatus: null,
    responseBody: '',
  }) as const

/** What the requests answer while no connection is configured. */
export const NO_CODE_HOST_REQUESTS: CodeHostRequestPort = {
  executeCodeHostCall: async (spec) => ({
    ok: false,
    code: 'code-host-not-configured',
    summary: `${spec.provider} is not configured`,
    message: 'code-host-not-configured',
  }),
  resolveProjectFallback: (input) => ({
    ok: false,
    code: 'code-host-not-configured',
    message: `no ${input.provider} code-host requests are configured`,
  }),
  probeCodeHostMutation: NO_CODE_HOST_ANSWER,
}
