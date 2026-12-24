// RFC-522 — the three selections `composeDigitalEmployee` used to build when a caller gave none, from the same factories with the
// same arguments: the input artifact store under `<appHome>/artifacts/employee-inputs`, the program artifact store under the app
// home and the writer cutover over the database without an installation port.
// RFC-737 — and the three it used to stand in for: no platform tools, no connections, the shipped retry limits. A test that is
// about one of them states its own after spreading these.
import { join } from 'node:path'
import {
  composeDigitalEmployeeWriterCutoverFor,
  createEmployeeInputArtifactStore,
  createProgramArtifactStore,
  type ComposeDigitalEmployeeOptions,
} from '../../src/modules/digital-employee/composition'
import type { PlatformWorkItemExecutionPort } from '../../src/modules/digital-employee/composition/required-ports'
import type { DigitalEmployeePlatformToolCatalogParticipant } from '../../src/modules/digital-employee/public/types'
import type { PersistenceDb } from '../../src/platform/persistence/persistenceDb'

export function standaloneDigitalEmployeeSelections(input: {
  readonly db: PersistenceDb
  readonly appHome: string
}) {
  return {
    inputArtifacts: createEmployeeInputArtifactStore(
      join(input.appHome, 'artifacts', 'employee-inputs'),
    ),
    programArtifacts: createProgramArtifactStore(input.appHome),
    writerCutover: composeDigitalEmployeeWriterCutoverFor(input.db),
    platformTools: NO_PLATFORM_TOOLS,
    connectionCatalog: { resolve: async () => null },
    retryLimits: { current: () => ({ defaultNodeRetries: 3, sessionRestartBudget: 1 }) },
  } satisfies Partial<ComposeDigitalEmployeeOptions>
}

const NO_PLATFORM_TOOLS: DigitalEmployeePlatformToolCatalogParticipant = {
  listJson: () => '[]',
  getRevisionJson: () => null,
  resolveCompatibleRevisionJson: () => null,
  isPlatformTool: () => false,
}

/** A platform work item no handler is registered for: the round is told so and stops. */
export const NO_PLATFORM_WORK_ITEMS: PlatformWorkItemExecutionPort = {
  async execute(plan) {
    return JSON.stringify({
      schemaVersion: 1,
      roundRef: plan.roundRef,
      executionNonce: plan.executionNonce,
      status: 'blocked',
      summary: `No deterministic platform handler is registered for ${plan.workItemRef}`,
      contextPatches: [],
      effectSuggestions: [],
      artifactRefs: [],
    })
  },
}
