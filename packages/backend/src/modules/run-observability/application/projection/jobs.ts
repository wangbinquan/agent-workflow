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
import { DAEMON_CADENCE } from '@/platform/background/daemonCadence'
import type { ProcessSources } from '../process/sources'
import type { ProjectionMarkReason } from '../../domain/projection/vocabulary'
import { createSlowerPart } from '../slowerPart'
import type {
  ObservationDrainJob,
  ObservationFailureReport,
  ObservationFrameSource,
  ObservationJob,
  ObservationJobId,
  ObservationJobRounds,
} from './participants'
import type { MarkCommands } from './marks'
import type { ClaimedUnit, ProjectionStore, UnitMark } from './ports'
import type { ProjectionRun, Projector } from './projector'

export const PROJECTION_RETENTION_MS = 366 * 86_400_000
const SWEEP_MS = DAEMON_CADENCE.observationProjectionSweep
const REVIEW_STEP_MS = DAEMON_CADENCE.observationProjectionReview
const REVIEW_AGES_MS = [3_600_000, 86_400_000] as const
const LEASE_MS = 120_000
const THROTTLE_MS = 2_000
const MAX_BATCH = 200
/** Ids read at a time by the sweep and the start marks. */
const MARK_PAGE = 500
/** How often the "nothing left to project" moment is written while the loop idles. */
const DRAINED_WRITE_MS = 15_000
/** How often failed units are looked at; one is tried again a day after it failed (design §4 step 7). */
const FAILED_RETRY_CHECK_MS = 3_600_000
const FAILED_RETRY_AFTER_MS = 86_400_000

export const PROJECTION_STATE_KEYS = {
  drainedAt: 'drained-at',
  reviewedTo: 'reviewed-to',
  backfill: 'backfill',
  unfinishedProjected: 'unfinished-projected',
  retentionRanAt: 'retention-ran-at',
  failedRetryRanAt: 'failed-retry-ran-at',
} as const

/** How a drain slice is sized: by time, with a share kept for background marks (design §5.2). */
export interface DrainBudget {
  /** Time one slice may take. */
  readonly sliceMs: number
  /** Share of a slice kept for backfill and archive marks while live work waits. */
  readonly backgroundShare: number
  /** Share of wall time projection writes may take (SQLite: the single writer is shared, §5.2). */
  readonly writeDuty: number
  /** Maximum units claimed in one slice (SQLite caps small to keep event-loop gaps under 100 ms). */
  readonly maxBatch?: number
  /** Concurrent drain loops sharing the claim queue (design §5.2: PostgreSQL 2, SQLite 1). */
  readonly concurrency?: number
  /** Yield one macrotask between units during projection on SQLite (design §5.2). */
  readonly yieldBetweenUnits?: boolean
}

export const PROJECTION_BUDGETS = {
  /**
   * Many writers: big slices, two concurrent drainers, a quarter for the background (design §5.2).
   * T19 calibrated `writeDuty: 0.6` on 5.2M PG backfill: batched fact/viewer inserts sustain
   * >330 u/s (~4.3h < 6h budget) while keeping concurrent task write p95/p99 within 1.2× baseline.
   */
  'read-committed': {
    sliceMs: 500,
    backgroundShare: 0.25,
    writeDuty: 0.6,
    maxBatch: 200,
    concurrency: 2,
    yieldBetweenUnits: false,
  },
  /** One writer shared with task execution: small slices, per-unit macrotask yield, <= 25% write duty. */
  exclusive: {
    sliceMs: 50,
    backgroundShare: 0.1,
    writeDuty: 0.25,
    maxBatch: 10,
    concurrency: 1,
    yieldBetweenUnits: true,
  },
} as const satisfies Record<string, DrainBudget>

type Listener = Parameters<ObservationFrameSource['subscribe']>[0]

/** Design §10: `observation.changed` goes out at most this often from one instance. */
export const CHANGED_FRAME_INTERVAL_MS = 1_000

/**
 * The frames of `/ws/observation`, fanned out to the registry's subscribers.
 *
 * `observation.changed` carries only versions this instance has not sent yet — the instance that
 * projects sends what moved at once, and its poller reads the same versions a moment later — and
 * goes out at most once every `changedIntervalMs` (design §10: "每秒最多一帧"): the first at once,
 * what moves meanwhile merged into one frame when the interval is over. 0 (the default, for
 * tests that read frames as they are emitted) sends every frame of new versions right away.
 *
 * A version counts as sent once somebody was there to receive it. While nobody listens (the
 * instance's relay is detached while the instance is paused) what moves is kept, and goes out
 * when a listener is back — it is not lost with the frame that could not be delivered.
 */
export function createFrameHub(
  options: { readonly changedIntervalMs?: number } = {},
): ObservationFrameSource & {
  emit(frame: ObservationWsMessage, audience?: { readonly jobWatchers?: readonly string[] }): void
} {
  const listeners = new Set<Listener>()
  const interval = Math.max(0, options.changedIntervalMs ?? 0)
  const deliver = (
    frame: ObservationWsMessage,
    audience: { readonly jobWatchers?: readonly string[] } = {},
  ) => {
    for (const listener of listeners) {
      try {
        listener(frame, audience)
      } catch {
        // A listener's failure is its own.
      }
    }
  }
  const sent = new Map<string, number>()
  const waiting = new Map<string, number>()
  let waitingAt = 0
  let lastChangedAt = -Infinity
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = () => {
    timer = null
    // Nobody to tell: what moved waits for the next listener.
    if (waiting.size === 0 || listeners.size === 0) return
    const changed = [...waiting].map(([scope, version]) => ({ scope, version }))
    for (const [scope, version] of waiting) sent.set(scope, version)
    waiting.clear()
    lastChangedAt = performance.now()
    deliver({
      type: 'observation.changed',
      changed: changed as [(typeof changed)[number], ...typeof changed],
      at: waitingAt,
    })
  }
  const schedule = (now: boolean) => {
    if (timer !== null || waiting.size === 0 || listeners.size === 0) return
    const wait = interval - (performance.now() - lastChangedAt)
    if (wait <= 0 && now) flush()
    else {
      timer = setTimeout(flush, Math.max(0, wait))
      timer.unref?.()
    }
  }
  return {
    subscribe(listener) {
      listeners.add(listener)
      // What moved while nobody listened goes to whoever listens now — once `subscribe` has
      // returned, never from inside it.
      schedule(false)
      return () => listeners.delete(listener)
    },
    emit(frame, audience = {}) {
      if (frame.type !== 'observation.changed') {
        deliver(frame, audience)
        return
      }
      let moved = false
      for (const { scope, version } of frame.changed) {
        if ((sent.get(scope) ?? -1) >= version || (waiting.get(scope) ?? -1) >= version) continue
        waiting.set(scope, version)
        moved = true
      }
      if (!moved) return
      waitingAt = frame.at
      schedule(true)
    },
  }
}

/** A wake latch: `wait` resolves on `wake` or after the timeout; supports multiple concurrent waiters. */
function createLatch() {
  const waiters = new Set<() => void>()
  let woken = false
  return {
    wake() {
      if (waiters.size === 0) {
        woken = true
        return
      }
      woken = false
      for (const finish of [...waiters]) finish()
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
          waiters.delete(finish)
          done()
        }
        waiters.add(finish)
      })
    },
  }
}

interface IntervalContext {
  readonly isRunning: () => boolean
  readonly wait: (ms: number) => Promise<void>
}

/**
 * A job that runs `tick` every `intervalMs` until stopped; one tick at a time. `not-due`: the tick was too early to try
 * again what an earlier one may have failed at, so it says nothing about that.
 */
function intervalJob(
  id: ObservationJobId,
  intervalMs: number,
  tick: (ctx: IntervalContext) => Promise<'not-due' | void>,
  deps: Pick<ProjectionJobsDeps, 'report' | 'rounds'>,
  options: { readonly onStop?: () => Promise<unknown> } = {},
): ObservationJob {
  const rounds = deps.rounds(id)
  let running = false
  let loop: Promise<void> | null = null
  const latch = createLatch()
  const ctx: IntervalContext = {
    isRunning: () => running,
    wait: (ms) => latch.wait(ms),
  }
  return {
    id,
    start() {
      if (running) return
      running = true
      loop = (async () => {
        while (running) {
          try {
            if ((await tick(ctx)) !== 'not-due') rounds.ended()
          } catch (error) {
            deps.report(error, id)
            rounds.failed(error)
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
      if (options.onStop !== undefined) {
        try {
          await options.onStop()
        } catch (error) {
          deps.report(error, id)
        }
      }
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
  readonly flushHints: () => Promise<'not-due' | void>
  readonly clock: () => number
  /** This instance, for claims. */
  readonly owner: string
  readonly budget: DrainBudget
  readonly report: ObservationFailureReport
  /** RFC-747: where each loop says how its rounds ended. */
  readonly rounds: (job: ObservationJobId) => ObservationJobRounds
  /**
   * Design §10 — the statistic jobs that moved since `since`, with the accounts that follow each
   * (`observation.job` frames go to those only).
   */
  readonly jobFrames?: (
    since: number,
  ) => Promise<
    readonly { readonly frame: ObservationWsMessage; readonly watchers: readonly string[] }[]
  >
  /** How often an idle loop writes the drain time (`DRAINED_WRITE_MS`); 0 writes it every slice. */
  readonly drainedWriteMs?: number
}

/** How often the poller reads the backfill's progress and the lag. */
const SLOW_FRAME_MS = 5_000

export function createProjectionJobs(deps: ProjectionJobsDeps) {
  const { store, sources, clock } = deps
  const rounds = deps.rounds('observation-projection')
  const reportProjection = (error: unknown) => deps.report(error, 'observation-projection')
  const latch = createLatch()
  const stopLatch = createLatch()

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
        const page = await sources.tasks.terminalBetween({
          from: drainedAt,
          to: now + 1,
          after,
          limit: 500,
        })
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

  const sweep = createSlowerPart(SWEEP_MS)
  let reviewedTo: number | null = null
  let failedRetryRanAt: number | null = null
  async function periodicMarks(now: number): Promise<void> {
    await sweep.run(now, async () => {
      // Every running task and every active case (design §5.3), a page at a time.
      for (let after: string | null = null; ; ) {
        const page = await sources.tasks.runningTaskIds(MARK_PAGE, after)
        if (page.length === 0) break
        await markReason({ taskIds: page }, 'sweep')
        after = page[page.length - 1]!
        if (page.length < MARK_PAGE) break
      }
      for (let after: string | null = null; ; ) {
        const page = await sources.employees.activeCaseIds(MARK_PAGE, after)
        if (page.length === 0) break
        await markReason({ caseIds: page }, 'sweep')
        after = page[page.length - 1]!
        if (page.length < MARK_PAGE) break
      }
    })
    // Ended an hour ago, a day ago: re-read once more, minute by minute with full pagination
    // (design §5.4). Advance `reviewedTo` in memory only after `setState` persists cleanly.
    reviewedTo ??= (await store.state<number>(PROJECTION_STATE_KEYS.reviewedTo)) ?? now
    if (now - reviewedTo >= REVIEW_STEP_MS) {
      const from = reviewedTo
      const to = now
      for (const age of REVIEW_AGES_MS) {
        let taskAfter: { at: number; taskId: string } | null = null
        for (;;) {
          const page = await sources.tasks.terminalBetween({
            from: from - age,
            to: to - age,
            after: taskAfter,
            limit: 500,
          })
          if (page.length === 0) break
          await markReason({ taskIds: page.map((row) => row.taskId) }, 'review')
          const last = page[page.length - 1]!
          taskAfter = { at: last.terminalAt, taskId: last.taskId }
          if (page.length < 500) break
        }
        let caseAfter: { at: number; caseId: string } | null = null
        for (;;) {
          const page = await sources.employees.caseTerminalBetween({
            from: from - age,
            to: to - age,
            after: caseAfter,
            limit: 500,
          })
          if (page.length === 0) break
          await markReason({ caseIds: page.map((row) => row.caseId) }, 'review')
          const last = page[page.length - 1]!
          caseAfter = { at: last.terminalAt, caseId: last.caseId }
          if (page.length < 500) break
        }
      }
      await store.setState(PROJECTION_STATE_KEYS.reviewedTo, to, now)
      reviewedTo = to
    }
    // Design §4 step 7: a unit in `failure_state = 'failed'` is tried again a day after it failed.
    // Looked at every hour, so "a day" is a day and not up to two.
    failedRetryRanAt ??= (await store.state<number>(PROJECTION_STATE_KEYS.failedRetryRanAt)) ?? 0
    if (now - failedRetryRanAt >= FAILED_RETRY_CHECK_MS) {
      let retried = 0
      for (;;) {
        const count = await store.retryFailed({
          cutoff: now - FAILED_RETRY_AFTER_MS,
          now,
          limit: 1_000,
        })
        retried += count
        if (count < 1_000) break
      }
      await store.setState(PROJECTION_STATE_KEYS.failedRetryRanAt, now, now)
      failedRetryRanAt = now
      if (retried > 0) latch.wake()
    }
  }

  // --- the drain loop ----------------------------------------------------------------------
  let running = false
  let loop: Promise<void> | null = null
  const maxBatch = deps.budget.maxBatch ?? MAX_BATCH
  const concurrency = Math.max(1, deps.budget.concurrency ?? 1)
  const yieldBetweenUnits = deps.budget.yieldBetweenUnits === true
  let batch = Math.min(20, maxBatch)
  let markAtStartDone = false
  /** When the start marks were all written: what was marked by then is "unfinished at start". */
  let startMarkedAt = 0
  let unfinishedProjected = false
  let drainedWrittenAt = -Infinity
  const drainedWriteMs = Math.max(0, deps.drainedWriteMs ?? DRAINED_WRITE_MS)
  let projectingWorkers = 0
  /** The reasons of the live part (design §5.2 份额): what the startup marks of unfinished units are. */
  const LIVE_PART: ReadonlySet<ProjectionMarkReason> = new Set([
    'transition',
    'live',
    'sweep',
    'review',
  ])

  /**
   * Design §5.4 / §6 — "未结束单元已全部投影": every unit that was waiting when the start marks
   * were written (the unfinished and interrupted ones, and what was already waiting) has been
   * projected since. Marks that arrive later do not hold the flag back: under steady load some
   * unit is always waiting, and "当前" must not stay closed for it. Asked after every slice of the
   * lead loop until it holds (one probe of the waiting-marks index); never cleared.
   */
  const maybeMarkUnfinishedProjected = async (at: number): Promise<void> => {
    if (!markAtStartDone || unfinishedProjected) return
    if (await store.hasPendingLiveMarks(startMarkedAt)) return
    unfinishedProjected =
      (await store.state<boolean>(PROJECTION_STATE_KEYS.unfinishedProjected)) === true
    if (!unfinishedProjected) {
      await store.setState(PROJECTION_STATE_KEYS.unfinishedProjected, true, at)
      unfinishedProjected = true
    }
  }

  /**
   * A slice that failed as a whole — a read all its units share threw — is projected again unit
   * by unit, so that the unit which breaks the read fails alone and counts toward its own limit
   * (design §4 step 7) while the others are written. Left as a slice it would be claimed and fail
   * again for good, with every unit queued behind it waiting.
   *
   * When not even a unit's failure can be written the database is away: that throws, and what is
   * left of the slice keeps its claims for the lease — nothing is hammered meanwhile.
   */
  const projectEach = async (
    claimed: readonly ClaimedUnit[],
    options: Parameters<Projector['project']>[1],
  ): Promise<ProjectionRun> => {
    const changedScopes = new Set<string>()
    const marks: UnitMark[] = []
    let written = 0
    let failed = 0
    let pacedMs = 0
    for (let index = 0; index < claimed.length; index += 1) {
      const unit = claimed[index]!
      if (!running) {
        // Stopping: the rest is handed back, not left to wait out its lease.
        await store
          .unclaim(
            claimed.slice(index).map((left) => left.unitId),
            deps.owner,
          )
          .catch(reportProjection)
        break
      }
      let one: ProjectionRun
      try {
        one = await deps.projector.project([unit], options)
      } catch (error) {
        reportProjection(error)
        const recorded = await store.write(
          [{ kind: 'failed', claimed: unit, error: String(error) }],
          clock(),
        )
        failed += recorded.failed
        continue
      }
      for (const scope of one.changedScopes) changedScopes.add(scope)
      marks.push(...(one.marks as UnitMark[]))
      written += one.written
      failed += one.failed
      pacedMs += one.pacedMs ?? 0
    }
    return { changedScopes, written, failed, marks, pacedMs }
  }

  const roundDone = (): void => {
    if (!sweep.failing()) rounds.ended()
  }

  /** The merger's own job tries what failed again and counts it; the units that are marked already do not wait for it. */
  const flushHints = async (): Promise<void> => {
    try {
      await deps.flushHints()
    } catch (error) {
      deps.report(error, 'observation-hint-merger')
    }
  }

  const drainWorker = async (workerIndex: number): Promise<void> => {
    const lead = workerIndex === 0
    while (running) {
      const started = clock()
      try {
        if (lead) {
          await periodicMarks(started)
          if (!running) break
          await flushHints()
          if (!running) break
        }
        const background = Math.max(1, Math.round(batch * deps.budget.backgroundShare))
        const claimed = await store.claim({
          owner: deps.owner,
          now: started,
          leaseMs: LEASE_MS,
          throttleMs: THROTTLE_MS,
          live: Math.max(1, batch - background),
          background,
        })
        if (claimed.length === 0) {
          if (lead) {
            await maybeMarkUnfinishedProjected(started)
            // "Nothing was left to project at this moment" (the start marks read it, §5.4). An
            // idle loop does not write it every second: a start a few seconds wider only marks a
            // few units again.
            if (projectingWorkers === 0 && started - drainedWrittenAt >= drainedWriteMs) {
              await store.setState(PROJECTION_STATE_KEYS.drainedAt, started, started)
              drainedWrittenAt = started
            }
            roundDone()
          }
          // A stop that came while this loop was looking woke only the loops that were waiting.
          if (!running) break
          await latch.wait(DAEMON_CADENCE.observationProjectionIdle)
          continue
        }
        let pacedMs = 0
        projectingWorkers += 1
        try {
          const options = { yieldBetweenUnits, writeDuty: deps.budget.writeDuty }
          let result: ProjectionRun
          try {
            result = await deps.projector.project(claimed, options)
          } catch (error) {
            // The slice failed as a whole: nothing of it was written. Unit by unit, then.
            reportProjection(error)
            result = await projectEach(claimed, options)
          }
          pacedMs = result.pacedMs ?? 0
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
        } finally {
          projectingWorkers -= 1
          if (!lead && projectingWorkers === 0) latch.wake()
        }
        const hasLiveUnits = claimed.some((unit) => LIVE_PART.has(unit.reason ?? 'live'))
        if (lead) {
          await maybeMarkUnfinishedProjected(clock())
          roundDone()
        }
        // Size the next slice to the budget, by the actual work time a unit took (excluding
        // inter-unit pacing already slept inside `project`).
        const totalSpent = Math.max(1, clock() - started)
        const workSpent = Math.max(1, totalSpent - pacedMs)
        const perUnit = workSpent / claimed.length
        batch = Math.max(1, Math.min(maxBatch, Math.floor(deps.budget.sliceMs / perUnit)))
        // Pace background/backfill batches (and all batches on SQLite single-writer) to honor
        // `writeDuty`; use `stopLatch` so a peer PG drain worker's `latch.wake()` does not cancel
        // the breather while `stop()` still exits immediately.
        if (running && deps.budget.writeDuty < 1 && (yieldBetweenUnits || !hasLiveUnits)) {
          const targetPause = Math.round(
            (workSpent * (1 - deps.budget.writeDuty)) / deps.budget.writeDuty,
          )
          const remainingPause = Math.max(0, targetPause - pacedMs)
          if (remainingPause > 0) await stopLatch.wait(remainingPause)
        }
      } catch (error) {
        reportProjection(error)
        rounds.failed(error)
        if (!running) break
        await latch.wait(DAEMON_CADENCE.observationProjectionIdle)
      }
    }
  }
  const projection: ObservationDrainJob = {
    id: 'observation-projection',
    start() {
      if (running) return
      running = true
      markAtStartDone = false
      loop = (async () => {
        while (running && !markAtStartDone) {
          try {
            await markAtStart(clock())
            startMarkedAt = clock()
            drainedWrittenAt = -Infinity
            markAtStartDone = true
          } catch (error) {
            reportProjection(error)
            rounds.failed(error)
            if (!running) return
            await latch.wait(DAEMON_CADENCE.observationProjectionIdle)
          }
        }
        if (!running) return
        await Promise.all(
          Array.from({ length: concurrency }, (_, workerIndex) => drainWorker(workerIndex)),
        )
      })()
    },
    async stop() {
      running = false
      latch.wake()
      stopLatch.wake()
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
    /** True only after the final page's marks have all finished projecting (design §6). */
    readonly complete?: boolean
    /**
     * When the oldest unit the backfill has to reach started (never before the retention floor):
     * the progress is the share of [historyFrom, startedAt] covered so far. An installation with
     * a month of history is at half-way after two weeks of it, not at four percent of a year.
     */
    readonly historyFrom?: number
  }
  const backfill = intervalJob(
    'observation-backfill',
    DAEMON_CADENCE.observationBackfill,
    async () => {
      const now = clock()
      const floor = now - PROJECTION_RETENTION_MS
      const stored = await store.state<BackfillState>(PROJECTION_STATE_KEYS.backfill)
      if (stored?.complete === true) return
      let state: BackfillState
      if (stored !== null) state = stored
      else {
        const [oldestTask, oldestCase] = await Promise.all([
          sources.tasks.oldestStartedAt(floor),
          sources.employees.oldestCaseCreatedAt(floor),
        ])
        state = {
          startedAt: now,
          task: null,
          taskDone: false,
          caseCursor: null,
          caseEdge: now,
          caseDone: false,
          coveredFrom: now,
          complete: false,
          historyFrom: Math.min(now, oldestTask ?? now, oldestCase ?? now),
        }
      }
      const backlog = await store.backlog(now)
      // The next page is not due before the one before it is projected.
      if ((backlog.byReason.get('backfill') ?? 0) > 0) return 'not-due'
      // Everything marked so far is projected: if both cursors already reached the end, finalize!
      if (state.taskDone && state.caseDone) {
        const finished: BackfillState = { ...state, coveredFrom: floor, complete: true }
        await store.setState(PROJECTION_STATE_KEYS.backfill, finished, now)
        deps.frames.emit({
          type: 'observation.backfill',
          done: PROJECTION_RETENTION_MS,
          total: PROJECTION_RETENTION_MS,
          coveredFrom: floor,
        })
        return
      }
      // Everything marked so far is projected: coverage reaches the edges of the last pages.
      const taskEdge = state.taskDone ? floor : (state.task?.startedAt ?? state.startedAt)
      const caseEdge = state.caseDone ? floor : state.caseEdge
      let next: BackfillState = {
        ...state,
        coveredFrom: Math.max(taskEdge, caseEdge),
        complete: false,
      }
      let markedCount = 0
      if (!state.taskDone) {
        const page = await sources.tasks.page({ before: state.task, notBefore: floor, limit: 500 })
        if (page.length > 0) {
          markedCount += page.length
          await store.mark(
            page.map((row) => ({
              unitId: row.taskId,
              unitKind: 'task' as const,
              reason: 'backfill' as const,
            })),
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
          markedCount += page.length
          await store.mark(
            page.map((row) => ({
              unitId: row.caseId,
              unitKind: 'case' as const,
              reason: 'backfill' as const,
            })),
            now,
          )
          const last = page[page.length - 1]!
          next = { ...next, caseCursor: last.caseId, caseEdge: last.createdAt - 1_000 }
        }
        if (page.length < 500) next = { ...next, caseDone: true }
      }
      // Only mark complete immediately when no new backfill rows were enqueued on this final tick.
      if (next.taskDone && next.caseDone && markedCount === 0) {
        next = { ...next, coveredFrom: floor, complete: true }
      }
      await store.setState(PROJECTION_STATE_KEYS.backfill, next, now)
      deps.frames.emit({
        type: 'observation.backfill',
        ...backfillProgressOf(next, now),
        coveredFrom: next.coveredFrom,
      })
      projection.wake?.()
    },
    deps,
  )

  // --- retention -----------------------------------------------------------------------------
  const retention = intervalJob(
    'observation-retention',
    DAEMON_CADENCE.observationRetention,
    async (ctx) => {
      const now = clock()
      const last = (await store.state<number>(PROJECTION_STATE_KEYS.retentionRanAt)) ?? 0
      if (now - last < 86_400_000) return
      const floor = now - PROJECTION_RETENTION_MS
      let interrupted = false
      for (;;) {
        if (!ctx.isRunning()) {
          interrupted = true
          break
        }
        const removed = await store.purge({ floor, now, limit: 1_000 })
        if (removed < 1_000) break
        await ctx.wait(50)
      }
      if (!interrupted) {
        await store.setState(PROJECTION_STATE_KEYS.retentionRanAt, now, now)
      }
    },
    deps,
  )

  // --- instance jobs ---------------------------------------------------------------------------
  const hintMerger = intervalJob(
    'observation-hint-merger',
    DAEMON_CADENCE.observationHintMerger,
    deps.flushHints,
    deps,
    { onStop: deps.flushHints },
  )

  let seen = new Map<string, number>()
  const slowFrames = createSlowerPart(SLOW_FRAME_MS)
  let lastLag: number | null = null
  let lastBackfill = ''
  let jobsSince = 0
  const versionPoller = intervalJob(
    'observation-version-poller',
    DAEMON_CADENCE.observationVersionPoller,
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
      await slowFrames.run(now, async () => {
        const coverage = await coverageOf(store, now)
        const lag = coverage.lagMs ?? 0
        if (lag !== lastLag) {
          lastLag = lag
          deps.frames.emit({ type: 'observation.lag', lagMs: Math.round(lag) })
        }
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
      })
      if (slowFrames.failing()) return 'not-due'
    },
    deps,
  )

  return {
    executionJobs: { projection, backfill, retention },
    instanceJobs: { hintMerger, versionPoller },
    wake: projection.wake,
  }
}

/**
 * Design §6 — how far the history backfill has come: the span covered so far, of the span from
 * where it started back to the oldest unit it has to reach (`historyFrom`; the whole retention
 * period for a state written before that was recorded). Complete: all of the retention period.
 */
export function backfillProgressOf(
  state: {
    readonly coveredFrom: number
    readonly startedAt?: number
    readonly historyFrom?: number
    readonly complete?: boolean
  },
  now: number,
): { readonly done: number; readonly total: number } {
  if (state.complete === true || state.historyFrom === undefined || state.startedAt === undefined)
    return {
      done:
        state.complete === true
          ? PROJECTION_RETENTION_MS
          : Math.min(PROJECTION_RETENTION_MS, Math.max(0, now - state.coveredFrom)),
      total: PROJECTION_RETENTION_MS,
    }
  const total = Math.max(1, state.startedAt - state.historyFrom)
  return { done: Math.min(total, Math.max(0, state.startedAt - state.coveredFrom)), total }
}

/** What a page is told beside its numbers: how far the history goes, and which version of its scope it sees. */
export function createScopeCoverage(store: ProjectionStore) {
  const versionOf = async (scopeKey: string): Promise<number> =>
    (await store.versions()).get(scopeKey) ?? 0
  return {
    versionOf,
    coverage: async (now: number, scopeKey: string) => {
      const [state, version] = await Promise.all([coverageOf(store, now), versionOf(scopeKey)])
      return { ...state, version }
    },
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
      readonly complete?: boolean
      readonly startedAt?: number
      readonly historyFrom?: number
    }>(PROJECTION_STATE_KEYS.backfill),
    store.backlog(now),
    store.state<boolean>(PROJECTION_STATE_KEYS.unfinishedProjected),
  ])
  const floor = now - PROJECTION_RETENTION_MS
  const complete =
    state !== null &&
    (state.complete === true ||
      (state.complete === undefined &&
        state.taskDone &&
        state.caseDone &&
        (backlog.byReason.get('backfill') ?? 0) === 0))
  const coveredFrom = state === null ? null : complete ? floor : state.coveredFrom
  return {
    coveredFrom,
    complete,
    backfill:
      state === null || coveredFrom === null
        ? { done: 0, total: PROJECTION_RETENTION_MS }
        : backfillProgressOf({ ...state, coveredFrom, complete }, now),
    lagMs: backlog.lagMs !== null && backlog.lagMs > 0 ? backlog.lagMs : null,
    failedUnits: backlog.failedUnits,
    unfinishedProjected: unfinished === true,
  }
}
