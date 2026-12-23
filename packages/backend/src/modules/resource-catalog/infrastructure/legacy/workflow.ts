import { workflowCatalogPredicate } from '../workflowCatalogPredicate'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
// Workflow service — CRUD on the workflows table.
//
// Definition is stored as a JSON string in the DB and parsed at this boundary.
// M1 keeps the schema permissive (passthrough on unknown node-kind fields);
// strict validation lands in P-2-01.

import type { WorkflowDetail } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import type { WorkflowsRealtimeTopic } from '../realtimeTopics'
import {
  workflowDetailOf as workflowToDetail,
  workflowFromPersistenceRow as rowToWorkflow,
} from '../workflowPersistence'

type WorkflowRow = PersistenceTables['workflows']['$inferSelect']

export async function getWorkflow(db: PersistenceDb, id: string): Promise<WorkflowDetail | null> {
  const { workflows } = tablesOf(db)
  const rows = await db
    .select()
    .from(workflows)
    .where(workflowCatalogPredicate(workflows.id, eq(workflows.id, id)))
    .limit(1)
  const row = rows[0]
  return row ? rowToWorkflowDetail(row) : null
}

export function broadcastWorkflowCreated(
  realtime: WorkflowsRealtimeTopic,
  created: WorkflowDetail,
): void {
  realtime.publish({
    type: 'workflow.created',
    workflowId: created.id,
    name: created.name,
    version: created.version,
  })
}

export function rowToWorkflowDetail(row: WorkflowRow): WorkflowDetail {
  return workflowToDetail(rowToWorkflow(row))
}
