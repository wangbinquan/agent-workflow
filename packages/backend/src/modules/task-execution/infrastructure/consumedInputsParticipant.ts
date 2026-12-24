import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { prepareConsumedInputs } from '../application/consumedInputs'
import type { ConsumedInputsParticipantInTx } from '../application/ports/consumedInputs'
import { decodeConsumedEdges } from '../domain/consumedInputs'
import { writeNodeRunTablesInTx, type RecordedNodeRunInput } from './nodeRunWriteProtocol'

/** Caller holds the task root (and the owner fence when owned) before any run CAS.
 * Explicit kinds allow aggregator shard facts without collapsing equal node IDs. */
export async function recordNodeRunInputsInTx(
  tx: PersistenceTx,
  nodeRunId: string,
  inputs: readonly RecordedNodeRunInput[] | null,
): Promise<void> {
  await writeNodeRunTablesInTx(tx, nodeRunId, { inputs })
}

export function createConsumedInputsParticipantInTx(): ConsumedInputsParticipantInTx<PersistenceTx> {
  return {
    async record(tx, nodeRunId, input) {
      const json = prepareConsumedInputs(input).consumedUpstreamRunsJson
      await recordNodeRunInputsInTx(
        tx,
        nodeRunId,
        json === null
          ? null
          : decodeConsumedEdges(json).map((edge) => ({ ...edge, inputKind: 'frame-input' })),
      )
    },
  }
}
