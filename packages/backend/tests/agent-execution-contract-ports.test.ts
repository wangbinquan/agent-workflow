// An agent that declares an execution contract carries the contract's result port. The declarations are read entry by entry:
// one that names no contract (from an import or the API) is skipped, the others count. The agent form always read them that
// way; the server once dropped the whole list, so the page showed a contract as selected while the agent had no result port
// for it.
import { describe, expect, test } from 'bun:test'
import {
  EXECUTION_CONTRACT_RESULT_PORT,
  type Agent,
  type CreateAgent,
} from '@agent-workflow/shared'
import {
  declaredExecutionContracts,
  reconcileCreatedAgentExecutionContractPorts,
  reconcileUpdatedAgentExecutionContractPorts,
} from '@/modules/resource-catalog/domain/agentExecutionContractPorts'

const good = { contractId: 'development.implement-change', version: 2 }
const malformed = [null, 'text', { contractId: '', version: 1 }, { contractId: 'x', version: '1' }]

describe('contracts that an agent declares', () => {
  test('an entry that names no contract is skipped and the others count', () => {
    expect(declaredExecutionContracts({ executionContracts: [...malformed, good] })).toEqual([
      { ...good, outputPort: EXECUTION_CONTRACT_RESULT_PORT, outputKind: null },
    ])
    expect(declaredExecutionContracts({ executionContracts: malformed })).toEqual([])
    expect(declaredExecutionContracts({ executionContracts: 'none' })).toBeNull()
    expect(declaredExecutionContracts({})).toBeNull()
  })

  test('a port or kind that is no text falls back to the result port', () => {
    expect(
      declaredExecutionContracts({
        executionContracts: [
          { ...good, outputPort: 7, outputKind: '' },
          { ...good, outputPort: 'plan', outputKind: 'markdown' },
        ],
      })?.map(({ outputPort, outputKind }) => [outputPort, outputKind]),
    ).toEqual([
      [EXECUTION_CONTRACT_RESULT_PORT, null],
      ['plan', 'markdown'],
    ])
  })

  test('creating an agent adds the port of every contract that counts', () => {
    const created = reconcileCreatedAgentExecutionContractPorts({
      name: 'implementer',
      outputs: ['summary'],
      frontmatterExtra: { executionContracts: [...malformed, good] },
    } as unknown as CreateAgent)
    expect(created.outputs).toEqual(['summary', EXECUTION_CONTRACT_RESULT_PORT])
  })

  test('an update that removes the last contract removes its port, whatever else stood in the list', () => {
    const existing = {
      outputs: ['summary', EXECUTION_CONTRACT_RESULT_PORT],
      frontmatterExtra: { executionContracts: [...malformed, good] },
    } as unknown as Agent
    expect(
      reconcileUpdatedAgentExecutionContractPorts(existing, {
        frontmatterExtra: { executionContracts: malformed },
      }).outputs,
    ).toEqual(['summary'])
  })
})
