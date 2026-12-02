// RFC-633 §7.2 / §7.3 — what a task deletion and a task archive tell the run statistics projection.
//
// task-execution owns these ports (consumer-owned SPI, like `taskDeletionCollaboration.ts`): it
// imports nothing of run-observability, and bootstrap binds run observation's deletion and archive
// participants to them (the two are structurally the same shapes). Absent — tools, tests, a graph
// without a projection — a deletion and an archive behave exactly as before.
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'

/** Called by the deletion transaction (`taskDelete.ts`, `taskDeleteRecovery.ts`). */
export interface TaskDeletionObservationPort {
  /**
   * Inside the deletion transaction, before the task rows go: the projection tombstones the
   * deleted tasks first, drops their statistics rows and every reference to them, and marks the
   * tasks above them. It fails the deletion when it fails.
   */
  deletedInTx(
    tx: PersistenceTx,
    input: {
      /** The deleted subtree (its root first). */
      readonly taskIds: readonly string[]
      /** The tasks above the subtree's root, nearest first. */
      readonly ancestorTaskIds: readonly string[]
    },
  ): Promise<void>
  /** After the deletion committed. Synchronous and never throws. */
  afterDeletedCommit(taskIds: readonly string[]): void
}

/** One archive candidate: a terminal tree selected by the retention scan. */
export interface TaskArchiveObservationTree {
  readonly rootTaskId: string
  readonly taskIds: readonly string[]
  /** The newest `finished_at` of the tree's tasks. */
  readonly lastFinishedAt: number
  /** Per-task start and terminal timestamps for exact retention/backfill/projection checks (§7.3). */
  readonly tasks?: readonly {
    readonly taskId: string
    readonly startedAt: number
    readonly finishedAt: number
  }[]
}

/** Called by the archive selection and the archive transaction (`taskArchiveContentCoordinator.ts`). */
export interface TaskArchiveObservationPort {
  /**
   * The roots of candidate trees whose statistics are not current yet; they are skipped this
   * round. Unless `preview`, the projection marks them to be projected first, so a later round
   * archives them.
   */
  notReadyRoots(
    db: PersistenceDb,
    trees: readonly TaskArchiveObservationTree[],
    options: { readonly preview: boolean },
  ): Promise<ReadonlySet<string>>
  /** Inside the transaction that deletes an archived tree's rows: its statistics outlive them. */
  markArchivedInTx(tx: PersistenceTx, taskIds: readonly string[]): Promise<void>
}
