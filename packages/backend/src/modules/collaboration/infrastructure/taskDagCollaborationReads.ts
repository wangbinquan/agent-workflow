import { resolveHandlerRun } from '@/modules/task-execution/public/queries'
import type { TaskDagQuestionTargets } from '@/modules/task-execution/public/types'
import { type RunLineageView } from '@agent-workflow/shared'
import { goesByItself } from '../domain/queuedQuestions'

export interface TaskDagParkEntry {
  readonly dispatchedAt: number | null
  readonly stagedAt: number | null
  readonly autoDispatchDeferredAt: number | null
  readonly triggerRunId: string | null
  readonly defaultTargetNodeId: string | null
  readonly overrideTargetNodeId: string | null
}

export interface TaskDagNodeRun {
  readonly id: string
  readonly seq: number
  readonly nodeId: string
  readonly iteration: number
  readonly rerunCause: string | null
  readonly status: RunLineageView['status']
  readonly startedAt: number | null
  readonly parentNodeRunId: string | null
  readonly shardKey: string | null
}

/**
 * Shared behavior oracle for SQLite and PostgreSQL park projections. A target
 * parks only while it has undispatched work and no unconsumed dispatched rerun
 * across any collaboration role. `queued`: nobody has anything to do for it.
 * `owed`: the targets that have such a rerun, or that are still to get one
 * (`untold`).
 */
export async function partitionTaskDagParkTargets(
  entries: readonly TaskDagParkEntry[],
  runs: readonly TaskDagNodeRun[],
  outputRunIds: ReadonlySet<string>,
): Promise<TaskDagQuestionTargets> {
  const lineageViews: RunLineageView[] = runs.map((run) => ({
    id: run.id,
    seq: run.seq,
    nodeId: run.nodeId,
    iteration: run.iteration,
    loopIter: 0,
    rerunCause: run.rerunCause,
    status: run.status,
    startedAt: run.startedAt,
    hasOutput: outputRunIds.has(run.id),
    parentNodeRunId: run.parentNodeRunId,
    shardKey: run.shardKey,
  }))
  const undispatched = new Set<string>()
  const leftToAPerson = new Set<string>()
  const owed = new Set<string>()
  const untold = new Set<string>()
  for (const entry of entries) {
    const target = entry.overrideTargetNodeId ?? entry.defaultTargetNodeId
    if (target === null || target.length === 0) continue
    if (entry.dispatchedAt === null) {
      undispatched.add(target)
      if (!goesByItself(entry)) leftToAPerson.add(target)
      continue
    }
    if (entry.triggerRunId === null) {
      owed.add(target)
      untold.add(target)
      continue
    }
    const anchor = runs.find((run) => run.id === entry.triggerRunId)
    if (anchor === undefined) {
      owed.add(target)
      continue
    }
    const handler = await resolveHandlerRun({
      effectiveTargetNodeId: anchor.nodeId,
      iteration: anchor.iteration,
      loopIter: 0,
      triggerRunId: entry.triggerRunId,
      runs: lineageViews,
      ...(anchor.shardKey === null ? {} : { shardKey: anchor.shardKey }),
    })
    if (handler === null || handler.status !== 'done') owed.add(target)
  }
  const parked = new Set([...undispatched].filter((target) => !owed.has(target)))
  return {
    parked,
    queued: new Set([...parked].filter((target) => !leftToAPerson.has(target))),
    owed,
    untold,
  }
}
