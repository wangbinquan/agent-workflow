// Provider-neutral route mounts and HTTP request pipeline.
import { mountReviewCheckRoutes } from '@/modules/memory/composition/reviewChecks'
import { mountWorkflowEvaluationRoutes } from '@/modules/task-execution/composition/workflowEvaluations'
import { mountReviewRunRoutes } from '@/modules/task-execution/composition/reviewRuns'
import { mountEvaluationReports } from '@/modules/run-observability/composition/evaluationReports'
import { type RunObservation } from '@/modules/run-observability/composition/runObservation'
import type {
  DirectAuthorityAdmission,
  DirectAuthorityBinding,
  HttpAuthenticationParticipant,
  AuthenticatedAuthoritySnapshot as Actor,
} from '@/modules/identity-access/public/participants'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { composeHttpAuthenticationMiddleware } from '@/modules/identity-access/composition/authentication'
import type { composeWebhookIngressTransport } from '@/modules/integration/composition/webhookIngress'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import { attachExecutionAvailability } from '@/platform/http/executionAvailability'
import type { ExecutionAuthorityPort } from '@/modules/system-operations/public/participants'
import type { ExecutionStatus } from '@agent-workflow/shared'
import { Hono } from 'hono'
import { requestPrincipalOf, tryRequestPrincipalOf } from '@/platform/http/requestPrincipal'
import { takeDeleteSnapshot } from '@/platform/http/deleteSnapshot'
import { assertRouteMetaCoverage, registerRoute } from '@/platform/http/routeRegistry'
import type { IntegrationTriggerResourceQueries } from '@/modules/integration/composition/scheduledTasks'
import { getEmbeddedFrontendResponse, IS_EMBEDDED } from '@/embed'
import { mountMcpTransport } from '@/platform/mcp/server'
import { registerMcpToolSurface, type McpToolSurface } from '@/platform/mcp/tools'
import { assertOperationCatalogClosed, registerOperationAlias } from '@/platform/operations/catalog'
import {
  createBoundOperationInvoker,
  declaredExactPathMiddleware,
} from '@/platform/operations/boundOperationInvoker'
// RFC-576 / RFC-583: the system-operations HTTP bindings moved from routes/ into the module's inbound layer.
import {
  mountBackupRoutes,
  mountConfigRoutes,
  mountDaemonRoutes,
  mountDatabaseMigrationRoutes,
  mountDocsRoutes,
  mountHealthRoutes,
  mountMaintenanceDiskRoutes,
  mountMaintenanceRoutes,
  mountOverviewRoutes,
  mountPlantumlRoutes,
  mountRestoreRoutes,
  mountWellKnownRoutes,
} from '@/modules/system-operations/composition/routes'
import {
  mountAuthRoutes,
  mountOidcAuthRoutes,
  mountOidcRoutes,
  mountUserRoutes,
} from '@/modules/identity-access/composition/routes'
import {
  type AuthRuntime,
  type IdentityAccessRuntime,
  type TokenCallAuditParticipant,
} from '@/modules/identity-access/composition'
import type { DatabaseSourceWriteWindow } from '@/platform/contracts/databaseSourceWriteWindow'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { TaskExecutionResourceBinding } from '@/modules/task-execution/public/commands'
import { executionStatusOf } from '@/modules/system-operations/composition'
import { SYSTEM_OPERATION_ALIASES } from '@/modules/system-operations/public/operations'
import { mountMemoryDistillJobRoutes, mountMemoryRoutes } from '@/modules/memory/composition'
import {
  mountAccountRepositoryTransportCredentialRoutes,
  mountCachedRepoRoutes,
  mountRepoGroupRoutes,
  mountRepoRoutes,
  type RepositoryMirrors,
} from '@/modules/source-control/composition'
import {
  mountRuntimeRoutes,
  mountRuntimesRoutes,
} from '@/modules/runtime-management/composition/runtimeRoutes'
import type {
  RuntimeModelQueries,
  RuntimeProfileQueries,
} from '@/modules/runtime-management/public/queries'
import type {
  RuntimeProfileCommands,
  RuntimeDiagnosticCommands,
} from '@/modules/runtime-management/public/commands'
import type { RuntimeKind } from '@/modules/runtime-management/public/types'
import {
  mountClarifyRoutes,
  mountReviewRoutes,
  mountTaskClarifyDirectiveRoutes,
  mountTaskFeedbackRoutes,
  mountTaskQuestionRoutes,
} from '@/modules/collaboration/composition'
import {
  mountFusionRoutes,
  mountSkillProvenanceRoutes,
} from '@/modules/knowledge-evolution/composition/routes'
import {
  mountIntentSessionRoutes,
  type IntentSessionRouteDependencies,
} from '@/modules/intent/composition/routes'
import { mountTaskWorkspaceInsightRoutes } from '@/modules/workspace-insight/composition'
import { mountTaskCatalogRoutes } from '@/modules/task-catalog/composition'
import {
  mountCapabilityTemplateRoutes,
  mountCodeRoutes,
} from '@/modules/code-capability/composition/routes'
import { mountDigitalEmployeeRoutes } from '@/modules/digital-employee/composition'
import {
  mountDevelopmentCaseRoutes,
  mountDevelopmentConfigRoutes,
  mountDevelopmentMissionRoutes,
  mountMissionInputUploadRoutes,
  type DevelopmentCaseRoutes,
} from '@/modules/development-automation/composition'
import { mountEventCenterRoutes } from '@/modules/event-center/composition'
import { mountExecutionContractRoutes } from '@/modules/execution-contract/composition'
import {
  mountCodeHostRoutes,
  mountScheduledTaskRoutes,
  mountWebhookDeliveryRoutes,
  mountWebhookEndpointRoutes,
  mountWebhookIngressRoutes,
  mountWebhookTriggerRoutes,
} from '@/modules/integration/composition'
import {
  mountAgentRoutes,
  mountMcpRoutes,
  mountPluginRoutes,
  mountSkillRoutes,
  mountWorkflowRoutes,
  mountWorkgroupRoutes,
  registerResourcePackageRoutes,
} from '@/modules/resource-catalog/composition'
import {
  mountAgentTaskLaunchRoutes,
  mountPortArtifactRoutes,
  mountTaskArchiveRoutes,
  mountTaskRoutes,
  mountWorkgroupTaskLaunchRoutes,
  mountWorkgroupTaskRoutes,
  mountWorktreeFilesRoutes,
} from '@/modules/task-execution/composition'
import { errorHandler } from '@/platform/http/errorResponse'
import { createLogger } from '@/platform/logging/logger'

export type IntegrationTriggerIdentityAccess = IdentityAccessRuntime & {
  readonly integrationTriggerResources: IntegrationTriggerResourceQueries
  readonly taskExecutionResources: TaskExecutionResourceBinding
}

export type AppRouteMount = (app: Hono) => void

/**
 * Public transports are mounted before authentication.  Each binding is
 * composed by the selected provider and closes over provider-owned ports; the
 * common HTTP assembly never receives either database client.
 */
export interface AppPublicRouteMounts {
  readonly health: AppRouteMount
  readonly wellKnown: AppRouteMount
  readonly webhookIngress: AppRouteMount
  /** RFC-370 v3 V8 — hosted only: CrewStation's event delivery route. */
  readonly crewStationEvents?: AppRouteMount
}

/**
 * The route topology remains owned by this file.  Provider composition only
 * supplies closed mount bindings; `mountApiRoutes` invokes them below in one
 * fixed order for SQLite and PostgreSQL alike.
 */
export interface AppApiRouteMounts {
  readonly observability: AppRouteMount
  readonly config: AppRouteMount
  readonly maintenance: AppRouteMount
  readonly daemon: AppRouteMount
  readonly plantuml: AppRouteMount
  readonly runtime: AppRouteMount
  readonly runtimes: AppRouteMount
  readonly overview: AppRouteMount
  readonly agents: AppRouteMount
  readonly mcps: AppRouteMount
  readonly plugins: AppRouteMount
  readonly skills: AppRouteMount
  readonly skillProvenance: AppRouteMount
  readonly repos: AppRouteMount
  readonly cachedRepos: AppRouteMount
  readonly repoGroups: AppRouteMount
  readonly workflows: AppRouteMount
  readonly workgroups: AppRouteMount
  readonly resourcePackages: AppRouteMount
  readonly workgroupTasks: AppRouteMount
  readonly tasks: AppRouteMount
  readonly taskCatalog: AppRouteMount
  readonly taskArchive: AppRouteMount
  readonly maintenanceDisk: AppRouteMount
  readonly scheduledTasks: AppRouteMount
  readonly webhookEndpoints: AppRouteMount
  readonly codeHosts: AppRouteMount
  readonly repositoryTransportCredentials: AppRouteMount
  readonly code: AppRouteMount
  readonly capabilityTemplates: AppRouteMount
  readonly eventCenter: AppRouteMount
  readonly executionContracts: AppRouteMount
  readonly digitalEmployees: AppRouteMount
  /** RFC-436: development-automation's case-scoped routes (graph design + activity worker). */
  readonly developmentCases: AppRouteMount
  readonly developmentConfig: AppRouteMount
  readonly developmentMissions: AppRouteMount
  readonly missionInputUploads: AppRouteMount
  readonly webhookTriggers: AppRouteMount
  readonly webhookDeliveries: AppRouteMount
  readonly backup: AppRouteMount
  readonly restore: AppRouteMount
  readonly databaseMigration: AppRouteMount
  readonly worktreeFiles: AppRouteMount
  readonly portArtifacts: AppRouteMount
  readonly reviews: AppRouteMount
  readonly clarify: AppRouteMount
  readonly taskQuestions: AppRouteMount
  readonly taskClarifyDirective: AppRouteMount
  readonly fusion: AppRouteMount
  readonly intentSessions: AppRouteMount
  readonly memories: AppRouteMount
  readonly memoryDistillJobs: AppRouteMount
  readonly taskFeedback: AppRouteMount
  readonly auth: AppRouteMount
  readonly oidcAuth: AppRouteMount
  readonly oidc: AppRouteMount
  readonly users: AppRouteMount
  readonly docs: AppRouteMount
}

export interface AppHttpProviderCore {
  readonly provider: DatabaseProvider
  readonly authRuntime: AuthRuntime
  readonly tokenCallAudit: TokenCallAuditParticipant
  readonly identityAccess: {
    readonly directAuthority: DirectAuthorityAdmission & DirectAuthorityBinding
  }
  readonly sourceWriteWindow: DatabaseSourceWriteWindow
}

/**
 * Provider-neutral application assembly consumed by production daemon
 * sessions.  This contract intentionally contains no SQLite/PG handle and no
 * optional provider fallback.  A full `DaemonProviderCore` is structurally
 * sufficient for the closed fields below. Production compositions retain the
 * complete core as a subtype, so bootstrap also reuses its `realtime`
 * participant without rebuilding a WebSocket provider.
 */
export interface ComposedAppDeps<TCore extends AppHttpProviderCore = AppHttpProviderCore> {
  readonly token: string
  readonly configuration: ApplicationConfigurationQueries
  readonly authentication: HttpAuthenticationParticipant
  readonly core: TCore
  readonly publicRoutes: AppPublicRouteMounts
  readonly apiRoutes: AppApiRouteMounts
  readonly executionAuthority: ExecutionAuthorityPort
  /** RFC-425: the deployment kind and the SPA marker come from the deployment profile. */
  readonly deploymentKind: ExecutionStatus['mode']
  readonly frontendMarker: string | null
  /** RFC-672: the MCP tool surface, assembled by bootstrap from its owners (one per application). */
  readonly mcpTools: McpToolSurface
  /** RFC-712: the application's work admission; every MCP tool execution runs through it. */
  readonly applicationWork: ApplicationWork
}

export type ProviderComposedAppDeps<TCore extends AppHttpProviderCore = AppHttpProviderCore> =
  ComposedAppDeps<TCore>

export interface ProviderPublicRouteComposition {
  readonly health: Readonly<{
    readonly deps: Parameters<typeof mountHealthRoutes>[1]
    readonly identityAccess: Parameters<typeof mountHealthRoutes>[2]
    readonly database: Parameters<typeof mountHealthRoutes>[3]
  }>
  readonly documentation: Parameters<typeof mountWellKnownRoutes>[1]
  readonly webhookIngress: ReturnType<typeof composeWebhookIngressTransport>
}

export interface ProviderPlatformRouteComposition {
  readonly evaluationReports: Parameters<typeof mountEvaluationReports>[1]
  readonly observability: RunObservation
  readonly config: Parameters<typeof mountConfigRoutes>[1]
  readonly maintenance: Parameters<typeof mountMaintenanceRoutes>[1]
  readonly daemon: Parameters<typeof mountDaemonRoutes>[1]
  readonly plantuml: Parameters<typeof mountPlantumlRoutes>[1]
  readonly runtime: RuntimeModelQueries
  readonly runtimes: {
    readonly protocols: readonly RuntimeKind[]
    readonly profiles: RuntimeProfileCommands
    readonly queries: RuntimeProfileQueries
    readonly diagnostics: RuntimeDiagnosticCommands
  }
  readonly overview: Readonly<{
    readonly authorization: Parameters<typeof mountOverviewRoutes>[1]
    readonly query: Parameters<typeof mountOverviewRoutes>[2]
  }>
}

export interface ProviderResourceCatalogRouteComposition {
  // RFC-589: one dependency object for the agent binding and task-execution's agent launch binding.
  readonly agents: Parameters<typeof mountAgentRoutes>[1] &
    Parameters<typeof mountAgentTaskLaunchRoutes>[1]
  readonly mcps: Parameters<typeof mountMcpRoutes>[1]
  readonly plugins: Parameters<typeof mountPluginRoutes>[1]
  readonly skills: Parameters<typeof mountSkillRoutes>[1]
  readonly repositories: Readonly<{
    readonly cached: Parameters<typeof mountCachedRepoRoutes>[1]
    readonly groups: Parameters<typeof mountRepoGroupRoutes>[1]
    /** RFC-370 §10 V17: the selected repository mirrors. */
    readonly mirrors: RepositoryMirrors
  }>
  readonly workflows: Readonly<{
    readonly runtime: Parameters<typeof mountWorkflowRoutes>[1]
    readonly module: Parameters<typeof mountWorkflowRoutes>[2]
  }>
  // RFC-589: one dependency object for the workgroup binding and task-execution's workgroup launch binding.
  readonly workgroups: Parameters<typeof mountWorkgroupRoutes>[1] &
    Parameters<typeof mountWorkgroupTaskLaunchRoutes>[1]
  readonly resourcePackages: Parameters<typeof registerResourcePackageRoutes>[1]
}

export interface ProviderTaskExecutionRouteComposition {
  readonly workflowEvaluations: Parameters<typeof mountWorkflowEvaluationRoutes>[1]
  readonly reviewRuns: Parameters<typeof mountReviewRunRoutes>[1]
  // RFC-588: one dependency object for the task routes and workspace-insight's task endpoints (each takes its fields).
  readonly tasks: Parameters<typeof mountTaskRoutes>[1] &
    Parameters<typeof mountTaskWorkspaceInsightRoutes>[1]
  readonly catalog: Parameters<typeof mountTaskCatalogRoutes>[1]
  readonly archive: Parameters<typeof mountTaskArchiveRoutes>[1]
  readonly portArtifacts: Parameters<typeof mountPortArtifactRoutes>[1]
  readonly clarifyDirective: Parameters<typeof mountTaskClarifyDirectiveRoutes>[1]
  readonly feedback: Parameters<typeof mountTaskFeedbackRoutes>[1]
  /** RFC-678: the workgroup task room (moved from resource-catalog with the room). */
  readonly workgroupTasks: Parameters<typeof mountWorkgroupTaskRoutes>[1]
}

export interface ProviderIntegrationRouteComposition {
  readonly scheduledTasks: Parameters<typeof mountScheduledTaskRoutes>[1]
  readonly webhookEndpoints: Parameters<typeof mountWebhookEndpointRoutes>[1]
  readonly eventCenter: Parameters<typeof mountEventCenterRoutes>[1]
  readonly webhookTriggers: Readonly<{
    readonly deps: Parameters<typeof mountWebhookTriggerRoutes>[1]
    readonly identityAccess: Parameters<typeof mountWebhookTriggerRoutes>[2]
  }>
  readonly webhookDeliveries: Parameters<typeof mountWebhookDeliveryRoutes>[1]
}

export interface ProviderSourceControlRouteComposition {
  readonly codeHosts: Parameters<typeof mountCodeHostRoutes>[1]
  readonly repositoryTransportCredentials: Parameters<
    typeof mountAccountRepositoryTransportCredentialRoutes
  >[1]
  readonly worktreeFiles: Parameters<typeof mountWorktreeFilesRoutes>[1]
}

export interface ProviderCodeRouteComposition {
  readonly history: Parameters<typeof mountCodeRoutes>[1]
  readonly capabilityTemplates: Parameters<typeof mountCapabilityTemplateRoutes>[1]
}

export interface ProviderDigitalDevelopmentRouteComposition {
  readonly executionContracts: Parameters<typeof mountExecutionContractRoutes>[1]
  readonly digitalEmployees: Readonly<{
    readonly persistence: Parameters<typeof mountDigitalEmployeeRoutes>[1]
    readonly module: Parameters<typeof mountDigitalEmployeeRoutes>[2]
  }>
  readonly developmentCases: DevelopmentCaseRoutes
  readonly developmentConfig: Readonly<{
    readonly aclRoutes: Parameters<typeof mountDevelopmentConfigRoutes>[1]
    readonly operations: Parameters<typeof mountDevelopmentConfigRoutes>[2]
    readonly contexts: Parameters<typeof mountDevelopmentConfigRoutes>[3]
  }>
  readonly developmentMissions: Readonly<{
    readonly operations: Parameters<typeof mountDevelopmentMissionRoutes>[1]
    readonly contexts: Parameters<typeof mountDevelopmentMissionRoutes>[2]
  }>
  readonly missionInputUploads: Parameters<typeof mountMissionInputUploadRoutes>[1]
}

export interface ProviderCollaborationRouteComposition {
  readonly operations: Parameters<typeof mountClarifyRoutes>[1]
  readonly appHome: Parameters<typeof mountReviewRoutes>[2]
}

export interface ProviderMemoryRouteComposition {
  readonly reviewChecks: Parameters<typeof mountReviewCheckRoutes>[1]
  readonly fusion: Parameters<typeof mountFusionRoutes>[1]
  /** RFC-353 T9：技能来源追溯。归 knowledge-evolution，取数横跨 resource-catalog 与 memory。 */
  readonly skillProvenance: Parameters<typeof mountSkillProvenanceRoutes>[1]
  readonly memories: Readonly<{
    readonly catalog: Parameters<typeof mountMemoryRoutes>[1]
    readonly identityAccess: Parameters<typeof mountMemoryRoutes>[2]
  }>
  readonly distillJobs: Parameters<typeof mountMemoryDistillJobRoutes>[1]
}

export interface ProviderIdentityRouteComposition {
  readonly auth: Readonly<{
    readonly deps: Parameters<typeof mountAuthRoutes>[1]
    readonly identityAccess: Parameters<typeof mountAuthRoutes>[2]
    readonly bindings: Parameters<typeof mountAuthRoutes>[3]
  }>
  readonly oidcAuth: Readonly<{
    readonly deps: Parameters<typeof mountOidcAuthRoutes>[1]
    readonly bindings: Parameters<typeof mountOidcAuthRoutes>[2]
  }>
  readonly oidc: Parameters<typeof mountOidcRoutes>[1]
  readonly users: Readonly<{
    readonly auth: Parameters<typeof mountUserRoutes>[1]
    readonly identityAccess: Parameters<typeof mountUserRoutes>[2]
  }>
}

export interface ProviderSystemRouteComposition {
  readonly maintenanceDisk: Parameters<typeof mountMaintenanceDiskRoutes>[1]
  readonly backup: Readonly<{
    readonly operations: Parameters<typeof mountBackupRoutes>[1]
    readonly identityAccess: Parameters<typeof mountBackupRoutes>[2]
  }>
  readonly restore: Readonly<{
    readonly operations: Parameters<typeof mountRestoreRoutes>[1]
    readonly identityAccess: Parameters<typeof mountRestoreRoutes>[2]
  }>
  readonly databaseMigration: Readonly<{
    readonly operations: Parameters<typeof mountDatabaseMigrationRoutes>[1]
    readonly identityAccess: Parameters<typeof mountDatabaseMigrationRoutes>[2]
  }>
}

/**
 * Complete provider-selected application input.  Every member is an owner
 * aggregate or closed route port; no route closure and no database handle may
 * cross this boundary.  `server.ts` alone turns these values into the fixed
 * route topology.
 */
export interface ProviderAppCompositionInput<
  TCore extends AppHttpProviderCore = AppHttpProviderCore,
> {
  readonly token: string
  readonly configuration: ApplicationConfigurationQueries
  readonly authentication: HttpAuthenticationParticipant
  readonly core: TCore
  readonly public: ProviderPublicRouteComposition
  readonly platform: ProviderPlatformRouteComposition
  readonly resourceCatalog: ProviderResourceCatalogRouteComposition
  readonly taskExecution: ProviderTaskExecutionRouteComposition
  readonly integration: ProviderIntegrationRouteComposition
  readonly sourceControl: ProviderSourceControlRouteComposition
  readonly code: ProviderCodeRouteComposition
  readonly digitalDevelopment: ProviderDigitalDevelopmentRouteComposition
  readonly collaboration: ProviderCollaborationRouteComposition
  readonly memory: ProviderMemoryRouteComposition
  readonly intent: IntentSessionRouteDependencies
  readonly identity: ProviderIdentityRouteComposition
  readonly system: ProviderSystemRouteComposition
  /** RFC-370 v2 H7: bootstrap-selected execution authority (RFC-392: always supplied). */
  readonly executionAuthority: ExecutionAuthorityPort
  /** RFC-425: the deployment kind and the SPA marker come from the deployment profile. */
  readonly deploymentKind: ExecutionStatus['mode']
  readonly frontendMarker: string | null
  /** RFC-672: the MCP tool surface, assembled by bootstrap from its owners (one per application). */
  readonly mcpTools: McpToolSurface
  /** RFC-712: the application's work admission; every MCP tool execution runs through it. */
  readonly applicationWork: ApplicationWork
}

export type SqliteAppCompositionInput = ProviderAppCompositionInput<
  AppHttpProviderCore & { readonly provider: 'sqlite' }
>

export type PostgresqlAppCompositionInput = ProviderAppCompositionInput<
  AppHttpProviderCore & { readonly provider: 'postgresql' }
>

/** Freeze one server-owned route assembly after its provider aggregates bind. */
function freezeComposedAppDeps<TCore extends AppHttpProviderCore>(
  input: ComposedAppDeps<TCore>,
): ComposedAppDeps<TCore> {
  return Object.freeze({
    token: input.token,
    configuration: input.configuration,
    authentication: input.authentication,
    core: Object.freeze({ ...input.core }),
    publicRoutes: Object.freeze({ ...input.publicRoutes }),
    apiRoutes: Object.freeze({ ...input.apiRoutes }),
    executionAuthority: input.executionAuthority,
    deploymentKind: input.deploymentKind,
    frontendMarker: input.frontendMarker,
    mcpTools: input.mcpTools,
    applicationWork: input.applicationWork,
  })
}

/**
 * Bind one daemon's already-composed owner aggregates to the canonical HTTP
 * route topology. Provider clients stay captured inside the injected
 * aggregates, so this boundary cannot silently select another provider.
 */
export function composeProviderAppDeps<TCore extends AppHttpProviderCore>(
  input: ProviderAppCompositionInput<TCore>,
): ProviderComposedAppDeps<TCore> {
  const publicRoutes = Object.freeze({
    health: (app: Hono) =>
      mountHealthRoutes(
        app,
        input.public.health.deps,
        input.public.health.identityAccess,
        input.public.health.database,
      ),
    wellKnown: (app: Hono) => mountWellKnownRoutes(app, input.public.documentation),
    webhookIngress: (app: Hono) => mountWebhookIngressRoutes(app, input.public.webhookIngress),
    crewStationEvents: (app: Hono) => input.public.webhookIngress.crewStationEvents?.mount(app),
  } satisfies AppPublicRouteMounts)

  const apiRoutes = Object.freeze({
    config: (app: Hono) => mountConfigRoutes(app, input.platform.config),
    observability: (app: Hono) => {
      input.platform.observability.mount(app)
      mountEvaluationReports(app, input.platform.evaluationReports)
    },
    maintenance: (app: Hono) => mountMaintenanceRoutes(app, input.platform.maintenance),
    daemon: (app: Hono) => mountDaemonRoutes(app, input.platform.daemon),
    plantuml: (app: Hono) => mountPlantumlRoutes(app, input.platform.plantuml),
    runtime: (app: Hono) => mountRuntimeRoutes(app, input.platform.runtime),
    runtimes: (app: Hono) => mountRuntimesRoutes(app, input.platform.runtimes),
    overview: (app: Hono) =>
      mountOverviewRoutes(
        app,
        input.platform.overview.authorization,
        input.platform.overview.query,
      ),
    agents: (app: Hono) => {
      // RFC-589: the agent catalog binding, then task-execution's agent launch (`POST /api/agents/:id/tasks`).
      mountAgentRoutes(app, input.resourceCatalog.agents)
      mountAgentTaskLaunchRoutes(app, input.resourceCatalog.agents)
    },
    mcps: (app: Hono) => mountMcpRoutes(app, input.resourceCatalog.mcps),
    plugins: (app: Hono) => mountPluginRoutes(app, input.resourceCatalog.plugins),
    skills: (app: Hono) => mountSkillRoutes(app, input.resourceCatalog.skills),
    skillProvenance: (app: Hono) => mountSkillProvenanceRoutes(app, input.memory.skillProvenance),
    repos: (app: Hono) => mountRepoRoutes(app, input.resourceCatalog.repositories.mirrors),
    cachedRepos: (app: Hono) =>
      mountCachedRepoRoutes(app, input.resourceCatalog.repositories.cached),
    repoGroups: (app: Hono) => mountRepoGroupRoutes(app, input.resourceCatalog.repositories.groups),
    workflows: (app: Hono) =>
      mountWorkflowRoutes(
        app,
        input.resourceCatalog.workflows.runtime,
        input.resourceCatalog.workflows.module,
      ),
    workgroups: (app: Hono) => {
      // RFC-589: the workgroup catalog binding, then task-execution's workgroup launch (`POST /api/workgroups/:id/tasks`).
      mountWorkgroupRoutes(app, input.resourceCatalog.workgroups)
      mountWorkgroupTaskLaunchRoutes(app, input.resourceCatalog.workgroups)
    },
    resourcePackages: (app: Hono) => {
      registerResourcePackageRoutes(app, input.resourceCatalog.resourcePackages)
    },
    workgroupTasks: (app: Hono) =>
      mountWorkgroupTaskRoutes(app, input.taskExecution.workgroupTasks),
    tasks: (app: Hono) => {
      // RFC-588: the task routes register the `/api/tasks/:id/*` visibility middleware; workspace-insight's task
      // endpoints must be registered after it (Hono chains handlers in registration order).
      mountReviewRunRoutes(app, input.taskExecution.reviewRuns)
      mountWorkflowEvaluationRoutes(app, input.taskExecution.workflowEvaluations)
      mountTaskRoutes(app, input.taskExecution.tasks)
      mountTaskWorkspaceInsightRoutes(app, input.taskExecution.tasks)
    },
    taskCatalog: (app: Hono) => mountTaskCatalogRoutes(app, input.taskExecution.catalog),
    taskArchive: (app: Hono) => mountTaskArchiveRoutes(app, input.taskExecution.archive),
    maintenanceDisk: (app: Hono) => mountMaintenanceDiskRoutes(app, input.system.maintenanceDisk),
    scheduledTasks: (app: Hono) => mountScheduledTaskRoutes(app, input.integration.scheduledTasks),
    webhookEndpoints: (app: Hono) => {
      mountWebhookEndpointRoutes(app, input.integration.webhookEndpoints)
    },
    codeHosts: (app: Hono) => mountCodeHostRoutes(app, input.sourceControl.codeHosts),
    repositoryTransportCredentials: (app: Hono) => {
      mountAccountRepositoryTransportCredentialRoutes(
        app,
        input.sourceControl.repositoryTransportCredentials,
      )
    },
    code: (app: Hono) => mountCodeRoutes(app, input.code.history),
    capabilityTemplates: (app: Hono) =>
      mountCapabilityTemplateRoutes(app, input.code.capabilityTemplates),
    eventCenter: (app: Hono) => mountEventCenterRoutes(app, input.integration.eventCenter),
    executionContracts: (app: Hono) =>
      mountExecutionContractRoutes(app, input.digitalDevelopment.executionContracts),
    digitalEmployees: (app: Hono) =>
      mountDigitalEmployeeRoutes(
        app,
        input.digitalDevelopment.digitalEmployees.persistence,
        input.digitalDevelopment.digitalEmployees.module,
      ),
    developmentCases: (app: Hono) =>
      mountDevelopmentCaseRoutes(app, input.digitalDevelopment.developmentCases),
    developmentConfig: (app: Hono) =>
      mountDevelopmentConfigRoutes(
        app,
        input.digitalDevelopment.developmentConfig.aclRoutes,
        input.digitalDevelopment.developmentConfig.operations,
        input.digitalDevelopment.developmentConfig.contexts,
      ),
    developmentMissions: (app: Hono) =>
      mountDevelopmentMissionRoutes(
        app,
        input.digitalDevelopment.developmentMissions.operations,
        input.digitalDevelopment.developmentMissions.contexts,
      ),
    missionInputUploads: (app: Hono) =>
      mountMissionInputUploadRoutes(app, input.digitalDevelopment.missionInputUploads),
    webhookTriggers: (app: Hono) =>
      mountWebhookTriggerRoutes(
        app,
        input.integration.webhookTriggers.deps,
        input.integration.webhookTriggers.identityAccess,
      ),
    webhookDeliveries: (app: Hono) =>
      mountWebhookDeliveryRoutes(app, input.integration.webhookDeliveries),
    backup: (app: Hono) =>
      mountBackupRoutes(app, input.system.backup.operations, input.system.backup.identityAccess),
    restore: (app: Hono) =>
      mountRestoreRoutes(app, input.system.restore.operations, input.system.restore.identityAccess),
    databaseMigration: (app: Hono) =>
      mountDatabaseMigrationRoutes(
        app,
        input.system.databaseMigration.operations,
        input.system.databaseMigration.identityAccess,
      ),
    worktreeFiles: (app: Hono) => mountWorktreeFilesRoutes(app, input.sourceControl.worktreeFiles),
    portArtifacts: (app: Hono) => mountPortArtifactRoutes(app, input.taskExecution.portArtifacts),
    reviews: (app: Hono) =>
      mountReviewRoutes(app, input.collaboration.operations, input.collaboration.appHome),
    clarify: (app: Hono) => mountClarifyRoutes(app, input.collaboration.operations),
    taskQuestions: (app: Hono) => mountTaskQuestionRoutes(app, input.collaboration.operations),
    taskClarifyDirective: (app: Hono) =>
      mountTaskClarifyDirectiveRoutes(app, input.taskExecution.clarifyDirective),
    fusion: (app: Hono) => mountFusionRoutes(app, input.memory.fusion),
    intentSessions: (app: Hono) => mountIntentSessionRoutes(app, input.intent),
    memories: (app: Hono) => {
      mountReviewCheckRoutes(app, input.memory.reviewChecks)
      mountMemoryRoutes(app, input.memory.memories.catalog, input.memory.memories.identityAccess)
    },
    memoryDistillJobs: (app: Hono) => mountMemoryDistillJobRoutes(app, input.memory.distillJobs),
    taskFeedback: (app: Hono) => mountTaskFeedbackRoutes(app, input.taskExecution.feedback),
    auth: (app: Hono) =>
      mountAuthRoutes(
        app,
        input.identity.auth.deps,
        input.identity.auth.identityAccess,
        input.identity.auth.bindings,
      ),
    oidcAuth: (app: Hono) =>
      mountOidcAuthRoutes(app, input.identity.oidcAuth.deps, input.identity.oidcAuth.bindings),
    oidc: (app: Hono) => mountOidcRoutes(app, input.identity.oidc),
    users: (app: Hono) =>
      mountUserRoutes(app, input.identity.users.auth, input.identity.users.identityAccess),
    docs: (app: Hono) => mountDocsRoutes(app, input.public.documentation),
  } satisfies AppApiRouteMounts)

  return freezeComposedAppDeps({
    token: input.token,
    configuration: input.configuration,
    authentication: input.authentication,
    core: input.core,
    executionAuthority: input.executionAuthority,
    deploymentKind: input.deploymentKind,
    frontendMarker: input.frontendMarker,
    mcpTools: input.mcpTools,
    applicationWork: input.applicationWork,
    publicRoutes,
    apiRoutes,
  })
}

/**
 * Every `/api/*` route in its canonical order.  Provider composition supplies
 * closed bindings, but cannot add, remove or reorder route domains.
 */
export function mountApiRoutes(app: Hono, deps: ComposedAppDeps): void {
  attachExecutionAvailability(app, () =>
    executionStatusOf(deps.executionAuthority, deps.deploymentKind),
  )
  const routes = deps.apiRoutes
  routes.observability(app)
  routes.config(app)
  routes.maintenance(app)
  routes.daemon(app)
  routes.plantuml(app)
  routes.runtime(app)
  routes.runtimes(app)
  routes.overview(app)
  routes.agents(app)
  routes.mcps(app)
  routes.plugins(app)
  routes.skills(app)
  routes.repos(app)
  routes.cachedRepos(app)
  routes.repoGroups(app)
  routes.workflows(app)
  routes.workgroups(app)
  routes.resourcePackages(app)
  routes.workgroupTasks(app)
  // `taskArchive` 必须挂在 `tasks` **之前**，这不是审美问题：任务路由（RFC-588 起在 task-execution 的 `inbound/http/taskRoutes.ts`）给任务子资源装了
  // 一道可见性中间件 `'/api/tasks/:id/*'`，而 **Hono 的 `*` 能匹配零个段**——它会命中兄弟字面
  // 路由 `POST /api/tasks/archive` 并把 `id` 解成 `'archive'`，然后去查一个叫 archive 的任务、
  // 查不到就 404，路由自己的 `settings:write` 门永远轮不到执行。而 Hono 的中间件与处理器按注册
  // 顺序组链，先注册的终结处理器会在中间件之前收口：archive 先挂，中间件对它一次都不跑，对
  // `/api/tasks/:id` 与 `/api/tasks/:id/...` 则照旧生效。
  //
  // 症状只在**非管理员**身上出现（`assertTaskVisibleProjection` 第一句对 `tasks:read:all` 短路），
  // 所以管理员一路 200、e2e 的 OPS-038 却连红十三晚（Expected 403 / Received 404）。判据在
  // `tests/rfc311-task-archive-route-reachability.test.ts`——它钉的是结果（非管理员打到的是自己的
  // 权限门，不是 404），次序写错就红。**再往 `/api/tasks/` 下加字面路由时，一律挂在 tasks 之前。**
  routes.taskArchive(app)
  routes.tasks(app)
  routes.taskCatalog(app)
  routes.maintenanceDisk(app)
  routes.scheduledTasks(app)
  routes.webhookEndpoints(app)
  routes.codeHosts(app)
  routes.repositoryTransportCredentials(app)
  routes.code(app)
  routes.capabilityTemplates(app)
  routes.eventCenter(app)
  routes.executionContracts(app)
  routes.digitalEmployees(app)
  routes.developmentCases(app)
  routes.developmentConfig(app)
  routes.developmentMissions(app)
  routes.missionInputUploads(app)
  routes.webhookTriggers(app)
  routes.webhookDeliveries(app)
  routes.backup(app)
  routes.restore(app)
  routes.databaseMigration(app)
  for (const alias of SYSTEM_OPERATION_ALIASES) registerOperationAlias(alias)
  routes.worktreeFiles(app)
  routes.portArtifacts(app)
  routes.reviews(app)
  routes.clarify(app)
  routes.taskQuestions(app)
  routes.taskClarifyDirective(app)
  routes.fusion(app)
  routes.intentSessions(app)
  routes.memories(app)
  routes.memoryDistillJobs(app)
  routes.taskFeedback(app)
  routes.auth(app)
  routes.oidcAuth(app)
  routes.oidc(app)
  routes.users(app)
  routes.docs(app)
}

/** Shared request transport; callers supply already-composed route bindings. */
export interface HttpRequestAppDeps {
  readonly authentication: HttpAuthenticationParticipant
  readonly core: ComposedAppDeps['core']
  readonly publicRoutes: ComposedAppDeps['publicRoutes']
  readonly mountApi: AppRouteMount
  /** RFC-370 M0 — states the deployment to the embedded SPA; RFC-425: null for a standalone page. */
  readonly frontendMarker: string | null
}

export function createHttpRequestApp(deps: HttpRequestAppDeps): Hono {
  const log = createLogger('http')
  const app = new Hono()

  app.use('*', async (c, next) => {
    const started = performance.now()
    await next()
    const ms = Math.round(performance.now() - started)
    log.debug('req', { method: c.req.method, path: c.req.path, status: c.res.status, ms })
  })

  deps.publicRoutes.health(app)
  deps.publicRoutes.wellKnown(app)
  deps.publicRoutes.webhookIngress(app)
  deps.publicRoutes.crewStationEvents?.(app)

  app.use('/api/*', composeHttpAuthenticationMiddleware(deps.authentication))
  app.use('/api/*', async (c, next) => {
    await next()
    const actor = tryRequestPrincipalOf<Actor>(c)
    if (actor === null || actor.source !== 'pat' || c.req.path === '/api/mcp') return
    // RFC-349 T10: the migration-control path stays reachable while the source
    // is frozen, so this projection would be the request path's other writer.
    if (!deps.core.sourceWriteWindow.writable()) return
    void deps.core.tokenCallAudit.record({
      actor,
      channel: 'rest',
      method: c.req.method,
      path: c.req.path,
      statusCode: c.res.status,
      deletedSnapshot: takeDeleteSnapshot(c),
    })
  })

  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/whoami',
      permissions: [],
      publicReason:
        'identity self-introspection; any authenticated actor may ask who it is, and a token needs it because RFC-247 D6 closes /api/auth/me to tokens',
      tokenAccess: 'allow',
      summary: 'Resolved actor identity for the current credential',
    },
    (c) => {
      const actor = requestPrincipalOf<Actor>(c)
      return c.json({
        ok: true,
        pid: process.pid,
        uptime: Math.round(process.uptime()),
        user: {
          id: actor.user.id,
          username: actor.user.username,
          displayName: actor.user.displayName,
          role: actor.user.role,
          status: actor.user.status,
        },
        source: actor.source,
      })
    },
  )

  deps.mountApi(app)
  app.onError(errorHandler)

  if (IS_EMBEDDED) {
    app.get('*', async (c) => {
      if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/ws/')) {
        return c.json(
          { ok: false, code: 'route-not-found', message: `no route for ${c.req.path}` },
          404,
        )
      }
      const response = await getEmbeddedFrontendResponse(c.req.path, undefined, deps.frontendMarker)
      if (response !== null) return response
      return c.json(
        { ok: false, code: 'route-not-found', message: `no route for ${c.req.path}` },
        404,
      )
    })
  }

  app.notFound((c) =>
    c.json({ ok: false, code: 'route-not-found', message: `no route for ${c.req.path}` }, 404),
  )
  return app
}

/** Build the HTTP/MCP application from already-selected provider ports. */
export function createComposedApp(deps: ComposedAppDeps): Hono {
  return createHttpRequestApp({
    authentication: deps.authentication,
    core: deps.core,
    publicRoutes: deps.publicRoutes,
    frontendMarker: deps.frontendMarker,
    mountApi(app) {
      mountApiRoutes(app, deps)
      mountMcpTransport(app, {
        // RFC-672: the tool surface bootstrap assembled from its owners for this application.
        tools: deps.mcpTools,
        tokenCallAudit: deps.core.tokenCallAudit,
        // RFC-712: tool executions outlive the response headers; the application's work admission drains them (their
        // audit rows included).
        work: deps.applicationWork,
        configuration: deps.configuration,
        operationInvokerFor: (actor) =>
          createBoundOperationInvoker(
            app,
            deps.core.identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(
              actor,
            ),
          ),
      })
      // RFC-672: its catalog projection, once the routes above have declared every operation it names.
      registerMcpToolSurface(deps.mcpTools)

      assertRouteMetaCoverage(
        app.routes.map((route) => ({ method: route.method, path: route.path })),
        // RFC-721: the exact-path middleware mounts their owners declared on this application.
        declaredExactPathMiddleware(app),
      )
      assertOperationCatalogClosed()
    },
  })
}
