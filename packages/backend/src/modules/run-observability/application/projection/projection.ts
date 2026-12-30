// RFC-633 — the statistics projection, assembled: its store, the marks, the hint merger, the
// projector, the background jobs, the frames, and the deletion and archive participants the
// owners' transactions call (design §2.3, §5, §7, §10).

import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ProcessSources } from '../process/sources'
import type { CaseKindAssembler, TaskKindAssembler } from './assembly'
import {
  CHANGED_FRAME_INTERVAL_MS,
  PROJECTION_BUDGETS,
  PROJECTION_RETENTION_MS,
  PROJECTION_STATE_KEYS,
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
  ObservationFailureReport,
  ObservationProjectionParticipants,
} from './participants'
import type { ProjectionStore, UnitMark } from './ports'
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
  readonly report: ObservationFailureReport
  /** RFC-747: where each background loop says how its rounds ended. */
  readonly rounds: ProjectionJobsDeps['rounds']
  /** Design §10: the statistic jobs' frames, sent by the version poller. */
  readonly jobFrames?: ProjectionJobsDeps['jobFrames']
  /**
   * RFC-713: the application's work admission. A task deletion's follow-up writes (its late marks, the scopes' version
   * bump) run as its detached work, so a provider switch's freeze drains them; refused while closed they are skipped
   * (open pages learn of the deletion with the scope's next change or the next slide of their window).
   */
  readonly work: ApplicationWork
}

/** RFC-713: the application work admission's kind for a deletion's (or an archive's) follow-up projection writes. */
export const OBSERVATION_VERSION_BUMP_WORK_KIND = 'observation-version-bump'

/** The archive participant alone: what the maintenance Worker's graph needs (design D5). */
export function createArchiveParticipant(deps: {
  readonly store: ProjectionStore
  readonly clock: () => number
}): ObservationArchiveParticipant {
  return {
    async notReadyRoots(_db, trees, options) {
      const now = deps.clock()
      const floor = now - PROJECTION_RETENTION_MS
      const [{ rows, hostOf, invokedTasks }, backfill] = await Promise.all([
        deps.store.readiness(trees.flatMap((tree) => tree.taskIds)),
        deps.store.state<{
          readonly taskDone?: boolean
          readonly caseDone?: boolean
          readonly complete?: boolean
          readonly coveredFrom?: number
        }>(PROJECTION_STATE_KEYS.backfill),
      ])
      const coveredByBackfill = (at: number): boolean =>
        backfill !== null &&
        (backfill.complete === true ||
          (backfill.taskDone === true && backfill.caseDone === true) ||
          (typeof backfill.coveredFrom === 'number' && at >= backfill.coveredFrom))
      const notReady = new Set<string>()
      const toMark = new Map<string, { unitId: string; unitKind: 'task' | 'case' }>()
      const queueMark = (unitId: string, unitKind: 'task' | 'case') => {
        toMark.set(`${unitKind}\u0000${unitId}`, { unitId, unitKind })
      }
      for (const tree of trees) {
        let ready = true
        const taskMeta = new Map(tree.tasks?.map((item) => [item.taskId, item]) ?? [])
        for (const taskId of tree.taskIds) {
          const meta = taskMeta.get(taskId)
          const taskStartedAt = meta?.startedAt ?? tree.lastFinishedAt
          const taskFinishedAt = meta?.finishedAt ?? tree.lastFinishedAt
          // A host or tool task of a case is ready when its owning case's projection has absorbed
          // everything up to `taskFinishedAt` (and, if this task is ALSO its own unit such as a
          // tool workflow, its own unit row must be finalized too — design §7.3).
          const holder = hostOf.get(taskId)
          if (holder !== undefined) {
            const caseRow = rows.get(holder)
            if (caseRow === undefined) {
              if (taskStartedAt >= floor && !coveredByBackfill(taskStartedAt)) {
                ready = false
                queueMark(holder, 'case')
              }
            } else if (!caseRow.failed) {
              const caseTarget = Math.max(caseRow.terminalAt ?? 0, taskFinishedAt)
              const caseCurrent =
                caseRow.current &&
                caseRow.lastProjectedAt !== null &&
                caseRow.lastProjectedAt >= caseTarget
              if (!caseCurrent) {
                ready = false
                queueMark(caseRow.unitId, 'case')
              }
            }
            const ownRow = rows.get(taskId)
            if (ownRow !== undefined && ownRow.rowState !== 'non-unit' && !ownRow.failed) {
              const ownCurrent =
                ownRow.current &&
                ownRow.terminalAt !== null &&
                ownRow.lastProjectedAt !== null &&
                ownRow.lastProjectedAt >= Math.max(ownRow.terminalAt, taskFinishedAt)
              if (!ownCurrent) {
                ready = false
                queueMark(ownRow.unitId, 'task')
              }
            } else if (ownRow === undefined && invokedTasks.has(taskId) && taskStartedAt >= floor) {
              // Tool workflow / invoked child task whose owning case was projected first (e.g.
              // during backfill before `taskPage` reached it): block archival and queue its own
              // unit projection so its workflow statistics are not lost permanently (design §7.3).
              ready = false
              queueMark(taskId, 'task')
            }
            continue
          }
          const row = rows.get(taskId)
          if (row === undefined) {
            // Design §7.3: no projection row is "not current" only if its start time is within the
            // 366-day retention window AND not yet covered by backfill.
            if (taskStartedAt >= floor && !coveredByBackfill(taskStartedAt)) {
              ready = false
              queueMark(taskId, 'task')
            }
            continue
          }
          if (row.failed) continue
          // A host or tool task projected before its case: the case has no `host-ref` row of it
          // yet, so nothing above recognised it. Its facts are the case's (design §7.3) — the
          // tree waits until the case has been projected with them, or the case would lose them
          // for good once the task is gone.
          if (row.hostCaseId !== null) {
            const caseRow = rows.get(row.hostCaseId)
            const caseHasIt =
              caseRow !== undefined &&
              (caseRow.failed ||
                caseRow.rowState === 'tombstone' ||
                (caseRow.current &&
                  caseRow.lastProjectedAt !== null &&
                  caseRow.lastProjectedAt >= taskFinishedAt))
            if (!caseHasIt) {
              ready = false
              queueMark(row.hostCaseId, 'case')
              continue
            }
          }
          const current =
            row.current &&
            row.terminalAt !== null &&
            row.lastProjectedAt !== null &&
            row.lastProjectedAt >= Math.max(row.terminalAt, taskFinishedAt)
          if (!current) {
            ready = false
            queueMark(row.unitId, 'task')
          }
        }
        if (!ready) notReady.add(tree.rootTaskId)
      }
      // A preview only looks; a real round asks for these to be projected first.
      if (!options.preview && toMark.size > 0)
        await deps.store.mark(
          [...toMark.values()].map((mark) => ({ ...mark, reason: 'archive' as const })),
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
): ObservationProjectionParticipants {
  const frames = createFrameHub({ changedIntervalMs: CHANGED_FRAME_INTERVAL_MS })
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
    rounds: deps.rounds,
    ...(deps.jobFrames === undefined ? {} : { jobFrames: deps.jobFrames }),
  })
  wakeLoop = jobs.wake

  // The scopes and any late-arriving deferred marks a deletion produces, kept from its transaction
  // to its commit (a rollback leaves an entry that the next deletion of the same tasks replaces).
  const pendingDeletions = new Map<
    string,
    { readonly scopes: ReadonlySet<string>; readonly deferredMarks: readonly UnitMark[] }
  >()
  const deletionKey = (taskIds: readonly string[]) => [...taskIds].sort().join('\u0000')
  const deletion: ObservationDeletionParticipant = {
    async deletedInTx(tx, input) {
      const now = deps.clock()
      // Expand ancestor marks before locking so tombstones, referencing units, and surviving
      // ancestors (plus their holders) are locked together in a single ascending `unit_id` pass.
      const extraMarks =
        input.ancestorTaskIds.length > 0
          ? await marks.expand({ taskIds: input.ancestorTaskIds }, 'transition', tx)
          : []
      const { scopes, deferredMarks } = await deps.store.tombstoneInTx(
        tx,
        input.taskIds,
        now,
        extraMarks,
      )
      if (pendingDeletions.size > 1_000) pendingDeletions.clear()
      pendingDeletions.set(deletionKey(input.taskIds), { scopes, deferredMarks })
    },
    afterDeletedCommit(taskIds) {
      const key = deletionKey(taskIds)
      const pending = pendingDeletions.get(key)
      pendingDeletions.delete(key)
      const scopes = pending?.scopes ?? new Set(['all'])
      const deferredMarks = pending?.deferredMarks ?? []
      // RFC-713: both writes are the application's admitted detached work (drained by a freeze; skipped once closed).
      if (deferredMarks.length > 0) {
        const marking = deps.work.launch(OBSERVATION_VERSION_BUMP_WORK_KIND, () =>
          deps.store.mark(deferredMarks, deps.clock()),
        )
        if (marking.admitted) void marking.settled.then(() => wakeLoop()).catch(deps.report)
      }
      const bumping = deps.work.launch(OBSERVATION_VERSION_BUMP_WORK_KIND, () =>
        deps.store.bumpVersions(scopes, deps.clock()),
      )
      if (bumping.admitted)
        void bumping.settled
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
    alertsChanged({ alerts, resolvedTaskIds }) {
      merger.sink.changed({
        taskIds: [...alerts.map((alert) => alert.taskId), ...resolvedTaskIds],
      })
    },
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
    async health(now) {
      const [backlog, coverage] = await Promise.all([
        deps.store.backlog(now),
        coverageOf(deps.store, now),
      ])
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
