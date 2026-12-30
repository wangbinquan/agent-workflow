// RFC-633 §2.3, §5, §7, §9, §10 — what the statistics projection offers the rest of the daemon.
// Bootstrap binds each to the owner that calls it: the committed-event consumers of
// task-execution and collaboration mark units inside their delivery; task-execution's deletion and
// archive transactions call the deletion and archive participants (as structural ports of their
// own); the lifecycle program runs the jobs; the WebSocket registry relays the frames.

import type { ObservationWsMessage } from '@agent-workflow/shared'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'

/** Marks tasks for projection inside the caller's transaction: a durable consumer's effect. */
export interface ObservationMarkParticipant {
  /** Does not wake the drain loop: the caller calls the job's `wake` after its commit. */
  markTasksInTx(
    tx: PersistenceTx,
    taskIds: readonly string[],
    urgency: 'transition' | 'live',
  ): Promise<void>
}

/** task-execution's deletion transaction (design §7.2): one call per deletion. */
export interface ObservationDeletionParticipant {
  /**
   * Inside the deletion transaction: tombstone the deleted tasks first (row lock), then drop
   * their rows and every reference to them in other units, and mark the tasks above them.
   */
  deletedInTx(
    tx: PersistenceTx,
    input: {
      /** The deleted subtree. */
      readonly taskIds: readonly string[]
      /** The tasks above the subtree's root, nearest first. */
      readonly ancestorTaskIds: readonly string[]
    },
  ): Promise<void>
  /** After the deletion committed: move the scopes' versions and tell the pages. */
  afterDeletedCommit(taskIds: readonly string[]): void
}

export interface ObservationArchiveTree {
  readonly rootTaskId: string
  readonly taskIds: readonly string[]
  /** The newest finish of the tree's tasks (`TreeCandidate.lastFinishedAt`). */
  readonly lastFinishedAt: number
  /** Per-task start and terminal timestamps for exact retention/backfill/projection checks (§7.3). */
  readonly tasks?: readonly {
    readonly taskId: string
    readonly startedAt: number
    readonly finishedAt: number
  }[]
}

/** task-execution's archive selection and transaction (design §7.3). */
export interface ObservationArchiveParticipant {
  /**
   * The roots of trees whose statistics are not current yet: a task of the tree waits for
   * projection, or has none and started inside the retention period. They are skipped this
   * round; unless `preview`, they are marked to be projected first so the next round archives them.
   */
  notReadyRoots(
    db: PersistenceDb,
    trees: readonly ObservationArchiveTree[],
    options: { readonly preview: boolean },
  ): Promise<ReadonlySet<string>>
  /** Inside the archive transaction: the tasks' statistics outlive them. */
  markArchivedInTx(tx: PersistenceTx, taskIds: readonly string[]): Promise<void>
}

/** The statistics' background loops, by the names the daemon lifecycle knows them by. */
export type ObservationJobId =
  | 'observation-projection'
  | 'observation-backfill'
  | 'observation-retention'
  | 'observation-hint-merger'
  | 'observation-version-poller'
  | 'observation-statistic-jobs'

/** Logs an error of background work; `job`: the loop it happened in. */
export type ObservationFailureReport = (error: unknown, job?: ObservationJobId) => void

/** RFC-747: where a loop says how each of its rounds ended. */
export interface ObservationJobRounds {
  ended(): void
  failed(error: unknown): void
}

/** One background loop of the projection; the daemon lifecycle starts and stops it. */
export interface ObservationJob {
  readonly id: ObservationJobId
  start(): void
  /** Resolves once the slice in progress has finished; no new one starts. */
  stop(): Promise<void>
  /** Begins the next slice now instead of at its interval. */
  wake?(): void
}

/** The loop that projects the marked units; a mark written in this process wakes it at once. */
export interface ObservationDrainJob extends ObservationJob {
  wake(): void
}

/** What alerts of tasks a pass of the lifecycle checks opened, promoted or resolved. */
export interface ObservationAlertChange {
  readonly alerts: readonly { readonly taskId: string }[]
  readonly resolvedTaskIds: readonly string[]
}

/** Frames for `/ws/observation`; the registry fans them out to its connections. */
export interface ObservationFrameSource {
  /** `jobWatchers`: a job frame goes to the accounts watching the job only. */
  subscribe(
    listener: (
      frame: ObservationWsMessage,
      audience: { readonly jobWatchers?: readonly string[] },
    ) => void,
  ): () => void
}

export interface ObservationProjectionParticipants {
  /** The hint merger behind `ProcessFactChangeSink` (design §2.3): every serving instance runs it. */
  readonly factChanges: ProcessFactChangeSink
  /**
   * Design §2.3: the maintenance Worker writes alerts in a process of its own, where no sink hears of them; the daemon
   * is told of the pass and tells the projection here.
   */
  alertsChanged(change: ObservationAlertChange): void
  readonly marks: ObservationMarkParticipant
  readonly deletion: ObservationDeletionParticipant
  readonly archive: ObservationArchiveParticipant
  /** Run while this instance holds execution (design §5.2, §6, §7.1). */
  readonly executionJobs: {
    readonly projection: ObservationDrainJob
    readonly backfill: ObservationJob
    readonly retention: ObservationJob
  }
  /** Run on every serving instance, a hosted standby included (design D9). */
  readonly instanceJobs: {
    readonly hintMerger: ObservationJob
    readonly versionPoller: ObservationJob
  }
  readonly frames: ObservationFrameSource
  /** Design §12 / plan T15: the projection's state for the health probe. */
  health(now: number): Promise<ObservationProjectionHealth>
}

/** How far behind the statistics are: the live part and the background part apart (§5.5). */
export interface ObservationProjectionHealth {
  /** How long the oldest live mark has waited; null when the live part is caught up. */
  readonly lagMs: number | null
  /** Units waiting to be projected again: live reasons, and backfill / archive marks. */
  readonly backlog: { readonly live: number; readonly background: number }
  /** Units whose statistics could not be computed. */
  readonly failedUnits: number
  readonly backfill: {
    readonly complete: boolean
    readonly coveredFrom: number | null
    readonly done: number
    readonly total: number
  }
}
