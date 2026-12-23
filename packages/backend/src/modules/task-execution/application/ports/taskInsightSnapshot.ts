// RFC-730 (RFC-294 W4-E5 step one) — what workspace-insight reads of a task, as one purpose snapshot. It replaces the four
// read shapes the module used (the code-workspace queries' task, node-run list and node-run lookup, the worktree locator,
// the call-graph workspace read model and the whole task DTO the narrative took from the route): one value per call, read
// in one place, with the stored workspace references already branded and the stored forms (the workflow snapshot, the
// wrapper progress) already decoded. The parts only some views need are asked for: the node runs (node and wrapper
// scopes) and the narrative's subject (name and node intents) are read only when the include names them.

import type { TaskStatus } from '@agent-workflow/shared'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { TaskRepositoryCheckpoint } from '../../domain/taskCheckpoint'
import type { TaskInsightNodeIntent } from '../../domain/taskNodeIntents'

export type { TaskInsightNodeIntent }

/** RFC-726: references branded where the rows are read, in their stored spelling (`''` is unbound). */
export interface TaskInsightRepository {
  readonly mountPath: string
  readonly worktreePath: WorkspaceRef | ''
  readonly baseCommit: string | null
}

export interface TaskInsightNodeRun {
  readonly id: string
  readonly seq: number
  readonly startedAt: number | null
  readonly checkpoints: readonly TaskRepositoryCheckpoint[]
  /** The git wrapper's recorded baseline commit; null when the run is not a git wrapper or recorded none. */
  readonly wrapperBaseline: string | null
}

/** What the change narrative's prompt names: the task's display name and its workflow's node intents. */
export interface TaskInsightNarrativeSubject {
  readonly name: string | null
  readonly nodeIntents: readonly TaskInsightNodeIntent[]
}

export interface TaskInsightSnapshot {
  readonly taskId: string
  readonly status: TaskStatus
  readonly spaceKind: string
  /**
   * The terminal generation a stored code-review artifact belongs to (the task's `finishedAt`, set on each terminal
   * transition and cleared on resume); null while the task runs.
   */
  readonly generation: string | null
  readonly worktreePath: WorkspaceRef | ''
  readonly baseCommit: string | null
  /** The mounts by ordinal; a mount-less task reads as its one root repository. */
  readonly repos: readonly TaskInsightRepository[]
  /** Present when the include asks for it: every node run of the task in the API timeline order, or the one it names
   *  (empty when the task has no such run). */
  readonly nodeRuns?: readonly TaskInsightNodeRun[]
  /** Present when the include asks for it. */
  readonly narrative?: TaskInsightNarrativeSubject
}

export interface TaskInsightSnapshotInclude {
  /** `true`: every node run (the node scope compares them); an id: that run of this task only (the wrapper scope). */
  readonly nodeRuns?: boolean | { readonly id: string }
  readonly narrative?: boolean
}

export interface TaskInsightSnapshotQuery {
  find(taskId: string, include?: TaskInsightSnapshotInclude): Promise<TaskInsightSnapshot | null>
}
