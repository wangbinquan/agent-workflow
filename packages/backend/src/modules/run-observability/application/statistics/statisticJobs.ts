// RFC-633 §9 — statistic jobs. A custom window's summary (every aspect and every breakdown at
// once, so switching aspects never runs it again) and its actual spend, computed in the
// background with progress. One job serves everyone who asks the same of the same units (its
// `share_key`); asking again joins it as a watcher; leaving it removes only the one who leaves.
// A result is kept 24 hours and says when units of its window changed since ("统计之后有新变化").
//
// The same jobs carry the summary of an account that sees only some units when counting says it
// would take longer than a page read should (design §8.1, §8.9): the summary route then answers
// 202 with the job, and the page follows it.
//
// Jobs run only on the instance that holds execution authority (`observation-statistic-jobs`),
// at most two at a time, claimed under a lease; any instance may create one.

import {
  OBSERVATION_NOT_COVERED_CODE,
  type ObservationActual,
  type ObservationActualQuery,
  type ObservationCoverage,
  type ObservationJob,
  type ObservationJobRequest,
  type ObservationJobResult,
  type ObservationJobState,
  type ObservationSummary,
  type ObservationSummaryDeferred,
  type ObservationSummaryQuery,
  type ObservationWsMessage,
} from '@agent-workflow/shared'
import { DAEMON_CADENCE } from '@/platform/background/daemonCadence'
import { DomainError } from '@/platform/errors/domainErrors'
import { stableJson } from '../../domain/projection/rowDiff'
import type {
  ObservationJob as BackgroundJob,
  ObservationJobRounds,
} from '../projection/participants'
import { platformInScope, requestOf, type ObservationRequest } from '../process/observationScope'
import { OBSERVATION_UNSUPPORTED_CODE, type ObservationCaller } from '../process/observationApi'
import { createSlowerPart } from '../slowerPart'
import { coveredWindow, scopeKeyOf } from './coverage'
import type { StatisticsScope } from './ports'
import { OPEN_END_MS, WINDOW_ALIGN_MS } from './resultCache'
import { statisticsScopesOf } from './scope'

/** Design §9: a finished result is kept this long. */
export const STATISTIC_JOB_RETENTION_MS = 24 * 3_600_000
/** A claim lasts this long and is renewed at every step. */
export const STATISTIC_JOB_LEASE_MS = 60_000
/** Design §9: at most two jobs run at once. */
export const STATISTIC_JOB_CONCURRENCY = 2
/**
 * Design §8.1 / §8.9 — a summary of an account that sees only some units is computed as a job
 * when its scope holds more units than this (a page read should take under 2 seconds; T19
 * calibrates the number).
 */
export const STATISTIC_JOB_DEFER_UNITS = 20_000
/**
 * Design §9 / proposal: a job whose units changed is computed again at most this often, so the
 * refetches of viewers who see only some units merge into one job per share key.
 */
export const STATISTIC_JOB_REFRESH_MS = 10_000
/**
 * A fixed period refreshed automatically shares its jobs by span (design §8.10: its end is open).
 * A result is taken again once its window start lags the request's by more than this share of the
 * span (and never less than a minute): the newest units always count (`changedSince` reads the
 * request's own window), only the oldest edge may trail by that much.
 */
export const STATISTIC_JOB_SLIDE_SHARE = 1 / 200
const STATISTIC_JOB_SLIDE_MIN_MS = 60_000
/**
 * Design §6: calls of the window whose task is not projected yet are projected first (the read
 * marks them); the actual-spend step waits for them this many times, this long each, before the
 * job fails as not covered.
 */
export const STATISTIC_JOB_ACTUAL_ATTEMPTS = 10
export const STATISTIC_JOB_ACTUAL_WAIT_MS = 3_000
/** How long `stop` waits for the jobs it handed back to notice (design §12: pausable). */
const STATISTIC_JOB_STOP_GRACE_MS = 2_000
/** How often the runner looks for work when nothing woke it. */
const RUNNER_IDLE_MS = DAEMON_CADENCE.observationStatisticJobsIdle
/** How often expired results are dropped. */
const PURGE_EVERY_MS = DAEMON_CADENCE.observationStatisticJobsPurge

/** The permissions that decide what a job may read. */
type ReadPermission = 'tasks:read:all' | 'tasks:read:own'
const READ_PERMISSIONS: readonly ReadPermission[] = ['tasks:read:all', 'tasks:read:own']

export interface StatisticJobViewer {
  readonly userId: string
  readonly permissions: readonly ReadPermission[]
}

export interface StatisticJobRecord {
  readonly jobId: string
  readonly shareKey: string
  /** `all` (the account reads every task) or `user:<id>`. */
  readonly viewerKey: string
  readonly request: ObservationJobRequest
  readonly viewer: StatisticJobViewer
  readonly state: ObservationJobState
  readonly claimedBy: string | null
  readonly claimedUntil: number | null
  readonly progress: { readonly done: number; readonly total: number; readonly step: string | null }
  readonly result: ObservationJobResult | null
  readonly watchers: readonly string[]
  readonly createdBy: string
  readonly createdAt: number
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly expiresAt: number | null
  readonly error: string | null
}

/** The table of statistic jobs (infrastructure). */
export interface StatisticJobStore {
  /** The newest job of a share key that is pending or running, or done and not expired. */
  shared(shareKey: string, now: number): Promise<StatisticJobRecord | null>
  /**
   * Inserts the job unless one of its share key is pending or running — two requests that arrive
   * together start one job. Returns that other job, or null once this one is inserted.
   */
  insertUnlessActive(record: StatisticJobRecord, now: number): Promise<StatisticJobRecord | null>
  get(jobId: string): Promise<StatisticJobRecord | null>
  /** Adds (`on`) or removes a watcher; the watchers afterwards, null when the job is gone. */
  watch(jobId: string, userId: string, on: boolean): Promise<readonly string[] | null>
  /** Pending or running → canceled. */
  cancel(jobId: string, now: number): Promise<boolean>
  /** Pending jobs, oldest first, taken by `owner` under a lease. */
  claim(
    owner: string,
    now: number,
    leaseMs: number,
    limit: number,
  ): Promise<readonly StatisticJobRecord[]>
  /** False when the job is no longer this owner's to run (canceled, or taken over). */
  progress(
    jobId: string,
    owner: string,
    progress: StatisticJobRecord['progress'],
    now: number,
    leaseMs: number,
  ): Promise<boolean>
  finish(
    jobId: string,
    owner: string,
    result: ObservationJobResult,
    now: number,
    expiresAt: number,
  ): Promise<boolean>
  fail(jobId: string, owner: string, error: string, now: number): Promise<void>
  /**
   * Running jobs of `owner` back to pending, their progress reset: a runner that stops hands its
   * jobs back, and the next start runs them again. The number handed back.
   */
  release(jobIds: readonly string[], owner: string): Promise<number>
  /**
   * Design §9, "重启时把运行中的标为失败": only the instance that holds execution authority runs
   * jobs, so when its runner starts, every job still running was left by a runner that is gone.
   */
  failAbandoned(now: number): Promise<number>
  /** Expired results, and ended jobs older than the retention. */
  purge(now: number): Promise<number>
  /** Jobs pending or running, and those that ended at or after `since` (frames). */
  recent(since: number): Promise<readonly StatisticJobRecord[]>
}

/** What the jobs read of the projection (infrastructure). */
export interface StatisticJobChangedOptions {
  /** Also detect platform calls (`task_id IS NULL`) changed since `since`. */
  readonly includePlatform?: boolean
  /** When `compare === 'period'`, also detect changes in the previous period window. */
  readonly previousWindow?: { readonly from: number; readonly to: number } | null
}

export interface StatisticJobQueries {
  /**
   * Units (and optional platform calls / previous period) of the scope were projected again after
   * `since`, or deleted since: the result no longer holds (design §9 "落后"). Units outside the
   * window never make it stale.
   */
  changedSince(
    scope: StatisticsScope,
    since: number,
    options?: StatisticJobChangedOptions,
  ): Promise<boolean>
  /** Units of the scope the viewer may read (the path is chosen by count, design §8.1). */
  count(scope: StatisticsScope): Promise<number>
}

export type StatisticJobSummaryStep = 'units' | 'breakdowns' | 'trend' | 'gates' | 'compare'

export interface StatisticJobsDeps {
  readonly store: StatisticJobStore
  readonly queries: StatisticJobQueries
  /** The summary computed now, never deferred again. */
  readonly summary: (
    caller: ObservationCaller,
    query: ObservationSummaryQuery,
    onProgress?: (step: StatisticJobSummaryStep) => Promise<void>,
  ) => Promise<ObservationSummary | ObservationSummaryDeferred | null>
  readonly actual: (
    caller: ObservationCaller,
    query: ObservationActualQuery,
  ) => Promise<ObservationActual | null>
  /** Design §6: check history backfill coverage before creating a job (409 when uncovered). */
  readonly coverage?: (now: number, scopeKey: string) => Promise<ObservationCoverage>
  readonly clock: () => number
  readonly newId: () => string
  /** This instance, for claims. */
  readonly owner: string
  readonly report: (error: unknown) => void
  /** RFC-747: where the runner says whether it could take jobs; a job that fails has a state of its own. */
  readonly rounds: ObservationJobRounds
  /** How long the actual-spend step waits between its attempts (`STATISTIC_JOB_ACTUAL_WAIT_MS`). */
  readonly actualWaitMs?: number
  /**
   * RFC-713 (I-17): the fence of the projection marks the jobs' reads ask for. `start` opens it; `stop` closes it after
   * the grace and waits for a mark being written — a job still running past the grace writes no mark into a frozen
   * database.
   */
  readonly marks: StatisticJobMarkFence
}

/**
 * RFC-713 (I-17): a stop flag and an in-flight count over the projection marks the statistic jobs ask for. The jobs'
 * own writes are fenced by their claims; their reads' marks (`markForProjection`) were not.
 */
export interface StatisticJobMarkFence {
  /** Write a mark a job's read asked for — skipped while the jobs are stopped. */
  mark(write: () => Promise<void>): Promise<void>
  open(): void
  /** Refuse further marks and wait for the ones being written. */
  close(): Promise<void>
}

export function createStatisticJobMarkFence(): StatisticJobMarkFence {
  let open = true
  const inFlight = new Set<Promise<void>>()
  return Object.freeze({
    async mark(write: () => Promise<void>) {
      if (!open) return
      const run = write()
      inFlight.add(run)
      try {
        await run
      } finally {
        inFlight.delete(run)
      }
    },
    open() {
      open = true
    },
    async close() {
      open = false
      await Promise.allSettled([...inFlight])
    },
  })
}

const viewerKeyOf = (viewer: { readonly userId: string; readonly canReadAll: boolean }) =>
  viewer.canReadAll ? 'all' : `user:${viewer.userId}`

/**
 * Everything a job's numbers depend on: the request and what its viewer may see. `openSpan`: the
 * request is a fixed period refreshed automatically — its end is "now", so a moment later it is
 * the same view (design §8.10); its jobs share by the span instead of the two ends.
 */
export function shareKeyOf(
  request: ObservationJobRequest,
  viewerKey: string,
  openSpan: number | null = null,
): string {
  return stableJson({
    type: request.type ?? null,
    capability: request.capability ?? null,
    onlyKind: request.onlyKind ?? null,
    only: request.only ?? null,
    ...(openSpan === null ? { from: request.from, to: request.to } : { openSpan }),
    tzOffset: request.tzOffset,
    compare: request.compare,
    split: request.compare === 'version' ? (request.split ?? null) : null,
    viewer: viewerKey,
  })
}

/** The span of a window that ends now, in steps of the cache's alignment; null for a closed one. */
export function openSpanOf(
  window: { readonly from: number; readonly to: number },
  now: number,
): number | null {
  if (window.to < now - OPEN_END_MS) return null
  return Math.max(1, Math.round((window.to - window.from) / WINDOW_ALIGN_MS))
}

/** How a request is taken (design §9). */
export interface StatisticJobRequestOptions {
  /**
   * The summary route's own request, for an account that sees only some units (design §9 "自动
   * 刷新"): a result whose units changed is computed again by itself, at most every
   * `STATISTIC_JOB_REFRESH_MS` (and never sooner than twice the time it took), and a fixed
   * period's jobs share by span. A person's request (`POST /jobs`) is handed the finished result
   * as it is — it says `stale` — until the person asks to `force` a new one.
   */
  readonly auto?: boolean
}

/** The request of a job that computes the same summary (every breakdown, the first page of alerts). */
export function jobRequestOf(query: ObservationSummaryQuery): ObservationJobRequest {
  return {
    ...(query.type === undefined ? {} : { type: query.type }),
    ...(query.capability === undefined ? {} : { capability: query.capability }),
    ...(query.onlyKind === undefined ? {} : { onlyKind: query.onlyKind }),
    ...(query.only === undefined ? {} : { only: query.only }),
    from: query.from,
    to: query.to,
    tzOffset: query.tzOffset,
    compare: query.compare,
    ...(query.split === undefined ? {} : { split: query.split }),
  } as ObservationJobRequest
}

/** The summary query a job runs: every breakdown, the first page of resolved alerts. */
function summaryQueryOf(request: ObservationJobRequest): ObservationSummaryQuery {
  return { ...request, resolvedPage: 1 } as ObservationSummaryQuery
}

function actualQueryOf(request: ObservationJobRequest): ObservationActualQuery {
  const { compare: _compare, split: _split, ...rest } = request
  return rest as ObservationActualQuery
}

/**
 * The account a job reads as: what a summary reads of a caller is its id and its two read
 * permissions (`viewerOf`, `canReadTasks`), and nothing else.
 */
function callerOfViewer(viewer: StatisticJobViewer): ObservationCaller {
  return {
    user: { id: viewer.userId },
    permissions: new Set(viewer.permissions),
  }
}

const isUnsupported = (error: unknown) =>
  error instanceof DomainError && error.code === OBSERVATION_UNSUPPORTED_CODE
const isNotCovered = (error: unknown) =>
  error instanceof DomainError && error.code === OBSERVATION_NOT_COVERED_CODE

/** Why a job failed, as the key the page translates (`job.error.*`). */
export const STATISTIC_JOB_ERRORS = ['restarted', 'expired', 'not-covered', 'failed'] as const
function jobErrorOf(error: unknown): (typeof STATISTIC_JOB_ERRORS)[number] {
  return isNotCovered(error) ? 'not-covered' : 'failed'
}

const RUNNING_STATES: ReadonlySet<ObservationJobState> = new Set(['pending', 'running'])
const STATISTIC_JOB_TOTAL_STEPS = 7
const SUMMARY_STEP_INDEX: Readonly<Record<StatisticJobSummaryStep, number>> = {
  units: 0,
  breakdowns: 1,
  trend: 2,
  gates: 3,
  compare: 4,
}

export function createStatisticJobs(deps: StatisticJobsDeps) {
  const { store, clock } = deps

  /**
   * Design §9 "落后": units of the window were projected again (or deleted) since the job
   * finished. `window`: read the change over this window instead of the job's own — a fixed
   * period's job is asked about the window as it stands now.
   */
  async function changedSinceFinished(
    record: StatisticJobRecord,
    window: { readonly from: number; readonly to: number } = record.request,
  ): Promise<boolean> {
    if (record.state !== 'done' || record.finishedAt === null) return false
    return await changedIn(record, window, record.finishedAt, true)
  }

  /** Whether anything of the job's scope in `window` was projected, deleted or recorded after `since`. */
  async function changedIn(
    record: StatisticJobRecord,
    window: { readonly from: number; readonly to: number },
    since: number,
    withPrevious: boolean,
  ): Promise<boolean> {
    const asked = { ...record.request, from: window.from, to: window.to }
    const request = requestOf(callerOfViewer(record.viewer), summaryQueryOf(asked))
    const { filtered } = statisticsScopesOf(request, asked)
    const span = Math.max(1, asked.to - asked.from)
    const previousWindow =
      withPrevious && asked.compare === 'period'
        ? { from: asked.from - span, to: asked.from }
        : null
    return await deps.queries.changedSince(filtered, since, {
      includePlatform:
        request.readable && (request.position.type === 'platform' || platformInScope(request)),
      previousWindow,
    })
  }

  async function publicOf(record: StatisticJobRecord): Promise<ObservationJob> {
    const stale = await changedSinceFinished(record)
    return {
      id: record.jobId,
      state: record.state,
      progress: record.progress,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      expiresAt: record.expiresAt,
      stale,
      result: record.state === 'done' ? record.result : null,
      error: record.error,
    }
  }

  /** The job of the caller with this id; null when there is none it may follow. */
  async function own(actor: ObservationCaller, jobId: string): Promise<StatisticJobRecord | null> {
    const record = await store.get(jobId)
    if (record === null) return null
    const request = requestOf(actor, summaryQueryOf(record.request))
    return record.viewerKey === viewerKeyOf(request.viewer) ? record : null
  }

  /**
   * An automatic refresh takes a finished result again when it is not older than its refresh
   * interval, or when nothing of the window asked for now changed since and the window has not
   * slid far from the one it was computed for.
   */
  async function reusableByItself(
    existing: StatisticJobRecord,
    asked: { readonly from: number; readonly to: number },
    openSpan: number | null,
    now: number,
  ): Promise<boolean> {
    const finishedAt = existing.finishedAt ?? now
    const took = Math.max(0, finishedAt - (existing.startedAt ?? finishedAt))
    if (now - finishedAt < Math.max(STATISTIC_JOB_REFRESH_MS, 2 * took)) return true
    if (openSpan === null) return !(await changedSinceFinished(existing))
    const span = Math.max(1, asked.to - asked.from)
    const slide = asked.from - existing.request.from
    if (slide > Math.max(STATISTIC_JOB_SLIDE_MIN_MS, span * STATISTIC_JOB_SLIDE_SHARE)) return false
    // What started after the window the result was computed for is not in it, whenever it was
    // projected: a unit that started and was projected while the job waited or ran is no "change
    // since the job finished", and would be missing from the numbers handed back.
    if (
      asked.to > existing.request.to &&
      (await changedIn(existing, { from: existing.request.to, to: asked.to }, 0, false))
    )
      return false
    return !(await changedSinceFinished(existing, asked))
  }

  /** Design §9 — join the job of the same share key, or start one. */
  async function request(
    actor: ObservationCaller,
    body: ObservationJobRequest,
    options: StatisticJobRequestOptions = {},
  ): Promise<ObservationJob> {
    const now = clock()
    const { force, ...storedBody } = body
    const reading = requestOf(actor, summaryQueryOf(storedBody))
    // Design §6 / §11: check backfill coverage upfront so uncovered custom windows answer 409
    // `observation-not-covered` (with backfill progress) instead of creating a job that fails.
    if (deps.coverage !== undefined && reading.readable && reading.position.type !== 'platform') {
      const coverage = await deps.coverage(now, scopeKeyOf(reading.position))
      coveredWindow({ from: storedBody.from, to: storedBody.to }, coverage, now)
    }
    const viewerKey = viewerKeyOf(reading.viewer)
    const auto = options.auto === true
    const openSpan = auto ? openSpanOf(storedBody, now) : null
    const shareKey = shareKeyOf(storedBody, viewerKey, openSpan)
    const join = async (job: StatisticJobRecord): Promise<ObservationJob> => {
      await store.watch(job.jobId, reading.viewer.userId, true)
      return await publicOf((await store.get(job.jobId)) ?? job)
    }
    const existing = await store.shared(shareKey, now)
    if (existing !== null) {
      // Design §9: a job in progress is joined; a finished, unexpired result is handed back as it
      // is (it says whether it is stale) until the person forces a new one. Only the summary
      // route's own refresh starts over by itself.
      const reusable =
        RUNNING_STATES.has(existing.state) ||
        (existing.state === 'done' &&
          force !== true &&
          (!auto || (await reusableByItself(existing, storedBody, openSpan, now))))
      if (reusable) return await join(existing)
    }
    const record: StatisticJobRecord = {
      jobId: deps.newId(),
      shareKey,
      viewerKey,
      request: storedBody,
      viewer: {
        userId: actor.user.id,
        permissions: READ_PERMISSIONS.filter((permission) => actor.permissions.has(permission)),
      },
      state: 'pending',
      claimedBy: null,
      claimedUntil: null,
      progress: { done: 0, total: STATISTIC_JOB_TOTAL_STEPS, step: null },
      result: null,
      watchers: [actor.user.id],
      createdBy: actor.user.id,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      expiresAt: null,
      error: null,
    }
    // Two requests of one share key that arrive together start one job.
    const raced = await store.insertUnlessActive(record, now)
    if (raced !== null) return await join(raced)
    runner.wake?.()
    return await publicOf(record)
  }

  async function get(actor: ObservationCaller, jobId: string): Promise<ObservationJob | null> {
    const record = await own(actor, jobId)
    return record === null ? null : await publicOf(record)
  }

  /** Design §9 — leaving a job removes only the caller; the last one to leave stops it. */
  async function cancel(actor: ObservationCaller, jobId: string): Promise<ObservationJob | null> {
    const record = await own(actor, jobId)
    if (record === null) return null
    const watchers = await store.watch(jobId, actor.user.id, false)
    if (watchers !== null && watchers.length === 0 && RUNNING_STATES.has(record.state))
      await store.cancel(jobId, clock())
    const after = await store.get(jobId)
    return after === null ? null : await publicOf(after)
  }

  /**
   * The summary route's choice (design §8.1, §8.9): an account that reads every task is answered
   * now; any other is answered now unless its scope holds more units than a page read should take.
   */
  async function defer(
    actor: ObservationCaller,
    query: ObservationSummaryQuery,
    reading: ObservationRequest,
  ): Promise<ObservationSummaryDeferred | null> {
    if (reading.viewer.canReadAll || !reading.readable) return null
    // A later page of resolved alerts is always answered now: the page already has its summary.
    if (query.resolvedPage > 1) return null
    const { filtered } = statisticsScopesOf(reading, query)
    if ((await deps.queries.count(filtered)) <= STATISTIC_JOB_DEFER_UNITS) return null
    return { job: await request(actor, jobRequestOf(query), { auto: true }) }
  }

  // --- the runner (execution authority) ----------------------------------------------------
  let running = false
  /** Counts the starts: a job of an earlier start never writes after a later one began. */
  let generation = 0
  let loop: Promise<void> | null = null
  let wakeUp: (() => void) | null = null
  const active = new Map<string, Promise<void>>()
  /** Waits of running jobs (`waitWhileRunning`), ended early when the runner stops. */
  const waits = new Set<() => void>()
  /**
   * Jobs that failed while their failure could not be written (the database was away for that
   * moment): written with the runner's next rounds, so the job does not stay "running" — its
   * watchers looking at a progress bar — until the next restart.
   */
  const unwritten = new Map<string, (typeof STATISTIC_JOB_ERRORS)[number]>()
  const purge = createSlowerPart(PURGE_EVERY_MS)

  /** Resolves after `ms`, or as soon as the runner stops. */
  const waitWhileRunning = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        waits.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      waits.add(done)
    })

  async function run(record: StatisticJobRecord, mine: number): Promise<void> {
    const caller = callerOfViewer(record.viewer)
    // The runner stopped (or started again since): the job was handed back, nothing is written.
    const ours = () => running && generation === mine
    const step = async (done: number, name: string) => {
      if (!ours()) throw new JobLeft()
      const held = await store.progress(
        record.jobId,
        deps.owner,
        { done, total: STATISTIC_JOB_TOTAL_STEPS, step: name },
        clock(),
        STATISTIC_JOB_LEASE_MS,
      )
      if (!held) throw new JobLeft()
    }
    try {
      await step(0, 'units')
      const summary = await deps.summary(caller, summaryQueryOf(record.request), async (name) => {
        await step(SUMMARY_STEP_INDEX[name], name)
      })
      if (summary === null || 'job' in summary) throw new Error('summary-unavailable')
      await step(5, 'actual')
      let actual: ObservationActual | null = null
      for (let attempt = 1; ; attempt += 1) {
        try {
          actual = await deps.actual(caller, actualQueryOf(record.request))
          break
        } catch (error) {
          // A scope that has no actual spend (one unit, a stage, a cause) has none in the job either.
          if (isUnsupported(error)) break
          // Calls of tasks not projected yet (design §6): the read marked them to be projected
          // first, so the step waits for them instead of dropping the summary already computed.
          if (!isNotCovered(error) || attempt >= STATISTIC_JOB_ACTUAL_ATTEMPTS) throw error
          await waitWhileRunning(deps.actualWaitMs ?? STATISTIC_JOB_ACTUAL_WAIT_MS)
          await step(5, 'actual')
        }
      }
      await step(6, 'finishing')
      const now = clock()
      await store.finish(
        record.jobId,
        deps.owner,
        { summary, actual },
        now,
        now + STATISTIC_JOB_RETENTION_MS,
      )
    } catch (error) {
      if (error instanceof JobLeft) return
      // What fails while the runner stops (its readers are paused with it) is not the job's
      // failure: the job was handed back and runs again.
      if (!ours()) return
      deps.report(error)
      try {
        await store.fail(record.jobId, deps.owner, jobErrorOf(error), clock())
      } catch (failure) {
        deps.report(failure)
        unwritten.set(record.jobId, jobErrorOf(error))
      }
    }
  }

  /** Write the failures that could not be written when they happened. */
  async function writeUnwritten(): Promise<void> {
    for (const [jobId, error] of [...unwritten]) {
      await store.fail(jobId, deps.owner, error, clock())
      unwritten.delete(jobId)
    }
  }

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wakeUp = null
        resolve()
      }, ms)
      wakeUp = () => {
        clearTimeout(timer)
        wakeUp = null
        resolve()
      }
    })

  const runner: BackgroundJob = {
    id: 'observation-statistic-jobs',
    start() {
      if (running) return
      running = true
      deps.marks.open()
      generation += 1
      const mine = generation
      loop = (async () => {
        try {
          await store.failAbandoned(clock())
        } catch (error) {
          deps.report(error)
        }
        while (running) {
          try {
            const now = clock()
            await purge.run(now, () => store.purge(now))
            if (unwritten.size > 0) await writeUnwritten()
            const room = STATISTIC_JOB_CONCURRENCY - active.size
            if (room > 0) {
              for (const record of await store.claim(
                deps.owner,
                now,
                STATISTIC_JOB_LEASE_MS,
                room,
              )) {
                // `run` reports its own failures; nothing it rejects with may go unhandled.
                const work = run(record, mine)
                  .catch(deps.report)
                  .finally(() => {
                    if (active.get(record.jobId) === work) active.delete(record.jobId)
                    wakeUp?.()
                  })
                active.set(record.jobId, work)
              }
              if (!purge.failing()) deps.rounds.ended()
            }
          } catch (error) {
            deps.report(error)
            deps.rounds.failed(error)
          }
          if (!running) break
          await sleep(RUNNER_IDLE_MS)
        }
      })()
    },
    async stop() {
      running = false
      // RFC-713 (I-17): from here a job's read writes no projection mark (a job past the grace below would write it
      // into a frozen database); the marks being written are waited for before `stop` resolves.
      const marksSettled = deps.marks.close()
      wakeUp?.()
      for (const done of [...waits]) done()
      await loop
      loop = null
      if (active.size === 0) {
        await marksSettled
        return
      }
      // Design §12 — pausable: a job in progress is handed back (pending) and runs again with the
      // next start, instead of making a database freeze or a shutdown wait for a computation that
      // may take minutes. The jobs notice at their next step and write nothing more.
      try {
        await store.release([...active.keys()], deps.owner)
      } catch (error) {
        deps.report(error)
      }
      let grace: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([...active.values()]),
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, STATISTIC_JOB_STOP_GRACE_MS)
        }),
      ])
      clearTimeout(grace)
      await marksSettled
    },
    wake() {
      wakeUp?.()
    },
  }

  /** Frames of the jobs that moved since the last poll, for their watchers (design §10). */
  const lastSent = new Map<string, string>()
  async function frames(
    since: number,
  ): Promise<
    readonly { readonly frame: ObservationWsMessage; readonly watchers: readonly string[] }[]
  > {
    const out: { frame: ObservationWsMessage; watchers: readonly string[] }[] = []
    const seen = new Set<string>()
    for (const record of await store.recent(since)) {
      seen.add(record.jobId)
      const frame: ObservationWsMessage = {
        type: 'observation.job',
        id: record.jobId,
        state: record.state,
        done: record.progress.done,
        total: record.progress.total,
        step: record.progress.step,
      }
      const text = stableJson(frame)
      if (lastSent.get(record.jobId) === text) continue
      lastSent.set(record.jobId, text)
      out.push({ frame, watchers: record.watchers })
    }
    for (const id of lastSent.keys()) if (!seen.has(id)) lastSent.delete(id)
    return out
  }

  return { request, get, cancel, defer, runner, frames }
}

export type StatisticJobs = ReturnType<typeof createStatisticJobs>

/** A job canceled or taken over while it ran: its runner stops without writing. */
class JobLeft extends Error {
  constructor() {
    super('statistic-job-left')
  }
}
