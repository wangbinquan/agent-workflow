// RFC-376 T1: independent target contracts copied from RFC-294; no inventory dependency.

export const TARGET_PUBLIC_CONTEXTS = [
  'collaboration',
  'development-automation',
  'digital-employee',
  'event-center',
  'execution-contract',
  'identity-access',
  'integration',
  'intent',
  'knowledge-evolution',
  'memory',
  'resource-catalog',
  'run-observability',
  'runtime-management',
  'source-control',
  'system-operations',
  'task-catalog',
  'task-execution',
  'workspace-insight',
] as const

/** The layers of a module: these folders, and `composition.ts` beside them. */
export type ModuleLayer =
  | 'domain'
  | 'application'
  | 'engine'
  | 'infrastructure'
  | 'inbound'
  | 'public'
  | 'composition'

/**
 * RFC-737: what a layer takes of its own module, in the words of RFC-294 design §3 (`rfc294-design-parity` compares the
 * two). `any`: everything; `types`: further places a type may come from. `application` and `engine` name each other because
 * one module's engine calls its application and another's is called by it; within one module it goes one way.
 */
export const MODULE_LAYERS: Readonly<
  Record<ModuleLayer, { readonly any: readonly ModuleLayer[]; readonly types: readonly string[] }>
> = {
  domain: { any: ['domain'], types: [] },
  application: {
    any: ['domain', 'application', 'engine'],
    types: ['public', 'composition/required-ports'],
  },
  engine: { any: ['domain', 'engine', 'application'], types: [] },
  infrastructure: {
    any: ['domain', 'application', 'infrastructure'],
    types: ['public', 'composition/required-ports'],
  },
  inbound: { any: ['domain', 'application', 'public', 'inbound'], types: [] },
  public: { any: ['domain', 'application', 'public'], types: [] },
  composition: {
    any: ['domain', 'application', 'engine', 'infrastructure', 'inbound', 'public', 'composition'],
    types: [],
  },
}

export type TargetContext = (typeof TARGET_PUBLIC_CONTEXTS)[number]
export type TargetOwner = TargetContext | 'bootstrap' | 'frontend' | 'platform' | 'shared-contracts'

export type ContextEdgeRole =
  | 'authority-type-only'
  | 'offered-consumption'
  | 'required-implementation'

export interface TargetContextEdge {
  readonly id: string
  readonly fromContext: TargetContext
  readonly toContext: TargetContext
  readonly role: ContextEdgeRole
  readonly contract: string
}

export const OFFERED_CONTEXT_EDGES: ReadonlyArray<readonly [TargetContext, TargetContext]> = [
  ['task-execution', 'identity-access'],
  ['task-execution', 'resource-catalog'],
  ['task-execution', 'source-control'],
  ['task-execution', 'runtime-management'],
  ['task-execution', 'run-observability'],
  ['runtime-management', 'resource-catalog'],
  ['run-observability', 'runtime-management'],
  ['task-catalog', 'identity-access'],
  ['collaboration', 'task-execution'],
  ['memory', 'resource-catalog'],
  ['memory', 'source-control'],
  ['memory', 'collaboration'],
  ['memory', 'task-execution'],
  ['intent', 'resource-catalog'],
  ['integration', 'task-execution'],
  ['integration', 'resource-catalog'],
  ['knowledge-evolution', 'memory'],
  ['knowledge-evolution', 'resource-catalog'],
  ['knowledge-evolution', 'task-execution'],
  ['workspace-insight', 'source-control'],
  ['workspace-insight', 'task-execution'],
  ['workspace-insight', 'runtime-management'],
  ['development-automation', 'identity-access'],
  ['development-automation', 'resource-catalog'],
  ['development-automation', 'source-control'],
  ['development-automation', 'digital-employee'],
  ['development-automation', 'execution-contract'],
  ['digital-employee', 'event-center'],
  ['digital-employee', 'execution-contract'],
  ['resource-catalog', 'digital-employee'],
  ['task-execution', 'event-center'],
  ['event-center', 'identity-access'],
  ['task-execution', 'execution-contract'],
  ['integration', 'event-center'],
  ['integration', 'development-automation'],
]

export const OFFERED_CONTEXT_PAIRS = new Set(
  OFFERED_CONTEXT_EDGES.map(([fromContext, toContext]) => `${fromContext}->${toContext}`),
)

export const REQUIRED_CONTEXT_EDGES: ReadonlyArray<
  readonly [TargetContext, TargetContext, string]
> = [
  ['integration', 'source-control', 'RepositoryProviderEndpointDiscoveryPort'],
  ['integration', 'source-control', 'GlobalRepositoryTransportProjectionPort'],
  ['task-execution', 'system-operations', 'DoctorTaskLifecyclePort'],
  // RFC-724: the reclamation reads Task Execution's own rows; source-control's scratch / orphan phases keep one anchor query.
  ['task-execution', 'source-control', 'WorkspaceAnchorQueries'],
  ['task-execution', 'source-control', 'CachedRepositoryTaskUsagePort'],
  ['task-execution', 'source-control', 'TaskRepositorySourceSealingPort'],
  ['collaboration', 'task-execution', 'HumanGatePreparationPort/HumanGateOpenParticipantInTx'],
  ['task-execution', 'runtime-management', 'RealtimeTaskFactsPort'],
  ['resource-catalog', 'runtime-management', 'RealtimeResourceAclPort'],
  ['task-execution', 'resource-catalog', 'SubjectTaskReferencePort'],
  ['resource-catalog', 'collaboration', 'ReviewUpstreamAgentPort'],
  ['task-execution', 'collaboration', 'HumanGateTaskLockPort'],
  ['collaboration', 'task-execution', 'TaskArchiveCollaborationSectionsPort'],
  ['collaboration', 'task-execution', 'TaskRecoveryHumanGateFactsPort'],
  ['collaboration', 'task-execution', 'TaskNodeRunClarifyNavPort'],
  ['memory', 'task-execution', 'TaskMemoryInjectionPort'],
  ['integration', 'task-execution', 'CodeHostExecutionPort'],
  ['task-execution', 'development-automation', 'AgentActionExecutionPort'],
  ['task-execution', 'digital-employee', 'ReactionExecutionPortV1'],
  ['task-execution', 'digital-employee', 'ReactionExecutionAdmissionParticipantV1'],
  ['integration', 'development-automation', 'development-effect-spi'],
  ['task-execution', 'task-catalog', 'TaskCatalogSource'],
  ['digital-employee', 'task-catalog', 'TaskCatalogSource'],
  ['task-execution', 'event-center', 'TaskAutomationWorkStartPort'],
  ['digital-employee', 'event-center', 'EmployeeAutomationWorkStartPort'],
  ['identity-access', 'event-center', 'EventAutomationDelegatedContextFactory'],
  ['integration', 'event-center', 'event-source-routing-spi'],
  ['resource-catalog', 'execution-contract', 'contract-resource-projection-spi'],
  ['task-execution', 'execution-contract', 'contract-fixture-spi'],
  // RFC-399: consumer-owned ports implemented through type-only adapters.
  ['resource-catalog', 'collaboration', 'CollaborationTaskRolePolicy'],
  ['collaboration', 'task-execution', 'TaskMembershipOperationsPort'],
  ['resource-catalog', 'integration', 'IntegrationTriggerSnapshotFactory'],
  ['task-execution', 'resource-catalog', 'McpDiagnosticExecution'],
  ['task-execution', 'resource-catalog', 'McpDiagnosticExecutionFactory'],
  ['task-execution', 'resource-catalog', 'LocalMcpDiagnosticExecution'],
  ['task-execution', 'runtime-management', 'RuntimeManagementSmoke'],
  ['runtime-management', 'task-execution', 'NativeRunFamilyProviders'],
  // RFC-491: bootstrap binds runtime-management's in-flight inventory read to Task Execution's port.
  ['runtime-management', 'task-execution', 'TaskRuntimeInventoryContent'],
  ['resource-catalog', 'task-execution', 'NativeTaskAgentMaterialReferences'],
  [
    'source-control',
    'task-execution',
    'NativeTaskAgentWorkspaceContents/NativeGitControlObservation',
  ],
  ['collaboration', 'task-execution', 'GateWorkspaceRollbackExecutor'],
  ['collaboration', 'task-execution', 'TaskClarifyContinuationPort'],
  ['collaboration', 'task-execution', 'CollaborationRepairPorts'],
  ['collaboration', 'task-execution', 'TaskClarifyRepairPort'],
  ['collaboration', 'task-execution', 'TaskReviewRepairPort'],
  ['collaboration', 'task-execution', 'TaskClarifyDirectiveRouteOperations'],
  ['collaboration', 'task-execution', 'TaskReviewersPort'],
  ['collaboration', 'task-execution', 'HumanGateOpenParticipantFactory'],
  ['collaboration', 'task-execution', 'HumanGateOpenParticipantScope'],
  ['collaboration', 'task-execution', 'HumanGateOpenParticipantInTx'],
  ['memory', 'task-execution', 'TaskMemorySnapshotPort'],
  ['source-control', 'task-execution', 'RepositoryPreparationLookup'],
  // RFC-555: Development Automation's integration adapter implements the code-host event continuation.
  ['development-automation', 'integration', 'CodeHostEventContinuationPort'],
  // RFC-556: Task Execution's integration adapter and Resource Catalog's runtime-management adapter.
  ['task-execution', 'integration', 'WebhookTaskExecutionParticipant'],
  ['resource-catalog', 'runtime-management', 'RuntimeProfileUsageReader'],
  // RFC-557: Resource Catalog's task-execution adapter (the workgroup launch resources).
  ['resource-catalog', 'task-execution', 'WorkgroupRouteLaunchResources'],
  // RFC-560: Task Execution's knowledge-evolution adapter (the fusion engine task operations).
  ['task-execution', 'knowledge-evolution', 'FusionEngineTaskOperations'],
  // RFC-562: Task Execution's system-operations adapter also carries the hosted restore normalization participant.
  ['task-execution', 'system-operations', 'RestoreNormalizationParticipant'],
  // RFC-732: Development Automation's resource-catalog adapter (capability templates in the resource package commit).
  ['development-automation', 'resource-catalog', 'CapabilityTemplatePackageMutationOwner'],
]

const AUTHORITY_CONTEXTS = TARGET_PUBLIC_CONTEXTS.filter((context) => context !== 'identity-access')

function edgeId(
  role: ContextEdgeRole,
  fromContext: TargetContext,
  toContext: TargetContext,
  contract: string,
): string {
  return `${role}:${fromContext}->${toContext}:${slug(contract)}`
}

export const TARGET_CONTEXT_EDGES: readonly TargetContextEdge[] = [
  ...OFFERED_CONTEXT_EDGES.map(([fromContext, toContext]) => ({
    id: edgeId('offered-consumption', fromContext, toContext, 'public'),
    fromContext,
    toContext,
    role: 'offered-consumption' as const,
    contract: 'exact-public-entrypoint',
  })),
  ...REQUIRED_CONTEXT_EDGES.map(([fromContext, toContext, contract]) => ({
    id: edgeId('required-implementation', fromContext, toContext, contract),
    fromContext,
    toContext,
    role: 'required-implementation' as const,
    contract,
  })),
  ...AUTHORITY_CONTEXTS.map((fromContext) => ({
    id: edgeId('authority-type-only', fromContext, 'identity-access', 'public-types'),
    fromContext,
    toContext: 'identity-access' as const,
    role: 'authority-type-only' as const,
    contract: 'identity-access/public/types:AuthorizationSubjectRef+opaque-authority',
  })),
].sort((left, right) => left.id.localeCompare(right.id))

function slug(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
}
