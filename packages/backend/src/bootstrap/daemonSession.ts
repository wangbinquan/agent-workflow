import { composeTaskExecutionParticipantBindings } from './crossContextClosure'
import { selectedSqlitePath } from '@/platform/persistence/databaseProviderRuntime'
// RFC-391 — the sole daemon session graph and lifecycle composition.
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { deploymentSelectionsOf } from './deploymentSelections'
import { composeDaemonApplication } from './daemonApplication'
import { DAEMON_SESSION_ADAPTERS, type DaemonSessionAdapter } from './daemonSessionAdapters'
import type {
  DaemonProviderSessionComposeInput,
  ComposedDaemonProviderSession,
} from './daemonSessionInput'
import {
  createTaskExecutionShutdownController,
  gracefulShutdown,
} from '@/modules/task-execution/composition'
import {
  composeDaemonLifecycle,
  requireDeploymentProvider,
  type DaemonLifecycle,
} from '@/bootstrap/daemonLifecycleProgram'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { ExecutionAuthorityPort } from '@/modules/system-operations/public/participants'
import {
  createProviderSessionHttpAdmission,
  readDaemonStartupRecoveryAuthority,
} from '@/modules/system-operations/composition'
import { createDaemonRecoveryAuthorityProof } from '@/modules/task-execution/composition/bootRecovery'
import type { ApplicationWorkControl } from '@/platform/contracts/applicationWork'
import { runUncountedWrites, type LiveWriteHorizon } from '@/platform/persistence/liveWriteHorizon'
import type { DatabaseWriteFence } from '@/platform/persistence/databaseProviderRuntime'
import { settleBoth } from '@/platform/contracts/closing'
import { createLogger } from '@/platform/logging/logger'
import { logsFailure } from '@/platform/logging/logsFailure'

import { DAEMON_SHUTDOWN_ABORT_REASON, type FailingJobKey } from '@agent-workflow/shared'
import type { createComposedApp } from '@/bootstrap/httpApplication'
import { runFusionReconcileRound } from '@/modules/knowledge-evolution/composition/fusion'
import { DAEMON_GENERATION } from '@/platform/execution/daemonGeneration'
import { runTaskIdleTimeoutSweep } from '@/modules/task-execution/composition/taskIdleTimeout'
import { startBatchImportGc } from '@/modules/source-control/composition'
import type { MaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { startBackupScheduler } from '@/platform/background/providerBackupScheduler'
import { relayObservationFrames } from '@/modules/run-observability/composition/runObservation'
import { createMemoryDistillRound } from '@/modules/memory/composition'
import { runWebhookSpoolReplayRound } from '@/modules/integration/composition/webhookIngress'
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
import { fileSnapshotTrackerOf } from '@/platform/persistence/fileSnapshots'
import {
  composeDatabaseMigrationModule,
  createFileDatabaseConfiguration,
} from '@/modules/system-operations/composition/databaseMigration'
import {
  createDaemonProviderRuntimeSession,
  type DaemonProviderRuntimeHandleFactory,
} from '@/bootstrap/daemonProviderRuntimeSession'
import {
  createLazyPausableDaemonRuntimeServiceBindings,
  createManagedWorkerRuntimeHandleFactory,
  createPollingDaemonRuntimeHandleFactory,
  createShutdownCloseParticipant,
  createSignalledDaemonRuntimeHandleFactory,
  createStartedDaemonRuntimeHandleFactory,
  createStartStopDaemonRuntimeHandleFactory,
  type PollingRound,
} from '@/bootstrap/daemonProviderRuntimeHandles'
import type { DaemonSessionJobOutcomes } from '@/bootstrap/daemonJobOutcomes'
import { createSessionJobOutcomes, jobOutcomeReporter } from '@/platform/background/jobOutcomes'
import { MAINTENANCE_WORKER_ENTRY } from '@/bootstrap/maintenanceWorkerEntries'
import { startMaintenanceWorkerSupervisor } from '@/platform/background/maintenanceWorkerSupervisor'
import { createHumanGateTerminalSweepCommand } from '@/modules/collaboration/composition'
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { enforceLimits, relayLifecycleAlertDelta } from '@/modules/task-execution/composition'
import { createScheduledTaskRound } from '@/modules/integration/composition/scheduledTasks'

interface DaemonProviderRuntimeComposition {
  readonly provider: DatabaseProvider
  readonly generationId: string
  readonly app: Pick<ReturnType<typeof createComposedApp>, 'fetch'>
  readonly webSocket: ReturnType<typeof buildWebSocketAdapter>
  /** RFC-712: the application's work admission — the session's third admission pair. */
  readonly applicationWork: ApplicationWorkControl
  readonly lifecycle: DaemonLifecycle
  /** A session composed for a change of the engine takes its last steps itself when it resumes; a start takes them later. */
  readonly readyOnResume: boolean
  readonly shutdownIdentity: () => void | Promise<void>
  readonly closeProvider: () => void | Promise<void>
  readonly jobOutcomes: DaemonSessionJobOutcomes
  /** RFC-714: the provider runtime's write fence (SQLite) and live-write horizon. */
  readonly writeFence: Pick<DatabaseWriteFence, 'engage' | 'release'>
  readonly liveWriteHorizon: Pick<LiveWriteHorizon, 'startServing' | 'onWindowClosed'>
  /**
   * RFC-370 v2 §3.2 — background handles start when this authority is first active. RFC-433: every deployment states one;
   * the standalone authority is always active, so the gate hands each factory back unchanged (`startOnExecutionActive`).
   */
  readonly execution: {
    readonly authority: Pick<ExecutionAuthorityPort, 'current' | 'whenActive'>
    readonly onActivationFailure: (error: unknown) => void
  }
}

const taskRoundLog = createLogger('task-execution.provider-background')

/** RFC-737: a job of one periodic task round; the log line of a failed round keeps the name it had before. */
function createTaskRoundFactory(job: {
  readonly id: FailingJobKey
  readonly intervalMs: number
  readonly outcomes: DaemonSessionJobOutcomes
  readonly round: string
  readonly beforeStart?: () => void
  readonly run: (taskFailed: (taskId: string, error: unknown) => void) => Promise<PollingRound>
}): DaemonProviderRuntimeHandleFactory {
  return createPollingDaemonRuntimeHandleFactory({
    id: job.id,
    intervalMs: job.intervalMs,
    outcomes: job.outcomes,
    finishRoundBeforeStop: true,
    ...(job.beforeStart === undefined ? {} : { beforeStart: job.beforeStart }),
    run: (_lifecycle, _signal, taskFailed) => job.run(taskFailed),
    onError: logsFailure(taskRoundLog, 'warn', `${job.round} tick failed`),
  })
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
    jobOutcomes: input.jobOutcomes,
  })
}

export async function composeDaemonSession(
  composeInput: DaemonProviderSessionComposeInput,
): Promise<ComposedDaemonProviderSession> {
  const input = composeInput
  const adapter = DAEMON_SESSION_ADAPTERS[input.provider.provider] as DaemonSessionAdapter
  requireDeploymentProvider(input.requiredProvider, input.provider.provider)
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
  // RFC-747: what this session's jobs report while it runs; the counts are the daemon's and outlive it.
  const jobOutcomes = createSessionJobOutcomes(input.jobOutcomes)
  const activeDbPath = selectedSqlitePath(input.provider, Paths.db)
  input.log.info('db ready', {
    provider: input.provider.provider,
    path: activeDbPath,
    dbVersion: input.dbVersion,
  })
  const databaseMigration = composeDatabaseMigrationModule({
    contract: getLogicalSchemaContract(),
    schemaHistory: persistenceSchemaBinding.history,
    gateOperationDigests,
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
    onBackgroundFailure: ({ operationId, error }) =>
      logsFailure(input.log, 'error', 'database migration background operation failed', {
        operationId,
      })(error),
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
      // The lease this daemon holds, asked for this generation once the recovery step runs.
      recoveryProof: async () =>
        createDaemonRecoveryAuthorityProof(
          await readDaemonStartupRecoveryAuthority(
            input.lock,
            adapter.recoveryProofGeneration(input.provider),
          ),
        ),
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
      jobOutcomes,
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
      runtime.observationProjection.alertsChanged(delta)
    },
    onIntentQueued(sessionIds) {
      intentQueuedResumption.enqueue(sessionIds)
    },
    jobOutcomes,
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
    start: () => runtime.mcpRuntimeTests.startInSession(),
    service: runtime.mcpRuntimeTests,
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
    outcomes: jobOutcomes,
    round: 'auto-repair',
    run: taskRounds.autoRepair,
  })
  const taskHeartbeatKillFactory = createTaskRoundFactory({
    id: 'task-heartbeat-kill',
    intervalMs: DAEMON_CADENCE.autoKill,
    outcomes: jobOutcomes,
    round: 'heartbeat-kill',
    run: taskRounds.heartbeatKill,
  })
  const taskOrphanReconcileFactory = createTaskRoundFactory({
    id: 'task-orphan-reconcile',
    intervalMs: DAEMON_CADENCE.orphanReconcileSupervisory,
    outcomes: jobOutcomes,
    round: 'orphan-reconcile',
    beforeStart: taskRounds.startReconcilePeriod,
    run: taskRounds.orphanReconcile,
  })
  const scheduledTasksFactory = createTaskRoundFactory({
    id: 'scheduled-tasks',
    intervalMs: DAEMON_CADENCE.scheduledTasks,
    outcomes: jobOutcomes,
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
    outcomes: jobOutcomes,
    round: 'room-continuation',
    run: (taskFailed) =>
      runtime.taskExecutionModules.roomContinuation.reconcile(
        runtime.taskExecutionModules.persistence.roomWake,
        taskFailed,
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
            outcomes: jobOutcomes,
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
    rounds: jobOutcomeReporter(jobOutcomes, 'human-gate-continuation'),
    onError: ({ taskId, continuationRef, error }) =>
      logsFailure(input.log, 'warn', 'pending human-gate continuation drive failed', {
        taskId,
        continuationRef,
      })(error),
  })
  const humanGateRuntimeFactory = createManagedWorkerRuntimeHandleFactory({
    id: 'human-gate-continuation',
    stopReason: 'provider-session-paused',
    start: () => startManagedWorkerDefinition(humanGateWorker.definition, DAEMON_GENERATION),
    onUnexpectedEnd: logsFailure(
      input.log,
      'error',
      'human-gate continuation worker stopped unexpectedly',
    ),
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
  // producer's own factory) mark the event's tasks.
  const observationProjection = runtime.observationProjection
  const committedEventDispatcher = createCommittedEventDispatcher({
    persistence: committedEventPersistence,
    workerId: `committed-events-${DAEMON_GENERATION}`,
    codecs: committedEventCodecs,
    consumers: [
      ...createTaskLifecycleDurableConsumerDefinitions({
        isProductionTask: runtime.reviewRuns.production,
        events: runtime.eventCenter.commands,
        terminalGates: terminalSweep,
        async notifyChildBudget(taskId, status) {
          // RFC-533: the session's own child-task budget.
          runtime.taskExecutionModules.childTaskBudget.notifyStatus(taskId, status)
        },
        async notifyExecutionWatch(taskId, status) {
          // RFC-535: the session's own terminal watch.
          runtime.taskExecutionModules.terminalWatch.notify(taskId, status)
        },
        workspaces: {
          isTaskActive: runtime.taskExecutionModules.isTaskActive,
          finalizeClaimedWorkspace: (taskId) =>
            runtime.workspaceMaintenance.finalizeClaimedWorkspace(taskId),
        },
        async enqueueTaskRunDistill(taskId) {
          await runtime.memory.distillCommands.enqueue({
            sourceKind: 'task-run',
            sourceEventId: taskId,
            taskId,
          })
        },
        markStatistics: observationProjection.markTasks,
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
        markStatistics: observationProjection.markTasks,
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
    rounds: jobOutcomeReporter(jobOutcomes, 'committed-event-dispatcher'),
  })
  const committedEventRuntimeFactory = createManagedWorkerRuntimeHandleFactory({
    id: 'committed-event-dispatcher',
    stopReason: 'provider-session-paused',
    start: () => startManagedWorkerDefinition(committedEventWorker.definition, DAEMON_GENERATION),
    onUnexpectedEnd: logsFailure(
      input.log,
      'error',
      'committed-event dispatcher stopped unexpectedly',
    ),
  })
  const committedEventPump = createAfterCommitEventPump({
    persistence: committedEventPersistence,
    codecs: committedEventCodecs,
    projectors: committedEventProjectors,
    projectionLedger: committedEventProjectionLedger,
    nudgeDispatcher: committedEventWorker.nudge,
  })
  const afterCommitPumpFactory = createStartedDaemonRuntimeHandleFactory({
    id: 'after-commit-event-pump',
    // RFC-537: the session's pump rides on its own database (the writers publish on the database they committed to).
    start: () => ({
      stop: attachAfterCommitEventPump(db, committedEventPump),
      awaitIdle: () => committedEventPump.awaitDrained(),
    }),
  })

  const memoryDistillRound = createMemoryDistillRound({
    configuration: input.configuration,
    worker: runtime.memory.distillWorker,
  })
  const memoryDistillRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'memory-distill',
    intervalMs: 1_000,
    outcomes: jobOutcomes,
    // RFC-714: the jobs a previous holder left `running` go back to `pending` when this session starts (it moved here
    // from a close participant: a frozen source's close must write nothing). A repair the source recomputes: uncounted.
    beforeStart: () => runUncountedWrites(() => runtime.memory.distillWorker.recoverRunning()),
    // RFC-713: a provider switch's pause aborts the distill run; the round puts its batch back to pending first.
    run: (_lifecycle, signal) => memoryDistillRound(signal),
    onError: logsFailure(input.log, 'warn', 'memory distill tick failed'),
  })
  const digitalEmployeeOsIntervalMs = effectiveDigitalEmployeeOsCadenceMs(
    process.env,
    undefined,
    DAEMON_CADENCE.digitalEmployeeOs,
  )
  const digitalEmployeeRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'digital-employee-os',
    intervalMs: digitalEmployeeOsIntervalMs,
    outcomes: jobOutcomes,
    runImmediately: true,
    async run() {
      await runDigitalEmployeeOsCycle({
        runtime: runtime.digitalEmployee.runtime.worker,
        log: input.log,
      })
    },
    onError: logsFailure(input.log, 'warn', 'digital employee OS cycle failed'),
  })
  const eventCenterRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'event-center',
    intervalMs: digitalEmployeeOsIntervalMs,
    outcomes: jobOutcomes,
    runImmediately: true,
    run: (_lifecycle, _signal, notReceived) =>
      runEventCenterCycle({
        worker: runtime.eventCenter.worker,
        sources: runtime.eventSources,
        notReceived,
        log: input.log,
      }),
    onError: logsFailure(input.log, 'warn', 'event center cycle failed'),
  })
  // RFC-712 (design §2.4): replay the host-level webhook spool through this application's ingress. Each pass runs
  // inside the application's work admission, so a pass that meets a closed admission stops and the next one (after
  // the reopen or on the application that takes over) replays.
  const webhookSpoolReplayRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'webhook-spool-replay',
    intervalMs: DAEMON_CADENCE.webhookSpoolReplay,
    outcomes: jobOutcomes,
    runImmediately: true,
    run: (_lifecycle, _signal, deliveryFailed) =>
      runWebhookSpoolReplayRound(runtime.webhookSpoolReplay, deliveryFailed, input.log),
    onError: logsFailure(input.log, 'warn', 'webhook spool replay failed'),
  })
  const fusionRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'fusion-reconcile',
    intervalMs: DAEMON_CADENCE.fusionReconcile,
    outcomes: jobOutcomes,
    run: (_lifecycle, _signal, fusionFailed) =>
      runFusionReconcileRound({ operations: runtime.fusion }, fusionFailed, input.log),
    onError: logsFailure(input.log, 'warn', 'fusion reconciliation round failed'),
  })
  const limitsRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'resource-limits',
    intervalMs: DAEMON_CADENCE.resourceLimits,
    outcomes: jobOutcomes,
    async run(_lifecycle, _signal, taskFailed) {
      await enforceLimits(runtime.resourceLimits, taskFailed)
    },
    onError: logsFailure(input.log, 'error', 'resource limit enforcement failed'),
  })
  // RFC-350: inactivity reaping remains disabled by default for both providers.
  const idleTimeoutRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'task-idle-timeout',
    intervalMs: DAEMON_CADENCE.taskIdleTimeout,
    outcomes: jobOutcomes,
    async run(_lifecycle, _signal, taskFailed) {
      await runTaskIdleTimeoutSweep(
        runtime.taskIdleTimeout,
        (await input.configuration.read()).taskIdleTimeout,
        taskFailed,
      )
    },
    onError: logsFailure(input.log, 'error', 'task idle-timeout sweep failed'),
  })

  const backupRuntimeFactory = createStartedDaemonRuntimeHandleFactory({
    id: 'scheduled-backup',
    start: async () =>
      startBackupScheduler({
        // RFC-426: the deployment's backup choice is already the system operations module's coordinator.
        createScheduledBackup: application.core.systemOperations.scheduledBackup,
        intervalMs: (await input.configuration.read()).backupIntervalMs,
        outcomes: jobOutcomeReporter(jobOutcomes, 'scheduled-backup'),
        recordedFailures: application.core.systemOperations.scheduledBackupFailures,
        // RFC-716: retention is the maintenance job's (boot + hourly, whatever the interval); a settled backup wakes it.
        onBackupSettled: () => maintenanceService.runSoon('backupPrune'),
      }),
  })
  const submoduleRefreshRuntimeFactory = createStartedDaemonRuntimeHandleFactory({
    id: 'submodule-refresh',
    async start() {
      // RFC-531: the deployment's mirror refresh (standalone: its mirrors' submodules; hosted: nothing to refresh — each
      // task fetches the latest inside its own volume, RFC-370 §10 V17). The handle stays registered in both daemons
      // (both freeze the same writers).
      const ticker = await input.repositoryMirrorRefresh({
        store: application.core.repositoryWorkspaceStore,
        configuration: input.configuration,
        rounds: jobOutcomeReporter(jobOutcomes, 'submodule-refresh'),
        appHome: Paths.root,
        secretBox: input.secretBox,
      })
      // RFC-536: the application configuration's own listener set (saving the settings notifies it).
      const unregister = input.applicationConfiguration.listeners.register(() =>
        ticker.reconfigure().then(() => undefined),
      )
      return {
        stop() {
          unregister()
          ticker.stop()
        },
        awaitIdle: () => ticker.awaitIdle(),
      }
    },
  })
  const batchImportRuntimeFactory = createStartedDaemonRuntimeHandleFactory({
    id: 'batch-import-gc',
    start: async () => ({
      ...startBatchImportGc(
        application.runtime.repositoryBatchImports,
        undefined,
        (await input.configuration.read()).repoBatchImportRetentionMs,
      ),
      // One pass over a list in memory, done at once: nothing is under way at a stop.
      awaitIdle: null,
    }),
  })
  // RFC-616: the queue of process-metrics text-theme analyses. One analysis per beat, so one model call at a time;
  // an analysis the previous session left running can no longer finish and is failed before the first beat.
  const reviewExperimentRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'review-experiments',
    intervalMs: DAEMON_CADENCE.reviewExperiments,
    outcomes: jobOutcomes,
    run: () =>
      settleBoth(
        () => runtime.reviewChecks.tick(),
        () => runtime.workflowEvaluations.tick(),
      ),
    onError: logsFailure(input.log, 'warn', 'Review experiment reconciliation failed'),
  })
  const processInsightRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'process-insight',
    intervalMs: DAEMON_CADENCE.processInsight,
    outcomes: jobOutcomes,
    // RFC-714: a start-up repair the source recomputes — uncounted.
    beforeStart: () => runUncountedWrites(() => runtime.processInsights.repairInterrupted()),
    // RFC-713: a provider switch's pause aborts the analysis's model run; it stays `running` for `repairInterrupted()`.
    run: (_lifecycle, signal) => runtime.processInsights.tick(signal),
    onError: logsFailure(input.log, 'warn', 'process insight tick failed'),
  })
  // RFC-633 §5.2 / §6 / §7.1 / §9: the run statistics projection's writers that need execution authority (the drain
  // loop, the backfill marker, the daily retention, the statistic jobs). Their cadences are the projection's own.
  const observationProjectionRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationProjection.executionJobs.projection,
  )
  const observationBackfillRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationProjection.executionJobs.backfill,
  )
  const observationRetentionRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationProjection.executionJobs.retention,
  )
  const observationStatisticJobsRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationProjection.executionJobs.statisticJobs,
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
    observationProjection.instanceJobs.hintMerger,
  )
  const observationVersionPollerRuntimeFactory = createStartStopDaemonRuntimeHandleFactory(
    observationProjection.instanceJobs.versionPoller,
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
  // S6). The tick is admitted, abortable work (design gate N4): a freeze aborts its drives together with the route
  // drives. Mission progress is business work: it counts as a live write.
  const missionWakeRounds = runtime.developmentAutomationModules.wakeRounds
  const developmentWakeRuntimeFactory = createPollingDaemonRuntimeHandleFactory({
    id: 'development-wake',
    intervalMs: DAEMON_CADENCE.developmentWakeSweep,
    outcomes: jobOutcomes,
    beforeStart: missionWakeRounds.startPeriod,
    run: missionWakeRounds.run,
    onError: logsFailure(input.log, 'warn', 'development mission wake sweep failed'),
  })

  // RFC-359 W3-T14 / RFC-391: both providers retain the same close participants and order.
  const gracefulTaskShutdown = createShutdownCloseParticipant(
    'task-execution-graceful-shutdown',
    () =>
      gracefulShutdown(
        {
          controller: createTaskExecutionShutdownController(runtime.taskExecution.executionModule),
          operations: runtime.taskExecution.shutdown,
          recovery: runtime.taskExecution.recovery,
        },
        0,
      ),
  )
  const webhookTerminalClose = Object.freeze({
    id: 'webhook-terminal-control',
    close: () => runtime.webhookTerminalControl.stop(),
  })
  // RFC-349: the terminal-control worker
  // holds an interval timer plus a fire-and-forget drain bound to this
  // generation's client, so a pause has to stop it, not just a close. The close
  // participant above still runs for the retired session; `stop` is idempotent.
  const webhookTerminalRuntimeFactory = createStartedDaemonRuntimeHandleFactory({
    id: 'webhook-terminal-control',
    start() {
      runtime.webhookTerminalControl.resume()
      return { stop: () => runtime.webhookTerminalControl.stop(), awaitIdle: null }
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
        createSignalledDaemonRuntimeHandleFactory(owner, DAEMON_SHUTDOWN_ABORT_REASON, jobOutcomes),
      ),
      ...recoveryRequestsFactories,
    ],
  })
  await lifecycleProgram.initialize(input.initializeExecution)
  const session = await _createComposedDaemonProviderRuntimeSession({
    provider: input.provider.provider,
    generationId: input.provider.generation.payload.generationId,
    execution: {
      authority: input.executionAuthority,
      onActivationFailure: input.onExecutionActivationFailure,
    },
    app: application.app,
    webSocket: application.webSocket,
    applicationWork: application.applicationWork,
    lifecycle: lifecycleProgram,
    readyOnResume: input.lifecycle.operationId !== 'daemon-start',
    shutdownIdentity: () => application.core.identityAccess.shutdown(),
    closeProvider: () => input.provider.close(),
    writeFence: input.provider.writeFence,
    liveWriteHorizon,
    jobOutcomes,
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
