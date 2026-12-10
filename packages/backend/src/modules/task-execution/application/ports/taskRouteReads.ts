// RFC-682 (RFC-294 S15 batch 4b) — the task route read port. The read use cases live in `application/taskRoutes/`
// (the access gates, the node-run projection, the event / stdout gates, the diff and the multipart launch); the statements
// and row mappings of the read projections are implemented, verbatim from HEAD 48971783's
// `infrastructure/taskRouteOperations.ts`, in `infrastructure/taskRouteReads.ts`:
//   · whole projections that only map rows: the task detail, the list summaries (single-flight merged per handle and
//     filter set) and the list items, the node-run event page and the stdout tail;
//   · single statements the use cases decide on: the access row, the run owner, the source task visibility, the node-run
//     history and outputs, the branch trace snapshot reader, the output content text and the workflow identities.
// The members that are single statements hand back the pending query or call itself (it starts when HEAD started it).
import type { NodeRunEventsResponse, Task, TaskListItem, TaskSummary } from '@agent-workflow/shared'
import type { TaskRouteListFilters } from '../../public/types'
import type { BranchTraceSnapshotReader } from './branchTraceSnapshotReader'
import type { NodeRunHistoryFactSnapshot } from './nodeRunQueries'
import type { TaskAuthorizationLookupInput } from './taskAuthorization'

/** A workflow's catalog identity next to a task (null-free: definition hosts and deleted workflows have none). */
export type TaskRouteWorkflowCatalogIdentity = Readonly<{
  name: string
  builtin: boolean
  version: number
}>

/** The row the task access gates read (`LIMIT 1`). */
export interface TaskRouteAccessRow {
  readonly id: string
  readonly ownerUserId: string | null
}

/** A node-run output row as the node-run projection reads it (the content reference columns included). */
export interface TaskRouteNodeRunOutputRow {
  readonly nodeRunId: string
  readonly portName: string
  readonly kind: string | null
  readonly active: boolean
  readonly contentRefJson: string
  readonly contentInlineBytes: Uint8Array | null
}

/** The task route read projections and the statements the read use cases decide on. */
export interface TaskRouteReads {
  /** The task detail projection (null when the task is gone). */
  loadTask(taskId: string): Promise<Task | null>
  /** The catalog identities of the given workflows (definition hosts and deleted workflows have none). */
  workflowIdentities(
    workflowIds: readonly string[],
  ): Promise<ReadonlyMap<string, TaskRouteWorkflowCatalogIdentity>>
  /** The task list summaries (single-flight merged per handle and filter set). */
  listSummaries(filters: TaskRouteListFilters): Promise<readonly TaskSummary[]>
  /** The task list items with their owner identities and child counts. */
  listItems(filters: TaskRouteListFilters): Promise<readonly TaskListItem[]>
  /** The task access row (`LIMIT 1`); empty when the task is gone. */
  findTaskAccessRow(taskId: string): PromiseLike<readonly TaskRouteAccessRow[]>
  /** Whether the subject may view the task (the task visibility rule with collaboration's member task ids). */
  canViewTask(input: TaskAuthorizationLookupInput): Promise<boolean>
  /** The task's node-run history (executable and history-only rows). */
  nodeRunHistory(taskId: string): Promise<readonly NodeRunHistoryFactSnapshot[]>
  /** The output rows of the given runs. */
  nodeRunOutputRows(
    nodeRunIds: readonly string[],
  ): PromiseLike<readonly TaskRouteNodeRunOutputRow[]>
  /** A branch trace snapshot reader on the root handle (each call a new reader, as HEAD built one per projection). */
  branchTraceReader(): BranchTraceSnapshotReader
  /** An output row's content as text. */
  outputText(row: TaskRouteNodeRunOutputRow): Promise<string>
  /** The run's task (`LIMIT 1`); empty when the run is gone. */
  findNodeRunOwner(nodeRunId: string): PromiseLike<readonly Readonly<{ taskId: string }>[]>
  /** The run's event page: the archive (older) first, then the live rows, by id. */
  nodeRunEventsPage(
    taskId: string,
    nodeRunId: string,
    options: Readonly<{ since?: number; limit?: number }>,
  ): Promise<NodeRunEventsResponse>
  /** The run's stdout tail (RFC-311 T13's byte budget and row cap). */
  nodeRunStdoutTail(taskId: string, nodeRunId: string): Promise<string>
}
