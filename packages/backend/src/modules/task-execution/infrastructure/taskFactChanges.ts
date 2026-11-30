// RFC-633 §2.3 / D7 / D8 — task-execution's exit for "the facts of these tasks changed".
//
// The write sites that need it (a node run minted, a node run's status CAS, an owner transfer, a
// room member added as collaborator, a lifecycle alert opened or resolved) sit deep inside
// transactions the callers own and reach them with nothing but the handle. So the session's sink
// rides on its own database (RFC-548 module-owned per-database state, the same shape as RFC-537's
// after-commit pump): task-execution's composition attaches it, every write site reads it from the
// handle it writes on, and a handle nobody attached a sink to (tools, tests, the maintenance
// Worker) keeps the silent default.
//
// A change is announced after its transaction commits (`queueAfterCommit`): the statistics
// projection must never read a state that was rolled back.

import {
  NO_PROCESS_FACT_CHANGES,
  type ProcessFactChangeSink,
  type ProcessFactChangeUrgency,
} from '@/platform/contracts/processFactChanges'
import { queueAfterCommit } from '@/platform/persistence/databaseTransaction'
import { databaseStateKey, databaseStateOf } from '@/platform/persistence/sessionTables'

interface TaskFactChangeState {
  sink: ProcessFactChangeSink
}

const taskFactChangeState = databaseStateKey<TaskFactChangeState>(() => ({
  sink: NO_PROCESS_FACT_CHANGES,
}))

/**
 * Attach the session's sink to its own database. Returns the detach, which restores the silent
 * default only while this exact sink is still the attached one.
 */
export function attachTaskFactChanges(db: object, sink: ProcessFactChangeSink): () => void {
  const state = databaseStateOf(db, taskFactChangeState)
  state.sink = sink
  return () => {
    if (state.sink === sink) state.sink = NO_PROCESS_FACT_CHANGES
  }
}

/** The sink attached to the database `handle` writes on (the silent default when none is). */
export function taskFactChangesOf(handle: object): ProcessFactChangeSink {
  return databaseStateOf(handle, taskFactChangeState).sink
}

/**
 * The facts of `taskIds` changed in the transaction `handle` belongs to: tell the sink once it
 * has committed (right away outside a transaction), nothing when it rolls back.
 */
export function taskFactsChangedAfterCommit(
  handle: object,
  taskIds: readonly string[],
  urgency: ProcessFactChangeUrgency = 'live',
): void {
  if (taskIds.length === 0) return
  const sink = taskFactChangesOf(handle)
  if (sink === NO_PROCESS_FACT_CHANGES) return
  const ids = [...new Set(taskIds)]
  queueAfterCommit(handle, () => sink.changed({ taskIds: ids, urgency }))
}
