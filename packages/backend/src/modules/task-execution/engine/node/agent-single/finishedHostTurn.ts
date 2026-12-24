import type { AgentNodeExecutionPorts } from '../../../application/ports/agentNodeExecution'
import type { WorkgroupHostExecutionResult } from '../../../application/ports/workgroupHostExecution'
import { unresolvedMergeMessage } from '../../kernel/merge'
import { emittedPorts } from './runWorkgroupHost'

/**
 * What `runWorkgroupHost` would have returned for a run that ended while the service stopped or was replaced: the stored
 * answer, once the recovery has merged the run's change, or the reason why the change did not get in.
 */
export async function finishedHostTurn(
  ports: Pick<AgentNodeExecutionPorts, 'ledger'>,
  turn: {
    readonly nodeRunId: string
    /** Known only to the drive whose recovery tried the merge. */
    readonly unmerged: string | undefined
  },
): Promise<WorkgroupHostExecutionResult> {
  const failed = (errorMessage: string): WorkgroupHostExecutionResult => ({
    status: 'failed',
    outputs: {},
    errorMessage: turn.unmerged ?? errorMessage,
  })
  const run = await ports.ledger.read(turn.nodeRunId)
  if (run === null) return failed('the run is gone')
  switch (run.mergeState) {
    case 'isolating':
    case 'pending-merge':
      return { status: 'canceled', outputs: {} }
    case 'abandoned':
    case 'conflict-human':
      return failed(unresolvedMergeMessage('see the merge agent of this run'))
    case 'merge-failed':
      return failed('merge-back-failed')
    default: {
      const stored = await ports.ledger.listOutputs(turn.nodeRunId)
      return {
        status: 'done',
        outputs: emittedPorts(stored.map((port) => [port.portName, port.content] as const)),
      }
    }
  }
}
