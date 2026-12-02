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
import type { ObservationJob as BackgroundJob } from '../projection/participants'
import { platformInScope, requestOf, type ObservationRequest } from '../process/observationScope'
import { OBSERVATION_UNSUPPORTED_CODE, type ObservationCaller } from '../process/observationApi'
import { coveredWindow, scopeKeyOf } from './coverage'
import type { StatisticsScope } from './ports'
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
  insert(record: StatisticJobRecord): Promise<void>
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
}

const viewerKeyOf = (viewer: { readonly userId: string; readonly canReadAll: boolean }) =>
  viewer.canReadAll ? 'all' : `user:${viewer.userId}`

/** Everything a job's numbers depend on: the request and what its viewer may see. */
export function shareKeyOf(request: ObservationJobRequest, viewerKey: string): string {
  return stableJson({
    type: request.type ?? null,
    capability: request.capability ?? null,
    onlyKind: request.onlyKind ?? null,
    only: request.only ?? null,
    from: request.from,
    to: request.to,
    tzOffset: request.tzOffset,
    compare: request.compare,
    split: request.compare === 'version' ? (request.split ?? null) : null,
    viewer: viewerKey,
  })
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

/** Why a job failed, as the key the page translates (`job.error.*`). */
export const STATISTIC_JOB_ERRORS = ['restarted', 'expired', 'not-covered', 'failed'] as const
function jobErrorOf(error: unknown): (typeof STATISTIC_JOB_ERRORS)[number] {
  if (error instanceof DomainError && error.code === OBSERVATION_NOT_COVERED_CODE)
    return 'not-covered'
  return 'failed'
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

  async function publicOf(record: StatisticJobRecord): Promise<ObservationJob> {
    let stale = false
    if (record.state === 'done' && record.finishedAt !== null) {
      const request = requestOf(callerOfViewer(record.viewer), summaryQueryOf(record.request))
      const { filtered } = statisticsScopesOf(request, record.request)
      const span = Math.max(1, record.request.to - record.request.from)
      const previousWindow =
        record.request.compare === 'period'
          ? { from: record.request.from - span, to: record.request.from }
          : null
      stale = await deps.queries.changedSince(filtered, record.finishedAt, {
        includePlatform:
          request.readable && (request.position.type === 'platform' || platformInScope(request)),
        previousWindow,
      })
    }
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

  /** Design §9 — join the job of the same share key, or start one. */
  async function request(
    actor: ObservationCaller,
    body: ObservationJobRequest,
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
    const shareKey = shareKeyOf(storedBody, viewerKey)
    const existing = await store.shared(shareKey, now)
    if (existing !== null) {
      const reusable =
        RUNNING_STATES.has(existing.state) ||
        (existing.state === 'done' &&
          force !== true &&
          (now - (existing.finishedAt ?? now) < STATISTIC_JOB_REFRESH_MS ||
            !(await publicOf(existing)).stale))
      if (reusable) {
        await store.watch(existing.jobId, reading.viewer.userId, true)
        return await publicOf((await store.get(existing.jobId)) ?? existing)
      }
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
    await store.insert(record)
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
    return { job: await request(actor, jobRequestOf(query)) }
  }

  async function run(record: StatisticJobRecord): Promise<void> {
    const caller = callerOfViewer(record.viewer)
    const step = async (done: number, name: string) => {
      const ours = await store.progress(
        record.jobId,
        deps.owner,
        { done, total: STATISTIC_JOB_TOTAL_STEPS, step: name },
        clock(),
        STATISTIC_JOB_LEASE_MS,
      )
      if (!ours) throw new JobLeft()
    }
    try {
      await step(0, 'units')
      const summary = await deps.summary(caller, summaryQueryOf(record.request), async (name) => {
        await step(SUMMARY_STEP_INDEX[name], name)
      })
      if (summary === null || 'job' in summary) throw new Error('summary-unavailable')
      await step(5, 'actual')
      let actual: ObservationActual | null = null
      try {
        actual = await deps.actual(caller, actualQueryOf(record.request))
      } catch (error) {
        // A scope that has no actual spend (one unit, a stage, a cause) has none in the job either.
        if (!isUnsupported(error)) throw error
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
      deps.report(error)
      await store.fail(record.jobId, deps.owner, jobErrorOf(error), clock())
    }
  }

  // --- the runner (execution authority) ----------------------------------------------------
  let running = false
  let loop: Promise<void> | null = null
  let wakeUp: (() => void) | null = null
  const active = new Set<Promise<void>>()
  let purgedAt = 0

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
      loop = (async () => {
        try {
          await store.failAbandoned(clock())
        } catch (error) {
          deps.report(error)
        }
        while (running) {
          try {
            const now = clock()
            if (now - purgedAt >= PURGE_EVERY_MS) {
              purgedAt = now
              await store.purge(now)
            }
            const room = STATISTIC_JOB_CONCURRENCY - active.size
            if (room > 0) {
              for (const record of await store.claim(
                deps.owner,
                now,
                STATISTIC_JOB_LEASE_MS,
                room,
              )) {
                const work = run(record).finally(() => {
                  active.delete(work)
                  wakeUp?.()
                })
                active.add(work)
              }
            }
          } catch (error) {
            deps.report(error)
          }
          if (!running) break
          await sleep(RUNNER_IDLE_MS)
        }
      })()
    },
    async stop() {
      running = false
      wakeUp?.()
      await loop
      loop = null
      await Promise.allSettled([...active])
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
