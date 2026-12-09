import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { DigitalEmployeeAgentTemplateCatalogParticipant } from '@/modules/digital-employee/public/participants'
import {
  createDigitalEmployeeAgentTemplateCatalogPersistence,
  type DigitalEmployeeAgentTemplateCatalogPersistencePort,
} from '../application/agents/digitalEmployeeAgentTemplateCatalog'
import { createDigitalEmployeeAgentTemplateRepository } from '../infrastructure/digitalEmployeeAgentTemplateCatalog'
import type { AgentRuntimeLookupFactory } from '../infrastructure/agentBranchPorts'

/**
 * Digital Employee owns the runtime brand and is therefore the only context
 * allowed to mint this participant. The outer composition root injects that
 * exact mint while Resource Catalog supplies only its closed persistence port.
 */
export type DigitalEmployeeAgentTemplateCatalogParticipantMint = (
  persistence: DigitalEmployeeAgentTemplateCatalogPersistencePort,
) => DigitalEmployeeAgentTemplateCatalogParticipant

/** RFC-359 W4-D22 —— 岗位模版目录一份装配，两个 provider 共用。 */
export function composeDigitalEmployeeAgentTemplateCatalogFor(
  db: PersistenceDb,
  mint: DigitalEmployeeAgentTemplateCatalogParticipantMint,
  /** RFC-666: Runtime Management's in-transaction runtime lookup, handed over by bootstrap. */
  runtimeLookup: AgentRuntimeLookupFactory,
): DigitalEmployeeAgentTemplateCatalogParticipant {
  return mint(
    createDigitalEmployeeAgentTemplateCatalogPersistence(
      createDigitalEmployeeAgentTemplateRepository(db, runtimeLookup),
    ),
  )
}
