import { consumedEdgesFromRecord, encodeConsumedEdges } from '../domain/consumedInputs'
import type { ConsumedInputsWrite } from './ports/consumedInputs'

/** Stable caller DTO; only the table participant persists it. */
export function prepareConsumedInputs(input: ConsumedInputsWrite): {
  consumedUpstreamRunsJson: string | null
} {
  return {
    consumedUpstreamRunsJson:
      'legacyJson' in input
        ? input.legacyJson
        : encodeConsumedEdges(
            'edges' in input ? input.edges : consumedEdgesFromRecord(input.record),
          ),
  }
}
