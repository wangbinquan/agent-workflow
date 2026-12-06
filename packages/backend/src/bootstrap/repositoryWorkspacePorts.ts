import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeSourceControlTaskPorts } from '@/modules/task-execution/composition'
import { createScheduledTaskReferenceFacts } from '@/modules/integration/composition/scheduledTaskReferenceFacts'
import { createRepositoryGroupMemoryFacts } from '@/modules/memory/composition/repositoryGroupMemoryFacts'

/**
 * RFC-660 (RFC-294 S17 batch 7): the owner ports source-control's repository workspace store takes — task execution's
 * task usage and source sealing (bound to `db`, as before), integration's scheduled tasks and memory's repo-group
 * memories (factory references: the store binds the handle it holds, its transaction for the writes). Every root that
 * builds the store passes this record.
 */
export function composeRepositoryWorkspacePorts(db: PersistenceDb) {
  return Object.freeze({
    ...composeSourceControlTaskPorts(db),
    schedules: createScheduledTaskReferenceFacts,
    groupMemories: createRepositoryGroupMemoryFacts,
  })
}
