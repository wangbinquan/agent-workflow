// RFC-395 II-b O3 — bind Task facts and the System Operations audit to the legacy policy.
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createTaskResourceLimitFacts,
  type ResourceLimitOperations,
} from '@/modules/task-execution/composition'
import { createResourceLimitAudit } from '@/modules/system-operations/composition'

export function composeResourceLimitOperations(input: {
  readonly db: PersistenceDb
  readonly cancelTask: ResourceLimitOperations['cancelTask']
  readonly processFactChanges?: ProcessFactChangeSink
}): ResourceLimitOperations {
  return Object.freeze({
    persistence: {
      ...createTaskResourceLimitFacts(input.db),
      ...createResourceLimitAudit(input.db, input.processFactChanges),
    },
    cancelTask: input.cancelTask,
  })
}
