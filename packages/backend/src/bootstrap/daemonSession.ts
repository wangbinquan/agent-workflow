import { composeTaskExecutionParticipantBindings } from './crossContextClosure'
import { selectedSqlitePath } from '@/platform/persistence/databaseProviderRuntime'
// RFC-391 — the sole daemon session graph and lifecycle composition.
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { deploymentSelectionsOf } from './deploymentSelections'
import { composeDaemonApplication, type DaemonApplicationRuntime } from './daemonApplication'
import { DAEMON_SESSION_ADAPTERS, type DaemonSessionAdapter } from './daemonSessionAdapters'
import type {
  DaemonProviderSessionComposeInput,
  ComposedDaemonProviderSession,
} from './daemonSessionInput'
import {
  createTaskExecutionShutdownController,
  gracefulShutdown,
} from '@/modules/task-execution/composition'
import { composeDaemonLifecycle, type DaemonLifecycle } from '@/bootstrap/daemonLifecycleProgram'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { ExecutionAuthorityPort } from '@/modules/system-operations/public/participants'
import { createProviderSessionHttpAdmission } from '@/modules/system-operations/composition'
import type { ApplicationWorkControl } from '@/platform/contracts/applicationWork'
import { runUncountedWrites, type LiveWriteHorizon } from '@/platform/persistence/liveWriteHorizon'
import type { DatabaseWriteFence } from '@/platform/persistence/databaseProviderRuntime'
import { createLogger } from '@/platform/logging/logger'

// RFC-366: the stored budget may carry only the RFC-044 pair; the resolver is the
// single place the newer per-source caps get their defaults.
import {
  DAEMON_SHUTDOWN_ABORT_REASON,
  resolveSourceContextBudget,
  type ObservationWsMessage,
} from '@agent-workflow/shared'
import type { createComposedApp } from '@/bootstrap/httpApplication'
import { reconcileRunningFusions } from '@/modules/knowledge-evolution/composition/fusion'
import { DAEMON_GENERATION } from '@/platform/execution/daemonGeneration'
import { runTaskIdleTimeoutSweep } from '@/modules/task-execution/composition/taskIdleTimeout'
import { startBatchImportGc } from '@/modules/source-control/composition'
import type { MaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { startBackupScheduler } from '@/platform/background/providerBackupScheduler'
import type { ObservationRealtimeTopic } from '@/modules/runtime-management/composition'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { Paths } from '@/platform/configuration/installationPaths'
import type { buildWebSocketAdapter } from '@/platform/websocket/server'
import {
  DAEMON_CADENCE,
  effectiveDigitalEmployeeOsCadenceMs,
} from '@/platform/background/daemonCadence'
import { createMaintenanceService } from '@/platform/background/maintenanceService'
import { runEventCenterCycle } from '@/modules/event-center/composition'
import { runDigitalEmployeeOsCycle } from '@/modules/digital-employee/composition'
import {
  createTaskLifecycleDurableConsumerDefinitions,
  taskLifecycleCommittedEventCodec,
} from '@/modules/task-execution/composition/committedEvents'
import {
  combineCommittedEventCodecRegistries,
  createCommittedEventDispatcher,
} from '@/platform/events/committed/dispatcherWorker'
import {
  createCollaborationDurableConsumerDefinitions,
  createCollaborationWsProjector,
  createCollaborationCommittedEventProjection,
  collaborationCommittedEventCodec,
  createHumanGateContinuationWorkerDefinition,
} from '@/modules/collaboration/composition/committedEvents'
import { createAfterCommitEventPump } from '@/platform/events/committed/afterCommitEventPump'
import { createCommittedEventDeliveryPersistence } from '@/platform/events/committed/deliveryPersistence'
import { createCommittedEventProjectionLedger } from '@/platform/events/committed/types'
import {
  createCommittedEventDispatcherWorkerDefinition,
  startManagedWorkerDefinition,
} from '@/platform/events/committed/workerDefinitions'
import { attachAfterCommitEventPump } from '@/platform/events/committed/runtime'
import { fileSnapshotTrackerOf } from '@/platform/persistence/sessionTables'
import {
  composeDatabaseMigrationModule,
  createFileDatabaseConfiguration,
} from '@/modules/system-operations/composition/databaseMigration'
import {
  createDaemonProviderRuntimeSession,
  type DaemonProviderCloseParticipant,
  type DaemonProviderRuntimeHandleFactory,
} from '@/bootstrap/daemonProviderRuntimeSession'
import {
  createLazyPausableDaemonRuntimeServiceBindings,
  createManagedWorkerRuntimeHandleFactory,
  createPollingDaemonRuntimeHandleFactory,
  createSignalledDaemonRuntimeHandleFactory,
  createStartStopDaemonRuntimeHandleFactory,
} from '@/bootstrap/daemonProviderRuntimeHandles'
import { MAINTENANCE_WORKER_ENTRY } from '@/bootstrap/maintenanceWorkerEntries'
import { startMaintenanceWorkerSupervisor } from '@/platform/background/maintenanceWorkerSupervisor'
import { createHumanGateTerminalSweepCommand } from '@/modules/collaboration/composition'
import {
  enforceLimits,
  publishLifecycleAlert,
  publishLifecycleAlertResolved,
  type TasksListRealtimeTopic,
} from '@/modules/task-execution/composition'
import type { MaintenanceWorkerDelta } from '@/platform/background/maintenanceProtocol'
import { createScheduledTaskRound } from '@/modules/integration/composition/scheduledTasks'

interface DaemonProviderRuntimeComposition {
  readonly provider: DatabaseProvider
  readonly generationId: string
  readonly app: Pick<ReturnType<typeof createComposedApp>, 'fetch'>
  readonly webSocket: ReturnType<typeof buildWebSocketAdapter>
  /** RFC-712: the application's work admission — the session's third admission pair. */
  readonly applicationWork: ApplicationWorkControl
  readonly lifecycle: DaemonLifecycle
  readonly readyOnResume?: boolean
  readonly shutdownIdentity: () => void | Promise<void>
  readonly closeProvider: () => void | Promise<void>
  /** RFC-714: the provider runtime's write fence (SQLite) and live-write horizon. */
  readonly writeFence: Pick<DatabaseWriteFence, 'engage' | 'release'>
  readonly liveWriteHorizon: Pick<LiveWriteHorizon, 'startServing' | 'onWindowClosed'>
  /** RFC-370 v2 §3.2 — background handles start when this authority is first active (RFC-433: always stated). */
  readonly execution: {
    readonly authority: Pick<ExecutionAuthorityPort, 'current' | 'whenActive'>
    readonly onActivationFailure: (error: unknown) => void
  }
}

const taskRoundLog = createLogger('task-execution.provider-background')

/** RFC-737: a job of one periodic task round; the log line of a failed round keeps the name it had before. */
function createTaskRoundFactory(job: {
  readonly id: string
  readonly intervalMs: number
  readonly round: string
  readonly beforeStart?: () => void
  readonly run: () => Promise<void>
}): DaemonProviderRuntimeHandleFactory {
  return createPollingDaemonRuntimeHandleFactory({
    id: job.id,
    intervalMs: job.intervalMs,
    finishRoundBeforeStop: true,
    ...(job.beforeStart === undefined ? {} : { beforeStart: job.beforeStart }),
    run: () => job.run(),
    onError(error) {
      taskRoundLog.warn(`${job.round} tick failed`, {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
}

/**
 * RFC-370 v2 §3.2 — the deployment's authority gates the background set. RFC-433: every deployment states one; the
 * standalone authority is always active, so the gate hands each factory back unchanged (`startOnExecutionActive`).
 */
function executionActivationOf(
  input: Pick<
    DaemonProviderSessionComposeInput,
    'executionAuthority' | 'onExecutionActivationFailure'
  >,
): Pick<DaemonProviderRuntimeComposition, 'execution'> {
  const authority = input.executionAuthority
  const onActivationFailure =
    input.onExecutionActivationFailure ??
    ((error: unknown) => {
      throw error
    })
  return { execution: { authority, onActivationFailure } }
}

/** Join one provider's already-composed application and background lifetimes. */
async function _createComposedDaemonProviderRuntimeSession(
  input: DaemonProviderRuntimeComposition,
) {
  const httpAdmission = createProviderSessionHttpAdmission()
  return await createDaemonProviderRuntimeSession({
    provider: input.provider,
    generationId: input.generationId,
    runtime: Object.freeze({
      fetch: (request: Request) =>
        httpAdmission.run(request, async () => await input.app.fetch(request)),
      tryUpgrade: input.webSocket.tryUpgrade,
      websocketHandlers: input.webSocket.handlers,
    }),
    admission: Object.freeze({
      ...httpAdmission.lifecycle,
      closeWebSocketAdmission: input.webSocket.admission.close,
      openWebSocketAdmission: input.webSocket.admission.open,
    }),
    applicationWork: input.applicationWork,
    ...input.lifecycle.sessionOptions(input.execution),
    readyOnResume: input.readyOnResume,
    shutdownIdentity: input.shutdownIdentity,
    closeProvider: input.closeProvider,
    writeFence: input.writeFence,
    liveWriteHorizon: input.liveWriteHorizon,
  })
}

export async function composeDaemonSession(
  composeInput: DaemonProviderSessionComposeInput,
): Promise<ComposedDaemonProviderSession> {
  const input = composeInput
  const adapter = DAEMON_SESSION_ADAPTERS[input.provider.provider] as DaemonSessionAdapter
  if (input.requiredProvider !== null && input.requiredProvider !== input.provider.provider)
    throw new Error('hosted-deployment-requires-postgresql')
  const db = adapter.open(input.provider, input.migrationsFolder)
  // RFC-714: this session's composition, boot steps and recovery never count as live writes; its `resume` starts
  // serving. Held here, not in the runtime: a process that composes no session (the CLI) counts every write.
  // After the open (it writes nothing; RFC-370 V9 keeps it the first effect after the deployment check), before
  // any boot step.
  input.provider.liveWriteHorizon.holdUntilServing()
  // RFC-714: read once before any boot step — whether this generation is a moved-in target still inside its rollback
  // window (the maintenance service and the provider-switch controller follow it).
  await input.provider.primeRollbackWindow()
  const liveWriteHorizon = input.provider.liveWriteHorizon
  const activeDbPath = selectedSqlitePath(input.provider, Paths.db)
  input.log.info('db ready', {
    provider: input.provider.provider,
    path: activeDbPath,
    dbVersion: input.dbVersion,
  })
  const databaseMigration = composeDatabaseMigrationModule({
    contract: getLogicalSchemaContract(),
    schemaHistory: persistenceSchemaBinding.history,
    admission: input.migrationAdmission,
    sqlitePath: activeDbPath,
    operationsRoot: Paths.databaseMigrationsDir,
    generationPointerPath: Paths.databaseGenerationPointer,
    configuration: createFileDatabaseConfiguration(Paths.config),
    // RFC-539: the safety backup's snapshots count on this session's own database, so its WAL checkpoint skips.
    fileSnapshots: fileSnapshotTrackerOf(db),
    executionMode: 'background',
    // RFC-714: a committed finalize closes this composition's rollback window.
    onFinalized: () => liveWriteHorizon.closeWindow('finalized'),
    onBackgroundFailure({ operationId, error }) {
      input.log.error('database migration background operation failed', {
        operationId,
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })

  const application = await composeDaemonApplication(
    {
      ...deploymentSelectionsOf(input),
      requiredProvider: input.requiredProvider,
      deploymentKind: input.deploymentKind,
      frontendMarker: input.frontendMarker,
      provider: input.provider,
      db,
      config: input.config,
      log: input.log,
      dbPath: activeDbPath,
      taskLaunchConfiguration: input.taskLaunchConfiguration,
      daemonRuntime: input.daemonRuntime,
      daemonStartupLease: input.lock,
      token: input.token,
      oidcLoginFlows: input.oidcLoginFlows,
      appHome: Paths.root,
      digitalEmployeeTypePackageDriftPolicy: input.digitalEmployeeTypePackageDriftPolicy,
      configPath: Paths.config,
      lockPath: Paths.lock,
      sourceWriteWindow: input.sourceWriteWindow,
      databaseMigration,
      dbVersion: input.dbVersion,
      maintenanceStatus: () => maintenanceService.status(),
    },
    { kind: 'daemon' },
  )
  const runtime = application.runtime
  const intentModules = runtime.intentModules
  const intentQueuedResumption = intentModules.queuedResumption

  const maintenanceConfiguration = await input.configuration.read()
  const maintenanceAdapter = adapter.maintenance({
    config: input.config,
    db,
    dbPath: activeDbPath,
    migrationsFolder: input.migrationsFolder,
    generationId: input.provider.generation.payload.generationId,
  })
  const maintenanceService: ReturnType<typeof createMaintenanceService> = createMaintenanceService({
    provider: maintenanceAdapter.provider,
    fileSnapshotInFlight: maintenanceAdapter.fileSnapshotInFlight,
    openAdmissionStore: maintenanceAdapter.openAdmissionStore,
    startSupervisor: (current, handlers) =>
      startMaintenanceWorkerSupervisor({
        workerEntry: MAINTENANCE_WORKER_ENTRY,
        appHome: Paths.root,
        databaseInit: maintenanceAdapter.databaseInit(current),
        effectsBootstrap: input.maintenanceEffectsBootstrap,
        ...handlers,
      }),
    appHome: Paths.root,
    configApplied: input.applicationConfiguration.listeners,
    loadConfig: () => maintenanceConfiguration,
    payloadSources: Object.freeze({
      // RFC-710: the profile's lease table (the host state): the candidate of a provider switch sees the source's leases.
      activeTaskIds: () =>
        snapshotMaintenanceTaskIds(
          runtime.taskExecutionModules.activeTaskIds,
          input.hostState.materializingSpaces,
        ),
      activeIntentApplyJournalIds: intentModules.maintenance.activeApplyJournalIds,
      activeResourceBundleApplyIds: runtime.resourcePackageActivity.activeApplyIds,
      bootIntentTurnIds: intentModules.maintenance.bootTurnIds,
    }),
    onLifecycleDelta(delta) {
      // RFC-671: on the application's tasks-list topic, through the frame writers its repairs' notices use.
      relayLifecycleAlertDelta(delta, application.realtimeTopics.tasksList)
      // RFC-633 §2.3: the Worker's alert writer has no sink of its own; the daemon hears its
      // opened, promoted and resolved alerts here and tells the statistics projection.
      const alertTaskIds = [...delta.alerts.map((alert) => alert.taskId), ...delta.resolvedTaskIds]
      if (alertTaskIds.length > 0)
        runtime.observationProjection.factChanges.changed({ taskIds: alertTaskIds })
    },
    onIntentQueued(sessionIds) {
      intentQueuedResumption.enqueue(sessionIds)
    },
    // RFC-714: no maintenance while a moved-in generation's rollback window is open.
    rollbackWindow: liveWriteHorizon,
  })

  const maintenanceBindings = createLazyPausableDaemonRuntimeServiceBindings({
    start: () => maintenanceService.start(),
    runtimeId: 'maintenance',
    closeParticipantId: 'maintenance-final-close',
    service: maintenanceService,
  })
  // RFC-370 — the service's first start recovers boot sessions, which writes.
  // Binding it lazily keeps that out of composition: a hosted standby instance
  // starts it when its activation-gated runtime handle starts, as it does for
  // every other background owner (an eager pause runs the recovery at boot and
  // fails there without the execution lease). The start runs the same
  // start → pause → resume sequence the eager binding ran, only later.
  const mcpRuntimeBindings = createLazyPausableDaemonRuntimeServiceBindings({
    runtimeId: 'mcp-runtime-tests',
    closeParticipantId: 'mcp-runtime-tests-final-close',
    start: async () => {
      await runtime.mcpRuntimeTests.pause()
      await runtime.mcpRuntimeTests.resume()
    },
    service: {
      // RFC-713: a provider switch's pause waits for every aborted turn (no own 30 s cap); the switch's pause budget
      // bounds it. A shutdown keeps the 30 s cap.
      pause: (reason) =>
        runtime.mcpRuntimeTests.pause(reason === 'daemon-shutdown' ? undefined : null),
      resume: () => runtime.mcpRuntimeTests.resume(),
      stop: () => runtime.mcpRuntimeTests.stop(),
    },
  })
  const taskExecutionBindings = createLazyPausableDaemonRuntimeServiceBindings({
    runtimeId: 'task-execution',
    closeParticipantId: 'task-execution-final-close',
    service: runtime.taskExecution.background,
    start: () => runtime.taskExecution.background.start(input.configuration),
  })
  // RFC-737: the periodic task work, one job each. A round may start, resume or wait for a task, so on every stop but a
  // shutdown's it ends before the task drivers stop.
  const taskRounds = runtime.taskExecution.periodicRounds(input.configuration)
  const taskAutoRepairFactory = createTaskRoundFactory({
    id: 'task-auto-repair',
    intervalMs: DAEMON_CADENCE.autoRepair,
    round: 'auto-repair',
    run: taskRounds.autoRepair,
  })
  const taskHeartbeatKillFactory = createTaskRoundFactory({
    id: 'task-heartbeat-kill',
    intervalMs: DAEMON_CADENCE.autoKill,
    round: 'heartbeat-kill',
    run: taskRounds.heartbeatKill,
  })
  const taskOrphanReconcileFactory = createTaskRoundFactory({
    id: 'task-orphan-reconcile',
    intervalMs: DAEMON_CADENCE.orphanReconcileSupervisory,
    round: 'orphan-reconcile',
    beforeStart: taskRounds.startReconcilePeriod,
    run: taskRounds.orphanReconcile,
  })
  const scheduledTasksFactory = createTaskRoundFactory({
    id: 'scheduled-tasks',
    intervalMs: DAEMON_CADENCE.scheduledTasks,
    round: 'scheduled-task',
    run: createScheduledTaskRound({
      operations: runtime.scheduledTasks.operations,
      identityAccess: runtime.scheduledTaskIdentityAccess,
      buildLaunch: runtime.taskExecution.trigger.buildScheduleLaunch,
      configuration: input.configuration,
    }),
  })
  const roomContinuationFactory = createTaskRoundFactory({
    id: 'workgroup-room-continuation',
    intervalMs: DAEMON_CADENCE.workgroupRoomContinuation,
    round: 'room-continuation',
    run: () =>
      runtime.taskExecutionModules.roomContinuation.reconcile(
        runtime.taskExecutionModules.persistence.roomWake,
      ),
  })
  // Only a hosted deployment has a platform that asks for tasks to be recovered.
  const recoveryRequests = runtime.taskExecution.recoveryRequests
  const recoveryRequestsFactories =
    recoveryRequests === null
      ? []
      : [
          createTaskRoundFactory({
            id: 'hosted-recovery-requests',
            intervalMs: DAEMON_CADENCE.hostedRecoveryRequests,
            round: 'hosted-recovery',
            run: recoveryRequests.tick,
          }),
        ]

  // RFC-654: the pending continuations are Task Execution's intents; its intent persistence lists them for the worker.
  const taskExecutionIntents = runtime.taskExecutionModules.persistence.intents
  const humanGateWorker = createHumanGateContinuationWorkerDefinition({
    artifacts: input.humanGateArtifactRecovery,
    listPending: () => taskExecutionIntents.listPendingGateContinuations(),
    drive: runtime.driveHumanGateContinuation,
    onError(continuation) {
      input.log.warn('pending human-gate continuation drive failed', {
        taskId: continuation.taskId,
        continuationRef: continuation.continuationRef,
        error:
          continuation.error instanceof Error
            ? continuation.error.message
            : String(continuation.error),
      })
    },
  })
  const humanGateRuntimeFactory = createManagedWorkerRuntimeHandleFactory({
    id: 'human-gate-continuation',
    stopReason: 'provider-session-paused',
    start() {
      const worker = startManagedWorkerDefinition(humanGateWorker.definition, DAEMON_GENERATION)
      void worker.done.catch((error) => {
        input.log.error('human-gate continuation worker stopped unexpectedly', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      return worker
    },
  })

  const committedEventCodecs = combineCommittedEventCodecRegistries(
    taskLifecycleCommittedEventCodec,
    collaborationCommittedEventCodec,
  )
  // RFC-482 / RFC-485: one set of task-execution factory references for the collaboration projection and terminal sweep.
  const taskExecutionParticipants = composeTaskExecutionParticipantBindings(
    runtime.taskExecutionModules.executionPermits,
    runtime.taskExecutionModules.terminalWorkspacePrune,
    runtime.taskExecutionModules.reviewMutationQueue,
    input.workspaceGitOperations,
  )
  // RFC-669: the collaboration projector publishes on the application's task topic, as its lifecycle projector does.
  const committedEventProjectors = [
    runtime.taskExecution.lifecycleProjector,
    createCollaborationWsProjector(
      createCollaborationCommittedEventProjection(db, taskExecutionParticipants),
      application.realtimeTopics.task,
    ),
  ]
  const committedEventProjectionLedger = createCommittedEventProjectionLedger()
  const committedEventPersistence = createCommittedEventDeliveryPersistence(db)
  const terminalSweep = createHumanGateTerminalSweepCommand(db, taskExecutionParticipants)
  // RFC-633 §2.3 / §5.2: the run statistics projection. Its two durable consumers (one per producer, created by the
  // producer's own factory) mark the event's tasks in a transaction of their own, then wake the drain loop.
  const observationProjection = runtime.observationProjection
  const observationProjectionJob = observationJobById(
    observationProjection.executionJobs,
    'observation-projection',
  )
  const markStatistics = async (
    taskIds: readonly string[],
    urgency: 'transition' | 'live',
  ): Promise<void> => {
    await databaseSessionFor(db).transaction(
      async (tx) => await observationProjection.marks.markTasksInTx(tx, taskIds, urgency),
    )
    observationProjectionJob.wake?.()
  }
  const committedEventDispatcher = createCommittedEventDispatcher({
    persistence: committedEventPersistence,
    workerId: `committed-events-${DAEMON_GENERATION}`,
    codecs: committedEventCodecs,
    consumers: [
      ...createTaskLifecycleDurableConsumerDefinitions({
        isProductionTask: runtime.reviewRuns.production,
        events: runtime.eventCenter.commands,
        async closeTerminalGates(taskId, status) {
          await terminalSweep.run({ taskId, cause: `task-${status}` })
        },
        async notifyChildBudget(taskId, status) {
          // RFC-533: the session's own child-task budget.
          runtime.taskExecutionModules.childTaskBudget.notifyStatus(taskId, status)
        },
        async notifyExecutionWatch(taskId, status) {
          // RFC-535: the session's own terminal watch.
          runtime.taskExecutionModules.terminalWatch.notify(taskId, status)
        },
        async nudgeWorkspacePrune(taskId) {
          if (runtime.taskExecutionModules.isTaskActive(taskId)) return
          await runtime.workspaceMaintenance.finalizeClaimedWorkspace(taskId)
        },
        async enqueueTaskRunDistill(taskId) {
          await runtime.memory.distillCommands.enqueue({
            sourceKind: 'task-run',
            sourceEventId: taskId,
            taskId,
          })
        },
        markStatistics,
      }),
      ...createCollaborationDurableConsumerDefinitions({
        events: runtime.eventCenter.commands,
        nudgeContinuation: humanGateWorker.nudge,
        async enqueueReviewDistill(request) {
          await runtime.memory.distillCommands.enqueue({
            sourceKind: 'review',
            sourceEventId: request.sourceEventId,
            taskId: request.taskId,
          })
        },
        markStatistics,
      }),
      ...committedEventProjectors,
    ],
    projectionLedger: committedEventProjectionLedger,
    async maxAttempts() {
      const current = await input.configuration.read()
      return 1 + current.defaultNodeRetries + current.sessionRestartBudget
    },
  })
  const committedEventWorker = createCommittedEventDispatcherWorkerDefinition({
    dispatcher: committedEventDispatcher,
  })
  const committedEventRuntimeFactory = createManagedWorkerRuntimeHandleFactory({
    id: 'committed-event-dispatcher',
    stopReason: 'provider-session-paused',
    start() {
      const worker = startManagedWorkerDefinition(
        committedEventWorker.definition,
        DAEMON_GENERATION,
      )
      void worker.done.catch((error) => {
        input.log.error('committed-event dispatcher stopped unexpectedly', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      return worker
    },
  })
  const committedEventPump = createAfterCommitEventPump({
    persistence: committedEventPersistence,
    codecs: committedEventCodecs,
    projectors: committedEventProjectors,
    projectionLedger: committedEventProjectionLedger,
    nudgeDispatcher: committedEventWorker.nudge,
  })
  const afterCommitPumpFactory: DaemonProviderRuntimeHandleFactory = Object.freeze({
    id: 'after-commit-event-pump',
    start() {
      // RFC-537: the session's pump rides on its own database (the writers publish on the database they committed to).
      const detachPump = attachAfterCommitEventPump(db, committedEventPump)
      let stopped = false
      return Object.freeze({
        stop() {
          if (stopped) return
          stopped = true
          detachPump()
        },
        async drain() {
          if (!stopped) throw new Error('after-commit-event-pump-drain-before-stop')
          await committedEventPump.awaitDrained()
        },
      })
    },
  })

  // RFC-366: the ONE ambient provider the distill path needs. The admission gate
  // runs inside `enqueueDistillJob`, which is reached from clarify / review /
  // feedback / the two execution-end triggers, none of which have a config path
  // to thread. Re-reading here means a settings edit gates the very next event
  // instead of the next daemon restart (D10). A broken config file falls back to
  // the defaults (manual-only, every source on) rather than silently admitting
  // everything.
  //
  // RFC-366 T6/T8 (2026-09-22): this also carries RFC-050's `memoryDistillLang`
  // as `DistillPolicy.outputLang`. It used to be a second provider with its own
  // setter and its own live configuration read, registered in the common
  // compositions — four registration sites for two knobs that are read at the
  // same instant, from the same file, by the same function. One provider now.
  const memoryDistillRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'memory-distill',
    intervalMs: 1_000,
    // RFC-714: the jobs a previous holder left `running` go back to `pending` when this session starts (it moved here
    // from a close participant: a frozen source's close must write nothing). A repair the source recomputes: uncounted.
    beforeStart: () =>
      runUncountedWrites(() => runtime.memory.distillWorker.recoverRunning().then(() => undefined)),
    async run(_lifecycle, signal) {
      const current = await input.configuration.read()
      if (current.memoryDistillerEnabled === false) return
      await runtime.memory.distillWorker.tick({
        runtimeName: current.memoryDistillRuntime ?? null,
        defaultRuntime: current.defaultRuntime ?? null,
        model: current.memoryDistillModel ?? null,
        sourceContextBudget: resolveSourceContextBudget(current.memoryDistillSourceContext),
        timeoutMs: current.memoryDistillTimeoutMs,
        // RFC-713: a provider switch's pause aborts the distill run; the tick puts its batch back to pending first.
        signal,
      })
    },
    onError(error) {
      input.log.warn('memory distill tick failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  const employeeRuntime = runtime.digitalEmployee.runtime
  const digitalEmployeeOsIntervalMs = effectiveDigitalEmployeeOsCadenceMs(
    process.env,
    undefined,
    DAEMON_CADENCE.digitalEmployeeOs,
  )
  const digitalEmployeeRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'digital-employee-os',
    intervalMs: digitalEmployeeOsIntervalMs,
    runImmediately: true,
    async run() {
      const result = await runDigitalEmployeeOsCycle({ runtime: employeeRuntime.worker })
      if (result.steps >= 32) {
        input.log.warn('digital employee OS reached its bounded step budget', {
          ...result,
        })
      }
    },
    onError(error) {
      input.log.warn('digital employee OS cycle failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  const eventCenterRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'event-center',
    intervalMs: digitalEmployeeOsIntervalMs,
    runImmediately: true,
    async run() {
      // RFC-433: only a hosted deployment has CrewStation events to drain.
      const crewStationEvents = runtime.crewStationEvents
      if (crewStationEvents !== null)
        await crewStationEvents.runPending({
          observe: (observation) => runtime.eventCenter.commands.observe(observation),
          wakeTerminalControl: (effectId) => runtime.webhookTerminalControl.wake(effectId),
        })
      const result = await runEventCenterCycle(runtime.eventCenter.worker)
      if (result.steps >= 32) {
        input.log.warn('event center reached its bounded step budget', { ...result })
      }
    },
    onError(error) {
      input.log.warn('event center cycle failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  // RFC-712 (design §2.4): replay the host-level webhook spool through this application's ingress. Each pass runs
  // inside the application's work admission, so a pass that meets a closed admission stops and the next one (after
  // the reopen or on the application that takes over) replays.
  const webhookSpoolReplayRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'webhook-spool-replay',
    intervalMs: DAEMON_CADENCE.webhookSpoolReplay,
    runImmediately: true,
    async run() {
      const result = await runtime.webhookSpoolReplay.replay()
      if (result.replayed > 0 || result.quarantined > 0)
        input.log.info('webhook spool replay pass', { ...result })
    },
    onError(error) {
      input.log.warn('webhook spool replay failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  const fusionRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'fusion-reconcile',
    intervalMs: DAEMON_CADENCE.fusionReconcile,
    run: () => reconcileRunningFusions({ operations: runtime.fusion }),
    onError() {},
  })
  const limitsRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'resource-limits',
    intervalMs: DAEMON_CADENCE.resourceLimits,
    run: () => enforceLimits(runtime.resourceLimits).then(() => undefined),
    onError(error) {
      input.log.error('resource limit enforcement failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  // RFC-350: inactivity reaping remains disabled by default for both providers.
  const idleTimeoutRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'task-idle-timeout',
    intervalMs: DAEMON_CADENCE.taskIdleTimeout,
    async run() {
      await runTaskIdleTimeoutSweep(
        runtime.taskIdleTimeout,
        (await input.configuration.read()).taskIdleTimeout,
      )
    },
    onError(error) {
      input.log.error('task idle-timeout sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })

  const backupRuntimeFactory: DaemonProviderRuntimeHandleFactory = Object.freeze({
    id: 'scheduled-backup',
    async start() {
      const current = await input.configuration.read()
      const ticker = startBackupScheduler({
        // RFC-426: the deployment's backup choice is already the system operations module's coordinator.
        createScheduledBackup: application.core.systemOperations.scheduledBackup,
        intervalMs: current.backupIntervalMs,
        // RFC-716: retention is the maintenance job's (boot + hourly, whatever the interval); a settled backup wakes it.
        onBackupSettled: () => maintenanceService.runSoon('backupPrune'),
      })
      let stopped = false
      return Object.freeze({
        stop() {
          if (stopped) return
          stopped = true
          ticker.stop()
        },
        async drain() {
          if (!stopped) throw new Error('scheduled-backup-drain-before-stop')
          await ticker.awaitIdle()
        },
      })
    },
  })
  const submoduleRefreshRuntimeFactory: DaemonProviderRuntimeHandleFactory = Object.freeze({
    id: 'submodule-refresh',
    async start() {
      // RFC-531: the deployment's mirror refresh (standalone: its mirrors' submodules; hosted: nothing to refresh — each
      // task fetches the latest inside its own volume, RFC-370 §10 V17). The handle stays registered in both daemons
      // (both freeze the same writers).
      const ticker = await input.repositoryMirrorRefresh({
        store: application.core.repositoryWorkspaceStore,
        configuration: input.configuration,
        appHome: Paths.root,
        secretBox: input.secretBox,
      })
      // RFC-536: the application configuration's own listener set (saving the settings notifies it).
      const unregister = input.applicationConfiguration.listeners.register(() =>
        ticker.reconfigure().then(() => undefined),
      )
      let stopped = false
      return Object.freeze({
        stop() {
          if (stopped) return
          stopped = true
          unregister()
          ticker.stop()
        },
        async drain() {
          if (!stopped) throw new Error('submodule-refresh-drain-before-stop')
          await ticker.awaitIdle()
        },
      })
    },
  })
  const batchImportRuntimeFactory: DaemonProviderRuntimeHandleFactory = Object.freeze({
    id: 'batch-import-gc',
    async start() {
      const ticker = startBatchImportGc(
        application.runtime.repositoryBatchImports,
        undefined,
        (await input.configuration.read()).repoBatchImportRetentionMs,
      )
      let stopped = false
      return Object.freeze({
        stop() {
          if (stopped) return
          stopped = true
          ticker.stop()
        },
        drain() {
          if (!stopped) throw new Error('batch-import-gc-drain-before-stop')
        },
      })
    },
  })
  // RFC-616: the queue of process-metrics text-theme analyses. One analysis per beat, so one model call at a time;
  // an analysis the previous session left running can no longer finish and is failed before the first beat.
  const reviewExperimentRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'review-experiments',
    intervalMs: DAEMON_CADENCE.reviewExperiments,
    run: async () => {
      const results = await Promise.allSettled([
        runtime.reviewChecks.tick(),
        runtime.workflowEvaluations.tick(),
      ])
      for (const result of results) if (result.status === 'rejected') throw result.reason
    },
    onError(error) {
      input.log.warn('Review experiment reconciliation failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  const processInsightRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'process-insight',
    intervalMs: DAEMON_CADENCE.processInsight,
    // RFC-714: a start-up repair the source recomputes — uncounted.
    beforeStart: () =>
      runUncountedWrites(() => runtime.processInsights.repairInterrupted().then(() => undefined)),
    // RFC-713: a provider switch's pause aborts the analysis's model run; it stays `running` for `repairInterrupted()`.
    run: (_lifecycle, signal) => runtime.processInsights.tick(signal),
    onError(error) {
      input.log.warn('process insight tick failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  // RFC-633 §5.2 / §6 / §7.1 / §9: the run statistics projection's writers that need execution authority (the drain
  // loop, the backfill marker, the daily retention, the statistic jobs). Their cadences are the projection's own.
  const observationProjectionRuntimeFactory =
    createStartStopDaemonRuntimeHandleFactory(observationProjectionJob)
  const observationBackfillRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationJobById(observationProjection.executionJobs, 'observation-backfill'),
  )
  const observationRetentionRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationJobById(observationProjection.executionJobs, 'observation-retention'),
  )
  const observationStatisticJobsRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationJobById(observationProjection.executionJobs, 'observation-statistic-jobs'),
  )
  // RFC-633 D6: SQLite read Workers (or PostgreSQL read limiters) start on every serving instance
  // and pause/drain before any database freeze or migration snapshot touches the database file.
  const observationStatisticsReadersBindings = createLazyPausableDaemonRuntimeServiceBindings({
    runtimeId: 'observation-statistics-readers',
    closeParticipantId: 'observation-statistics-readers-final-close',
    start: () => {
      runtime.statisticsReaders.resume()
    },
    service: {
      pause: () => runtime.statisticsReaders.pause(),
      resume: async () => {
        runtime.statisticsReaders.resume()
      },
      stop: () => runtime.statisticsReaders.close(),
    },
  })
  // RFC-633 D9: every serving instance — a hosted standby too — merges the hints its writes leave and polls the
  // versions to push its own pages; the poller's handle also carries the `/ws/observation` frame relay.
  const observationHintMergerRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationJobById(observationProjection.instanceJobs, 'observation-hint-merger'),
  )
  const observationVersionPollerRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationJobById(observationProjection.instanceJobs, 'observation-version-poller'),
    {
      attach: () =>
        relayObservationFrames(
          observationProjection.frames,
          application.realtimeTopics.observation,
        ),
    },
  )

  // RFC-714: the durable mission wake. Every tick sweeps due wakes, unconsumed hints and missions whose current attempt is
  // in flight (a terminal notice lost to a freeze or a restart is re-derived from the attempt row); the first admitted
  // tick after each start recovers fences, stale effects and due wakes first — not in `beforeStart`, which would hold
  // daemon start-up, a candidate's resume and the reopen after a failed freeze behind every recovered drive (design gate
  // S6). The tick is admitted, abortable work (`wakeTick`, design gate N4): a freeze aborts its drives together with the
  // route drives. Mission progress is business work: it counts as a live write.
  let missionRecoveryDue = true
  const developmentWakeRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'development-wake',
    intervalMs: DAEMON_CADENCE.developmentWakeSweep,
    beforeStart: () => {
      missionRecoveryDue = true
    },
    async run() {
      const ran = await runtime.developmentAutomationModules.wakeTick({
        recover: missionRecoveryDue,
      })
      if (ran) missionRecoveryDue = false
    },
    onError(error) {
      input.log.warn('development mission wake sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })

  // RFC-359 W3-T14 / RFC-391: both providers retain the same close participants and order.
  const gracefulTaskShutdown: DaemonProviderCloseParticipant = Object.freeze({
    id: 'task-execution-graceful-shutdown',
    async close({ reason }: Parameters<DaemonProviderCloseParticipant['close']>[0]) {
      if (reason !== 'daemon-shutdown') return
      await gracefulShutdown(
        {
          controller: createTaskExecutionShutdownController(runtime.taskExecution.executionModule),
          operations: runtime.taskExecution.shutdown,
          recovery: runtime.taskExecution.recovery,
        },
        0,
      )
    },
  })
  const webhookTerminalClose: DaemonProviderCloseParticipant = Object.freeze({
    id: 'webhook-terminal-control',
    close: () => runtime.webhookTerminalControl.stop(),
  })
  // RFC-349: the terminal-control worker
  // holds an interval timer plus a fire-and-forget drain bound to this
  // generation's client, so a pause has to stop it, not just a close. The close
  // participant above still runs for the retired session; `stop` is idempotent.
  const webhookTerminalRuntimeFactory: DaemonProviderRuntimeHandleFactory = Object.freeze({
    id: 'webhook-terminal-control',
    start() {
      runtime.webhookTerminalControl.resume()
      let stopping: Promise<void> | null = null
      return Object.freeze({
        stop() {
          stopping ??= runtime.webhookTerminalControl.stop()
          return stopping
        },
        async drain() {
          if (stopping === null) throw new Error('webhook-terminal-control-drain-before-stop')
          await stopping
        },
      })
    },
  })

  const lifecycleProgram = composeDaemonLifecycle({
    provider: input.provider.provider,
    profile: input.deploymentKind,
    log: input.log,
    steps: {
      ...application.lifecycleSteps,
      'maintenance-boot-snapshot': async () => {
        await maintenanceService.captureBootSnapshot()
      },
    },
    runtimeJobs: {
      'intent-queued-resumption': intentQueuedResumption.runtimeFactory,
      'task-execution': taskExecutionBindings.runtimeFactory,
      'task-auto-repair': taskAutoRepairFactory,
      'task-heartbeat-kill': taskHeartbeatKillFactory,
      'task-orphan-reconcile': taskOrphanReconcileFactory,
      'scheduled-tasks': scheduledTasksFactory,
      'workgroup-room-continuation': roomContinuationFactory,
      maintenance: maintenanceBindings.runtimeFactory,
      'mcp-runtime-tests': mcpRuntimeBindings.runtimeFactory,
    },
    backgroundJobs: {
      'webhook-terminal-control': webhookTerminalRuntimeFactory,
      'after-commit-event-pump': afterCommitPumpFactory,
      'human-gate-continuation': humanGateRuntimeFactory,
      'committed-event-dispatcher': committedEventRuntimeFactory,
      'memory-distill': memoryDistillRuntimeFactory,
      'digital-employee-os': digitalEmployeeRuntimeFactory,
      'event-center': eventCenterRuntimeFactory,
      'webhook-spool-replay': webhookSpoolReplayRuntimeFactory,
      'fusion-reconcile': fusionRuntimeFactory,
      'resource-limits': limitsRuntimeFactory,
      'task-idle-timeout': idleTimeoutRuntimeFactory,
      'scheduled-backup': backupRuntimeFactory,
      'submodule-refresh': submoduleRefreshRuntimeFactory,
      'batch-import-gc': batchImportRuntimeFactory,
      'review-experiments': reviewExperimentRuntimeFactory,
      'process-insight': processInsightRuntimeFactory,
      'development-wake': developmentWakeRuntimeFactory,
      'observation-projection': observationProjectionRuntimeFactory,
      'observation-backfill': observationBackfillRuntimeFactory,
      'observation-retention': observationRetentionRuntimeFactory,
      'observation-statistic-jobs': observationStatisticJobsRuntimeFactory,
    },
    instanceJobs: {
      'observation-statistics-readers': observationStatisticsReadersBindings.runtimeFactory,
      'observation-hint-merger': observationHintMergerRuntimeFactory,
      'observation-version-poller': observationVersionPollerRuntimeFactory,
    },
    closeParticipants: {
      'task-execution-final-close': taskExecutionBindings.closeParticipant,
      'maintenance-final-close': maintenanceBindings.closeParticipant,
      'mcp-runtime-tests-final-close': mcpRuntimeBindings.closeParticipant,
      'observation-statistics-readers-final-close':
        observationStatisticsReadersBindings.closeParticipant,
      'task-execution-graceful-shutdown': gracefulTaskShutdown,
      'webhook-terminal-control': webhookTerminalClose,
    },
    profileJobs: [
      ...input.hostedBackgroundOwners.map((owner) =>
        createSignalledDaemonRuntimeHandleFactory(owner, DAEMON_SHUTDOWN_ABORT_REASON),
      ),
      ...recoveryRequestsFactories,
    ],
  })
  await lifecycleProgram.initialize(input.initializeExecution)
  const session = await _createComposedDaemonProviderRuntimeSession({
    provider: input.provider.provider,
    generationId: input.provider.generation.payload.generationId,
    ...executionActivationOf(input),
    app: application.app,
    webSocket: application.webSocket,
    applicationWork: application.applicationWork,
    lifecycle: lifecycleProgram,
    readyOnResume: input.lifecycle.operationId !== 'daemon-start',
    shutdownIdentity: () => application.core.identityAccess.shutdown(),
    closeProvider: () => input.provider.close(),
    writeFence: input.provider.writeFence,
    liveWriteHorizon,
  })
  return Object.freeze({ application, session })
}

/** RFC-391: both providers protect live drivers and workspace materializations (RFC-710: the host's lease table). */
export function snapshotMaintenanceTaskIds(
  activeTaskIds: () => readonly string[],
  materializingSpaces: MaterializingSpaces,
): string[] {
  return [...new Set([...activeTaskIds(), ...materializingSpaces.keys()])]
}

type ObservationProjection = DaemonApplicationRuntime['observationProjection']
type ObservationProjectionJob = ObservationProjection['executionJobs'][number]
/** Who a projection frame is for, beside the frame: a job frame names the job's watchers. */
interface ObservationFrameAudience {
  readonly jobWatchers?: readonly string[]
}

/** RFC-633: one of the projection's jobs, by the id the lifecycle program declares for it. */
export function observationJobById(
  jobs: readonly ObservationProjectionJob[],
  id: string,
): ObservationProjectionJob {
  const job = jobs.find((candidate) => candidate.id === id)
  if (job === undefined) throw new Error(`observation-projection-job-missing:${id}`)
  return job
}

/**
 * RFC-671: relay a maintenance Worker's lifecycle alert delta to the application's task list through Task Execution's
 * two alert frame writers — the ones its diagnose / repair routes and its automatic repair report through (HEAD wrote the
 * two frames here a third time). Alerts first, then resolutions; an alert leaves with its three public fields and its
 * transition. The writers, not the notices port: this handler is itself a port member (RFC-653's one-port rule).
 */
export function relayLifecycleAlertDelta(
  delta: Extract<MaintenanceWorkerDelta, { kind: 'lifecycle-alerts' }>,
  tasksList: TasksListRealtimeTopic,
): void {
  for (const alert of delta.alerts) publishLifecycleAlert(tasksList, alert, alert.transition)
  for (const taskId of delta.resolvedTaskIds) publishLifecycleAlertResolved(tasksList, taskId)
}

/**
 * RFC-633 §10: relay the projection's frames to `/ws/observation` until the returned detach. A job
 * frame carries its watchers beside it (never on the wire); the registry's frame gate keeps it to them.
 */
export function relayObservationFrames(
  frames: ObservationProjection['frames'],
  /** RFC-668: the application's `/ws/observation` topic (the one its channel table subscribes on). */
  observation: ObservationRealtimeTopic,
): () => void {
  return frames.subscribe((frame: ObservationWsMessage, audience: ObservationFrameAudience) => {
    observation.publish(
      frame,
      audience.jobWatchers === undefined
        ? undefined
        : { kind: 'observation.job-watchers', userIds: new Set(audience.jobWatchers) },
    )
  })
}
