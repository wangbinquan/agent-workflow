import { initializeClarifyHistory } from '@/modules/collaboration/composition/clarifyHistory'
import {
  composeTaskRecoveryHumanGateFacts,
  createTaskDeletionCollaborationParticipantInTx,
  TASK_MEMBERS_REVALIDATION,
} from '@/modules/collaboration/composition'
import { RESOURCE_ACL_REVALIDATION } from '@/modules/resource-catalog/composition/resourceAcl'
import { createHistoryRestrictionBindings } from './historyRestrictions'
import {
  readActiveEpochInstallation,
  createActiveHistoryRestrictionProvider,
} from '@/modules/system-operations/composition/epochInstallation'
import {
  createCodeHistoryIndexCommands,
  createCodeHistoryQueryReader,
} from '@/modules/development-automation/composition/codeHistoryQueries'
import {
  composeTaskWorkspacePruneCommand,
  createTaskTriggerQueries,
  redactEventPayload,
} from '@/modules/task-execution/composition'
// RFC-391 — one passive application graph for daemon and unstarted phases.
import type { DeploymentKind, DeploymentSessionSelections } from './deploymentProfile'
import {
  DAEMON_SESSION_ADAPTERS,
  type DaemonSessionAdapter,
  type DaemonApplicationProvider,
  type DaemonApplicationDatabase,
} from './daemonSessionAdapters'
import {
  composeProviderAppComposition,
  type ProviderAppComposition,
  type ProviderAppOwnerInput,
} from './daemonHttpComposition'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { DEFAULT_DISTILL_POLICY, resolveDistillPolicy } from '@agent-workflow/shared'
import {
  assertRuntimeDeclarations,
  getRuntimeDriver,
  RUNTIME_KINDS,
  runtimeCapabilityFacts,
} from '@/modules/runtime-management/composition/runtimeDrivers'
import { initializeRuntimeRegistryBoot } from '@/modules/runtime-management/composition/runtimeRegistry'
import {
  composeDaemonIntentModules,
  type DaemonIntentModules,
} from '@/bootstrap/daemonModules/intent'
import {
  composeDaemonDigitalEmployeeModules,
  type DaemonDigitalEmployeeModules,
} from '@/bootstrap/daemonModules/digitalEmployee'
import {
  composeDaemonDevelopmentAutomationModules,
  type DaemonDevelopmentAutomationModules,
} from '@/bootstrap/daemonModules/developmentAutomation'
import {
  composeDaemonTaskExecutionModules,
  type DaemonTaskExecutionModules,
} from '@/bootstrap/daemonModules/taskExecution'
import { createEventAutomationDelegatedContextBinding } from '@/modules/identity-access/composition'
import type { DatabaseSourceWriteWindow } from '@/platform/contracts/databaseSourceWriteWindow'
import type { ApplicationWorkControl } from '@/platform/contracts/applicationWork'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { composeLocalWebhookDeliverySpool } from '@/modules/integration/composition/webhookIngress'
import {
  composeDaemonScheduledTaskModules,
  type DaemonScheduledTaskModules,
} from '@/bootstrap/daemonModules/scheduledTasks'
import {
  composeDaemonIntegrationModules,
  type DaemonIntegrationModules,
} from '@/bootstrap/daemonModules/integration'
import {
  composeDaemonFusionModules,
  type DaemonFusionModules,
} from '@/bootstrap/daemonModules/fusion'
import { composeDaemonMemoryModules } from '@/bootstrap/daemonModules/memory'
import { composeDaemonObservationModules } from '@/bootstrap/daemonModules/observation'
import {
  composeDaemonProviderCore,
  type SelectedDaemonProviderCore,
} from '@/bootstrap/daemonModules/providerCore'
import { composeDaemonRepositoryCredentials } from '@/bootstrap/daemonModules/repositoryCredentials'
import { composeDaemonResourceCatalogModules } from '@/bootstrap/daemonModules/resourceCatalog'
import {
  attachSkillBootAvailability,
  createSkillBootAvailability,
} from '@/modules/resource-catalog/composition/skillBootAvailability'
import {
  DAEMON_BOOT_STEPS,
  NotApplicable,
  type DaemonBootStepId,
  type DaemonBootSteps,
  type DaemonBootStepDeclaration,
} from '@/bootstrap/daemonLifecycleProgram'
import type { TaskArchivedEventsReader } from '@/modules/task-execution/public/types'
import type { CrewStationEventIngress } from '@/modules/integration/composition/crewstationEvents'
import type { composeTaskLaunchConfiguration } from '@/modules/task-execution/composition/launchConfiguration'
import { composeDevelopmentPurposeRoot } from './developmentPurposeRoot'
import { bindTaskRunRootSelection } from '@/modules/task-execution/composition/taskRunSelection'
import { selectDevelopmentWorkspaceEffectBinding } from '@/modules/development-automation/composition'
import {
  readDaemonStartupRecoveryAuthority,
  type DaemonStartupLease,
} from '@/modules/system-operations/composition'
import type { DaemonRuntimeQueries } from '@/modules/system-operations/public/queries'
import type { CollaborationRouteContext } from '@/modules/collaboration/public/types'
import {
  employeeCaseRouteAccess,
  type DigitalEmployeeModuleWithRuntime,
} from '@/modules/digital-employee/composition'
import {
  createDaemonRecoveryAuthorityProof,
  recoverInterruptedTaskDeletes,
  runTaskExecutionBootRecovery,
} from '@/modules/task-execution/composition/bootRecovery'
import { codeHostNodeRequests } from '@/modules/integration/composition'
import type { Config } from '@agent-workflow/shared'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type {
  TaskArchiveObservationPort,
  TaskDeletionObservationPort,
} from '@/modules/task-execution/composition/taskArchiveMaintenance'
import type { BuildScheduleLaunch } from '@/modules/integration/composition/scheduledTasks'
import type { ScheduleAuthorityRuntime } from '@/modules/integration/composition/scheduledTasks'
import { type RuntimeDiagnosticDependencies } from '@/modules/runtime-management/composition/runtimeManagement'
import { createWebhookDispatcher } from '@/modules/integration/composition/webhookDispatch'
import { composeDurableWorkOwnerAdmission } from '@/modules/identity-access/composition/authentication'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { reconcileRepositoryTransportConnectionProjections } from '@/modules/source-control/composition'
import type { composeMemoryOperationsFor } from '@/modules/memory/composition'
import type { ResourcePackageApplyActivityQuery } from '@/modules/resource-catalog/public/queries'
import { type SelectedTaskExecutionProviderRuntime } from '@/modules/task-execution/composition/providerRuntime'
import { ulid } from 'ulid'
import { composeReviewRuns } from '@/modules/task-execution/composition/reviewRuns'
import { composeWorkflowEvaluations } from '@/modules/task-execution/composition/workflowEvaluations'
import {
  composeReviewUsage,
  composeReviewPricing,
} from '@/modules/run-observability/composition/reviewUsage'
import { composeReviewChecks } from '@/modules/memory/composition/reviewChecks'
import { composeChangeNarrativeInterrupt } from '@/modules/workspace-insight/composition'
import { createArchivedReviewQueries } from '@/modules/collaboration/composition'
import { composeTaskWorkspaceQueries } from '@/modules/task-execution/composition'
import { createWorkspaceContentScope } from '@/modules/source-control/composition'
import {
  readCommittedReviewArtifactBody,
  resolveCollaborationTaskAccess,
} from '@/modules/collaboration/public/queries'
import { composeResourceLimitOperations } from './resourceLimits'
import {
  composeTaskIdleTimeoutOperations,
  killIdleRunProcessTree,
  createTaskIdleTimeoutPersistence,
  type TaskIdleTimeoutOperations,
} from '@/modules/task-execution/composition/taskIdleTimeout'
import type { composeDevelopmentAutomation } from '@/modules/development-automation/composition'
import { composeMrTerminalControl } from '@/modules/integration/composition/webhookTerminalControl'
import type { DigitalEmployeeWorkStartPort } from '@/modules/integration/public/participants'
import { ensureDigitalEmployeeAgentTemplates } from '@/modules/development-automation/public/participants'
import { composeWebhookTerminalWorkspacePrunePolicy } from '@/modules/integration/composition/terminalWorkspaceCleanup'
import { cleanupOrphanedGitCredentialLeases } from '@/platform/execution/local/gitCredentialLease'
import { recoverInterruptedDeliveries } from '@/modules/integration/composition/webhookDelivery'
import { Paths } from '@/platform/configuration/installationPaths'
import { composeDemoResourceCatalogSeedParticipant } from '@/modules/resource-catalog/composition/demoResourceCatalogSeed'
import { composeCapabilityTemplateDemoSeedParticipant } from '@/modules/development-automation/composition/capabilityTemplateDemoSeed'
import { composeLocalInstallationSeedCompletion } from '@/modules/system-operations/composition/installationSeedCompletion'
import { createRecoveryEventRows } from '@/modules/system-operations/composition/recoveryEventRows'
import type { createLogger } from '@/platform/logging/logger'
import type { DatabaseMigrationModule } from '@/modules/system-operations/composition/databaseMigration'
import { composeLocalMcpDiagnostics } from '@/modules/resource-catalog/composition/localMcpDiagnostics'
import {
  createMcpProbeEnvironment,
  type McpProbeOptions,
} from '@/modules/resource-catalog/composition/mcpProbeOperations'
import { createResourceOperationCoordinator } from '@/modules/resource-catalog/composition'
import type {
  LocalMcpDiagnosticRunFixture,
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/composition/localMcpDiagnosticRunner'
import {
  batchOwnerUserId,
  createRepositoryBatchImports,
  type RepositoryBatchImports,
} from '@/modules/source-control/composition'
import { composeProviderAppDeps, type ProviderAppCompositionInput } from '@/bootstrap/httpRoutes'
import { createComposedApp } from '@/bootstrap/httpApplication'
import { buildWebSocketAdapter } from '@/platform/websocket/server'
import { createWebSocketConnections } from '@/platform/websocket/connections'
import {
  buildRealtimeWebSocketChannels,
  type RealtimeWebSocketTopics,
} from '@/modules/runtime-management/composition'
import { createRealtimeTopics } from './realtimeTopics'
import { composeDaemonRealtimePolicy } from '@/bootstrap/daemonRealtimePolicy'
import type {
  McpDiagnosticsRuntime,
  McpDiagnosticsSelection,
} from '@/modules/resource-catalog/composition/mcpDiagnostics'

/** Owned finite resource initialization and runtime-test composition for one application. */
export interface UnstartedApplicationScope {
  readonly trackReady: <T>(ready: Promise<T>) => Promise<T>
  readonly createMcpRuntimeTests: McpDiagnosticsSelection
}

export interface DaemonApplicationInput<
  P extends DatabaseProvider = DatabaseProvider,
> extends DeploymentSessionSelections {
  readonly digitalEmployeeTypePackageDriftPolicy?: 'reject' | 'draft-overlay'
  readonly requiredProvider: DatabaseProvider | null
  /** RFC-425: the deployment kind and SPA marker of the selected profile (tests state standalone). */
  readonly deploymentKind: DeploymentKind
  readonly frontendMarker: string | null
  readonly provider: DaemonApplicationProvider<P>
  readonly db: DaemonApplicationDatabase<P>
  readonly config: Config
  readonly log: ReturnType<typeof createLogger>
  readonly dbPath?: string
  readonly token: string
  /** RFC-698: the host's OIDC login flow table (the daemon start builds it; tests build one per application). */
  readonly oidcLoginFlows: ProviderAppOwnerInput<P>['oidcLoginFlows']
  readonly appHome: string
  readonly configPath: string
  readonly taskLaunchConfiguration: ReturnType<typeof composeTaskLaunchConfiguration>
  /** RFC-524: required — the session passes the daemon host. */
  readonly daemonRuntime: DaemonRuntimeQueries
  readonly daemonStartupLease?: DaemonStartupLease
  readonly lockPath: string
  readonly secretBox: SecretBox
  /** RFC-349 T10 — see `DatabaseSourceWriteWindow`; bootstrap supplies the live one. */
  readonly sourceWriteWindow: DatabaseSourceWriteWindow
  readonly databaseMigration: DatabaseMigrationModule
  readonly dbVersion: number
  readonly maintenanceStatus?: NonNullable<
    ProviderAppCompositionInput<
      SelectedDaemonProviderCore<P>
    >['platform']['maintenance']['maintenanceStatus']
  >
  /** Test-only instance ports. The production session never supplies this object. */
  readonly testSeams?: DaemonApplicationTestSeams<P>
}

export interface DaemonApplicationTestSeams<P extends DatabaseProvider = DatabaseProvider> {
  readonly schedulerDriver?: NonNullable<
    Parameters<typeof composeDaemonTaskExecutionModules>[0]['testSeams']
  >['schedulerDriver']
  readonly buildScheduleLaunch?: BuildScheduleLaunch
  readonly runtimeDiagnosticTestDependencies?: Partial<RuntimeDiagnosticDependencies>
  readonly webhookDispatcher?: typeof createWebhookDispatcher
  readonly mcpRuntimeTestDependencies?: {
    /** RFC-488: Task Execution's local MCP diagnostic runner takes it as its fixture. */
    readonly runFn?: LocalMcpDiagnosticRunFixture['runFn']
    readonly now?: () => number
    readonly capacity?: number
  }
  /** RFC-538: the MCP probe options this application's probes and MCP write clock read (a fake client, a clock). */
  readonly mcpProbeOptions?: () => McpProbeOptions | undefined
  readonly intentTestDependencies?: {
    readonly runFn?: (opts: SystemAgentRunOptions) => Promise<SystemAgentRunResult>
  }
  readonly workflowRuntime?: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['resourceCatalog']['workflows']['runtime']
  readonly opencodeVersion?: string | null
  readonly codeHostFetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly webhookTerminalControl?: typeof composeMrTerminalControl
  readonly systemOperations?: SelectedDaemonProviderCore<P>['systemOperations']
  /** RFC-651: the fixture database's pre-RFC-221 daemon-token access (see `CreateAuthRuntimeInput`). */
  readonly legacyDaemonTestAccess?: boolean
}

export type DaemonApplicationPhase =
  | { readonly kind: 'daemon' }
  | { readonly kind: 'unstarted'; readonly scope: UnstartedApplicationScope }

export interface DaemonApplication<P extends DatabaseProvider = DatabaseProvider> {
  readonly modules: ProviderAppOwnerInput<P>['modules']
  readonly operations: {
    readonly workspaceMaintenance: ReturnType<typeof composeTaskWorkspacePruneCommand>
    readonly resourceLimits: ReturnType<typeof composeResourceLimitOperations>
    readonly taskIdleTimeout: TaskIdleTimeoutOperations
    readonly integrationIdentityAccess: ProviderAppOwnerInput<P>['integrationIdentityAccess']
    readonly resourcePackageApplyActivity: DaemonApplicationRuntime<P>['resourcePackageActivity']
  }
  readonly lifecycleSteps: Omit<DaemonBootSteps, 'maintenance-boot-snapshot'>
  readonly core: SelectedDaemonProviderCore<P>
  readonly app: ReturnType<typeof createComposedApp>
  readonly webSocket: ReturnType<typeof buildWebSocketAdapter>
  /**
   * RFC-668: the application's realtime topics — its publishers and its channel table share them; the session relays run
   * observation's frames onto `observation`, test fixtures subscribe and publish on them.
   */
  readonly realtimeTopics: RealtimeWebSocketTopics
  readonly runtime: DaemonApplicationRuntime<P>
  /**
   * RFC-712: the lifecycle half of this application's work admission. The runtime session holds it as its third
   * admission pair (closed while frozen, reopened by `resume`); the provider-switch freeze closes and drains it.
   */
  readonly applicationWork: ApplicationWorkControl
}

/**
 * Closed daemon-lifetime participants selected together with the HTTP graph.
 * The start command owns timers and workers; it receives no route dependency
 * builders and cannot accidentally re-compose a second provider graph.
 */
export interface DaemonApplicationRuntime<P extends DatabaseProvider = DatabaseProvider> {
  readonly workspaceQueries: ReturnType<typeof composeTaskWorkspaceQueries>
  readonly workflowEvaluations: ReturnType<typeof composeWorkflowEvaluations>
  readonly reviewRuns: ReturnType<typeof composeReviewRuns>
  readonly reviewChecks: ReturnType<typeof composeReviewChecks>
  readonly taskExecutionModules: DaemonTaskExecutionModules<P>
  readonly taskExecution: SelectedTaskExecutionProviderRuntime
  /**
   * RFC-359 —— 装配好的协作命令上下文。暴露它不是为了给 daemon 用（daemon 不碰它），
   * 而是为了让**测试夹具能把应用自己建的那一份交给用例**。合一前一批用例为了拿到它，
   * 在外面用 `createCollaborationCommandContext({...})` 再建一份一模一样的、再从
   * `AppDeps.collaborationContext` 塞回去——那个形状把用例钉死在 SQLite 上。
   */
  readonly collaborationContext: CollaborationRouteContext
  readonly scheduledTasks: DaemonScheduledTaskModules['scheduledTaskRuntime']
  readonly scheduledTaskIdentityAccess: ScheduleAuthorityRuntime
  readonly memory: ReturnType<typeof composeMemoryOperationsFor>
  readonly developmentAutomation: ReturnType<typeof composeDevelopmentAutomation>
  readonly digitalEmployee: DigitalEmployeeModuleWithRuntime
  readonly digitalEmployeeModules: DaemonDigitalEmployeeModules
  readonly developmentAutomationModules: DaemonDevelopmentAutomationModules
  readonly archivedNodeEvents?: TaskArchivedEventsReader
  /** RFC-433: the hosted CrewStation event ingress; `null` in a standalone deployment. */
  readonly crewStationEvents: CrewStationEventIngress | null
  readonly eventCenter: DaemonIntegrationModules['eventCenter']
  readonly fusion: DaemonFusionModules['fusionOperations']
  readonly resourceLimits: ReturnType<typeof composeResourceLimitOperations>
  /** RFC-350：不活跃超时收割（僵尸任务）的 provider-bound operations。 */
  readonly taskIdleTimeout: TaskIdleTimeoutOperations
  /** RFC-548: the daemon's one set of batch imports — the session's GC ticker evicts completed batches from it. */
  readonly repositoryBatchImports: RepositoryBatchImports
  /** RFC-712: the host-level webhook spool's replay through this application's ingress (`webhook-spool-replay`). */
  readonly webhookSpoolReplay: ProviderAppComposition<P>['webhookSpoolReplay']
  readonly mcpRuntimeTests: McpDiagnosticsRuntime
  readonly webhookTerminalControl: ReturnType<typeof composeMrTerminalControl>
  /** RFC-724: Task Execution's workspace reclamation (the finalization triggers and the boot recovery share it). */
  readonly workspaceMaintenance: ReturnType<typeof composeTaskWorkspacePruneCommand>
  readonly intentModules: DaemonIntentModules
  readonly resourcePackageActivity: ResourcePackageApplyActivityQuery
  /** RFC-616: the text-theme analysis queue the session's `process-insight` job works. */
  readonly processInsights: ProviderAppComposition<P>['processInsights']
  /**
   * RFC-633: the run statistics projection — the session runs its jobs, binds its marks to the
   * durable consumers and relays its frames to `/ws/observation`.
   */
  readonly observationProjection: ProviderAppComposition<P>['observationProjection']
  /** RFC-633 D6: SQLite read Workers (or PostgreSQL pool limiters) paused with the provider session. */
  readonly statisticsReaders: ProviderAppComposition<P>['statisticsReaders']
  readonly driveHumanGateContinuation: (input: {
    readonly taskId: string
    readonly continuationRef: string
  }) => Promise<void>
}

export async function composeDaemonApplication<P extends DatabaseProvider>(
  input: DaemonApplicationInput<P>,
  phase: DaemonApplicationPhase,
): Promise<DaemonApplication<P>> {
  const adapter = DAEMON_SESSION_ADAPTERS[input.provider.provider] as DaemonSessionAdapter<P>
  if (input.requiredProvider !== null && input.requiredProvider !== input.provider.provider)
    throw new Error('hosted-deployment-requires-postgresql')
  const log = input.log
  // RFC-432: the session-scoped selections are built here, from this session's own database.
  const session = Object.freeze({ db: input.db, appHome: input.appHome })
  // RFC-652: the session's skill boot availability rides on its own database (RFC-548), attached before any module is
  // composed; the `skill-availability-gate` step activates it and the post-ready reverify fills it.
  attachSkillBootAvailability(input.db, createSkillBootAvailability())
  const content = input.contentStore(session)
  // RFC-430: the provider is stateless (each check reads inside the caller's transaction); no deployment selects one.
  const historyRestrictions = createActiveHistoryRestrictionProvider()
  const { nodeRunHistoryRestrictions, gateHistoryRestrictions } =
    createHistoryRestrictionBindings(historyRestrictions)
  const installation = await readActiveEpochInstallation(input.db)
  await initializeClarifyHistory(input.db).catch((error: unknown) => {
    log.warn('clarify history initialization failed; reads will retry', {
      error: error instanceof Error ? error.message : String(error),
    })
  })
  const skillContent = input.skillContent(session)
  const reviewArtifacts = input.reviewArtifacts({ ...session, content })
  await createCodeHistoryIndexCommands({
    db: input.db,
    content,
    installation: installation.history,
  }).initialize()
  const codeHistory = createCodeHistoryQueryReader({
    db: input.db,
    installation: installation.history,
  })
  // RFC-431: the deployment states every selection below; nothing here substitutes a default.
  const developmentPurposeRoot = composeDevelopmentPurposeRoot({
    selection: input.developmentPurposes,
    evidenceArtifacts: input.evidenceArtifacts,
  })
  const taskRunRoot = bindTaskRunRootSelection(input.taskRunSelection)
  const { nodeRunPrompts, portArtifacts } = taskRunRoot
  const workspaceExcludeProfilesFor = () => input.workspaceExcludeProfiles
  const { workspaceUploads, isolationWorkspaces, repositoryGitWorkspaces, workspaceReads } = input
  const developmentWorkspaceEffects = selectDevelopmentWorkspaceEffectBinding({
    actionWorkspaceEffects: input.actionWorkspaceEffects,
  })
  const applicationConfiguration = input.applicationConfiguration
  const configuration = applicationConfiguration.queries
  const taskLaunchConfiguration = input.taskLaunchConfiguration
  // RFC-548: the daemon's one set of batch imports — the HTTP operations start and read batches on it, the realtime
  // policy looks up a batch's owner on it, and the session's GC ticker evicts completed ones from it.
  const repositoryBatchImports = createRepositoryBatchImports()
  // RFC-712 (RFC-294 S20 direction): the application's work admission — one per application, never module state.
  // Its consumer half goes to the work that outlives a response (MCP tools, webhook recording, event notifications,
  // workspace finalisation); its control half to the runtime session the provider-switch freeze drives.
  const applicationWork = createApplicationWork()
  // RFC-712: the host-level webhook spool (the application home's `webhook-spool/`, shared by a switch's source and
  // candidate applications).
  const webhookSpool = composeLocalWebhookDeliverySpool(input.appHome)
  // RFC-633: run observation reads every owner's facts and is composed in `http` below, while the
  // owners need its sink, deletion and archive halves now. Lexical closures over `http` (passive
  // composition: nothing invokes them before `http` is assigned) break the cycle with no nullable
  // slot or late-binding step; removing `http.observationProjection` fails typechecking.
  const statistics: {
    readonly factChanges: ProcessFactChangeSink
    readonly deletion: TaskDeletionObservationPort
    readonly archive: TaskArchiveObservationPort
  } = Object.freeze({
    factChanges: Object.freeze<ProcessFactChangeSink>({
      changed: (change) => http.observationProjection.factChanges.changed(change),
    }),
    deletion: Object.freeze<TaskDeletionObservationPort>({
      deletedInTx: (tx, deletionInput) =>
        http.observationProjection.deletion.deletedInTx(tx, deletionInput),
      afterDeletedCommit: (taskIds) =>
        http.observationProjection.deletion.afterDeletedCommit(taskIds),
    }),
    archive: Object.freeze<TaskArchiveObservationPort>({
      notReadyRoots: (db, trees, options) =>
        http.observationProjection.archive.notReadyRoots(db, trees, options),
      markArchivedInTx: (tx, taskIds) =>
        http.observationProjection.archive.markArchivedInTx(tx, taskIds),
    }),
  })
  const realtimePolicy = composeDaemonRealtimePolicy({
    resourceVisibility: {
      canViewResource: (actor, type, row) =>
        resourceCatalog.authorization.canViewResource(actor, type, row),
    },
    memoryVisibility: {
      canViewMemory: (authority, actor, scope) =>
        memoryCatalog.queries.canView({ authority, actor }, scope),
    },
    repoImportOwnerUserId: (batchId) => batchOwnerUserId(repositoryBatchImports, batchId),
    redactTaskEventPayload: redactEventPayload,
  })
  // RFC-649: the application's one WebSocket connection set; every write point below and the adapter share it.
  const webSocketConnections = createWebSocketConnections()
  const realtimeRevalidation = webSocketConnections.revalidation
  // RFC-668: the application's realtime topics; every publisher below and the channel table share them.
  const realtimeTopics = createRealtimeTopics()
  const selectedCore = composeDaemonProviderCore({
    daemonToken: input.token,
    db: input.db,
    legacyDaemonTestAccess: input.testSeams?.legacyDaemonTestAccess,
    credentials: input.credentials,
    sourceWriteWindow: input.sourceWriteWindow,
    adapters: adapter.core(input),
    appHome: input.appHome,
    secretBox: input.secretBox,
    realtimePolicy,
    // RFC-719: identity-access's revocation labels are the triggers' log labels (no control frame).
    onCredentialRevoked: (reason) => realtimeRevalidation.revoked({ reason }),
    identityEvents: {
      authorityRevisionChanged({ userId, revision, onFailure }) {
        realtimeRevalidation.authorityChanged(userId, revision, onFailure)
      },
    },
    presenceProjection: {
      publish(changes) {
        const [head, ...rest] = changes
        if (head === undefined) return
        realtimeTopics.presence.publish({
          type: 'presence.changed',
          changes: [head, ...rest],
        })
      },
    },
  })
  const core =
    input.testSeams?.systemOperations === undefined
      ? selectedCore
      : Object.freeze({ ...selectedCore, systemOperations: input.testSeams.systemOperations })
  // Cold restore is a provider boot hook, not an HTTP/background operation.
  // Apply it while admission is still closed and before any owner module reads
  // the selected schema. A live non-empty target is rejected by the restore
  // coordinator; bootstrap never drops or aliases the active schema.
  if (phase.kind === 'daemon') {
    await adapter.afterCore(core)
  }

  const identityAccess = core.identityAccess
  // RFC-538: one MCP probe environment per application — the in-process probe, the probe use cases and the MCP
  // write clock all read it.
  const mcpProbe = createMcpProbeEnvironment(input.testSeams?.mcpProbeOptions ?? (() => undefined))
  // RFC-706 (RFC-294 S20): one MCP operation coordinator per application — the MCP catalog and its write clock, the
  // probe use cases and the runtime tests linearize through it (the diagnostics are composed before the catalogs).
  const mcpOperationCoordinator = createResourceOperationCoordinator()
  const observationModules = composeDaemonObservationModules({
    db: input.db,
    appHome: input.appHome,
    configuration,
    notificationKey: applicationConfiguration.notificationKey,
    identityAccess,
    daemonActor: core.daemonActor,
    runtimeRegistry: core.runtimeRegistry,
    mcpCatalog: () => mcpCatalog,
    mcpProbe,
    mcpOperationCoordinator,
    mcpRuntimeTestUpdates: realtimeTopics.mcpRuntimeTests,
    adapters: {
      systemAgentRunFamily: input.systemAgentRunFamily,
      // RFC-488: a test fixture selects the local family in the daemon phase (the CrewStation family has no fixture
      // branch); the unstarted scope composes the local family itself and tracks it for disposal.
      mcpDiagnostics:
        phase.kind !== 'daemon'
          ? phase.scope.createMcpRuntimeTests
          : input.testSeams?.mcpRuntimeTestDependencies?.runFn === undefined
            ? input.mcpDiagnostics
            : composeLocalMcpDiagnostics,
      runtimeManagement: input.runtimeManagement,
      workspacePresence: input.workspacePresence,
    },
    mcpRuntimeTestDependencies: input.testSeams?.mcpRuntimeTestDependencies ?? {},
    runtimeDiagnosticTestDependencies: input.testSeams?.runtimeDiagnosticTestDependencies,
    processFactChanges: statistics.factChanges,
  })
  const { observationCalls, memorySystemAgentBinding, runtimeSessionLeases, mcpRuntimeTests } =
    observationModules
  const resourceCatalogModules = composeDaemonResourceCatalogModules({
    db: input.db,
    accounts: core.accountReads,
    appHome: input.appHome,
    skillContent,
    pluginInstaller: input.pluginInstaller,
    runtimeProfiles: { get: (name) => core.runtimeRegistry.getRuntime(name) },
    mcpRuntime: {
      prepareDelete: (id) => mcpRuntimeTests.prepareMcpDelete(id),
      reconcileDurableIntents: () => mcpRuntimeTests.reconcileDurableIntents(),
    },
    mcpProbe,
    mcpOperationCoordinator,
    aclChangeNotice: { aclChanged: () => realtimeRevalidation.revoked(RESOURCE_ACL_REVALIDATION) },
    realtime: { workflows: realtimeTopics.workflows, workgroups: realtimeTopics.workgroups },
  })
  const {
    resourceCatalog,
    agentResourceIntegrity,
    skillCatalogBoot,
    mcpCatalog,
    digitalEmployeeAgentTemplates,
  } = resourceCatalogModules
  const repositoryCredentials = composeDaemonRepositoryCredentials({
    db: input.db,
    appHome: input.appHome,
    secretBox: input.secretBox,
    developmentPurposeRoot,
    repositoryWorkspaceStore: core.repositoryWorkspaceStore,
    repositoryWorkspaceOperations: core.repositoryWorkspaceOperations,
    repositoryTransportCredentialRepository: core.repositoryTransportCredentialRepository,
    codeHostFetch: input.testSeams?.codeHostFetch,
    repositoryPublicationTransport: input.repositoryPublicationTransport,
    developmentWorkspaceRepositoryPreparation: input.developmentWorkspaceRepositoryPreparation,
  })
  const { repositoryTransport, codeHostConnections, developmentCodeHost } = repositoryCredentials
  const repositoryTransportRepository = core.repositoryTransportCredentialRepository
  // RFC-534: the session's two policies (a process registration before, re-run on every resume): integration's webhook
  // terminal workspace prune policy for Task Execution and its source termination, and memory's distill admission policy.
  // Both re-read the configuration on every call, as the registered ones did.
  // RFC-565: the policy reads a task's trigger attribution through Task Execution's trigger read, built on the root db.
  const terminalWorkspacePrune = composeWebhookTerminalWorkspacePrunePolicy({
    taskTriggers: createTaskTriggerQueries(input.db),
    enabled: async () => (await configuration.read()).webhookTaskWorkspaceAutoCleanup,
  })
  const distillPolicy = async () => {
    try {
      return resolveDistillPolicy(await configuration.read())
    } catch {
      return DEFAULT_DISTILL_POLICY
    }
  }
  const memoryModules = composeDaemonMemoryModules({
    db: input.db,
    accounts: core.accountReads,
    distillPolicy,
    nodeRunPrompts,
    systemAgentBinding: memorySystemAgentBinding,
    // RFC-487: the distiller resolves its runtime through runtime-management's internal-agent resolution.
    runtimeProfiles: {
      resolve: (request) => core.runtimeRegistry.resolveInternalAgentRuntime(request),
    },
    contexts: identityAccess.contexts,
    reviewedArtifacts: {
      read: async (finalPath) =>
        await readCommittedReviewArtifactBody(boundCollaborationContext, finalPath),
    },
    realtime: {
      memories: realtimeTopics.memories,
      distillJobs: realtimeTopics.memoryDistillJobs,
    },
  })
  const { memoryOperations, memoryCatalog } = memoryModules
  const taskExecutionModules: DaemonTaskExecutionModules<P> = composeDaemonTaskExecutionModules({
    db: input.db,
    content,
    historyRestrictions: nodeRunHistoryRestrictions,
    terminalWorkspacePrune,
    taskMembershipRealtime: {
      membersChanged: () => realtimeRevalidation.revokedAndWait(TASK_MEMBERS_REVALIDATION),
      // RFC-671: after the awaited revalidation, the task list hears the change (before ∪ after audience beside it).
      announceMembersChanged: (taskId, visibleUserIds) =>
        realtimeTopics.tasksList.publish(
          { type: 'task.members.changed', taskId },
          { kind: 'task.members-changed-audience', taskId, visibleUserIds },
        ),
    },
    realtime: realtimeTopics.task,
    tasksList: realtimeTopics.tasksList,
    appHome: input.appHome,
    // RFC-710: the profile's lease table (the host state); the source and candidate applications share it.
    materializingSpaces: input.hostState.materializingSpaces,
    configPath: input.configPath,
    secretBox: input.secretBox,
    taskLaunchConfiguration,
    adapters: adapter.taskExecution(input),
    core,
    observation: observationModules,
    resources: {
      ...resourceCatalogModules,
      owners: composeOwnerIdentityQueries(input.db),
    },
    repository: repositoryCredentials,
    memory: memoryModules,
    selection: {
      taskRunBinding: taskRunRoot.drive,
      workspaceExcludeProfilesFor,
      nodeRunPrompts,
      portArtifacts,
      isolationWorkspaces,
      repositoryGitWorkspaces,
      workspaceGitOperations: input.workspaceGitOperations,
      archive: input.taskArchive,
      workspaceReads,
      effects: input.taskDeletionEffects,
      archivedEvents: input.archivedNodeEvents,
      reviewArtifacts,
      reviewRollbackSnapshots: input.reviewRollbackSnapshots,
      workspaceUploads,
      inputFiles: input.taskInputFiles,
      preparationEffects: input.repositoryPreparationEffects,
      scratchEffects: input.scratchWorkspaceEffects,
      recoverySelection: input.taskRecovery === null ? null : input.taskRecovery(identityAccess),
      fusionWorkspaces: input.fusionWorkspaceEffects,
    },
    // RFC-712 (I-14): admitted, so the freeze drains it; while closed it is skipped and the durable prune claim stays
    // for the nudge consumer or the GC.
    finalizeWorkspace: async (taskId) => {
      await applicationWork.work.run(
        'workspace-finalization',
        async () => await workspaceMaintenance.finalizeClaimedWorkspace(taskId),
      )
    },
    statistics: {
      factChanges: statistics.factChanges,
      deletion: statistics.deletion,
      archive: statistics.archive,
    },
    testSeams:
      phase.kind === 'unstarted'
        ? { schedulerDriver: input.testSeams?.schedulerDriver }
        : undefined,
  })
  const taskExecutionProvider = taskExecutionModules
  const taskExecutionResources = taskExecutionModules.resources
  const taskExecutionPersistence = taskExecutionModules.persistence
  const boundCollaborationContext = taskExecutionModules.collaboration
  const workspaceQueries = composeTaskWorkspaceQueries({
    load: taskExecutionProvider.routes.tasks.get,
    contentScope: (workspaceRef) =>
      createWorkspaceContentScope(workspaceRef, input.workspaceContent),
  })
  const reviewRuns = composeReviewRuns({
    caseRepository: async (caseId): Promise<string | null> => {
      const graph = digitalEmployeeModules.graph
      const design = await graph.queries.byCase(caseId)
      return design ? (await graph.commands.document(design.id)).repositoryId : null
    },
    db: input.db,
    runtimes: runtimeCapabilityFacts,
    outcome: taskExecutionProvider.readModels.executionOutcome,
    kernel: taskExecutionModules.hostTasks.launch,
    authority: taskExecutionModules.hostTasks.resourceAuthorityFor,
    delegated: async (ownerUserId, taskId) => {
      const delegated = await identityAccess.delegatedRequests.forTaskExecution({
        ownerUserId,
        taskId,
      })
      return delegated ? { ...delegated, resources: taskExecutionResources } : null
    },
    available: (actor) =>
      resourceCatalogModules.workflowCatalog.queries.list(
        identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(actor),
      ),
    runtime: (name) => core.runtimeRegistry.resolveAgentRuntime(name, undefined),
    visible: async (actor, taskId) =>
      (await resolveCollaborationTaskAccess(boundCollaborationContext, { actor, taskId })).visible,
    read: (taskId, path) => workspaceQueries.readDisplay(taskId, path),
    diff: (ref, from) => workspaceReads.gitDiffSnapshot(ref, from),
    cancel: (taskId) => taskExecutionModules.hostTasks.cancelTask(taskId),
    usage: composeReviewUsage(input.db),
  })
  const reviewChecks = composeReviewChecks({
    designTargets: async (actor, repoId, term) => {
      if (
        !actor.permissions.has('digital-employees:read') ||
        !actor.permissions.has('development-missions:interact')
      )
        return []
      const access = employeeCaseRouteAccess(digitalEmployeeModules.module.runtime)
      return digitalEmployeeModules.graph.queries.repositoryDesigns(repoId, term, (caseId) =>
        access.authorize(actor, caseId, true).then(
          () => true,
          () => false,
        ),
      )
    },
    watchDestination: async (actor, repoId, ref, marker) => {
      const graph = digitalEmployeeModules.graph
      const row = await graph.queries.identity(ref.designId)
      if (!row || !actor.permissions.has('digital-employees:read')) return null
      await employeeCaseRouteAccess(digitalEmployeeModules.module.runtime).authorize(
        actor,
        row.caseId,
        false,
      )
      const doc = await graph.commands.document(ref.designId, ref.revision)
      const watch = doc.decisionWatches?.find(
        (w) => w.id === ref.watchId && w.alternatives.endsWith(marker),
      )
      return doc.repositoryId === repoId && watch
        ? {
            ...ref,
            caseId: doc.caseId,
            requirementId: watch.requirementId,
            sourceRevision: watch.source.revision,
            anchor: watch.anchor,
          }
        : null
    },
    commentOrigin: async (actor, taskId, repoId) =>
      (await reviewRuns.choices(actor, { source: 'comment', taskId, repoId })).find(
        (t) => t.sourceCaseId,
      ),
    db: input.db,
    archives: createArchivedReviewQueries(input.db),
    catalog: memoryCatalog,
    readBody: (path) => readCommittedReviewArtifactBody(boundCollaborationContext, path),
    authority: (actor) => ({
      actor,
      authority: identityAccess.directAuthority.authorityForLegacyProjection(actor),
    }),
    system: memorySystemAgentBinding,
    runtime: {
      resolve: async (request) =>
        core.runtimeRegistry.resolveInternalAgentRuntime({
          ...request,
          defaultRuntime: (await configuration.read()).defaultRuntime,
        }),
    },
    visible: reviewRuns.visible,
    reconcile: reviewRuns.reconcile,
    snapshot: reviewRuns.target,
    target: async (actor, ref) => (await reviewRuns.target(actor, ref)).target,
    method: async (actor, ref) => (await reviewRuns.method(actor, ref)).method,
    prepare: async (actor, request, ref, example, trialId) =>
      reviewRuns.plan({
        taskId: ulid(),
        purpose: 'check-trial',
        sampleId: trialId,
        input: example,
        budget: request.budget,
        snapshot: await reviewRuns.target(actor, request.target),
        selected: await reviewRuns.method(actor, ref),
      }),
  })
  const workflowEvaluations = composeWorkflowEvaluations({
    db: input.db,
    runs: reviewRuns,
    price: composeReviewPricing(input.db),
    check: reviewChecks.confirmed,
    activeReviewer: async (id) =>
      (await core.accountReads(input.db).activeUserIds([id])).includes(id),
  })
  // RFC-724: Task Execution's workspace reclamation over its own rows and claims; the deployment's maintenance filesystem
  // is the reclamation participant.
  const workspaceMaintenance = composeTaskWorkspacePruneCommand({
    db: input.db,
    reclamation: input.workspaceMaintenanceFilesystem,
    terminalMaintenance: taskExecutionPersistence.terminalMaintenance,
  })

  const fusionModules: DaemonFusionModules = composeDaemonFusionModules({
    db: input.db,
    skillContent,
    memories: memoryCatalog,
    tasks: taskExecutionProvider.fusion,
  })
  const { fusionOperations } = fusionModules
  const scheduledTaskModules = composeDaemonScheduledTaskModules({
    db: input.db,
    accounts: core.accountReads,
    assertAgentIntegrity: (agentIds) =>
      agentResourceIntegrity.launch.assertUsable({ rootAgentIds: agentIds }),
    revalidation: realtimeRevalidation,
    realtime: realtimeTopics.scheduledTasks,
  })
  const { scheduledTaskRuntime } = scheduledTaskModules
  const integrationIdentityAccess = Object.freeze({
    ...identityAccess,
    integrationTriggerResources: scheduledTaskRuntime.integrationTriggerResources,
    taskExecutionResources,
  })
  const digitalEmployeeWorkStart = Object.freeze<DigitalEmployeeWorkStartPort>({
    launch: (request) => digitalEmployeeModules.workStart.launch(request),
  })
  const integrationModules = composeDaemonIntegrationModules({
    db: input.db,
    secretBox: input.secretBox,
    terminalWorkspacePrune,
    configuration,
    scheduledTaskRuntime,
    identityAccess: integrationIdentityAccess,
    bindEventAutomationContexts: createEventAutomationDelegatedContextBinding,
    runtimeRegistry: taskExecutionProvider.executionModule.runtimeRegistry,
    // RFC-711: the source termination takes each task's turn in the application's review mutation queue.
    reviewMutationQueue: taskExecutionProvider.reviewMutationQueue,
    workspaceMaintenance,
    taskExecutions: taskExecutionProvider.trigger.taskExecutions,
    digitalEmployeeWorkStart,
    developmentCodeHostBinding: developmentCodeHost.binding,
    developmentPurposeRoot,
    adapters: {
      customObserverPrograms: input.customObserverPrograms,
      beforeEventObservationWrite: input.beforeEventObservationWrite,
      crewStationEvents: input.crewStationEvents,
      webhookDispatcher: input.testSeams?.webhookDispatcher ?? createWebhookDispatcher,
      webhookTerminalControl: input.testSeams?.webhookTerminalControl ?? composeMrTerminalControl,
    },
  })
  const { webhookTerminalControl, eventCenter } = integrationModules
  const digitalEmployeeModules = composeDaemonDigitalEmployeeModules({
    historyRestrictions: nodeRunHistoryRestrictions,
    tasksList: realtimeTopics.tasksList,
    graphAssist: {
      registry: core.runtimeRegistry,
      getDefaultRuntime: async () => (await configuration.read()).defaultRuntime,
      binding: observationModules.narrativeSystemAgentBinding,
    },
    // RFC-713: design-assist generations run as this application's abortable work.
    applicationWork: applicationWork.work,
    verificationCommands: input.verificationCommands,
    repositoryRevisionContent: input.repositoryRevisionContent,
    content,
    writerInstallation: installation.writer,
    db: input.db,
    appHome: input.appHome,
    configuration,
    log,
    typePackageDriftPolicy: input.digitalEmployeeTypePackageDriftPolicy,
    core: {
      daemonActor: core.daemonActor,
      userDirectory: identityAccess.userDirectory,
      directAuthority: identityAccess.directAuthority,
    },
    resources: resourceCatalogModules,
    repository: repositoryCredentials,
    integration: integrationModules,
    taskExecution: taskExecutionModules,
    developmentPurposeRoot,
    workspaceEffects: developmentWorkspaceEffects,
    repositoryBaselines: input.repositoryBaselines,
    evidenceArtifacts: input.evidenceArtifacts,
    graphDevelopmentArtifacts: input.graphDevelopmentArtifacts,
    repositoryCandidateEffects: input.repositoryCandidateEffects,
    conflictMergeWorkspaceEffects: input.conflictMergeWorkspaceEffects,
    adapters: {
      employeePrograms: input.employeePrograms,
      employeeInputArtifacts: input.employeeInputArtifacts,
      employeeCaseWorkspaceEffects: input.employeeCaseWorkspaceEffects,
      programFixtureProcess: input.programFixtureProcess,
    },
    processFactChanges: statistics.factChanges,
  })
  const developmentAutomationModules = composeDaemonDevelopmentAutomationModules({
    db: input.db,
    appHome: input.appHome,
    log,
    developmentPurposeRoot,
    workspaceEffects: developmentWorkspaceEffects,
    repository: repositoryCredentials,
    integration: integrationModules,
    hostTasks: taskExecutionModules.hostTasks,
    writerCutover: digitalEmployeeModules.writerCutover,
    verificationCommands: input.verificationCommands,
    repositoryBaselines: input.repositoryBaselines,
    repositoryCandidateEffects: input.repositoryCandidateEffects,
    conflictMergeWorkspaceEffects: input.conflictMergeWorkspaceEffects,
    evidenceArtifacts: input.evidenceArtifacts,
    actionWorkspaceEntries: input.actionWorkspaceEntries,
    // RFC-714: mission drives, terminal watches and terminal observations run as this application's abortable work.
    applicationWork: applicationWork.work,
  })
  const digitalEmployee = digitalEmployeeModules.module
  const digitalEmployeePlatformTools = digitalEmployeeModules.platformTools
  const developmentAutomation = developmentAutomationModules.automation
  // RFC-368 实现门 P2-1：资源上限与空闲收割都带真实原因取消（`resource-reaped`），状态与原因
  // 同一次写入落下——此前按 `user` 取消、事后改写原因，中间几秒像是用户取消的。
  const resourceLimitOperations = composeResourceLimitOperations({
    db: input.db,
    cancelTask: (taskId, reason) =>
      taskExecutionProvider.cancellation.cancel({
        taskId,
        cause: { kind: 'resource-reaped', ...reason },
      }),
    processFactChanges: statistics.factChanges,
  })
  const taskIdleTimeoutOperations = composeTaskIdleTimeoutOperations({
    // RFC-654: committed gate decisions (human activity) are collaboration's facts.
    // RFC-665: the reap audit lands in system operations' recovery events.
    persistence: createTaskIdleTimeoutPersistence(
      input.db,
      composeTaskRecoveryHumanGateFacts(input.db),
      createRecoveryEventRows,
    ),
    cancelTask: (taskId, reason) =>
      taskExecutionProvider.cancellation.cancel({
        taskId,
        cause: { kind: 'resource-reaped', ...reason },
      }),
    killRunProcessTree: killIdleRunProcessTree,
  })
  const intentModules = composeDaemonIntentModules({
    db: input.db,
    appHome: input.appHome,
    configuration,
    log,
    core: identityAccess,
    // RFC-472: identity-access satisfies intent's owner-admission port; the worker and HTTP families share it.
    ownerAdmission: composeDurableWorkOwnerAdmission(identityAccess),
    accounts: core.accountReads,
    resources: resourceCatalogModules,
    observation: observationModules,
    digitalEmployee: digitalEmployeeModules,
    adapters: {
      intentArtifacts: input.intentArtifacts(session),
      httpTurnFixture: input.testSeams?.intentTestDependencies?.runFn,
    },
    realtime: realtimeTopics.intentSessions,
    // RFC-713: every Intent turn runs as this application's abortable work.
    applicationWork: applicationWork.work,
  })
  const http = composeProviderAppComposition({
    historyRestrictions: gateHistoryRestrictions,
    applicationWork: applicationWork.work,
    webhookSpool,
    workspaceQueries,
    reviewRuns,
    reviewChecks,
    workflowEvaluations,
    codeHistory,
    repositoryBatchImports,
    repoImportRealtime: realtimeTopics.repoImport,
    taskRealtime: realtimeTopics.task,
    db: input.db,
    token: input.token,
    oidcLoginFlows: input.oidcLoginFlows,
    appHome: input.appHome,
    secretBox: input.secretBox,
    dbVersion: input.dbVersion,
    opencodeVersion: phase.kind === 'daemon' ? null : (input.testSeams?.opencodeVersion ?? null),
    applicationConfiguration,
    executionAuthority: input.executionAuthority,
    deploymentKind: input.deploymentKind,
    frontendMarker: input.frontendMarker,
    databaseTelemetry: input.provider.telemetry,
    maintenanceStatus: input.maintenanceStatus,
    daemonRuntime: input.daemonRuntime,
    databaseMigration: input.databaseMigration,
    portArtifacts,
    integrationIdentityAccess,
    processFactChanges: statistics.factChanges,
    statisticsDatabase: phase.kind === 'daemon' ? adapter.statisticsDatabase(input) : null,
    statisticsReadersPaused: phase.kind === 'daemon',
    modules: {
      core,
      repository: repositoryCredentials,
      resourceCatalog: resourceCatalogModules,
      observation: observationModules,
      memory: memoryModules,
      taskExecution: taskExecutionModules,
      scheduledTasks: scheduledTaskModules,
      integration: integrationModules,
      fusion: fusionModules,
      digitalEmployee: digitalEmployeeModules,
      developmentAutomation: developmentAutomationModules,
      intent: intentModules,
    },
    selections: {
      resourcePackageSkillArtifacts: input.resourcePackageSkillArtifacts(session),
      resourcePackagePluginArtifacts: input.resourcePackagePluginArtifacts,
      // RFC-430: package content is the selected skill content's own reader.
      resourcePackageSkillContent: skillContent.packageContent,
      workspaceContent: input.workspaceContent,
      runtimeInventoryContent: input.runtimeInventoryContent,
      repositoryRevisionContent: input.repositoryRevisionContent,
      codeReviewArtifacts: input.codeReviewArtifacts,
      hostState: input.hostState,
      repositoryMirrors: input.repositoryMirrors,
      // RFC-725: collaboration's review gate rolls back through the deployment's workspace git operations.
      workspaceGitOperations: input.workspaceGitOperations,
    },
    testSeams: {
      codeHostRuntime: { codeHostFetch: input.testSeams?.codeHostFetch },
      workflowRuntime: phase.kind === 'daemon' ? undefined : input.testSeams?.workflowRuntime,
      buildScheduleLaunch: input.testSeams?.buildScheduleLaunch,
    },
  })
  // RFC-359 W3-T4（P0-3 / P0-4）：boot 恢复四步与 SQLite 同一段序列（composition/bootRecovery.ts）——
  // 撤销旧 daemon 的 owner → 收割孤儿 run → 修 runtime session lease → 清算 effect 并释放 / 闭合 owner。
  // 必须在 HTTP 与任何自动续跑之前；此前 PG daemon 从未跑过，重启一次就把上一代任务永久卡在 running。
  const lifecycleSteps: DaemonApplication<P>['lifecycleSteps'] = {
    'runtime-declarations': async () => {
      const { notModeled } = assertRuntimeDeclarations(RUNTIME_KINDS.map(getRuntimeDriver))
      if (notModeled.length > 0) {
        log.info('runtime declaration self-check: not-modeled dispositions', { notModeled })
      }
    },
    'runtime-registry': async () => {
      await initializeRuntimeRegistryBoot({
        operations: core.runtimeRegistry,
        configuration: await configuration.read(),
        onRecoverableFailure(error) {
          log.warn('builtin runtime seed on boot failed', {
            error: error instanceof Error ? error.message : String(error),
          })
        },
      })
    },
    'transport-projections': async () => {
      await reconcileRepositoryTransportConnectionProjections(
        repositoryTransportRepository,
        repositoryTransport.adminConnections,
      )
    },
    'git-credential-lease-cleanup': async () => {
      const removedCredentialLeases = cleanupOrphanedGitCredentialLeases(input.appHome)
      if (removedCredentialLeases > 0) {
        log.info('orphaned git credential leases removed', { count: removedCredentialLeases })
      }
    },
    'daemon-identity': providerBootStep(input.provider.provider, 'daemon-identity', async () => {
      await core.daemonActor('postgresql-daemon-system-identity-not-admitted')
    }),
    'skill-operation-recovery': async () => {
      await skillCatalogBoot.recoverOperations()
    },
    'skill-availability-gate': async () => {
      skillCatalogBoot.activateAvailabilityGate()
    },
    'skill-live-files': async () => {
      await skillCatalogBoot.reconcileLiveFiles()
    },
    'task-delete-recovery': async () => {
      const deleteRecovery = await recoverInterruptedTaskDeletes(
        input.db,
        taskExecutionProvider.executionPermits,
        undefined,
        input.taskDeletionEffects,
        // RFC-654: the collaboration half of a resumed deletion is the user delete's (RFC-476).
        createTaskDeletionCollaborationParticipantInTx,
        // RFC-671: a resumed deletion announces its tasks on the application's task list, like a fresh one.
        realtimeTopics.tasksList,
        // RFC-633 §7.2: a resumed deletion takes the subtree's statistics with it, like a fresh one.
        statistics.deletion,
      )
      if (
        deleteRecovery.completed.length > 0 ||
        deleteRecovery.cleanupPending.length > 0 ||
        deleteRecovery.recoveryRequired.length > 0
      ) {
        log.info('terminal task delete recovery', { ...deleteRecovery })
      }
    },
    'archive-recovery': async () => {
      const archiveRecovery = await taskExecutionProvider.archive.recover({
        archiveDir: Paths.taskArchiveDir,
        runsDir: Paths.runsDir,
        logsDir: Paths.logsDir,
      })
      if (archiveRecovery.promoted.length > 0 || archiveRecovery.discarded.length > 0) {
        log.info('terminal task archive recovery', { ...archiveRecovery })
      }
    },
    'workspace-maintenance-recovery': async () => {
      const workspaceRecovery = await workspaceMaintenance.recover({
        activeTaskIds: [],
        webhookClaims: 'all',
      })
      if (
        workspaceRecovery.completed > 0 ||
        workspaceRecovery.failed > 0 ||
        workspaceRecovery.healed > 0
      ) {
        log.info('terminal workspace maintenance recovery', { ...workspaceRecovery })
      }
    },
    'fusion-decision-recovery': async () => {
      const { recoverFusionDecisions } =
        await import('@/modules/knowledge-evolution/composition/fusion')
      const r = await recoverFusionDecisions(fusionOperations.persistence)
      if (r.rolledForward + r.rolledBack + r.rejectFailed > 0) {
        log.info('fusion decision recovery on boot', { ...r })
      }
    },
    'fusion-resource-seed': async () => {
      const { seedFusionResources } =
        await import('@/modules/knowledge-evolution/composition/fusion')
      await seedFusionResources(fusionOperations.persistence)
    },
    'demo-seed': async () => {
      const { seedDemoContent } = await import('./demoSeed')
      const result = await seedDemoContent({
        resourceCatalog: composeDemoResourceCatalogSeedParticipant(input.db),
        capabilityTemplates: composeCapabilityTemplateDemoSeedParticipant(input.db),
        // RFC-474: the standalone marker is selected here, at each boot call (it was the seed's own default).
        completion: composeLocalInstallationSeedCompletion(),
      })
      if (result.seeded) log.info('demo content seeded (delete it and it stays deleted)')
    },
    'event-catalog': async () => {
      await eventCenter.initialize()
    },
    'employee-agent-templates': async () => {
      await ensureDigitalEmployeeAgentTemplates(digitalEmployeeAgentTemplates)
    },
    'employee-tool-catalog': async () => {
      await digitalEmployeePlatformTools.load()
    },
    'employee-authoring-ready': async () => {
      await digitalEmployee.maintenance.ready()
      await digitalEmployeeModules.initializeGraph()
    },
    'task-execution-recovery': async () => {
      await runTaskExecutionBootRecovery({
        recoveryEffects: input.bootExecutionRecovery,
        persistence: taskExecutionPersistence,
        runtimeSessionLeases,
        lockProof: createDaemonRecoveryAuthorityProof(
          await readDaemonStartupRecoveryAuthority(
            requireStartupLease(input.daemonStartupLease),
            adapter.recoveryProofGeneration(input.provider),
          ),
        ),
        codeHostProbe: (descriptor) =>
          codeHostNodeRequests.probeCodeHostMutation({
            descriptor,
            resolveConnection: (provider) => codeHostConnections.resolve(provider),
          }),
        log,
      })
    },
    'observation-interrupt': async () => {
      const interruptedCalls = await observationCalls.repairInterrupted(Date.now())
      if (interruptedCalls > 0)
        log.info('observation calls interrupted', { count: interruptedCalls })
    },
    // RFC-731: a generation the previous process left running has nobody to finish it.
    'change-narrative-interrupt': composeChangeNarrativeInterrupt({ db: input.db, log }),
    'mr-terminal-reconcile': async () => {
      await webhookTerminalControl.reconcileOnBoot()
    },
    'webhook-delivery-recovery': async () => {
      const recoveredDeliveries = await recoverInterruptedDeliveries(
        integrationModules.webhookDeliveryPersistence,
      )
      if (recoveredDeliveries > 0) {
        log.info('webhook deliveries marked interrupted', { count: recoveredDeliveries })
      }
    },
    'employee-upgrade-settlement': async () => {
      await digitalEmployee.maintenance.settleAutomaticUpgrades()
    },
    'hosted-targeted-resume': async () => {
      const recoveredTaskIds = input.recoveredExecutionTaskIds()
      if (recoveredTaskIds.length > 0) {
        await taskExecutionProvider.autoResume.run({
          taskIds: recoveredTaskIds,
          breaker: {
            maxPerWindow: input.config.maxAutoRecoveriesPerWindow,
            windowMs: input.config.autoRecoveryWindowMs,
          },
        })
      }
    },
    'resource-reverify': async () => {
      try {
        const r = await skillCatalogBoot.reverifySnapshots()
        log.info('boot snapshot reverify', {
          ...r,
        })
      } catch (error) {
        log.warn('boot snapshot reverify failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
    'bootstrap-admin-hint': async () => {
      if (await core.authRuntime.isBootstrapRequired())
        log.info(
          'first multi-user run? create your admin via `agent-workflow user create --admin --username <name>`',
        )
    },
  }
  if (phase.kind === 'unstarted') {
    const identity = lifecycleSteps['daemon-identity']
    if (identity !== NotApplicable) await identity()
    await eventCenter.initialize()
    await digitalEmployeePlatformTools.load()
    await phase.scope.trackReady(digitalEmployee.maintenance.ready())
    await digitalEmployeeModules.initializeGraph()
  }
  const app = createComposedApp(composeProviderAppDeps(http.composition))
  // RFC-650: the platform adapter takes the channel table runtime-management builds, identity-access's credential
  // participant and account fence, and the application's connection instance.
  const webSocket = buildWebSocketAdapter({
    credentials: core.realtime.credentials,
    channels: buildRealtimeWebSocketChannels({
      channels: core.realtime.channels,
      presence: {
        connections: core.identityAccess.presenceConnections,
        query: core.identityAccess.presenceQuery,
      },
      topics: realtimeTopics,
    }),
    accountFence: core.identityAccess.accountFence,
    connections: webSocketConnections,
  })
  const runtime: DaemonApplicationRuntime<P> = Object.freeze({
    taskExecution: taskExecutionProvider,
    taskExecutionModules,
    workspaceQueries,
    reviewRuns,
    reviewChecks,
    workflowEvaluations,
    collaborationContext: boundCollaborationContext,
    repositoryBatchImports,
    webhookSpoolReplay: http.webhookSpoolReplay,
    scheduledTasks: scheduledTaskRuntime,
    scheduledTaskIdentityAccess: integrationIdentityAccess,
    memory: memoryOperations,
    developmentAutomation,
    digitalEmployee,
    digitalEmployeeModules,
    developmentAutomationModules,
    archivedNodeEvents: input.archivedNodeEvents,
    crewStationEvents: integrationModules.crewStationEvents,
    eventCenter,
    fusion: fusionOperations,
    resourceLimits: resourceLimitOperations,
    taskIdleTimeout: taskIdleTimeoutOperations,
    mcpRuntimeTests,
    webhookTerminalControl,
    workspaceMaintenance,
    intentModules,
    resourcePackageActivity: http.resourcePackageApplyActivity,
    processInsights: http.processInsights,
    observationProjection: http.observationProjection,
    statisticsReaders: http.statisticsReaders,
    // RFC-370 hosted acceptance: claiming while this process's parked driver
    // still drained its admitted work was an owner conflict that the worker
    // retried (and warned about) every second for as long as that work ran.
    // RFC-387: both providers skip an active driver; the worker retries the durable intent.
    driveHumanGateContinuation: taskExecutionModules.gateContinuation,
  })
  return Object.freeze({
    core,
    app,
    webSocket,
    realtimeTopics,
    runtime,
    applicationWork: applicationWork.control,
    lifecycleSteps,
    modules: Object.freeze({
      core,
      repository: repositoryCredentials,
      resourceCatalog: resourceCatalogModules,
      observation: observationModules,
      memory: memoryModules,
      taskExecution: taskExecutionModules,
      scheduledTasks: scheduledTaskModules,
      integration: integrationModules,
      fusion: fusionModules,
      digitalEmployee: digitalEmployeeModules,
      developmentAutomation: developmentAutomationModules,
      intent: intentModules,
    }),
    operations: Object.freeze({
      workspaceMaintenance,
      resourceLimits: resourceLimitOperations,
      taskIdleTimeout: taskIdleTimeoutOperations,
      integrationIdentityAccess,
      resourcePackageApplyActivity: http.resourcePackageApplyActivity,
    }),
  })
}

function providerBootStep(
  provider: DatabaseProvider,
  id: DaemonBootStepId,
  run: () => Promise<void>,
): DaemonBootSteps[DaemonBootStepId] {
  const declaration: DaemonBootStepDeclaration = DAEMON_BOOT_STEPS.find((step) => step.id === id)!
  return declaration.providers !== undefined && !declaration.providers.includes(provider)
    ? NotApplicable
    : run
}

function requireStartupLease(lease: DaemonStartupLease | undefined): DaemonStartupLease {
  if (lease === undefined) throw new Error('daemon-startup-lease-required')
  return lease
}
