// RFC-633 §5, §6, §7.1, §10 — the projection's background work.
//
// Execution jobs (they run where this instance holds execution):
//   - `observation-projection`: the drain loop (design §5.2) — one slice after another while
//     units wait, a wake latch (at most 1 s) when none do; each slice bounded in time, the
//     background share (backfill, archive) never zero; the 60 s sweep of running units (§5.3)
//     and the minute-by-minute review of units that ended an hour and a day ago (§5.4) ride on
//     it; at start it marks what a crash could have left unseen (§5.4);
//   - `observation-backfill`: pages the history newest first and marks it (§6);
//   - `observation-retention`: once a day, what is past the 366-day retention (§7.1).
// Instance jobs (every serving instance, a hosted standby included — D9):
//   - `observation-hint-merger`: writes the merged hints every 100 ms (§2.3);
//   - `observation-version-poller`: reads the persisted versions every second and sends the
//     frames of `/ws/observation` for what moved (§10), with the lag and the backfill progress.

import type { ObservationWsMessage } from '@agent-workflow/shared'
import type { ProcessSources } from '../process/sources'
import type { ProjectionMarkReason } from '../../domain/projection/vocabulary'
import type { ObservationFrameSource, ObservationJob } from './participants'
import type { MarkCommands } from './marks'
import type { ProjectionStore, UnitMark } from './ports'
import type { Projector } from './projector'

export const PROJECTION_RETENTION_MS = 366 * 86_400_000
const SWEEP_MS = 60_000
const REVIEW_STEP_MS = 60_000
const REVIEW_AGES_MS = [3_600_000, 86_400_000] as const
const LEASE_MS = 120_000
const THROTTLE_MS = 2_000
const MAX_BATCH = 200

export const PROJECTION_STATE_KEYS = {
  drainedAt: 'drained-at',
  reviewedTo: 'reviewed-to',
  backfill: 'backfill',
  unfinishedProjected: 'unfinished-projected',
  retentionRanAt: 'retention-ran-at',
} as const

/** How a drain slice is sized: by time, with a share kept for background marks (design §5.2). */
export interface DrainBudget {
  /** Time one slice may take. */
  readonly sliceMs: number
  /** Share of a slice kept for backfill and archive marks while live work waits. */
  readonly backgroundShare: number
  /** Share of wall time projection writes may take (SQLite: the single writer is shared, §5.2). */
  readonly writeDuty: number
}

export const PROJECTION_BUDGETS = {
  /** Many writers: big slices, a quarter for the background. */
  'read-committed': { sliceMs: 500, backgroundShare: 0.25, writeDuty: 1 },
  /** One writer shared with task execution: small slices, a quarter of the time at most. */
  exclusive: { sliceMs: 50, backgroundShare: 0.1, writeDuty: 0.25 },
} as const satisfies Record<string, DrainBudget>

type Listener = Parameters<ObservationFrameSource['subscribe']>[0]

/** The frames of `/ws/observation`, fanned out to the registry's subscribers. */
export function createFrameHub(): ObservationFrameSource & {
  emit(frame: ObservationWsMessage, audience?: { readonly jobWatchers?: readonly string[] }): void
} {
  const listeners = new Set<Listener>()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(frame, audience = {}) {
      for (const listener of listeners) {
        try {
          listener(frame, audience)
        } catch {
          // A listener's failure is its own.
        }
      }
    },
  }
}

/** A wake latch: `wait` resolves on `wake` or after the timeout. */
function createLatch() {
  let resolve: (() => void) | null = null
  let woken = false
  return {
    wake() {
      woken = true
      resolve?.()
    },
    wait(ms: number): Promise<void> {
      if (woken) {
        woken = false
        return Promise.resolve()
      }
      return new Promise<void>((done) => {
        const timer = setTimeout(finish, ms)
        function finish() {
          clearTimeout(timer)
          resolve = null
          woken = false
          done()
        }
        resolve = finish
      })
    },
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A job that runs `tick` every `intervalMs` until stopped; one tick at a time. */
function intervalJob(
  id: string,
  intervalMs: number,
  tick: () => Promise<void>,
  report: (error: unknown) => void,
): ObservationJob {
  let running = false
  let loop: Promise<void> | null = null
  const latch = createLatch()
  return {
    id,
    start() {
      if (running) return
      running = true
      loop = (async () => {
        while (running) {
          try {
            await tick()
          } catch (error) {
            report(error)
          }
          if (!running) break
          await latch.wait(intervalMs)
        }
      })()
    },
    async stop() {
      running = false
      latch.wake()
      await loop
      loop = null
    },
    wake: () => latch.wake(),
  }
}

export interface ProjectionJobsDeps {
  readonly sources: ProcessSources
  readonly store: ProjectionStore
  readonly projector: Projector
  readonly marks: MarkCommands
  readonly frames: ReturnType<typeof createFrameHub>
  readonly flushHints: () => Promise<void>
  readonly clock: () => number
  /** This instance, for claims. */
  readonly owner: string
  readonly budget: DrainBudget
  readonly report: (error: unknown) => void
  /**
   * Design §10 — the statistic jobs that moved since `since`, with the accounts that follow each
   * (`observation.job` frames go to those only).
   */
  readonly jobFrames?: (
    since: number,
  ) => Promise<readonly { readonly frame: ObservationWsMessage; readonly watchers: readonly string[] }[]>
}

/** How often the poller reads the backfill's progress and the lag. */
const SLOW_FRAME_MS = 5_000

export function createProjectionJobs(deps: ProjectionJobsDeps) {
  const { store, sources, clock } = deps
  const latch = createLatch()

  const markReason = async (
    ids: { readonly taskIds?: readonly string[]; readonly caseIds?: readonly string[] },
    reason: ProjectionMarkReason,
  ) => await deps.marks.mark(ids, reason)

  /** Everything a crash could have left unseen (design §5.4). */
  async function markAtStart(now: number): Promise<void> {
    const drainedAt = (await store.state<number>(PROJECTION_STATE_KEYS.drainedAt)) ?? null
    // Ended since the last completed drain, those interrupted at the restart included.
    if (drainedAt !== null) {
      let after: { at: number; taskId: string } | null = null
      for (;;) {
        const page = await sources.tasks.terminalBetween({ from: drainedAt, to: now + 1, after, limit: 500 })
        if (page.length === 0) break
        await markReason({ taskIds: page.map((row) => row.taskId) }, 'transition')
        const last = page[page.length - 1]!
        after = { at: last.terminalAt, taskId: last.taskId }
        if (page.length < 500) break
      }
      let caseAfter: { at: number; caseId: string } | null = null
      for (;;) {
        const page = await sources.employees.caseTerminalBetween({
          from: drainedAt,
          to: now + 1,
          after: caseAfter,
          limit: 500,
        })
        if (page.length === 0) break
        await markReason({ caseIds: page.map((row) => row.caseId) }, 'transition')
        const last = page[page.length - 1]!
        caseAfter = { at: last.terminalAt, caseId: last.caseId }
        if (page.length < 500) break
      }
    }
    // Not terminal: running, queued, waiting for people; active cases.
    for (let after: string | null = null; ; ) {
      const page = await sources.tasks.unfinishedTaskIds(after, 500)
      if (page.length === 0) break
      await markReason({ taskIds: page }, 'transition')
      after = page[page.length - 1]!
      if (page.length < 500) break
    }
    for (let after: string | null = null; ; ) {
      const page = await sources.employees.unfinishedCaseIds(after, 500)
      if (page.length === 0) break
      await markReason({ caseIds: page }, 'transition')
      after = page[page.length - 1]!
      if (page.length < 500) break
    }
    // Interrupted tasks of any age (they stay in "当前" until archived): behind live work.
    for (let after: string | null = null; ; ) {
      const page = await sources.tasks.interruptedTaskIds(after, 500)
      if (page.length === 0) break
      await markReason({ taskIds: page }, 'review')
      after = page[page.length - 1]!
      if (page.length < 500) break
    }
  }

  let lastSweep = 0
  let reviewedTo: number | null = null
  async function periodicMarks(now: number): Promise<void> {
    if (now - lastSweep >= SWEEP_MS) {
      lastSweep = now
      const [running, active] = await Promise.all([
        sources.tasks.runningTaskIds(5_000),
        sources.employees.activeCaseIds(5_000),
      ])
      await markReason({ taskIds: running, caseIds: active }, 'sweep')
    }
    // Ended an hour ago, a day ago: re-read once more, minute by minute (design §5.4).
    reviewedTo ??= (await store.state<number>(PROJECTION_STATE_KEYS.reviewedTo)) ?? now
    if (now - reviewedTo >= REVIEW_STEP_MS) {
      const from = reviewedTo
      const to = now
      reviewedTo = now
      for (const age of REVIEW_AGES_MS) {
        const tasks = await sources.tasks.terminalBetween({ from: from - age, to: to - age, after: null, limit: 5_000 })
        const cases = await sources.employees.caseTerminalBetween({
          from: from - age,
          to: to - age,
          after: null,
          limit: 5_000,
        })
        await markReason(
          { taskIds: tasks.map((row) => row.taskId), caseIds: cases.map((row) => row.caseId) },
          'review',
        )
      }
      await store.setState(PROJECTION_STATE_KEYS.reviewedTo, reviewedTo, now)
    }
  }

  // --- the drain loop ----------------------------------------------------------------------
  let running = false
  let loop: Promise<void> | null = null
  let batch = 20
  let unfinishedProjected = false
  /** The reasons of the live part (design §5.2 份额): what the startup marks of unfinished units are. */
  const LIVE_PART: ReadonlySet<ProjectionMarkReason> = new Set(['transition', 'live', 'sweep', 'review'])
  const projection: ObservationJob = {
    id: 'observation-projection',
    start() {
      if (running) return
      running = true
      loop = (async () => {
        try {
          await markAtStart(clock())
        } catch (error) {
          deps.report(error)
        }
        while (running) {
          const started = clock()
          try {
            await periodicMarks(started)
            await deps.flushHints()
            const background = Math.max(1, Math.round(batch * deps.budget.backgroundShare))
            const claimed = await store.claim({
              owner: deps.owner,
              now: started,
              leaseMs: LEASE_MS,
              throttleMs: THROTTLE_MS,
              live: Math.max(1, batch - background),
              background,
            })
            // Design §5.4 / §6: once no mark of the live part is left (the units that had not
            // ended were marked at the first start, ahead of the backfill), every one of them has
            // been projected — "right now" has its numbers, whatever the backfill still has to do.
            if (!unfinishedProjected && !claimed.some((unit) => LIVE_PART.has(unit.reason ?? 'live'))) {
              unfinishedProjected =
                (await store.state<boolean>(PROJECTION_STATE_KEYS.unfinishedProjected)) === true
              if (!unfinishedProjected) {
                await store.setState(PROJECTION_STATE_KEYS.unfinishedProjected, true, started)
                unfinishedProjected = true
              }
            }
            if (claimed.length === 0) {
              await store.setState(PROJECTION_STATE_KEYS.drainedAt, started, started)
              await latch.wait(1_000)
              continue
            }
            const result = await deps.projector.project(claimed)
            if (result.marks.length > 0) await store.mark(result.marks as UnitMark[], clock())
            if (result.changedScopes.size > 0) {
              const versions = await store.bumpVersions(result.changedScopes, clock())
              const changed = [...versions].map(([scope, version]) => ({ scope, version }))
              if (changed.length > 0)
                deps.frames.emit({
                  type: 'observation.changed',
                  changed: changed as [(typeof changed)[number], ...typeof changed],
                  at: clock(),
                })
            }
            // Size the next slice to the budget, by the time a unit took in this one.
            const spent = Math.max(1, clock() - started)
            const perUnit = spent / claimed.length
            batch = Math.max(1, Math.min(MAX_BATCH, Math.floor(deps.budget.sliceMs / perUnit)))
            if (deps.budget.writeDuty < 1)
              await sleep(Math.round((spent * (1 - deps.budget.writeDuty)) / deps.budget.writeDuty))
          } catch (error) {
            deps.report(error)
            await latch.wait(1_000)
          }
        }
      })()
    },
    async stop() {
      running = false
      latch.wake()
      await loop
      loop = null
    },
    wake: () => latch.wake(),
  }

  // --- backfill ------------------------------------------------------------------------------
  /**
   * Design §6: tasks by (start, id) and cases by id (ULIDs: creation order), newest first, merged
   * into one coverage. A page is marked only once the marks of the page before are projected, so
   * `coveredFrom` — every unit that started at or after it is projected — only ever moves back
   * over pages that are done. Units created after the backfill started are seen live.
   */
  interface BackfillState {
    readonly startedAt: number
    readonly task: { readonly startedAt: number; readonly taskId: string } | null
    readonly taskDone: boolean
    readonly caseCursor: string | null
    /** The creation time of the last case marked, less a second of clock skew. */
    readonly caseEdge: number
    readonly caseDone: boolean
    readonly coveredFrom: number
  }
  const backfill = intervalJob(
    'observation-backfill',
    1_000,
    async () => {
      const now = clock()
      const floor = now - PROJECTION_RETENTION_MS
      const state =
        (await store.state<BackfillState>(PROJECTION_STATE_KEYS.backfill)) ??
        ({
          startedAt: now,
          task: null,
          taskDone: false,
          caseCursor: null,
          caseEdge: now,
          caseDone: false,
          coveredFrom: now,
        } satisfies BackfillState)
      if (state.taskDone && state.caseDone) return
      const backlog = await store.backlog(now)
      if ((backlog.byReason.get('backfill') ?? 0) > 0) return
      // Everything marked so far is projected: coverage reaches the edges of the last pages.
      const taskEdge = state.taskDone ? floor : (state.task?.startedAt ?? state.startedAt)
      const caseEdge = state.caseDone ? floor : state.caseEdge
      let next: BackfillState = { ...state, coveredFrom: Math.max(taskEdge, caseEdge) }
      if (!state.taskDone) {
        const page = await sources.tasks.page({ before: state.task, notBefore: floor, limit: 500 })
        if (page.length > 0) {
          await store.mark(
            page.map((row) => ({ unitId: row.taskId, unitKind: 'task' as const, reason: 'backfill' as const })),
            now,
          )
          const last = page[page.length - 1]!
          next = { ...next, task: { startedAt: last.startedAt, taskId: last.taskId } }
        }
        if (page.length < 500) next = { ...next, taskDone: true }
      }
      if (!state.caseDone) {
        const page = await sources.employees.casePage({
          before: state.caseCursor,
          notBefore: floor,
          limit: 500,
        })
        if (page.length > 0) {
          await store.mark(
            page.map((row) => ({ unitId: row.caseId, unitKind: 'case' as const, reason: 'backfill' as const })),
            now,
          )
          const last = page[page.length - 1]!
          next = { ...next, caseCursor: last.caseId, caseEdge: last.createdAt - 1_000 }
        }
        if (page.length < 500) next = { ...next, caseDone: true }
      }
      await store.setState(PROJECTION_STATE_KEYS.backfill, next, now)
      deps.frames.emit({
        type: 'observation.backfill',
        done: Math.min(PROJECTION_RETENTION_MS, Math.max(0, now - next.coveredFrom)),
        total: PROJECTION_RETENTION_MS,
        coveredFrom: next.coveredFrom,
      })
      projection.wake?.()
    },
    deps.report,
  )

  // --- retention -----------------------------------------------------------------------------
  const retention = intervalJob(
    'observation-retention',
    3_600_000,
    async () => {
      const now = clock()
      const last = (await store.state<number>(PROJECTION_STATE_KEYS.retentionRanAt)) ?? 0
      if (now - last < 86_400_000) return
      const floor = now - PROJECTION_RETENTION_MS
      for (;;) {
        const removed = await store.purge({ floor, now, limit: 1_000 })
        if (removed < 1_000) break
        await sleep(50)
      }
      await store.setState(PROJECTION_STATE_KEYS.retentionRanAt, now, now)
    },
    deps.report,
  )

  // --- instance jobs ---------------------------------------------------------------------------
  const hintMerger = intervalJob('observation-hint-merger', 100, deps.flushHints, deps.report)

  let seen = new Map<string, number>()
  let lastLag: number | null = null
  let lastLagAt = 0
  let lastBackfill = ''
  let jobsSince = 0
  const versionPoller = intervalJob(
    'observation-version-poller',
    1_000,
    async () => {
      const versions = await store.versions()
      const changed: { scope: string; version: number }[] = []
      for (const [scope, version] of versions)
        if ((seen.get(scope) ?? -1) < version) changed.push({ scope, version })
      seen = new Map(versions)
      if (changed.length > 0)
        deps.frames.emit({
          type: 'observation.changed',
          changed: changed as [(typeof changed)[number], ...typeof changed],
          at: clock(),
        })
      const now = clock()
      if (deps.jobFrames !== undefined) {
        // Jobs that ended a little before the last poll are read again: a job row is written by
        // another instance's clock, so a short overlap keeps its last frame from being missed.
        const moved = await deps.jobFrames(jobsSince)
        jobsSince = now - 2_000
        for (const { frame, watchers } of moved) deps.frames.emit(frame, { jobWatchers: watchers })
      }
      if (now - lastLagAt >= SLOW_FRAME_MS) {
        lastLagAt = now
        const backlog = await store.backlog(now)
        const lag = backlog.lagMs ?? 0
        if (lag !== lastLag) {
          lastLag = lag
          deps.frames.emit({ type: 'observation.lag', lagMs: Math.round(lag) })
        }
        const coverage = await coverageOf(store, now)
        const backfill = `${coverage.backfill.done}/${coverage.backfill.total}/${coverage.coveredFrom}`
        if (backfill !== lastBackfill && !coverage.complete) {
          lastBackfill = backfill
          deps.frames.emit({
            type: 'observation.backfill',
            done: Math.round(coverage.backfill.done),
            total: Math.round(coverage.backfill.total),
            coveredFrom: coverage.coveredFrom,
          })
        } else if (coverage.complete && lastBackfill !== 'complete') {
          lastBackfill = 'complete'
          deps.frames.emit({
            type: 'observation.backfill',
            done: Math.round(coverage.backfill.total),
            total: Math.round(coverage.backfill.total),
            coveredFrom: coverage.coveredFrom,
          })
        }
      }
    },
    deps.report,
  )

  return {
    executionJobs: [projection, backfill, retention] as readonly ObservationJob[],
    instanceJobs: [hintMerger, versionPoller] as readonly ObservationJob[],
    wake: () => projection.wake?.(),
  }
}

/** For the statistic jobs and the queries: how far the history backfill has come. */
export async function coverageOf(
  store: ProjectionStore,
  now: number,
): Promise<{
  readonly coveredFrom: number | null
  readonly complete: boolean
  readonly backfill: { readonly done: number; readonly total: number }
  readonly lagMs: number | null
  readonly failedUnits: number
  readonly unfinishedProjected: boolean
}> {
  const [state, backlog, unfinished] = await Promise.all([
    store.state<{
      readonly coveredFrom: number
      readonly taskDone: boolean
      readonly caseDone: boolean
    }>(PROJECTION_STATE_KEYS.backfill),
    store.backlog(now),
    store.state<boolean>(PROJECTION_STATE_KEYS.unfinishedProjected),
  ])
  const floor = now - PROJECTION_RETENTION_MS
  const complete = state !== null && state.taskDone && state.caseDone
  const coveredFrom = state === null ? null : complete ? floor : state.coveredFrom
  return {
    coveredFrom,
    complete,
    backfill: {
      done: coveredFrom === null ? 0 : Math.min(PROJECTION_RETENTION_MS, Math.max(0, now - coveredFrom)),
      total: PROJECTION_RETENTION_MS,
    },
    lagMs: backlog.lagMs !== null && backlog.lagMs > 0 ? backlog.lagMs : null,
    failedUnits: backlog.failedUnits,
    unfinishedProjected: unfinished === true,
  }
}

