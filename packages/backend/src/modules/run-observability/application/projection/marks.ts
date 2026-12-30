// RFC-633 §5.1 — marking units for projection. Every signal ends here: the durable consumers (in
// their delivery), the hint merger (for write sites without an event), the sweep, the reviews,
// the backfill and the archive. A task mark also marks what holds the task:
//   - the tasks above it (its rounds are their inherited rounds; a new child is in their
//     `invoked`), through the fact port, and through the `invoked` rows already projected;
//   - the case it serves as a host or tool task, through the `host-ref` rows.
// So a change two hops away (child → ancestor, host → case) is one mark, not two projections.

import type {
  ProcessFactChange,
  ProcessFactChangeSink,
} from '@/platform/contracts/processFactChanges'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { ProjectionMarkReason } from '../../domain/projection/vocabulary'
import { chunked, type ProcessSources } from '../process/sources'
import type { ProjectionStore, UnitMark } from './ports'

export interface MarkCommands {
  /**
   * Mark tasks and cases, with what holds them, in the caller's transaction when given one.
   * Without a transaction the marks are committed on return and the drain loop is woken. With one
   * the loop is not woken: the caller wakes it after its commit.
   */
  mark(
    change: { readonly taskIds?: readonly string[]; readonly caseIds?: readonly string[] },
    reason: ProjectionMarkReason,
    tx?: PersistenceTx,
  ): Promise<void>
}

export interface ExpandableMarkCommands extends MarkCommands {
  /** Resolve tasks and cases into all unit marks (self + ancestors + holders) without writing. */
  expand(
    change: { readonly taskIds?: readonly string[]; readonly caseIds?: readonly string[] },
    reason: ProjectionMarkReason,
    tx?: PersistenceTx,
  ): Promise<readonly UnitMark[]>
}

export function createMarkCommands(deps: {
  readonly sources: ProcessSources
  readonly store: ProjectionStore
  readonly clock: () => number
  /** Wakes the drain loop of this process. */
  readonly wake: () => void
}): ExpandableMarkCommands {
  async function expand(
    change: { readonly taskIds?: readonly string[]; readonly caseIds?: readonly string[] },
    reason: ProjectionMarkReason,
    tx?: PersistenceTx,
  ): Promise<readonly UnitMark[]> {
    const taskIds = [...new Set(change.taskIds ?? [])]
    const caseIds = [...new Set(change.caseIds ?? [])]
    if (taskIds.length === 0 && caseIds.length === 0) return []
    const marks: UnitMark[] = [
      ...taskIds.map((unitId): UnitMark => ({ unitId, unitKind: 'task', reason })),
      ...caseIds.map((unitId): UnitMark => ({ unitId, unitKind: 'case', reason })),
    ]
    if (taskIds.length > 0) {
      const ancestors = await chunked(taskIds, (chunk) => deps.sources.tasks.ancestors(chunk))
      const allTaskIds = new Set(taskIds)
      for (const row of ancestors) {
        for (const id of row.ancestorIds) {
          allTaskIds.add(id)
          marks.push({ unitId: id, unitKind: 'task', reason })
        }
      }
      // Look up holders of both the changed tasks AND their ancestors so a child spawned by a
      // digital-employee tool workflow also marks the owning case (design §2.2 #14 / §5.1).
      const holders = await deps.store.holders([...allTaskIds], tx)
      for (const id of holders.tasks) marks.push({ unitId: id, unitKind: 'task', reason })
      for (const id of holders.cases) marks.push({ unitId: id, unitKind: 'case', reason })
    }
    return marks
  }

  return {
    expand,
    async mark(change, reason, tx) {
      const marks = await expand(change, reason, tx)
      if (marks.length === 0) return
      await deps.store.mark(marks, deps.clock(), tx)
      // In the caller's transaction the marks are not committed yet. A loop woken now runs between
      // the statements of that transaction: on SQLite its reads are refused, on PostgreSQL it
      // cannot see the marks. The caller wakes it after the commit.
      if (tx === undefined) deps.wake()
    },
  }
}

/**
 * The hint merger behind `ProcessFactChangeSink` (design §2.3): `changed` only remembers the ids;
 * every 100 ms the remembered ids are marked in one write. Runs on every serving instance (D9),
 * pauses during a database migration freeze with the job that drives it.
 */
/**
 * Design §6 — tasks a read could not place: they have calls in the window it was asked for, and
 * nothing is projected of them yet.
 *
 * `backfilling`: the history backfill has not finished, so they may be tasks it has not reached.
 * They are marked as background work that is claimed ahead of the backfill's own marks
 * (`archive`), and do not count as live lag (§5.5) — a reader is waiting, the live part is not
 * behind. `live`: the history is complete, so they are units about to be projected for the first
 * time anyway; the mark goes the way of every other change, with what holds them.
 */
export function createReadMarks(deps: {
  readonly changes: ProcessFactChangeSink
  readonly store: Pick<ProjectionStore, 'mark'>
  readonly clock: () => number
}): (taskIds: readonly string[], when: 'backfilling' | 'live') => Promise<void> {
  return async (taskIds, when) => {
    if (taskIds.length === 0) return
    if (when === 'live') {
      deps.changes.changed({ taskIds, urgency: 'live' })
      return
    }
    await deps.store.mark(
      taskIds.map((unitId): UnitMark => ({ unitId, unitKind: 'task', reason: 'archive' })),
      deps.clock(),
    )
  }
}

export function createHintMerger(deps: {
  readonly marks: MarkCommands
  /**
   * Design §8.10 — the versions of the scopes holding calls whose live usage moved; called at most
   * once every `USAGE_VERSION_MS`.
   */
  readonly usageMoved?: (taskIds: readonly string[], platform: boolean) => Promise<void>
  readonly clock?: () => number
  /** An error of the sink is reported, never thrown at the write site. */
  readonly report: (error: unknown) => void
}) {
  const clock = deps.clock ?? Date.now
  let transitionTasks = new Set<string>()
  let transitionCases = new Set<string>()
  let liveTasks = new Set<string>()
  let liveCases = new Set<string>()
  let usageTasks = new Set<string>()
  let usagePlatform = false
  let usageMovedAt = 0
  let usageFailed = false
  let flushing: Promise<void> | null = null

  const pending = () =>
    transitionTasks.size + transitionCases.size + liveTasks.size + liveCases.size > 0

  const sink: ProcessFactChangeSink = {
    changed(change: ProcessFactChange) {
      try {
        if (change.urgency === 'usage') {
          for (const id of change.taskIds ?? []) usageTasks.add(id)
          if (change.platform === true) usagePlatform = true
          return
        }
        const transition = change.urgency === 'transition'
        for (const id of change.taskIds ?? []) (transition ? transitionTasks : liveTasks).add(id)
        for (const id of change.caseIds ?? []) (transition ? transitionCases : liveCases).add(id)
      } catch (error) {
        deps.report(error)
      }
    },
  }

  /**
   * The usage of running calls moved: their scopes' versions, at most once a second. True: what the last try failed at
   * still waits for its second to pass.
   */
  async function flushUsage(): Promise<boolean> {
    if (deps.usageMoved === undefined || (usageTasks.size === 0 && !usagePlatform)) return false
    const now = clock()
    if (now - usageMovedAt < USAGE_VERSION_MS) return usageFailed
    usageMovedAt = now
    const tasks = [...usageTasks]
    const platform = usagePlatform
    usageTasks = new Set()
    usagePlatform = false
    try {
      await deps.usageMoved(tasks, platform)
      usageFailed = false
      return false
    } catch (error) {
      for (const id of tasks) usageTasks.add(id)
      usagePlatform ||= platform
      usageFailed = true
      throw error
    }
  }

  /**
   * Both kinds of hints are tried whatever the other one fails at; the first failure is thrown at the end. `not-due`: an
   * earlier failure stands, and this flush was too early to try it again.
   */
  async function flush(): Promise<'not-due' | void> {
    if (flushing !== null) return await flushing
    let failure: { readonly error: unknown } | null = null
    let usageWaits = false
    try {
      usageWaits = await flushUsage()
    } catch (error) {
      failure = { error }
    }
    try {
      await flushMarks()
    } catch (error) {
      failure ??= { error }
    }
    if (failure !== null) throw failure.error
    if (usageWaits) return 'not-due'
  }

  async function flushMarks(): Promise<void> {
    if (!pending()) return
    const batch = { transitionTasks, transitionCases, liveTasks, liveCases }
    transitionTasks = new Set()
    transitionCases = new Set()
    liveTasks = new Set()
    liveCases = new Set()
    flushing = (async () => {
      try {
        await deps.marks.mark(
          { taskIds: [...batch.transitionTasks], caseIds: [...batch.transitionCases] },
          'transition',
        )
        await deps.marks.mark(
          {
            taskIds: [...batch.liveTasks].filter((id) => !batch.transitionTasks.has(id)),
            caseIds: [...batch.liveCases].filter((id) => !batch.transitionCases.has(id)),
          },
          'live',
        )
      } catch (error) {
        // The ids go back in: the next flush tries again.
        for (const id of batch.transitionTasks) transitionTasks.add(id)
        for (const id of batch.transitionCases) transitionCases.add(id)
        for (const id of batch.liveTasks) liveTasks.add(id)
        for (const id of batch.liveCases) liveCases.add(id)
        throw error
      } finally {
        flushing = null
      }
    })()
    return await flushing
  }

  return { sink, flush, pending }
}

/** Design §8.10: running calls' usage moves the versions of a scope at most once a second. */
export const USAGE_VERSION_MS = 1_000
