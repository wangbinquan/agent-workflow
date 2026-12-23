// Resource Catalog SQLite compatibility implementation — reads of the agents table.
// JSON fields (outputs / permission / frontmatterExtra) are stored as
// strings in the DB and (un)marshaled at this boundary. Routes upstream see
// pure JS objects. RFC-401 T6 (proposal G5): the test-only writers (create /
// update / rename) are deleted; every agent row is written by `agentMutationParticipant.ts`.

import { tablesOf } from '@/platform/persistence/sessionTables'
import type { Agent } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { loadAgentPersistenceRow, loadAgentPersistenceRows } from '../agentPersistence'

export async function listAgents(db: PersistenceDb): Promise<Agent[]> {
  return loadAgentPersistenceRows(
    db,
    async (tx) => tx.select().from(tablesOf(tx).agents),
    'stored-json',
  )
}

/** Fetch an agent by its canonical resource id. */
export async function getAgentById(db: PersistenceDb, id: string): Promise<Agent | null> {
  return loadAgentPersistenceRow(
    db,
    async (tx) => {
      const { agents } = tablesOf(tx)
      return (await tx.select().from(agents).where(eq(agents.id, id)).limit(1))[0]
    },
    'stored-json',
  )
}
