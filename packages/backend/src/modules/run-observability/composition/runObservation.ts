// RFC-371 v2, RFC-616, RFC-630 — the single assembly of run observation. Roots inject
// the database, the runtime directory, the fact implementations the owning contexts
// offer through `platform/contracts/processFacts` (tasks, workgroups, human gates,
// digital employees, subject events, lifecycle alerts), the account and workflow name
// directories, and the model runner of text-theme analyses.
//
// One read model serves the whole page (RFC-630 §1): the call ledger and the owners'
// facts are read by the observation use cases; the call recorder, the price lines, the
// text-theme analyses and the recorder of human operations are assembled beside them.
//
// RFC-633: the page's statistics are read from the statistics projection, which this composition
// also assembles — its store, its participants (marks, deletion, archive), its background jobs
// and frames, and the statistic jobs of custom windows. The in-memory engine stays for one unit's
// detail and its calls.

import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { ulid } from 'ulid'
import type { ProcessInsightConfigurationQuery } from '../application/process/ports/insightConfiguration'
import type {
  ProcessAlertFacts,
  ProcessEmployeeFacts,
  ProcessGateFacts,
  ProcessSubjectEvents,
  ProcessTaskFacts,
  ProcessWorkgroupFacts,
} from '@/platform/contracts/processFacts'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import { runUncountedWrites } from '@/platform/persistence/liveWriteHorizon'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { attachRouteOperationSink } from '@/platform/http/routeRegistry'
import type { CallObservationLifecycle, CallObservations } from '../application/callObservations'
export { interruptEarlierCallsAtBoot } from '../application/interruptedCalls'
import { createObservationPricing, type ObservationPricing } from '../application/pricing'
import type { RuntimeDirectoryPort } from '../application/ports/runtimeDirectory'
import { createActualSpend } from '../application/process/actualSpend'
import { createInsightAnalyses, type InsightAnalyses } from '../application/process/insightAnalyses'
import type { ObservationQueries } from '../application/process/observationApi'
import { createObservationQueries } from '../application/process/observationQueries'
import {
  createOperationRecorder,
  type OperationRecorder,
} from '../application/process/operationObservations'
import type {
  ProcessIdentityDirectory,
  ProcessWorkflowNames,
} from '../application/process/ports/directories'
import type { InsightRunner } from '../application/process/ports/insightRunner'
import { createProcessTexts } from '../application/process/processTexts'
import type { ProcessSources } from '../application/process/sources'
import { createSubjectActivity } from '../application/process/subjectActivity'
import { createCallRecorder } from '../application/recordCalls'
import type {
  ObservationArchiveParticipant,
  ObservationFailureReport,
  ObservationJob,
  ObservationJobId,
  ObservationJobRounds,
  ObservationProjectionParticipants,
} from '../application/projection/participants'
import { createScopeCoverage } from '../application/projection/jobs'
import { createReadMarks } from '../application/projection/marks'
import {
  createArchiveParticipant,
  createObservationProjection,
} from '../application/projection/projection'
import { employeeAssembler } from '../application/projection/employeeAssembly'
import { workflowAssembler } from '../application/projection/workflowAssembly'
import { workgroupAssembler } from '../application/projection/workgroupAssembly'
import { createEmployeeStatistics } from '../application/statistics/employeeStatistics'
import { createWorkgroupStatistics } from '../application/statistics/workgroupStatistics'
import { workflowStatistics } from '../application/statistics/kinds'
import { createResultCache } from '../application/statistics/resultCache'
import {
  createCachedSummary,
  createProjectedSummary,
  HINTS_MAX_STALE_MS,
  type CachedHints,
} from '../application/statistics/summary'
import {
  createStatisticJobMarkFence,
  createStatisticJobs,
  type StatisticJobs,
} from '../application/statistics/statisticJobs'
import { createProjectedLists } from '../application/statistics/lists/lists'
import type { StatisticsReadWorkerSource } from '../infrastructure/statistics/readWorker/statisticsReadSupervisor'
export type { StatisticsReadWorkerSource }
export { relayObservationFrames } from '../application/projection/frameRelay'
import {
  listQueriesOf,
  type StatisticsReadPorts,
} from '../infrastructure/statistics/readWorker/readPorts'
import { createStatisticsReaders } from '../infrastructure/statistics/readWorker/readers'
import { createScopeLoader } from '../application/process/scopeLoader'
import { createProjectionStore } from '../infrastructure/projection/projectionStore'
import { createStatisticJobStore } from '../infrastructure/statistics/statisticJobStore'
import { createCallPersistence } from '../infrastructure/callPersistence'
import { createInsightPersistence } from '../infrastructure/insightPersistence'
import { createOperationPersistence } from '../infrastructure/operationPersistence'
import { createPricePersistence } from '../infrastructure/pricePersistence'
import { mountInsightRoutes } from '../inbound/http/insightRoutes'
import { mountObservabilityRoutes } from '../inbound/http/observabilityRoutes'
import { mountPricingRoutes } from '../inbound/http/pricingRoutes'

/** The projection's participants as a daemon session uses them. */
export interface RunObservationProjection extends Omit<
  ObservationProjectionParticipants,
  'marks' | 'executionJobs'
> {
  /** A durable consumer's effect: the event's tasks are marked in a transaction of their own, then the drain loop wakes. */
  markTasks(taskIds: readonly string[], urgency: 'transition' | 'live'): Promise<void>
  /** The projection's, and the statistic jobs' runner: it runs where the projection's writers run. */
  readonly executionJobs: ObservationProjectionParticipants['executionJobs'] & {
    readonly statisticJobs: ObservationJob
  }
}

export interface RunObservation {
  /** The write side: one row per runtime child process. */
  readonly calls: CallObservations & CallObservationLifecycle
  /** RFC-630: the eight read use cases of the observation page. */
  readonly queries: ObservationQueries
  /** RFC-633 §9: background statistic jobs bound to the dedicated `jobs` read Worker / limiter. */
  readonly jobs: Pick<StatisticJobs, 'request' | 'get' | 'cancel' | 'runner'>
  readonly pricing: ObservationPricing
  /** RFC-616: the queue of text-theme analyses, worked by the session's background job. */
  readonly insights: InsightAnalyses
  /**
   * RFC-633: the statistics projection — the sink and participants the owners' writes reach it
   * through, its background jobs (execution authority / every serving instance) and its frames.
   */
  readonly projection: RunObservationProjection
  /**
   * RFC-633 D6: where the statistics are read — on SQLite two read Workers (the page's, the
   * statistic jobs'), on PostgreSQL the pool with capped concurrency. They follow the provider
   * session: paused while the database is frozen, closed at the end.
   */
  readonly statisticsReaders: {
    state(): Readonly<Record<'page' | 'jobs', string>>
    pause(): Promise<void>
    resume(): void
    close(): Promise<void>
  }
  /** Mounts the eleven statistics routes, the three price routes and the two analysis routes. */
  mount(app: Hono): void
}

export interface RunObservationInput {
  readonly db: PersistenceDb
  readonly runtimes: RuntimeDirectoryPort
  readonly tasks: ProcessTaskFacts
  readonly workgroups: ProcessWorkgroupFacts
  readonly gates: ProcessGateFacts
  readonly employees: ProcessEmployeeFacts
  readonly events: ProcessSubjectEvents
  /** RFC-630: lifecycle alerts and recovery events (system operations). */
  readonly alerts: ProcessAlertFacts
  readonly identities: ProcessIdentityDirectory
  readonly workflowNames: ProcessWorkflowNames
  readonly runner: InsightRunner
  readonly configuration: ProcessInsightConfigurationQuery
  /** false while the database must not be written; human operations are then not recorded. */
  readonly writable: () => boolean
  readonly clock?: () => number
  /** RFC-633: errors of the projection's and the statistic jobs' background work. */
  readonly report: ObservationFailureReport
  /** RFC-747: where each of its background loops says how its rounds ended. */
  readonly rounds: (job: ObservationJobId) => ObservationJobRounds
  /**
   * RFC-633 D6, SQLite: the daemon's database file the statistics read Workers open read-only, and
   * the Workers' entry. Absent or null: the statistics are read in process (PostgreSQL ignores it).
   */
  readonly statisticsDatabase?: StatisticsReadWorkerSource | null
  /**
   * RFC-633 D6: start the statistics readers paused until `statisticsReaders.resume()` is called
   * (used by daemon sessions so composition stays passive and respects database freeze windows).
   */
  readonly statisticsReadersPaused?: boolean
  /**
   * RFC-713: the application's work admission — a task deletion's and an archive's follow-up projection writes run as
   * its detached work (a provider switch's freeze drains them).
   */
  readonly work: ApplicationWork
}

/** This process, for the claims of the projection and of statistic jobs. */
const processOwner = () => `observation:${process.pid}:${randomUUID()}`

/**
 * RFC-633 §7.3 — the archive participant alone, over any database handle: what the maintenance
 * Worker's graph needs (design D5).
 */
export function createObservationArchiveParticipant(
  db: PersistenceDb,
  clock: () => number = Date.now,
): ObservationArchiveParticipant {
  return createArchiveParticipant({ store: createProjectionStore(db), clock })
}

/**
 * The write side alone: what runtime callers need to record their calls. RFC-633: `changes` is
 * where the statistics hear of the writes (bootstrap binds it to the projection's hint merger).
 */
export function composeRunObservationCalls(
  db: PersistenceDb,
  clock: () => number,
  changes: ProcessFactChangeSink,
): CallObservations & CallObservationLifecycle {
  return createCallRecorder({
    store: createCallPersistence(db),
    prices: createPricePersistence(db),
    clock,
    changes,
  })
}

/** The write side alone: what the route registry needs to record human operations. */
export function composeOperationRecorder(input: {
  readonly db: PersistenceDb
  readonly writable: () => boolean
  readonly changes: ProcessFactChangeSink
  /** RFC-633 §2.3: the task of a node run an operation was recorded against. */
  readonly taskOfNodeRun: (nodeRunId: string) => Promise<string | null>
}): OperationRecorder {
  return createOperationRecorder({
    store: createOperationPersistence(input.db),
    writable: input.writable,
    changes: input.changes,
    taskOfNodeRun: input.taskOfNodeRun,
  })
}

export function composeRunObservation(input: RunObservationInput): RunObservation {
  const clock = input.clock ?? Date.now
  const callStore = createCallPersistence(input.db)
  const priceStore = createPricePersistence(input.db)
  // RFC-633: the calls recorded here reach the projection composed below (once it exists).
  const calls = createCallRecorder({
    store: callStore,
    prices: priceStore,
    clock,
    changes: { changed: (change) => projection.factChanges.changed(change) },
  })
  const pricing = createObservationPricing({
    prices: priceStore,
    calls: callStore,
    runtimes: input.runtimes,
    clock,
  })
  const sources: ProcessSources = {
    tasks: input.tasks,
    workgroups: input.workgroups,
    gates: input.gates,
    employees: input.employees,
    events: input.events,
    alerts: input.alerts,
    calls: callStore,
    operations: createOperationPersistence(input.db),
    identities: input.identities,
    workflowNames: input.workflowNames,
  }
  const { report } = input
  const owner = processOwner()

  // RFC-633: the statistics projection's store, and where its statistics are read (D6): the page's
  // reads and the statistic jobs' reads apart, off the main thread on SQLite.
  const projectionStore = createProjectionStore(input.db, { report, afterCommitWork: input.work })
  const readers = createStatisticsReaders({
    db: input.db,
    sqliteFile: input.statisticsDatabase ?? null,
    report,
    startPaused: input.statisticsReadersPaused,
  })
  const statistics = readers.page.statistics
  const { coverage, versionOf } = createScopeCoverage(projectionStore)
  const memory = createObservationQueries({
    sources,
    actual: createActualSpend({ sources, clock }),
    clock,
    coverage: (now) => coverage(now, 'all'),
  })
  const loader = createScopeLoader(sources)
  const kindsOf = (ports: StatisticsReadPorts) => ({
    workflow: workflowStatistics,
    agent: workflowStatistics,
    workgroup: createWorkgroupStatistics(ports.workgroup),
    'digital-employee': createEmployeeStatistics(ports.employee),
  })
  const kinds = kindsOf(readers.page)
  // Design §8.10: hints at most once a minute per capability version.
  const hintCache = createResultCache<CachedHints>({
    clock,
    monotonicClock: () => performance.now(),
    report,
    minIntervalMs: 60_000,
    maxStaleMs: HINTS_MAX_STALE_MS,
    maxEntries: 500,
    maxConcurrent: 1,
  })
  // A statistic job computes the summary now; the page's summary may hand a large scope to a job.
  const summaryNow = createProjectedSummary({
    sources,
    loader,
    queries: readers.jobs.statistics,
    kinds: kindsOf(readers.jobs),
    clock,
    coverage,
    hintCache,
    versionOf,
  })
  // RFC-633 §8.5–§8.8: the five lists over the projection. Actual spend asks for the tasks it
  // cannot place yet to be projected first (design §6).
  const readMarks = createReadMarks({
    // The projection is composed after the lists: its sink is read when a mark is made.
    changes: { changed: (change) => projection.factChanges.changed(change) },
    store: projectionStore,
    clock,
  })
  // RFC-713 (I-17): the statistic jobs' marks go through the jobs' fence (no mark once the jobs stopped).
  const jobMarks = createStatisticJobMarkFence()
  const listsOf = (ports: StatisticsReadPorts, markForProjection: typeof readMarks) =>
    createProjectedLists({
      sources,
      loader,
      queries: listQueriesOf(ports),
      coverage,
      markForProjection,
      clock,
    })
  const lists = listsOf(readers.page, readMarks)
  const jobLists = listsOf(readers.jobs, (taskIds, when) =>
    jobMarks.mark(() => readMarks(taskIds, when)),
  )
  const jobs = createStatisticJobs({
    marks: jobMarks,
    store: createStatisticJobStore(input.db),
    queries: readers.page.jobs,
    summary: summaryNow,
    actual: (actor, query) => jobLists.actual(actor, query),
    coverage,
    clock,
    newId: ulid,
    owner,
    report: (error) => report(error, 'observation-statistic-jobs'),
    rounds: input.rounds('observation-statistic-jobs'),
  })
  const summaryOrJob = createProjectedSummary({
    sources,
    loader,
    queries: statistics,
    kinds,
    clock,
    coverage,
    hintCache,
    versionOf,
    defer: jobs.defer,
  })
  const isolation = engineOf(input.db).isolation
  // Design §5.5: views take turns on the page share. SQLite serializes to 1 view for its single
  // `page` read Worker; PostgreSQL splits into 1 fast lane (< 7.5s) + 1 heavy lane (>= 7.5s) so
  // weekly/capability views never convoy with each other or get demoted behind 30d/90d refreshes,
  // while the statement-level priority gate preserves write-latency headroom.
  const summary = createCachedSummary({
    compute: summaryOrJob,
    versionOf,
    clock,
    monotonicClock: () => performance.now(),
    maxConcurrent: isolation === 'read-committed' ? 2 : 1,
    ...(isolation === 'read-committed'
      ? { maxFastConcurrent: 1, maxHeavyConcurrent: 1, heavyThresholdMs: 7_500 }
      : {}),
    report,
  })
  const projection = createObservationProjection({
    db: input.db,
    sources,
    store: projectionStore,
    assemblers: {
      workflow: workflowAssembler,
      workgroup: workgroupAssembler,
      employee: employeeAssembler,
    },
    clock,
    isolation,
    owner,
    report,
    rounds: input.rounds,
    jobFrames: jobs.frames,
    work: input.work,
  })
  // One unit's detail and its calls are read from its live facts (the in-memory engine).
  const queries: ObservationQueries = {
    scopes: lists.scopes,
    summary,
    units: lists.units,
    calls: lists.calls,
    unit: memory.unit,
    unitCalls: memory.unitCalls,
    live: lists.live,
    actual: lists.actual,
  }
  const insights = createInsightAnalyses({
    store: createInsightPersistence(input.db),
    runner: input.runner,
    texts: createProcessTexts(sources),
    configuration: input.configuration,
    activity: createSubjectActivity(sources),
    clock,
  })
  // RFC-616 §5.4 / RFC-633 §2.3: routes that declare `observe` hand their successful calls to this recorder.
  const operations = composeOperationRecorder({
    db: input.db,
    writable: input.writable,
    changes: projection.factChanges,
    taskOfNodeRun: async (nodeRunId) =>
      (await sources.tasks.tasksOfNodeRuns([nodeRunId]))[0]?.taskId ?? null,
  })
  return {
    calls,
    queries,
    jobs: {
      request: jobs.request,
      get: jobs.get,
      cancel: jobs.cancel,
      runner: jobs.runner,
    },
    pricing,
    insights,
    projection: {
      factChanges: projection.factChanges,
      alertsChanged: projection.alertsChanged,
      deletion: projection.deletion,
      archive: projection.archive,
      frames: projection.frames,
      health: projection.health,
      async markTasks(taskIds, urgency) {
        await databaseSessionFor(input.db).transaction((tx) =>
          projection.marks.markTasksInTx(tx, taskIds, urgency),
        )
        projection.executionJobs.projection.wake()
      },
      // RFC-714: every job here writes only what run observation derives from the facts (projections, merged hints,
      // statistic results, retention, the backfill cursor); the source recomputes all of it, so none of it closes a
      // moved-in generation's rollback window. The scope covers each job's loop from its start.
      executionJobs: {
        projection: uncountedObservationJob(projection.executionJobs.projection),
        backfill: uncountedObservationJob(projection.executionJobs.backfill),
        retention: uncountedObservationJob(projection.executionJobs.retention),
        statisticJobs: uncountedObservationJob(jobs.runner),
      },
      instanceJobs: {
        hintMerger: uncountedObservationJob(projection.instanceJobs.hintMerger),
        versionPoller: uncountedObservationJob(projection.instanceJobs.versionPoller),
      },
    },
    statisticsReaders: {
      state: () => readers.state(),
      pause: async () => {
        summary.clear()
        hintCache.clear()
        await readers.pause()
      },
      resume: () => readers.resume(),
      close: async () => {
        summary.clear()
        hintCache.clear()
        await readers.close()
      },
    },
    mount: (app) => {
      attachRouteOperationSink(app, operations)
      mountObservabilityRoutes(app, { queries, jobs })
      mountPricingRoutes(app, { pricing })
      mountInsightRoutes(app, { insights })
    },
  }
}

/**
 * RFC-714: run one of run observation's background jobs in the uncounted-writes scope (`platform/persistence`), from
 * its start: the loop it starts inherits the scope, so its derived writes never stamp the first-live-write marker.
 */
function uncountedObservationJob<J extends { readonly start: () => void }>(job: J): J {
  return Object.freeze({ ...job, start: () => runUncountedWrites(() => job.start()) })
}
