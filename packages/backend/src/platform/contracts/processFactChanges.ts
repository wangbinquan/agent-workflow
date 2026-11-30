// RFC-633 §2.3 / D7 — "the facts of these units changed": the one exit a write site without a
// committed event uses, so the statistics projection reads the units again.
//
// Producers (task-execution, collaboration, digital-employee, system-operations, the room of a
// workgroup) depend on this contract only; bootstrap binds it to run-observability's hint merger.
// The name says nothing of observation on purpose: the contract is about facts, and the platform
// layer may not name a consumer (`tests/architecture/rfc371-v2-observation-boundaries.test.ts`).
//
// When to call: after the change has committed. A write that runs inside a transaction someone
// else owns queues the call on that transaction (`queueAfterCommit`, D8): it runs when the
// transaction commits and is dropped when it rolls back, so the projection never reads a state
// that was not committed.

/**
 * How urgent the change is: an end, a reopening or a deletion is a `transition`. `usage`: only
 * the usage of running calls moved — nothing is projected again (pages read it live), the
 * versions of the units' scopes move, at most once a second (design §8.10).
 */
export type ProcessFactChangeUrgency = 'transition' | 'live' | 'usage'

export interface ProcessFactChange {
  /**
   * Tasks whose facts changed. A digital employee's host or tool task is mapped to its case by
   * the projection; a child task also marks the tasks that started it.
   */
  readonly taskIds?: readonly string[]
  /** Digital-employee cases whose facts changed. */
  readonly caseIds?: readonly string[]
  /** A call that belongs to no task changed: the scope "everything" moves (`usage` only). */
  readonly platform?: boolean
  /** Defaults to `live`. */
  readonly urgency?: ProcessFactChangeUrgency
}

export interface ProcessFactChangeSink {
  /** Cheap and synchronous: merged in memory and written in batches. Never throws. */
  changed(change: ProcessFactChange): void
}

/** The sink of a process that has no projection (tools, tests, the maintenance Worker). */
export const NO_PROCESS_FACT_CHANGES: ProcessFactChangeSink = { changed() {} }
