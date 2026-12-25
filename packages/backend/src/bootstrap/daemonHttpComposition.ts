import { runtimeCapabilityFacts } from '@/modules/runtime-management/composition/runtimeDrivers'
import type { TaskExecutionPermitRegistry } from '@/modules/task-execution/composition'
import { composeTaskExecutionParticipantBindings } from './crossContextClosure'
import { composeMcpToolSurface } from './mcpToolContributions'
import { TASK_OPERATION_REFS } from '@/modules/task-execution/composition/mcp'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { createLogger } from '@/platform/logging/logger'
import type { CodeHistoryQueryReader as ImportedCodeHistoryReader } from '@/modules/development-automation/composition/codeHistoryQueries'
import { composeHumanGateTaskLockPort } from '@/modules/task-execution/composition'
import { createTaskWorktreeLocator } from '@/modules/task-execution/composition'
// RFC-392: passive HTTP composition from the application graph's session bundles.
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { type DaemonIntentModules } from '@/bootstrap/daemonModules/intent'
import { type DaemonDigitalEmployeeModules } from '@/bootstrap/daemonModules/digitalEmployee'
import { employeeCaseRouteAccess } from '@/modules/digital-employee/composition'
import { type DaemonDevelopmentAutomationModules } from '@/bootstrap/daemonModules/developmentAutomation'
import { type DaemonTaskExecutionModules } from '@/bootstrap/daemonModules/taskExecution'
import { type DaemonScheduledTaskModules } from '@/bootstrap/daemonModules/scheduledTasks'
import { type DaemonIntegrationModules } from '@/bootstrap/daemonModules/integration'
import { type DaemonFusionModules } from '@/bootstrap/daemonModules/fusion'
import { type DaemonMemoryModules } from '@/bootstrap/daemonModules/memory'
import { type DaemonObservationModules } from '@/bootstrap/daemonModules/observation'
import { type SelectedDaemonProviderCore } from '@/bootstrap/daemonModules/providerCore'
import { type DaemonRepositoryCredentials } from '@/bootstrap/daemonModules/repositoryCredentials'
import { type DaemonResourceCatalogModules } from '@/bootstrap/daemonModules/resourceCatalog'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createDatabaseHealthIdentity } from '@/platform/persistence/databaseHealthIdentity'
import { composeClarifyFollowupGenerator } from '@/modules/task-execution/composition/clarifyFollowupGenerator'
import type { PortArtifactOperations } from '@/modules/task-execution/public/types'
import type { DeploymentSelections } from './deploymentProfile'
import { composeEvaluationReports } from '@/modules/run-observability/composition/evaluationReports'
import {
  composeRunObservation,
  type RunObservation,
  type StatisticsReadWorkerSource,
} from '@/modules/run-observability/composition/runObservation'
import type { RuntimeProfileConfigurationCommands } from '@/modules/runtime-management/public/commands'
import { composeProcessAlertFacts } from './processAlertFacts'
import {
  createProcessTaskFacts,
  createProcessWorkgroupFacts,
} from '@/modules/task-execution/composition/processFacts'
import { composeProcessInsightRunner } from '@/modules/task-execution/composition/processInsightRunner'
import { createProcessGateFacts } from '@/modules/collaboration/composition/processFacts'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import {
  composeWebhookDeliveryReplay,
  composeWebhookIngressTransport,
} from '@/modules/integration/composition/webhookIngress'
import {
  composeCodeHostConnectionAdministration,
  composeCodeHostConnectionProbe,
} from '@/modules/integration/composition'
import type { DaemonRuntimeQueries } from '@/modules/system-operations/public/queries'
import type { ExecutionAuthorityPort } from '@/modules/system-operations/public/participants'
import { type ApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import type {
  DatabaseRuntimeTelemetry,
  ExecutionStatus,
  MaintenanceStatus,
} from '@agent-workflow/shared'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { BuildScheduleLaunch } from '@/modules/integration/composition/scheduledTasks'
import { type ConfigConcurrencyHotApplyCommand } from '@/modules/system-operations/public/commands'
import type {
  CommandContext,
  AuthenticatedAuthoritySnapshot as Actor,
} from '@/modules/identity-access/public/participants'
import {
  composeWorkgroupTaskRoom,
  createWorkgroupTaskRoomActiveUsers,
} from '@/modules/task-execution/composition/workgroupTaskRoom'
import { type DatabaseMigrationModule } from '@/modules/system-operations/composition/databaseMigration'
import { composeOidcIdentityOperations } from '@/modules/identity-access/composition/providerOperations'
import { createRuntimeAvailabilityLookup } from '@/modules/runtime-management/composition/runtimeProfileRows'
import { composeIdentityUserOperations } from '@/modules/identity-access/composition/userOperations'
import { createOidcProvidersFor } from '@/modules/identity-access/composition'
import {
  createOidcProviderProbe,
  createOidcSignIn,
  passwordHashing,
} from '@/modules/identity-access/composition/routes'
import {
  composeTaskDiagnostics,
  type composeTaskWorkspaceQueries,
  directTaskInitiatorFromActorSource,
} from '@/modules/task-execution/composition'
import {
  composeCachedRepositoryOperations,
  composeRepositoryGroups,
  type RepositoryBatchImports,
} from '@/modules/source-control/composition'
import type { ResourcePackageApplyActivityQuery } from '@/modules/resource-catalog/public/queries'
import { resolveCollaborationTaskAccess } from '@/modules/collaboration/public/queries'
import { composeResourceCatalogOverviewQuery } from '@/modules/resource-catalog/composition/resourceCatalogOverview'
import { composeSystemOverviewQuery } from '@/modules/system-operations/composition/overview'
import { composeRuntimeProbeConfigFence } from '@/modules/runtime-management/composition/runtimeManagement'
import { ForbiddenError, NotFoundError } from '@/platform/errors/domainErrors'
import { composeCodeHistoryQueries } from '@/modules/development-automation/composition/codeHistoryQueries'
import { composeCodeHistoryCodeHostPorts } from './codeHistoryCodeHost'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/composition'
import { composeChangeNarrativeRunner } from '@/modules/task-execution/composition/changeNarrativeRunner'
import { composeSystemRuntimeSnapshotParticipant } from '@/modules/runtime-management/composition/systemRuntimeSnapshot'
import {
  composeChangeNarrativeRecords,
  composeTaskWorkspaceInsight,
} from '@/modules/workspace-insight/composition'
import {
  createCollaborationTaskAccessPort,
  readTaskMemberships,
  taskMembershipSubquery,
} from '@/modules/collaboration/composition'
import { composeCollaborationRouteOperations } from '@/modules/collaboration/composition/collaborationRouteOperations'
import {
  composeResourcePackageRuntime,
  type ResourcePackageSkillArtifactOwner,
  type SkillPackageContentReader,
} from '@/modules/resource-catalog/composition/resourcePackageRuntime'
import {
  composeMcpProbeOperations,
  createAgentExecutionQueries,
  createWorkflowExecutionQueries,
  createWorkgroupRoomAgentVisibility,
  createWorkgroupTaskRoomDynamicWorkflow,
  mountAclEndpoints,
} from '@/modules/resource-catalog/composition'
import {
  composeTemplateUpstreamOperations,
  createCapabilityTemplatePackageMutationOwner,
} from '@/modules/development-automation/composition/capabilityTemplateOperations'
import type { ChildTaskBudgetRuntime } from '@/modules/task-execution/composition'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { listDigitalEmployeeAgentTemplates } from '@/modules/development-automation/public/participants'
import { composeTaskCatalog } from '@/modules/task-catalog/composition'
import type {
  IntegrationTriggerIdentityAccess,
  ProviderResourceCatalogRouteComposition,
  ProviderMemoryRouteComposition,
  ProviderAppCompositionInput,
} from '@/bootstrap/httpRoutes'

/** Named production entry points keep provider selection explicit at bootstrap. */
export interface ProviderAppOwnerInput<P extends DatabaseProvider> {
  readonly workspaceQueries: ReturnType<typeof composeTaskWorkspaceQueries>
  readonly workflowEvaluations: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['taskExecution']['workflowEvaluations']
  readonly reviewRuns: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['taskExecution']['reviewRuns']
  readonly reviewChecks: ProviderMemoryRouteComposition['reviewChecks']
  readonly historyRestrictions: HistoryRestrictionPort
  readonly codeHistory: ImportedCodeHistoryReader
  readonly db: PersistenceDb
  readonly token: string
  /**
   * RFC-712: the application's work admission — the MCP tool executions, the webhook recording and the event
   * notifications run through it.
   */
  readonly applicationWork: ApplicationWork
  /** RFC-712: the host-level webhook spool (the application home's `webhook-spool/`). */
  readonly webhookSpool: Parameters<typeof composeWebhookIngressTransport>[0]['spool']
  /** RFC-698: the host's OIDC login flow table; the login start and callback routes share it. */
  readonly oidcLoginFlows: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['identity']['oidcAuth']['bindings']['oidcLoginFlows']
  readonly appHome: string
  readonly secretBox: SecretBox
  /** RFC-548: the daemon's one set of batch imports; the cached-repository operations start and read batches on it. */
  readonly repositoryBatchImports: RepositoryBatchImports
  /** RFC-668: the application's repo-import topic (batch progress frames). */
  readonly repoImportRealtime: Parameters<typeof composeCachedRepositoryOperations>[0]['realtime']
  /**
   * RFC-669: the application's task topic — the collaboration route operations (draft and follow-up frames) and the
   * workgroup room publish on it.
   */
  readonly taskRealtime: Parameters<typeof composeCollaborationRouteOperations>[0]['realtime']
  readonly dbVersion: number
  readonly opencodeVersion: string | null
  readonly applicationConfiguration: ApplicationConfigurationBinding
  readonly executionAuthority: ExecutionAuthorityPort
  /** RFC-425: from the deployment profile. */
  readonly deploymentKind: ExecutionStatus['mode']
  readonly frontendMarker: string | null
  readonly databaseTelemetry: () => DatabaseRuntimeTelemetry
  readonly maintenanceStatus?: () => MaintenanceStatus
  /** RFC-524: required — the session passes the daemon host. */
  readonly daemonRuntime: DaemonRuntimeQueries
  readonly databaseMigration: DatabaseMigrationModule
  readonly portArtifacts: PortArtifactOperations
  readonly integrationIdentityAccess: IntegrationTriggerIdentityAccess
  /**
   * RFC-633 §2.3 / D7: the session's "facts changed" sink for the workgroup room's event-less
   * writes (bootstrap binds it to the run observation composed below once it exists).
   */
  readonly processFactChanges?: ProcessFactChangeSink
  /** RFC-633 D6: SQLite read Worker entry and database file settings (null on PostgreSQL or in-memory tests). */
  readonly statisticsDatabase?: StatisticsReadWorkerSource | null
  /** RFC-633 D6: keep statistics readers paused until the daemon session resumes them. */
  readonly statisticsReadersPaused?: boolean
  readonly modules: Readonly<{
    core: SelectedDaemonProviderCore<P>
    repository: DaemonRepositoryCredentials
    resourceCatalog: DaemonResourceCatalogModules
    observation: DaemonObservationModules
    memory: DaemonMemoryModules
    taskExecution: DaemonTaskExecutionModules<P>
    scheduledTasks: DaemonScheduledTaskModules
    integration: DaemonIntegrationModules
    fusion: DaemonFusionModules
    digitalEmployee: DaemonDigitalEmployeeModules
    developmentAutomation: DaemonDevelopmentAutomationModules
    intent: DaemonIntentModules
  }>
  /** RFC-431: the deployment's selections this graph reads, stated by the selected profile. */
  readonly selections: Readonly<
    Pick<
      DeploymentSelections,
      | 'resourcePackagePluginArtifacts'
      | 'workspaceContent'
      | 'runtimeInventoryContent'
      | 'repositoryRevisionContent'
      | 'codeReviewArtifacts'
      | 'hostState'
      | 'repositoryMirrors'
      | 'workspaceGitOperations'
    > & {
      /** RFC-432: the deployment's package skill artifact owner, built for this session. */
      resourcePackageSkillArtifacts: ResourcePackageSkillArtifactOwner
      /** RFC-525: the selected skill content's own package reader (both bindings give it). */
      resourcePackageSkillContent: SkillPackageContentReader
    }
  >
  readonly testSeams?: Readonly<{
    workflowRuntime?: ProviderResourceCatalogRouteComposition['workflows']['runtime']
    /** RFC-450: the outbound fetch both code-host route contracts bind (tests only). */
    codeHostRuntime?: Readonly<{
      codeHostFetch?: (url: string, init?: RequestInit) => Promise<Response>
    }>
    buildScheduleLaunch?: BuildScheduleLaunch
  }>
}

/** Passive HTTP owners; the caller has already constructed all twelve session bundles. */
export function composeProviderAppComposition<P extends DatabaseProvider>(
  input: ProviderAppOwnerInput<P>,
): ProviderAppComposition<P> {
  const {
    core,
    repository,
    resourceCatalog: resourceCatalogModules,
    observation,
    memory,
    taskExecution: taskExecutionProvider,
    scheduledTasks,
    integration: integrationModules,
    fusion,
    digitalEmployee: digitalEmployeeModules,
    developmentAutomation,
    intent,
  } = input.modules
  const identityAccess = core.identityAccess
  const { applicationConfiguration, integrationIdentityAccess, portArtifacts } = input
  const configuration = applicationConfiguration.queries
  const { narrativeSystemAgentBinding, runtimeManagement, mcpRuntimeTests } = observation
  const {
    agentCatalog,
    skillCatalog,
    workflowCatalog,
    agentResourceIntegrity,
    mcpCatalog,
    mcpProbeStore,
    mcpProbe,
    mcpOperationCoordinator,
    pluginCatalog,
    workgroupCatalog,
    digitalEmployeeAgentTemplates,
    capabilityTemplateOperations,
    capabilityTemplateAcl,
    developmentConfigOperations: developmentConfig,
    developmentAclRoutes,
  } = resourceCatalogModules
  const { repositoryTransport, codeHostConnections } = repository
  const { memoryOperations, memoryCatalog } = memory
  const boundCollaborationContext = taskExecutionProvider.collaboration
  const validationContext = taskExecutionProvider.validationContext
  const { scheduledTaskRuntime } = scheduledTasks
  const { webhookTerminalControl, webhookDeliveryRuntime, webhookTriggerService, eventCenter } =
    integrationModules
  const { fusionOperations } = fusion
  const digitalEmployee = digitalEmployeeModules.module
  const executionContracts = digitalEmployeeModules.executionContracts
  const developmentActivityOperations = digitalEmployeeModules.activityOperations
  const digitalEmployeePersistence = digitalEmployeeModules.routePersistence
  const developmentMissions = developmentAutomation.missionOperations
  const intentRoutes = intent.routes
  const resourcePackageBinding = composeResourcePackageBinding(input)
  const authorityFor = (actor: Actor) =>
    identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(actor)
  const oidcIdentities = composeOidcIdentityOperations({
    db: input.db,
    identityAccess,
  })
  const oidcProviders = createOidcProvidersFor({
    db: input.db,
    secretBox: input.secretBox,
    prober: createOidcProviderProbe(),
  })
  const identityUserOperations = composeIdentityUserOperations({
    identityAccess,
    auth: core.authRuntime,
    afterDisabled: async () => await mcpRuntimeTests.reconcileDurableIntents(),
  })

  const codeHistoryQueries = composeCodeHistoryQueries(
    input.db,
    createAgentExecutionQueries(input.db),
    input.codeHistory,
    composeCodeHistoryCodeHostPorts(input.db),
  )
  // RFC-482 / RFC-485: one set of task-execution factory references for collaboration's task access and route operations.
  const taskExecutionParticipants = composeTaskExecutionParticipantBindings(
    taskExecutionProvider.executionPermits,
    taskExecutionProvider.terminalWorkspacePrune,
    taskExecutionProvider.reviewMutationQueue,
    input.selections.workspaceGitOperations,
  )
  const collaborationTaskAccess = createCollaborationTaskAccessPort(
    input.db,
    taskExecutionParticipants,
    taskExecutionProvider.taskRolePolicy,
  )
  // RFC-663: the task launch / command routes create each command's operation context from the request's admitted
  // authority (one factory for the task, agent-launch and workgroup-launch bindings).
  const taskCommandContexts = Object.freeze({
    forRequest(actor: Actor, transport: 'http' | 'mcp') {
      return Object.freeze({
        operation: identityAccess.contexts.fromAuthority(
          identityAccess.directAuthority.authorityForLegacyProjection(actor),
          transport,
        ),
        transport,
      })
    },
  })
  const taskRoutes = Object.freeze({
    configuration,
    operations: taskExecutionProvider.routes.tasks,
    children: taskExecutionProvider.routes.children,
    commandContexts: taskCommandContexts,
    // RFC-671: the application's lifecycle alert notices (its automatic repair reports through the same object).
    lifecycleAlerts: taskExecutionProvider.lifecycleAlerts,
    workspaceQueries: input.workspaceQueries,
    // RFC-452: the same recovery operations, read models, prompt / archived-event reads and inventory content the
    // route used to take one by one.
    diagnostics: composeTaskDiagnostics({
      recovery: taskExecutionProvider.recovery,
      readModels: taskExecutionProvider.readModels,
      nodeRunPrompts: taskExecutionProvider.routes.tasks.nodeRunPrompts,
      archivedEvents: taskExecutionProvider.routes.tasks.archivedEvents,
      runtimeInventoryContent: input.selections.runtimeInventoryContent,
      runtimes: runtimeCapabilityFacts,
    }),
    // RFC-453: the same revision content and artifact store the route used to take one by one. RFC-370 §10 V16: hosted
    // reads answer from the task volume and persist as object publications; standalone PostgreSQL keeps native worktrees
    // and files. RFC-730: the task insight snapshot (task execution), the system runtime snapshot (runtime management)
    // and the narrative run (task execution, on the narrative's system agent family) replace the code workspace, task
    // worktree and call-graph reads and the bootstrap runtime closure.
    workspaceInsight: composeTaskWorkspaceInsight({
      // RFC-731: one row per task holds the last narrative and the state of its last generation.
      narrativeRecords: composeChangeNarrativeRecords(input.db),
      tasks: createTaskInsightSnapshotQuery(input.db),
      content: input.selections.repositoryRevisionContent,
      artifacts: input.selections.codeReviewArtifacts,
      // RFC-709: the profile's host-scoped index cache (the source and candidate applications of one daemon share it).
      callGraphIndex: input.selections.hostState.callGraphIndex,
      narrative: {
        runtimes: composeSystemRuntimeSnapshotParticipant(core.runtimeRegistry),
        runner: composeChangeNarrativeRunner({
          registry: core.runtimeRegistry,
          binding: narrativeSystemAgentBinding,
        }),
        // RFC-713: every narrative generation runs as the application's abortable work.
        work: input.applicationWork,
      },
    }),
    changeNarrativeAccess: Object.freeze({
      async requireMember(actor: Actor, taskId: string) {
        const access = await resolveCollaborationTaskAccess(boundCollaborationContext, {
          actor,
          taskId,
        })
        if (access.task === null) {
          throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
        }
        if (access.actorRole === null) {
          throw new ForbiddenError(
            'not-task-member',
            'only task members or an actor with the required global task authority can do this',
          )
        }
      },
    }),
  })
  const worktreeFiles = Object.freeze({
    locator: createTaskWorktreeLocator(input.db),
    canViewTask: async (actor: Actor, task: { readonly taskId: string }) =>
      (await collaborationTaskAccess.resolveTask(actor, task.taskId)).visible,
    // RFC-370 §10 V15: the same content the task workspace queries read.
    content: (workspaceRef: string) => input.selections.workspaceContent.bind(workspaceRef),
  })
  const collaborationRouteOperations = composeCollaborationRouteOperations({
    taskExecutionParticipants,
    taskRolePolicy: taskExecutionProvider.taskRolePolicy,
    historyRestrictions: input.historyRestrictions,
    taskLock: composeHumanGateTaskLockPort,
    followupGenerator: composeClarifyFollowupGenerator({
      db: input.db,
      registry: core.runtimeRegistry,
      binding: narrativeSystemAgentBinding,
    }),
    db: input.db,
    context: boundCollaborationContext,
    // RFC-697: the application's follow-up registry, the one the task bundle hands its quick decision command.
    clarifyFollowups: taskExecutionProvider.clarifyFollowups,
    realtime: input.taskRealtime,
    // RFC-713: every follow-up generation runs as the application's abortable work.
    work: input.applicationWork,
  })
  const workgroupTaskRoom = composeWorkgroupTaskRoom({
    db: input.db,
    taskParticipantFactory: taskExecutionProvider.workgroupTaskRoom,
    activeUsers: createWorkgroupTaskRoomActiveUsers({
      userDirectory: identityAccess.userDirectory,
    }),
    dynamicWorkflow: createWorkgroupTaskRoomDynamicWorkflow({
      validationContext,
      workflows: workflowCatalog.operations.create,
    }),
    // RFC-678: Resource Catalog's agent visibility check; the room binds it to its own transaction.
    agentVisibility: createWorkgroupRoomAgentVisibility,
    systemUserId: SYSTEM_USER_ID,
    continuation: taskExecutionProvider.roomContinuation,
    broadcast(taskId, event) {
      input.taskRealtime.publish(taskId, { id: -1, ...event })
    },
    // RFC-713: the late dismissed-humans kick runs as the application's admitted work.
    work: input.applicationWork,
    ...(input.processFactChanges === undefined
      ? {}
      : { processFactChanges: input.processFactChanges }),
  })

  const integrationRoutes: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['integration'] = Object.freeze({
    scheduledTasks: Object.freeze({
      identityAccess: integrationIdentityAccess,
      scheduledTaskRuntime,
      buildScheduleLaunch:
        input.testSeams?.buildScheduleLaunch ?? taskExecutionProvider.trigger.buildScheduleLaunch,
      getDefaultRuntime: async () => (await configuration.read()).defaultRuntime ?? null,
    }),
    webhookEndpoints: Object.freeze({
      webhookEndpointService: integrationModules.webhookEndpointService,
    }),
    eventCenter,
    webhookTriggers: Object.freeze({
      deps: Object.freeze({ webhookTriggerService }),
      identityAccess: integrationIdentityAccess,
    }),
    webhookDeliveries: Object.freeze({
      webhookDeliveryRuntime,
      replay: composeWebhookDeliveryReplay({
        webhookDeliveryRuntime,
        digitalEmployeeEventCenter: eventCenter,
        webhookTerminalControl,
        work: input.applicationWork,
      }),
    }),
  })

  const digitalDevelopmentRoutes: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['digitalDevelopment'] = Object.freeze({
    executionContracts,
    digitalEmployees: Object.freeze({
      persistence: digitalEmployeePersistence,
      module: digitalEmployee,
    }),
    // RFC-436: development-automation mounts its own case-scoped routes; the
    // case authorization is the digital-employee module's case access.
    developmentCases: Object.freeze({
      graph: digitalEmployeeModules.graph,
      caseAccess: employeeCaseRouteAccess(digitalEmployee.runtime),
      activity: Object.freeze({
        operations: developmentActivityOperations,
        contexts: identityAccess.directAuthority,
      }),
    }),
    developmentConfig: Object.freeze({
      aclRoutes: developmentAclRoutes,
      operations: developmentConfig,
      contexts: identityAccess.directAuthority,
    }),
    developmentMissions: Object.freeze({
      operations: developmentMissions,
      contexts: identityAccess.directAuthority,
    }),
    missionInputUploads: developmentAutomation.missionInputUploads,
  })

  const taskCatalog = composeTaskCatalog({
    sources: [...taskExecutionProvider.catalogSources, digitalEmployeeModules.taskCatalogSource],
  })
  const publicRoutes: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>>['public'] =
    Object.freeze({
      health: Object.freeze({
        deps: Object.freeze({
          opencodeVersion: input.opencodeVersion,
          dbVersion: input.dbVersion,
          databaseIdentity: createDatabaseHealthIdentity(input.db, core.provider),
          // RFC-633 §12 / T15: the run statistics' delay, backlog and consumers' dead letters.
          statistics: async () => {
            const deadLetter = async (consumerId: string) =>
              (
                await eventCenter.committedEvents.queries.deliveryPage({
                  page: 1,
                  limit: 1,
                  stage: 'consumer-delivery',
                  state: 'dead-letter',
                  producer: null,
                  family: null,
                  aggregateId: null,
                  consumerId,
                })
              ).total
            const [projection, task, collaboration] = await Promise.all([
              observability.projection.health(Date.now()),
              deadLetter('observation-projection-task'),
              deadLetter('observation-projection-collaboration'),
            ])
            return {
              ...projection,
              deadLetters: {
                'observation-projection-task': task,
                'observation-projection-collaboration': collaboration,
              },
              readers: observability.statisticsReaders.state(),
            }
          },
        }),
        identityAccess: identityAccess.diagnostics,
        database: core.healthDatabase,
      }),
      // RFC-719: the docs' REST example is task-execution's task list route (the owner's ref, not a platform literal).
      documentation: Object.freeze({
        configuration,
        restExamplePath: TASK_OPERATION_REFS.taskList.path,
      }),
      webhookIngress: composeWebhookIngressTransport({
        crewStationEvents: integrationModules.crewStationEvents,
        webhookIngressPersistence: integrationModules.webhookIngressPersistence,
        secretBox: input.secretBox,
        digitalEmployeeEventCenter: eventCenter,
        webhookTerminalControl,
        work: input.applicationWork,
        spool: input.webhookSpool,
      }),
    })

  // One overview projection binds the session-owned domain queries.
  const overviewQuery: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['platform']['overview']['query'] = composeSystemOverviewQuery({
    resourceCatalog: composeResourceCatalogOverviewQuery(input.db),
    repositories: core.repositoryWorkspaceOperations.overviewQueries,
    integration: scheduledTaskRuntime.overview,
    memories: memoryCatalog,
    tasks: taskExecutionProvider.overview,
  })
  // RFC-616 / RFC-630: run observation reads each owning context's facts through the platform contract (RFC-656:
  // task execution offers the lifecycle alerts, system operations the recovery events); account names and workflow
  // names are read live, and the text-theme analysis runs on the same system-agent family as narratives.
  const processOwners = composeOwnerIdentityQueries(input.db)
  const processWorkflows = createWorkflowExecutionQueries(input.db)
  const observationLog = createLogger('run-observation')
  const observability = composeRunObservation({
    db: input.db,
    // RFC-713: a deletion's and an archive's follow-up projection writes run as the application's admitted work.
    work: input.applicationWork,
    runtimes: runtimeManagement.observations,
    // RFC-676: the viewer reads compose Collaboration's member task ids subquery and read its member rows.
    tasks: createProcessTaskFacts(input.db, {
      memberTaskIds: taskMembershipSubquery,
      memberships: readTaskMemberships,
    }),
    workgroups: createProcessWorkgroupFacts(input.db),
    gates: createProcessGateFacts(input.db, taskExecutionParticipants),
    employees: digitalEmployeeModules.processFacts,
    events: integrationModules.processSubjectEvents,
    alerts: composeProcessAlertFacts(input.db),
    identities: {
      identities: async (userIds) => [
        ...(await processOwners.loadOwnerIdentities(userIds)).values(),
      ],
    },
    workflowNames: {
      names: async (workflowIds) =>
        new Map((await processWorkflows.summaries(workflowIds)).map((row) => [row.id, row.name])),
    },
    runner: composeProcessInsightRunner({
      registry: core.runtimeRegistry,
      binding: narrativeSystemAgentBinding,
      runtimeSelection: async () => {
        const current = await configuration.read()
        return {
          runtimeName: current.processInsightRuntime ?? null,
          defaultRuntime: current.defaultRuntime ?? null,
        }
      },
    }),
    schedule: async () => (await configuration.read()).processInsightSchedule ?? 'manual',
    writable: () => core.sourceWriteWindow.writable(),
    // RFC-633: the projection's and the statistic jobs' background failures go to the daemon log.
    report: (error: unknown) => {
      observationLog.error('run observation background work failed', {
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
      })
    },
    statisticsDatabase: input.statisticsDatabase,
    statisticsReadersPaused: input.statisticsReadersPaused,
  })
  const platformRoutes: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>>['platform'] =
    Object.freeze({
      observability,
      evaluationReports: composeEvaluationReports(input.db, {
        queries: observability.queries,
        facts: input.workflowEvaluations.facts,
      }),
      config: Object.freeze({
        configuration: applicationConfiguration.composeCommands({
          runtimeRegistry:
            runtimeManagement.configuration satisfies RuntimeProfileConfigurationCommands,
          withRuntimeProbeConfigFence: composeRuntimeProbeConfigFence(
            applicationConfiguration.notificationKey,
          ),
          runtimeTests: mcpRuntimeTests.reconciliation,
          concurrencyHotApply: composeConfigConcurrencyHotApply(
            taskExecutionProvider.processConcurrencyScope,
            taskExecutionProvider.executionPermits,
            taskExecutionProvider.childTaskBudget,
          ),
        }),
      }),
      maintenance: Object.freeze({
        configuration,
        maintenanceStatus: input.maintenanceStatus,
        databaseTelemetry: input.databaseTelemetry,
      }),
      daemon: Object.freeze({
        runtime: input.daemonRuntime,
      }),
      plantuml: Object.freeze({ configuration }),
      runtime: runtimeManagement.models,
      runtimes: runtimeManagement.runtimes,
      overview: Object.freeze({
        authorization: Object.freeze({ directAuthority: identityAccess.directAuthority }),
        query: overviewQuery,
      }),
    })

  // RFC-531: the deployment's mirrors (standalone: its own mirror clones; hosted: remote reads in the system volume).
  const repositoryMirrors = input.selections.repositoryMirrors({
    store: core.repositoryWorkspaceStore,
    secretBox: input.secretBox,
    appHome: input.appHome,
  })
  const resourceCatalogRoutes: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['resourceCatalog'] = Object.freeze({
    agents: Object.freeze({
      ...agentCatalog,
      authorityFor,
      listDigitalEmployeeTemplates: () =>
        listDigitalEmployeeAgentTemplates(digitalEmployeeAgentTemplates),
      taskLaunch: taskExecutionProvider.routeLaunch.agent,
      commandContexts: taskCommandContexts,
    }),
    mcps: Object.freeze({
      queries: mcpCatalog.queries,
      operations: mcpCatalog.operations,
      // RFC-448: the probe use cases, bound to the application's MCP coordinator (RFC-706) and the deployment's probe.
      probes: composeMcpProbeOperations({
        queries: mcpCatalog.queries,
        aclIdentity: mcpCatalog.participants.aclIdentity,
        store: mcpProbeStore,
        coordinator: mcpOperationCoordinator,
        probeRunner: mcpRuntimeTests.probeRunner,
        clock: mcpProbe.clock,
      }),
      authorityFor,
      runtimeTests: { commands: mcpRuntimeTests.commands, queries: mcpRuntimeTests.queries },
      runtimeTestCommandContextFor: mcpRuntimeTests.contexts.command,
      runtimeTestQueryContextFor: mcpRuntimeTests.contexts.query,
    }),
    plugins: Object.freeze({
      queries: pluginCatalog.queries,
      operations: pluginCatalog.operations,
      authorityFor,
    }),
    skills: Object.freeze({ ...skillCatalog, authorityFor }),
    repositories: Object.freeze({
      // RFC-451: the cached-repository operations over the same store and mirrors the pickers read.
      cached: composeCachedRepositoryOperations({
        store: core.repositoryWorkspaceStore,
        mirrors: repositoryMirrors,
        configuration,
        batchImports: input.repositoryBatchImports,
        realtime: input.repoImportRealtime,
        appHome: input.appHome,
        secretBox: input.secretBox,
        // RFC-713: each batch-import row's clone runs as the application's abortable work.
        work: input.applicationWork,
      }),
      // RFC-447: URL nodes register through the same mirrors the pickers read; the clone wait budget is read per write.
      groups: composeRepositoryGroups({
        store: core.repositoryWorkspaceStore,
        mirrors: repositoryMirrors,
        cloneTimeoutMs: async () => (await configuration.read()).gitCloneTimeoutMs,
      }),
      mirrors: repositoryMirrors,
    }),
    workflows: Object.freeze({
      runtime: input.testSeams?.workflowRuntime ?? Object.freeze({}),
      module: Object.freeze({ ...workflowCatalog, authorityFor }),
    }),
    workgroups: Object.freeze({
      queries: workgroupCatalog.queries,
      operations: workgroupCatalog.operations,
      resourceIntegrityQueries: agentResourceIntegrity.queries,
      authorityFor,
      taskLaunch: taskExecutionProvider.routeLaunch.workgroup,
      commandContexts: taskCommandContexts,
    }),
    resourcePackages: Object.freeze({
      catalog: resourcePackageBinding.catalog,
      commandContextFor: resourcePackageBinding.commandContextFor,
      queryContextFor(actor: Actor) {
        return identityAccess.contexts.queryFromAuthority(
          identityAccess.directAuthority.authorityForLegacyProjection(actor),
          'http',
        )
      },
    }),
  })

  const taskExecutionRoutes: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['taskExecution'] = Object.freeze({
    reviewRuns: input.reviewRuns,
    workflowEvaluations: input.workflowEvaluations,
    tasks: taskRoutes,
    catalog: taskCatalog,
    archive: Object.freeze({
      configuration,
      taskArchiveMaintenance: taskExecutionProvider.archive,
    }),
    portArtifacts: Object.freeze({
      taskExecutionReadModels: taskExecutionProvider.readModels,
      portArtifacts,
    }),
    clarifyDirective: Object.freeze({
      operations: taskExecutionProvider.routes.clarifyDirective,
    }),
    feedback: Object.freeze({
      collaborationContext: boundCollaborationContext,
      memoryOperations,
    }),
    // RFC-722: the room's command routes create their contexts with the task routes' factory.
    workgroupTasks: Object.freeze({
      module: workgroupTaskRoom,
      authorityFor,
      commandContexts: taskCommandContexts,
    }),
  })

  const codeHostFetch = input.testSeams?.codeHostRuntime?.codeHostFetch
  const sourceControlRoutes: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['sourceControl'] = Object.freeze({
    codeHosts: composeCodeHostConnectionAdministration({
      service: codeHostConnections,
      ...(codeHostFetch === undefined ? {} : { fetchImpl: codeHostFetch }),
    }),
    repositoryTransportCredentials: Object.freeze({
      credentials: repositoryTransport.ownCredentials,
      currentSubjects: identityAccess.resolveAuthority,
      connectionProbe: composeCodeHostConnectionProbe(
        codeHostFetch === undefined ? {} : { fetchImpl: codeHostFetch },
      ),
    }),
    worktreeFiles,
  })

  const codeRoutes: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>>['code'] =
    Object.freeze({
      history: codeHistoryQueries,
      capabilityTemplates: Object.freeze({
        templateUpstream: composeTemplateUpstreamOperations(input.db),
        capabilityTemplates: capabilityTemplateOperations,
        capabilityTemplateAcl,
        // RFC-641: resource-catalog's generic ACL endpoint mount, handed to the capability templates' binding.
        mountAclEndpoints,
      }),
    })

  const collaborationRoutes: ProviderAppCompositionInput<
    SelectedDaemonProviderCore<P>
  >['collaboration'] = Object.freeze({
    operations: collaborationRouteOperations,
    appHome: input.appHome,
  })

  const memoryRoutes: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>>['memory'] =
    Object.freeze({
      fusion: Object.freeze({
        operations: fusionOperations,
        directAuthority: identityAccess.directAuthority,
        // RFC-553: task-execution's projection of the actor onto the launch initiator, bound as the fusion routes' own port.
        directTaskInitiator: (actor: Actor) => directTaskInitiatorFromActorSource(actor.source),
      }),
      // RFC-353 T9：技能来源追溯——版本流水来自 resource-catalog，融合记录来自 memory，
      // 拼装归 knowledge-evolution，所以路由挂在 KE 的 inbound 上。
      skillProvenance: Object.freeze({
        skills: skillCatalog.queries,
        versions: skillCatalog.versionQueries,
        authorityFor: (actor: Actor) =>
          identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(actor),
        memoryAuthorityFor: (actor: Actor) => ({
          actor,
          authority: identityAccess.directAuthority.authorityForLegacyProjection(actor),
        }),
        listFusedInto: (skillId: string) => memoryCatalog.queries.listFusedInto(skillId),
        filterVisibleMemories: (
          authority: Parameters<
            ProviderMemoryRouteComposition['skillProvenance']['filterVisibleMemories']
          >[0],
          rows: Parameters<
            ProviderMemoryRouteComposition['skillProvenance']['filterVisibleMemories']
          >[1],
        ) => memoryCatalog.queries.filterVisible(authority, rows),
      }),
      reviewChecks: input.reviewChecks,
      memories: Object.freeze({
        catalog: memoryCatalog,
        identityAccess: Object.freeze({
          contexts: identityAccess.contexts,
          directAuthority: identityAccess.directAuthority,
        }),
      }),
      distillJobs: Object.freeze({
        memoryDistillCommands: memoryOperations.distillCommands,
        memoryDistillQueries: memoryOperations.distillQueries,
      }),
    })

  const identityRoutes: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>>['identity'] =
    Object.freeze({
      auth: Object.freeze({
        deps: Object.freeze({ configuration }),
        identityAccess,
        bindings: Object.freeze({
          auth: core.authRuntime,
          passwords: passwordHashing,
          listIdentitiesForUser: (userId: string) => oidcIdentities.listIdentitiesForUser(userId),
          listTokenAuditForUser: (userId: string) => core.tokenCallAudit.listForUser(userId),
        }),
      }),
      oidcAuth: Object.freeze({
        deps: Object.freeze({ configuration }),
        bindings: Object.freeze({
          auth: core.authRuntime,
          providers: oidcProviders,
          identities: oidcIdentities,
          signIn: createOidcSignIn(),
          oidcLoginFlows: input.oidcLoginFlows,
        }),
      }),
      oidc: Object.freeze({ auth: core.authRuntime, providers: oidcProviders }),
      users: Object.freeze({
        auth: Object.freeze({
          auth: core.authRuntime,
          listTokenAudit: () => core.tokenCallAudit.list(),
        }),
        identityAccess: Object.freeze({
          contexts: identityAccess.contexts,
          directAuthority: identityAccess.directAuthority,
          operations: identityUserOperations,
        }),
      }),
    })

  const systemRoutes: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>>['system'] =
    Object.freeze({
      maintenanceDisk: core.maintenanceDisk,
      backup: Object.freeze({ operations: core.systemOperations, identityAccess }),
      restore: Object.freeze({ operations: core.systemOperations, identityAccess }),
      databaseMigration: Object.freeze({
        operations: input.databaseMigration.operations,
        identityAccess,
      }),
    })

  const composition: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>> = Object.freeze({
    token: input.token,
    configuration,
    authentication: core.httpAuthentication,
    core,
    public: publicRoutes,
    platform: platformRoutes,
    resourceCatalog: resourceCatalogRoutes,
    taskExecution: taskExecutionRoutes,
    integration: integrationRoutes,
    sourceControl: sourceControlRoutes,
    code: codeRoutes,
    digitalDevelopment: digitalDevelopmentRoutes,
    collaboration: collaborationRoutes,
    memory: memoryRoutes,
    intent: intentRoutes,
    identity: identityRoutes,
    system: systemRoutes,
    executionAuthority: input.executionAuthority,
    deploymentKind: input.deploymentKind,
    frontendMarker: input.frontendMarker,
    // RFC-672: the MCP tool surface, assembled from its owners once per application.
    mcpTools: composeMcpToolSurface(),
    applicationWork: input.applicationWork,
  })
  return Object.freeze({
    composition,
    webhookSpoolReplay: publicRoutes.webhookIngress.spoolReplay,
    resourcePackageApplyActivity: resourcePackageBinding.applyActivity,
    processInsights: observability.insights,
    observationProjection: observability.projection,
    statisticsReaders: observability.statisticsReaders,
  })
}

/** Resource-package authority, catalog and atomic apply share one session binding (RFC-520: the module's one graph). */
function composeResourcePackageBinding<P extends DatabaseProvider>(
  input: ProviderAppOwnerInput<P>,
) {
  const identityAccess = input.modules.core.identityAccess
  const packages = composeResourcePackageRuntime({
    db: input.db,
    accounts: input.modules.core.accountReads,
    // RFC-666: Runtime Management's in-transaction runtime lookup (the agent arm's runtime check).
    runtimeLookup: createRuntimeAvailabilityLookup,
    appHome: input.appHome,
    box: input.secretBox,
    mcpLifecycle: input.modules.resourceCatalog.mcpTransactionLifecycle,
    capabilityTemplates: createCapabilityTemplatePackageMutationOwner({
      db: input.db,
    }),
    skillArtifacts: input.selections.resourcePackageSkillArtifacts,
    skillPackageContent: input.selections.resourcePackageSkillContent,
    pluginArtifacts: input.selections.resourcePackagePluginArtifacts,
  })
  return Object.freeze({
    applyActivity: packages.atomicApply,
    catalog: packages.catalog,
    commandContextFor(actor: Actor): CommandContext {
      const context = identityAccess.contexts.fromAuthority(
        identityAccess.directAuthority.authorityForLegacyProjection(actor),
        'http',
      )
      packages.registerAuthority(context.authority, actor)
      return context
    },
  })
}

function composeConfigConcurrencyHotApply(
  daemonScope: object,
  executionPermits: TaskExecutionPermitRegistry,
  childTaskBudget: ChildTaskBudgetRuntime,
): ConfigConcurrencyHotApplyCommand {
  return Object.freeze({
    apply(input: Parameters<ConfigConcurrencyHotApplyCommand['apply']>[0]) {
      executionPermits.resizeAllNodePools(daemonScope, {
        agent: input.maxConcurrentNodes,
        script: input.maxConcurrentScriptNodes,
        'code-host': input.maxConcurrentCodeHostCalls,
      })
      executionPermits.resizeAllTaskFanoutSems(input.multiProcessSubprocessConcurrency)
      // RFC-533: the session's child-task budget takes the live cap and (again, lost since 2026-09-01) the call depth.
      childTaskBudget.applyLimits({
        maxActiveChildTasks: input.maxActiveChildTasks,
        maxInvocationDepth: input.maxInvocationDepth,
      })
    },
  })
}
export interface ProviderAppComposition<P extends DatabaseProvider> {
  readonly composition: ProviderAppCompositionInput<SelectedDaemonProviderCore<P>>
  /** RFC-712: the webhook spool's replay through this application's ingress (its `webhook-spool-replay` handle). */
  readonly webhookSpoolReplay: ReturnType<typeof composeWebhookIngressTransport>['spoolReplay']
  readonly resourcePackageApplyActivity: ResourcePackageApplyActivityQuery
  /** RFC-616: the queue of text-theme analyses, worked by the session's background job. */
  readonly processInsights: RunObservation['insights']
  /**
   * RFC-633: the run statistics projection's participants — bootstrap binds the modules' sinks and
   * ports to them, runs its jobs and relays its frames to `/ws/observation`.
   */
  readonly observationProjection: RunObservation['projection']
  /** RFC-633 D6: SQLite read Workers (or PostgreSQL pool limiters) paused with the provider session. */
  readonly statisticsReaders: RunObservation['statisticsReaders']
}
