// The stored agents as they stand, for tests that look at what a write left behind.

import type { Agent } from '@agent-workflow/shared'

import { loadAgentPersistenceRows } from '@/modules/resource-catalog/infrastructure/agentPersistence'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

/** One agent, read the way a launch reads it. */
export async function getAgentById(db: PersistenceDb, id: string): Promise<Agent | null> {
  return createAgentExecutionQueries(db).read(id)
}

/** All of them, read the way the validation of a workflow does. */
export async function listAgents(db: PersistenceDb): Promise<Agent[]> {
  return loadAgentPersistenceRows(
    db,
    async (tx) => tx.select().from(tablesOf(tx).agents),
    'stored-json',
  )
}
