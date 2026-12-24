import type { ExecutionContractResourcePort } from '@/modules/execution-contract/composition/required-ports'
import type { ExecutionContractResourceLookup } from '../ports/executionContractResourceLookup'
import { declaredExecutionContracts } from '../../domain/agentExecutionContractPorts'
import { inspectExecutionContractWorkflowDefinition } from '../../domain/executionContractWorkflow'
export function createExecutionContractResourceAdapterFromLookup(
  lookup: ExecutionContractResourceLookup,
  implicitAgentDeclarations: (input: {
    readonly frontmatterExtra: Readonly<Record<string, unknown>>
  }) => readonly { readonly contractId: string; readonly version: number }[] = () => [],
): ExecutionContractResourcePort {
  return {
    async inspect({ implementation, expectedOutputPort, humanGates }) {
      if (implementation.kind === 'agent') {
        const agent = await lookup.loadAgent(implementation.agentRef.id)
        if (agent === null || agent.updatedAt !== implementation.agentRef.revision) return null
        const available = agent.outputs.includes(expectedOutputPort)
        const declared = declaredExecutionContracts(agent.frontmatterExtra)
        return {
          kind: 'agent',
          name: agent.name,
          available,
          detail: available
            ? `${agent.name}; exact ${expectedOutputPort} output port`
            : `${agent.name}; missing required output ${expectedOutputPort}`,
          declaredContractRefs:
            declared?.map(({ contractId, version }) => ({ contractId, version })) ??
            implicitAgentDeclarations({ frontmatterExtra: agent.frontmatterExtra }),
        }
      }
      const workflow = await lookup.loadWorkflow(implementation.workflowRef.id)
      if (workflow === null || workflow.version !== implementation.workflowRef.revision) return null
      const closure = inspectExecutionContractWorkflowDefinition(
        workflow.definition,
        expectedOutputPort,
        humanGates,
      )
      return {
        kind: 'workflow',
        name: workflow.name,
        available: closure.ok,
        detail: `${workflow.name}; ${closure.detail}`,
        declaredContractRefs: null,
      }
    },
  }
}
