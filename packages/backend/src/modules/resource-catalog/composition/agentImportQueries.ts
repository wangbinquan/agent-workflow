import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createAgentImportQueries } from '../application/agents/agentImportQueries'
import { createAgentImportReferenceReadPort } from '../infrastructure/agentImportQueries'
import type { AgentImportQueries } from '../application/agents/queryContracts'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'

/** 一份装配，两个 provider 共用（RFC-359 W4-D14）。RFC-659: the owners' usernames come from identity-access. */
export function composeAgentImportQueries(
  db: PersistenceDb,
  accounts: ResourceCatalogAccountReadsFactory,
): AgentImportQueries {
  return createAgentImportQueries(createAgentImportReferenceReadPort(db, accounts))
}
