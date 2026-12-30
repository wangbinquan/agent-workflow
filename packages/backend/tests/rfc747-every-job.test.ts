// RFC-747: every job whose outcome is counted, one by one, first without something it needs and then with it again.
//
// The settings page can only show what a job says about itself. Until then three of them caught their own failure, wrote a
// line at most, and looked like a job that had done its work; others would have said that they failed and never that they
// work again. A job is broken by taking a table away, so the reason checked here is what the database itself answered.
// The table of cases is complete by its type: a job added to the counted ones does not compile without a case.
import { expect, test } from 'bun:test'
import { getTableName } from 'drizzle-orm'
import {
  COUNTED_DAEMON_JOB_KEYS,
  DEFAULT_CONFIG,
  type Config,
  type CountedDaemonJobKey,
  type FailingJobKey,
} from '@agent-workflow/shared'
import {
  createPollingDaemonRuntimeHandleFactory,
  createSignalledDaemonRuntimeHandleFactory,
  type PollingDaemonRuntimeHandleFactoryInput,
  type SignalledDaemonRuntimeOwner,
} from '@/bootstrap/daemonProviderRuntimeHandles'
import type { DaemonProviderRuntimeHandleFactory } from '@/bootstrap/daemonProviderRuntimeSession'
import { createHumanGateContinuationWorkerDefinition } from '@/modules/collaboration/composition/committedEvents'
import { runDigitalEmployeeOsCycle } from '@/modules/digital-employee/composition'
import { runEventCenterCycle } from '@/modules/event-center/composition'
import {
  createWebhookSpoolReplay,
  runWebhookSpoolReplayRound,
} from '@/modules/integration/application/webhookSpoolReplay'
import { createScheduledTaskRound } from '@/modules/integration/composition/scheduledTasks'
import { createLocalWebhookDeliverySpool } from '@/modules/integration/infrastructure/local/webhookDeliverySpool'
import { runFusionReconcileRound } from '@/modules/knowledge-evolution/composition/fusion'
import { createMemoryDistillRound } from '@/modules/memory/composition'
import { createHostedWorkspaceCommands } from '@/modules/source-control/infrastructure/crewstation/workspaceCommands'
import {
  createHostedWorkspaceLifecycle,
  hostedWorkspaceLifecycleOwner,
} from '@/modules/source-control/infrastructure/crewstation/workspaceLifecycle'
import { startConfiguredSubmoduleRefreshLoop } from '@/modules/source-control/infrastructure/local/repositoryMirrorAutoRefresh'
import { enforceLimits } from '@/modules/task-execution/composition'
import { runTaskIdleTimeoutSweep } from '@/modules/task-execution/composition/taskIdleTimeout'
import { createHostedExecutionSettler } from '@/modules/task-execution/infrastructure/crewstation/executionSettler'
import { createHostedExecutionStore } from '@/modules/task-execution/infrastructure/crewstation/executionStore'
import { createHostedRecoveryConsumer } from '@/modules/task-execution/infrastructure/crewstation/recoveryConsumer'
import { createHostedRecoveryJournal } from '@/modules/task-execution/infrastructure/crewstation/recoveryJournal'
import { createHostedWorkspaceCommandReconciliation } from '@/modules/task-execution/infrastructure/crewstation/workspaceCommandReconciliation'
import {
  createBackgroundJobOutcomes,
  jobOutcomeReporter,
  type BackgroundJobOutcomes,
} from '@/platform/background/jobOutcomes'
import { startBackupScheduler } from '@/platform/background/providerBackupScheduler'
import { settleBoth } from '@/platform/contracts/closing'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import { createCrewStationRecoveryApi } from '@/platform/crewstation/recovery'
import { startManagedWorkerDefinition } from '@/platform/events/committed/workerDefinitions'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { startWorkerLife } from './helpers/committedEventWorkerLife'
import { lifecycle } from './helpers/daemonLifecycle'
import { eventually } from './helpers/eventually'
import {
  describeEachProviderHttpApplication,
  type OpenedProviderHttpApplication,
} from './helpers/providerHttpApplicationScope'
import { useScopedSpy } from './helpers/scopedSpy'

interface World {
  readonly application: OpenedProviderHttpApplication
  readonly runtime: OpenedProviderHttpApplication['runtime']
  readonly db: PersistenceDb
  readonly outcomes: BackgroundJobOutcomes<FailingJobKey>
  /** What a job needs outside the database: it throws while it is away. */
  readonly standIn: () => void
}

interface RunningJob {
  /** For a job with a pace of its own: do not wait for its next round. */
  nudge?(): unknown
  stop(): Promise<unknown>
}

interface JobCase {
  /** The table that is away, or what the stand-in for something outside the database answers. */
  readonly away: keyof PersistenceTables | { readonly refuses: string }
  /** The piece the failure is counted under, for a job that comes past the outage only inside a piece of its work. */
  readonly piece?: string
  /** The job starts with the table in place: the daemon's own start needs it, or a part of the job that has its turn once a minute. */
  readonly startsFirst?: true
  start(world: World): Promise<RunningJob> | RunningJob
}

const quiet = { info() {}, warn() {} }
const unexpected = (what: string) => async (): Promise<never> => {
  throw new Error(`unexpected ${what}`)
}
const configured = (fields: Partial<Config> = {}) => ({
  read: async (): Promise<Config> => ({ ...DEFAULT_CONFIG, ...fields }),
})

/** What the daemon's session starts and stops, without its session. */
async function started(
  factory: DaemonProviderRuntimeHandleFactory,
  nudge?: () => unknown,
): Promise<RunningJob> {
  const handle = await factory.start(lifecycle)
  return {
    ...(nudge === undefined ? {} : { nudge }),
    async stop() {
      await handle.stop('daemon-shutdown')
      await handle.drain?.()
    },
  }
}

/** A job the session calls at an interval, through the session's own adapter. */
const polled =
  (
    id: CountedDaemonJobKey,
    of: (
      world: World,
    ) => Pick<PollingDaemonRuntimeHandleFactoryInput<FailingJobKey>, 'run' | 'beforeStart'>,
  ) =>
  (world: World): Promise<RunningJob> =>
    started(
      createPollingDaemonRuntimeHandleFactory<FailingJobKey>({
        id,
        intervalMs: 5,
        runImmediately: true,
        outcomes: world.outcomes,
        onError() {},
        ...of(world),
      }),
    )

/** An owner the hosted deployment brings along, through the session's own adapter. */
const owned =
  (of: (world: World) => SignalledDaemonRuntimeOwner<FailingJobKey>) =>
  (world: World): Promise<RunningJob> =>
    started(createSignalledDaemonRuntimeHandleFactory(of(world), 'daemon-stop', world.outcomes))

/** A job of the run statistics. It counts through the application it was composed in. */
const observed =
  (
    of: (jobs: World['runtime']['observationProjection']) => {
      start(): void
      stop(): Promise<void>
      wake?(): void
    },
    prepare: (jobs: World['runtime']['observationProjection']) => void = () => undefined,
  ) =>
  ({ runtime }: World): RunningJob => {
    prepare(runtime.observationProjection)
    const job = of(runtime.observationProjection)
    job.start()
    return { nudge: () => job.wake?.(), stop: () => job.stop() }
  }

const fence: CrewStationMutationFence = {
  current: () => ({ epoch: 1, leaseId: 'lease', instanceId: 'instance' }),
  assertHeld: async () => undefined,
}
/** The platform is never asked for anything: no row of these cases names a task of it. */
const platform = new Proxy(
  {},
  { get: (_, operation) => unexpected(`platform operation ${String(operation)}`) },
) as Parameters<typeof createHostedWorkspaceCommands>[0]['api']

const CASES: Record<CountedDaemonJobKey, JobCase> = {
  'task-auto-repair': {
    away: 'lifecycleAlerts',
    start: polled('task-auto-repair', ({ runtime }) => ({
      run: runtime.taskExecution.periodicRounds(configured({ autoRepair: { S1: true } }))
        .autoRepair,
    })),
  },
  'task-heartbeat-kill': {
    away: 'nodeRuns',
    start: polled('task-heartbeat-kill', ({ runtime }) => ({
      run: runtime.taskExecution.periodicRounds(configured({ autoKillStalledChild: true }))
        .heartbeatKill,
    })),
  },
  'task-orphan-reconcile': {
    away: 'nodeRuns',
    start: polled('task-orphan-reconcile', ({ runtime }) => {
      const rounds = runtime.taskExecution.periodicRounds(
        configured({ periodicOrphanReconcileMs: 1 }),
      )
      return {
        beforeStart: rounds.startReconcilePeriod,
        run: (_lifecycle, _signal, taskFailed) => rounds.orphanReconcile(taskFailed),
      }
    }),
  },
  'scheduled-tasks': {
    away: 'scheduledTasks',
    start: polled('scheduled-tasks', ({ runtime }) => ({
      run: createScheduledTaskRound({
        operations: runtime.scheduledTasks.operations,
        identityAccess: runtime.scheduledTaskIdentityAccess,
        buildLaunch: runtime.taskExecution.trigger.buildScheduleLaunch,
        configuration: configured(),
      }),
    })),
  },
  'workgroup-room-continuation': {
    away: 'taskExecutionIntents',
    piece: 'task-with-a-message',
    async start(world) {
      const { roomContinuation, persistence } = world.runtime.taskExecutionModules
      // A message was admitted for this task, and its first drive already met the outage.
      await roomContinuation.driveAfterCommit({ taskId: 'task-with-a-message', intentId: 'intent' })
      return await polled('workgroup-room-continuation', () => ({
        run: (_lifecycle, _signal, taskFailed) =>
          roomContinuation.reconcile(persistence.roomWake, taskFailed),
      }))(world)
    },
  },
  'mcp-runtime-tests': {
    away: 'mcpRuntimeTestSessions',
    startsFirst: true,
    async start({ runtime }) {
      const spies = useScopedSpy()
      const armed = spies.spy(globalThis, 'setInterval')
      await runtime.mcpRuntimeTests.startInSession()
      const reconcile = armed.mock.calls.filter((timer) => timer[1] === 60_000).at(-1)?.[0]
      spies.restore()
      if (reconcile === undefined) throw new Error('the reconcile timer is not armed')
      return { nudge: () => reconcile(), stop: () => runtime.mcpRuntimeTests.stop() }
    },
  },
  'webhook-terminal-control': {
    away: 'webhookMrControlEffects',
    start({ runtime: { webhookTerminalControl } }) {
      webhookTerminalControl.resume()
      return {
        nudge: () => webhookTerminalControl.wake(),
        stop: () => webhookTerminalControl.stop(),
      }
    },
  },
  'human-gate-continuation': {
    away: 'taskExecutionIntents',
    start({ runtime, outcomes }) {
      const { intents } = runtime.taskExecutionModules.persistence
      const worker = createHumanGateContinuationWorkerDefinition({
        listPending: () => intents.listPendingGateContinuations(),
        drive: runtime.driveHumanGateContinuation,
        rounds: jobOutcomeReporter(outcomes, 'human-gate-continuation'),
        reconcileMs: 5,
      })
      return startManagedWorkerDefinition(worker.definition, 'every-job')
    },
  },
  'committed-event-dispatcher': {
    away: 'committedEventDeliveries',
    start: ({ db, outcomes }) =>
      startWorkerLife(db, {
        generation: 'every-job',
        maxAttempts: 3,
        rounds: jobOutcomeReporter(outcomes, 'committed-event-dispatcher'),
      }),
  },
  'memory-distill': {
    away: 'memoryDistillJobs',
    start: polled('memory-distill', ({ runtime }) => {
      const round = createMemoryDistillRound({
        configuration: configured(),
        worker: runtime.memory.distillWorker,
      })
      return { run: (_lifecycle, signal) => round(signal) }
    }),
  },
  'digital-employee-os': {
    away: 'employeeChannels',
    start: polled('digital-employee-os', ({ runtime }) => ({
      async run() {
        await runDigitalEmployeeOsCycle({
          runtime: runtime.digitalEmployee.runtime.worker,
          log: quiet,
        })
      },
    })),
  },
  'event-center': {
    away: 'observerActivations',
    start: polled('event-center', ({ runtime }) => ({
      run: (_lifecycle, _signal, notReceived) =>
        runEventCenterCycle({
          worker: runtime.eventCenter.worker,
          sources: runtime.eventSources,
          notReceived,
          log: quiet,
        }),
    })),
  },
  'webhook-spool-replay': {
    away: { refuses: 'the directory of waiting deliveries cannot be read' },
    start: polled('webhook-spool-replay', ({ application, standIn }) => {
      const replay = createWebhookSpoolReplay({
        spool: createLocalWebhookDeliverySpool(application.appHome, {
          mkdir: unexpected('new directory'),
          open: unexpected('open file'),
          readdir: async () => {
            standIn()
            return []
          },
          readFile: unexpected('read file'),
          rename: unexpected('rename'),
          rm: unexpected('removal'),
        }),
        endpoints: { get: unexpected('endpoint') },
        receiver: null,
        work: openApplicationWork(),
      })
      return {
        run: (_lifecycle, _signal, deliveryFailed) =>
          runWebhookSpoolReplayRound(replay, deliveryFailed, quiet),
      }
    }),
  },
  'fusion-reconcile': {
    away: 'fusions',
    start: polled('fusion-reconcile', ({ runtime }) => ({
      run: (_lifecycle, _signal, fusionFailed) =>
        runFusionReconcileRound({ operations: runtime.fusion }, fusionFailed, quiet),
    })),
  },
  'resource-limits': {
    away: 'tasks',
    start: polled('resource-limits', ({ runtime }) => ({
      async run(_lifecycle, _signal, taskFailed) {
        await enforceLimits(runtime.resourceLimits, taskFailed)
      },
    })),
  },
  'task-idle-timeout': {
    away: 'tasks',
    start: polled('task-idle-timeout', ({ runtime }) => ({
      async run(_lifecycle, _signal, taskFailed) {
        await runTaskIdleTimeoutSweep(
          runtime.taskIdleTimeout,
          { enabled: true, idleHours: 24 },
          taskFailed,
        )
      },
    })),
  },
  'scheduled-backup': {
    away: { refuses: 'no space left for a backup' },
    start({ outcomes, standIn }) {
      const scheduler = startBackupScheduler({
        createScheduledBackup: async () => standIn(),
        intervalMs: 5,
        outcomes: jobOutcomeReporter(outcomes, 'scheduled-backup'),
        recordedFailures: async () => null,
      })
      return {
        async stop() {
          scheduler.stop()
          await scheduler.awaitIdle()
        },
      }
    },
  },
  'submodule-refresh': {
    away: 'cachedRepos',
    async start({ application, outcomes }) {
      const ticker = await startConfiguredSubmoduleRefreshLoop(
        application.core.repositoryWorkspaceStore,
        configured(),
        jobOutcomeReporter(outcomes, 'submodule-refresh'),
        5,
        application.appHome,
      )
      return {
        async stop() {
          ticker.stop()
          await ticker.awaitIdle()
        },
      }
    },
  },
  'review-experiments': {
    away: 'reviewChecks',
    start: polled('review-experiments', ({ runtime }) => ({
      run: () =>
        settleBoth(
          () => runtime.reviewChecks.tick(),
          () => runtime.workflowEvaluations.tick(),
        ),
    })),
  },
  'process-insight': {
    away: 'observationInsightAnalyses',
    start: polled('process-insight', ({ runtime }) => ({
      run: (_lifecycle, signal) => runtime.processInsights.tick(signal),
    })),
  },
  'development-wake': {
    away: 'developmentDeferredWakes',
    start: polled('development-wake', ({ runtime }) => {
      const { startPeriod, run } = runtime.developmentAutomationModules.wakeRounds
      return { beforeStart: startPeriod, run }
    }),
  },
  'observation-projection': {
    away: 'observationProjectionState',
    start: observed((jobs) => jobs.executionJobs.projection),
  },
  'observation-backfill': {
    away: 'observationProjectionState',
    start: observed((jobs) => jobs.executionJobs.backfill),
  },
  'observation-retention': {
    away: 'observationProjectionState',
    start: observed((jobs) => jobs.executionJobs.retention),
  },
  'observation-statistic-jobs': {
    away: 'observationStatisticJobs',
    // It begins with dropping old jobs, which it does once a minute. An outage met there is over at the next minute:
    // rfc633-projection-statistic-jobs.test.ts.
    startsFirst: true,
    async start(world) {
      jobOutcomeReporter(world.outcomes, 'observation-statistic-jobs').failed(new Error('not yet'))
      const running = observed((jobs) => jobs.executionJobs.statisticJobs)(world)
      const failing = async () => world.outcomes.failing()
      await eventually(failing, (entries) => entries.length === 0, { what: 'its first round' })
      return running
    },
  },
  'observation-hint-merger': {
    away: 'observationUnits',
    // It writes nothing until somebody said that a task moved.
    start: observed(
      (jobs) => jobs.instanceJobs.hintMerger,
      (jobs) => jobs.factChanges.changed({ taskIds: ['task-that-moved'], urgency: 'transition' }),
    ),
  },
  'observation-version-poller': {
    away: 'observationProjectionState',
    start: observed((jobs) => jobs.instanceJobs.versionPoller),
  },
  'hosted-execution-settlement': {
    away: 'hostedExecutionBindings',
    start: owned(({ db }) => ({
      id: 'hosted-execution-settlement',
      run: createHostedExecutionSettler({
        db,
        store: createHostedExecutionStore({ db, fence }),
        executions: new Proxy(
          {} as Parameters<typeof createHostedExecutionSettler>[0]['executions'],
          {
            get: (_, operation) => unexpected(`execution operation ${String(operation)}`),
          },
        ),
        fence,
        log: quiet,
        intervalMs: 5,
      }).run,
    })),
  },
  'hosted-workspace-command-reconciliation': {
    away: 'hostedWorkspaceCommands',
    async start({ db, outcomes }) {
      const reconciliation = createSignalledDaemonRuntimeHandleFactory<FailingJobKey>(
        createHostedWorkspaceCommandReconciliation({
          commands: createHostedWorkspaceCommands({
            db,
            fence,
            api: platform,
            workspaces: { ensure: unexpected('workspace') },
          }),
          log: quiet,
        }),
        'daemon-stop',
        outcomes,
      )
      // Its minute between two passes cannot be set, but every start makes one at once.
      const onePass = async () => await (await started(reconciliation)).stop()
      return { nudge: onePass, stop: async () => undefined }
    },
  },
  'hosted-workspace-lifecycle': {
    away: 'hostedTaskWorkspaces',
    start: owned(({ db }) =>
      hostedWorkspaceLifecycleOwner(
        createHostedWorkspaceLifecycle({
          db,
          api: platform,
          fence,
          workspaces: { close: unexpected('close'), superseded: unexpected('question') },
          commands: { hasUnsettledCommands: unexpected('question') },
          activity: { activeVolumeOwners: unexpected('question') },
          held: () => false,
        }),
        { intervalMs: 5, log: quiet },
      ),
    ),
  },
  'hosted-recovery-requests': {
    away: 'hostedRecoveryRequests',
    start: polled('hosted-recovery-requests', ({ db }) => ({
      run: createHostedRecoveryConsumer({
        recovery: createCrewStationRecoveryApi({
          api: {
            get: unexpected('read'),
            // Nobody asks for a recovery.
            post: async <T>() => null as T,
            stream: () => {
              throw new Error('unexpected stream')
            },
          },
          fence,
        }),
        api: platform,
        journal: createHostedRecoveryJournal({ db, fence }),
        business: {
          ownerTask: unexpected('owner'),
          requester: unexpected('requester'),
          assertManualExecutionAllowed: unexpected('question'),
          taskStatus: unexpected('status'),
          resumeTask: unexpected('resume'),
        },
        log: quiet,
      }).tick,
    })),
  },
}

describeEachProviderHttpApplication(
  'RFC-747: every counted job says that it fails, and that it works again',
  { token: 'a'.repeat(64), opencodeVersion: null, dbVersion: 1, tempPrefix: 'aw-rfc747-jobs-' },
  (scope) => {
    test.each(COUNTED_DAEMON_JOB_KEYS)(
      '%s',
      async (job) => {
        const { away, piece, startsFirst, start } = CASES[job]
        const outcomes = createBackgroundJobOutcomes<FailingJobKey>({ now: Date.now })
        const application = await scope.open({ jobOutcomes: outcomes })
        const { db } = scope.harness
        const table = typeof away === 'string' ? getTableName(tablesOf(db)[away]) : null
        const words = typeof away === 'string' ? table! : away.refuses
        let gone = false
        const goes = async () => {
          if (table !== null)
            await scope.harness.executeFixtureDdl(`ALTER TABLE ${table} RENAME TO ${table}_away`)
          gone = true
        }
        const comesBack = async () => {
          if (!gone) return
          if (table !== null)
            await scope.harness.executeFixtureDdl(`ALTER TABLE ${table}_away RENAME TO ${table}`)
          gone = false
        }
        let running: RunningJob | undefined
        const until = (accept: (failing: ReturnType<typeof outcomes.failing>) => boolean) =>
          eventually(
            async () => {
              await running?.nudge?.()
              return outcomes.failing()
            },
            accept,
            { timeoutMs: 20_000, what: job },
          )
        try {
          if (startsFirst !== true) await goes()
          running = await start({
            application,
            runtime: application.runtime,
            db,
            outcomes,
            standIn: () => {
              if (gone) throw new Error(words)
            },
          })
          if (startsFirst === true) await goes()

          const failing = await until((entries) => entries.some(({ failures }) => failures >= 2))
          expect(failing.map((entry) => [entry.job, entry.piece])).toEqual([[job, piece]])
          // The words of the database, not the statement it was given.
          const { message } = failing[0]!.reason!
          expect(message).toContain(words)
          expect(message).not.toContain('Failed query')

          await comesBack()
          expect(await until((entries) => entries.length === 0)).toEqual([])
        } finally {
          await comesBack()
          await running?.stop()
        }
      },
      60_000,
    )
  },
)
