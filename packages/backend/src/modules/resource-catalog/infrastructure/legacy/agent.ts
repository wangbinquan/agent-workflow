// Resource Catalog SQLite compatibility implementation — reads of the agents table.
// JSON fields (outputs / permission / frontmatterExtra) are stored as
// strings in the DB and (un)marshaled at this boundary. Routes upstream see
// pure JS objects. RFC-401 T6 (proposal G5): the test-only writers (create /
// update / rename) are deleted; every agent row is written by `agentMutationParticipant.ts`.

import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type { Agent, AgentReferences } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import {
  agentFromStoredJsonRow,
  loadAgentPersistenceRow,
  loadAgentPersistenceRows,
  exposedFrontmatterExtra,
} from '../agentPersistence'

export { exposedFrontmatterExtra }

type AgentRow = PersistenceTables['agents']['$inferSelect']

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

export function rowToAgent(row: AgentRow, references: AgentReferences): Agent {
  return agentFromStoredJsonRow(row, references)
}

// ─────────────────────────────────────────────────────────────────────────────
// RFC-284 T25（§4，审计 N10）——闭包引用名投影自 routes/agents.ts 下沉：
// 纯读模型（ids → 可见行 display name 映射），路由只剩装配。原文迁入：
// ─────────────────────────────────────────────────────────────────────────────
