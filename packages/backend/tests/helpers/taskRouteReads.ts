// RFC-682 (RFC-294 S15 batch 4b) — the task route read port as the read use cases' tests build it.
//
// The node-run projection, the event / stdout run-owner gates and the diff moved to task-execution's application
// (`application/taskRoutes/taskRouteQueries.ts`) and take the read port instead of a database handle. Tests that drove
// them with `{ db, createWorkflowExecutionQueries }` build the port here with the bindings bootstrap gives the daemon:
// Resource Catalog's workflow read factory and name fragment, Collaboration's member task ids subquery and
// identity-access's owner identities, on the test's handle (overrides for the archive reader / directory).
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import {
  createWorkflowExecutionQueries,
  workflowNameExpression,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import type { TaskRouteReads } from '@/modules/task-execution/application/ports/taskRouteReads'
import {
  createTaskRouteReads,
  type TaskRouteReadsDependencies,
} from '@/modules/task-execution/infrastructure/taskRouteReads'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { taskMembershipSubquery } from './taskMembershipFacts'

export function taskRouteReadsFor(
  db: PersistenceDb,
  overrides: Partial<Omit<TaskRouteReadsDependencies, 'db'>> = {},
): TaskRouteReads {
  return createTaskRouteReads({
    db,
    createWorkflowExecutionQueries,
    workflowName: workflowNameExpression,
    memberTaskIds: taskMembershipSubquery,
    owners: composeOwnerIdentityQueries(db),
    ...overrides,
  })
}
