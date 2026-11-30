// RFC-633 — the statistics projection, assembled: its store, the marks, the hint merger, the
// projector, the background jobs, the frames, and the deletion and archive participants the
// owners' transactions call (design §2.3, §5, §7, §10).

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ProcessSources } from '../process/sources'
import type { CaseKindAssembler, TaskKindAssembler } from './assembly'
import {
  PROJECTION_BUDGETS,
  PROJECTION_RETENTION_MS,
  coverageOf,
  createFrameHub,
  createProjectionJobs,
  type DrainBudget,
  type ProjectionJobsDeps,
} from './jobs'
import { createHintMerger, createMarkCommands } from './marks'
import type {
  ObservationArchiveParticipant,
  ObservationDeletionParticipant,
  ObservationProjectionParticipants,
} from './participants'
import type { ProjectionStore } from './ports'
import { createProjector } from './projector'

export interface ObservationProjectionDeps {
  readonly db: PersistenceDb
  readonly sources: ProcessSources
  readonly store: ProjectionStore
  readonly assemblers: {
    readonly workflow: TaskKindAssembler
    readonly workgroup: TaskKindAssembler
    readonly employee: CaseKindAssembler
  }
  readonly clock: () => number
  /** The engine's transaction shape: one writer (SQLite) or many (PostgreSQL). */
  readonly isolation: 'read-committed' | 'exclusive'
  /** This instance, for claims. */
  readonly owner: string
  readonly report: (error: unknown) => void
  /** Design §10: the statistic jobs' frames, sent by the version poller. */
  readonly jobFrames?: ProjectionJobsDeps['jobFrames']
}

/** The archive participant alone: what the maintenance Worker's graph needs (design D5). */
export function createArchiveParticipant(deps: {
  readonly store: ProjectionStore
  readonly clock: () => number
}): ObservationArchiveParticipant {
  return {
    async notReadyRoots(_db, trees, options) {
      const now = deps.clock()
      const floor = now - PROJECTION_RETENTION_MS
      const { rows, hostOf } = await deps.store.readiness(trees.flatMap((tree) => tree.taskIds))
      const notReady = new Set<string>()
      const toMark: { unitId: string; unitKind: 'task' | 'case' }[] = []
      for (const tree of trees) {
        let ready = true
        for (const taskId of tree.taskIds) {
          // A host or tool task of a case is ready when its case's projection is current.
          const holder = hostOf.get(taskId)
          const row = rows.get(holder ?? taskId)
          if (row === undefined) {
            // Never projected: archiving it would lose it, unless it is past retention anyway.
            if (tree.lastFinishedAt >= floor) {
              ready = false
              toMark.push({ unitId: taskId, unitKind: 'task' })
            }
            continue
          }
          if (row.failed) continue
          const current =
            row.current &&
            (row.terminalAt === null || (row.lastProjectedAt ?? 0) >= row.terminalAt)
          if (!current) {
            ready = false
            toMark.push({ unitId: row.unitId, unitKind: holder === undefined ? 'task' : 'case' })
          }
        }
        if (!ready) notReady.add(tree.rootTaskId)
      }
      // A preview only looks; a real round asks for these to be projected first.
      if (!options.preview && toMark.length > 0)
        await deps.store.mark(
          toMark.map((mark) => ({ ...mark, reason: 'archive' as const })),
          now,
        )
      return notReady
    },
    async markArchivedInTx(tx, taskIds) {
      await deps.store.markArchivedInTx(tx, taskIds, deps.clock())
    },
  }
}

export function createObservationProjection(
  deps: ObservationProjectionDeps,
): ObservationProjectionParticipants & {
  /** For tests and the statistic jobs: run one flush of the hints. */
  readonly flushHints: () => Promise<void>
} {
  const frames = createFrameHub()
  let wakeLoop = () => {}
  const marks = createMarkCommands({
    sources: deps.sources,
    store: deps.store,
    clock: deps.clock,
    wake: () => wakeLoop(),
  })
  const merger = createHintMerger({
    marks,
    clock: deps.clock,
    report: deps.report,
    // Running calls' usage is read live: only the versions of the scopes holding them move.
    // `scopesOfTasks` always holds `all`, which a platform call moves.
    async usageMoved(taskIds) {
      await deps.store.bumpVersions(await deps.store.scopesOfTasks(taskIds), deps.clock())
    },
  })
  const projector = createProjector({
    sources: deps.sources,
    store: deps.store,
    assemblers: deps.assemblers,
    clock: deps.clock,
  })
  const budget: DrainBudget = PROJECTION_BUDGETS[deps.isolation]
  const jobs = createProjectionJobs({
    sources: deps.sources,
    store: deps.store,
    projector,
    marks,
    frames,
    flushHints: merger.flush,
    clock: deps.clock,
    owner: deps.owner,
    budget,
    report: deps.report,
    ...(deps.jobFrames === undefined ? {} : { jobFrames: deps.jobFrames }),
  })
  wakeLoop = jobs.wake

  // The scopes a deletion moves, kept from its transaction to its commit (a rollback leaves
  // an entry that the next deletion of the same tasks replaces).
  const pendingScopes = new Map<string, ReadonlySet<string>>()
  const deletionKey = (taskIds: readonly string[]) => [...taskIds].sort().join('\u0000')
  const deletion: ObservationDeletionParticipant = {
    async deletedInTx(tx, input) {
      const now = deps.clock()
      const { scopes } = await deps.store.tombstoneInTx(tx, input.taskIds, now)
      if (pendingScopes.size > 1_000) pendingScopes.clear()
      pendingScopes.set(deletionKey(input.taskIds), scopes)
      // The tasks above lose what they started and the rounds inherited from it.
      if (input.ancestorTaskIds.length > 0)
        await marks.mark({ taskIds: input.ancestorTaskIds }, 'transition', tx)
    },
    afterDeletedCommit(taskIds) {
      const key = deletionKey(taskIds)
      const scopes = pendingScopes.get(key) ?? new Set(['all'])
      pendingScopes.delete(key)
      void deps.store
        .bumpVersions(scopes, deps.clock())
        .then((versions) => {
          const changed = [...versions].map(([scope, version]) => ({ scope, version }))
          if (changed.length > 0)
            frames.emit({
              type: 'observation.changed',
              changed: changed as [(typeof changed)[number], ...typeof changed],
              at: deps.clock(),
            })
        })
        .catch(deps.report)
      wakeLoop()
    },
  }

  return {
    factChanges: merger.sink,
    marks: {
      async markTasksInTx(tx, taskIds, urgency) {
        await marks.mark({ taskIds }, urgency === 'transition' ? 'transition' : 'live', tx)
      },
    },
    deletion,
    archive: createArchiveParticipant({ store: deps.store, clock: deps.clock }),
    executionJobs: jobs.executionJobs,
    instanceJobs: jobs.instanceJobs,
    frames,
    flushHints: merger.flush,
    async health(now) {
      const [backlog, coverage] = await Promise.all([deps.store.backlog(now), coverageOf(deps.store, now)])
      let live = 0
      let background = 0
      for (const [reason, units] of backlog.byReason)
        if (reason === 'backfill' || reason === 'archive') background += units
        else live += units
      return {
        lagMs: backlog.lagMs !== null && backlog.lagMs > 0 ? backlog.lagMs : null,
        backlog: { live, background },
        failedUnits: backlog.failedUnits,
        backfill: {
          complete: coverage.complete,
          coveredFrom: coverage.coveredFrom,
          done: coverage.backfill.done,
          total: coverage.backfill.total,
        },
      }
    },
  }
}
