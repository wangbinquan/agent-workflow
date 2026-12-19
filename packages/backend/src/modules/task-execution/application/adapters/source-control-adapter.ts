import type {
  WorkspaceAnchorQueries,
  CachedRepositoryTaskUsagePort,
  TaskRepositorySourceSealingPort,
} from '@/modules/source-control/composition/required-ports'
import type { TaskWorkspaceGcQueries } from '../ports/taskWorkspaceMaintenance'

// RFC-724: the reclamation protocol is this module's own (`application/taskWorkspacePrune.ts`); source-control's scratch
// and orphan phases only ask which task ids are anchored.
export function composeWorkspaceAnchorQueries(
  queries: Pick<TaskWorkspaceGcQueries, 'existingTaskIds'>,
): WorkspaceAnchorQueries {
  return { anchoredTaskIds: (ids) => queries.existingTaskIds(ids) }
}

import type {
  TaskRepositoryUsageQueries,
  TaskRepositorySourceStore,
} from '../ports/taskRepositoryUsage'

export function composeCachedRepositoryTaskUsagePort(
  queries: TaskRepositoryUsageQueries,
): CachedRepositoryTaskUsagePort {
  return {
    referencedAmong: (ids) => queries.referencedAmong(ids),
    countTaskReferences: (ids) => queries.countTaskReferences(ids),
  }
}

export function composeTaskRepositorySourceSealingPort(
  store: TaskRepositorySourceStore,
): TaskRepositorySourceSealingPort {
  return { listSources: () => store.listSources(), participant: (tx) => store.participant(tx) }
}
