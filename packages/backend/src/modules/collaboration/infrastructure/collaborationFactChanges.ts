// RFC-633 §2.3 / D7 / D8 — collaboration's exit for "the facts of these tasks changed".
//
// Most collaboration writes append a committed event, and the durable consumer
// `observation-projection-collaboration` marks the task from it. The rest — the clarify answer
// port's transitions (sealed, abandoned, reopened, canceled by the terminal sweep, the repair and
// the workgroup room), answer drafts and follow-up questions, a review repair's unapproval, a stale
// review refresh, and the task's collaborators — announce themselves here
// (`tests/architecture/rfc633-gate-round-signal-guard.test.ts` keeps every gate-round write site
// on one of the two paths).
//
// The session's sink rides on its own database (RFC-548 module-owned per-database state, like the
// after-commit pump): collaboration's composition attaches it, a write site reads it from the
// handle it writes on, and a handle nobody attached a sink to keeps the silent default. A change
// is announced after its transaction commits (`queueAfterCommit`), never for a rolled-back one.

import {
  NO_PROCESS_FACT_CHANGES,
  type ProcessFactChangeSink,
  type ProcessFactChangeUrgency,
} from '@/platform/contracts/processFactChanges'
import { queueAfterCommit } from '@/platform/persistence/databaseTransaction'
import { databaseStateKey, databaseStateOf } from '@/platform/persistence/sessionTables'

interface CollaborationFactChangeState {
  sink: ProcessFactChangeSink
}

const collaborationFactChangeState = databaseStateKey<CollaborationFactChangeState>(() => ({
  sink: NO_PROCESS_FACT_CHANGES,
}))

/**
 * Attach the session's sink to its own database. Returns the detach, which restores the silent
 * default only while this exact sink is still the attached one.
 */
export function attachCollaborationFactChanges(
  db: object,
  sink: ProcessFactChangeSink,
): () => void {
  const state = databaseStateOf(db, collaborationFactChangeState)
  state.sink = sink
  return () => {
    if (state.sink === sink) state.sink = NO_PROCESS_FACT_CHANGES
  }
}

/**
 * The facts of `taskIds` changed in the transaction `handle` belongs to: tell the sink once it
 * has committed (right away outside a transaction), nothing when it rolls back.
 */
export function collaborationFactsChangedAfterCommit(
  handle: object,
  taskIds: readonly string[],
  urgency: ProcessFactChangeUrgency = 'live',
): void {
  if (taskIds.length === 0) return
  const sink = databaseStateOf(handle, collaborationFactChangeState).sink
  if (sink === NO_PROCESS_FACT_CHANGES) return
  const ids = [...new Set(taskIds)]
  queueAfterCommit(handle, () => sink.changed({ taskIds: ids, urgency }))
}
