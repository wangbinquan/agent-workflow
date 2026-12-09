// RFC-395 II-a A2: SQL subject oracle stays behind the fixture storage boundary.
import { sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import {
  nonViewCondition,
  parseTaskOperationsQuery,
} from '@/modules/task-execution/infrastructure/taskListPage/filters'
import {
  taskReadColumns,
  taskReadSql,
  taskSubjectKindSql,
  taskSubjectSqlColumns,
} from '@/modules/task-execution/infrastructure/taskRepositorySql'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { taskMembershipSubquery } from '../taskMembershipFacts'

export async function readTaskSubjectSqlFixtures(db: PersistenceDb) {
  return rawRows<{ id: string; kind: string }>(
    db,
    sql`SELECT t.id, ${taskSubjectKindSql(taskSubjectSqlColumns('t'))} AS kind FROM ${taskReadSql(db, 't')}`,
  )
}

/** The former-wiring workgroup query keeps its shape while projecting the new subject inputs. */
export function taskSubjectFixtureColumns(db: object) {
  const tasks = taskReadColumns(db)
  return {
    workflowId: tasks.workflowId,
    codeRoundId: tasks.codeRoundId,
    sourceAgentId: tasks.sourceAgentId,
    sourceAgentName: tasks.sourceAgentName,
  }
}

/** Existing three-facet API folds generated employee and code-round subjects into workflow. */
export async function readTaskSubjectFacetFixtures(
  db: PersistenceDb,
  subject: 'workflow' | 'agent' | 'workgroup',
) {
  const viewer = { userId: 'viewer', canReadAllTasks: true }
  const parsed = parseTaskOperationsQuery(viewer, { subject, scope: 'all' })
  return rawRows<{ id: string }>(
    db,
    sql`SELECT t.id FROM ${taskReadSql(db, 't')} WHERE ${nonViewCondition(db, workflowNameExpression, taskMembershipSubquery, viewer, parsed.filters, 't')}`,
  )
}
