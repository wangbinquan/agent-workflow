import type { MemoryDistillEnqueuer } from '@/modules/memory/public/participants'
import { composeRepositoryWorkspacePorts } from '../repositoryWorkspacePorts'
import {
  createChildTaskBudgetRuntime,
  createExecutionPermitRegistry,
  createTaskReviewMutationQueue,
  createTaskTerminalWatch,
} from '@/modules/task-execution/composition'
import { composeRepositoryPreparationLookup } from '@/modules/source-control/composition'
import {
  composeCollaborationRepairPorts,
  composeTaskClarifyDirectiveRouteOperations,
  composeTaskReviewersPort,
  composeGateContinuationSupport,
  taskMembershipSubquery,
} from '@/modules/collaboration/composition'
import type { ContentStore } from '@/platform/content/contentStore'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { composeCrossContextClosure } from '../crossContextClosure'
import { composeTaskMembershipOperations } from '@/modules/collaboration/composition'
import type { TaskMembershipRealtimeRevalidation } from '@/modules/collaboration/composition/required-ports'
import { createFileTaskOperationConfiguration } from '@/modules/task-execution/composition'
// RFC-382: one passive task-execution graph and one live configuration source per session.
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { createLogger } from '@/platform/logging/logger'
import { runtimeConfigOpts } from '@/modules/task-execution/composition/taskDriveRuntimeOptions'
import { codeHostNodeRequests } from '@/modules/integration/composition'
import type { TerminalWorkspacePrunePolicy } from '@/modules/task-execution/public/types'
import { DAEMON_GENERATION } from '@/platform/execution/daemonGeneration'
import { taskExecutionResourceDependencies } from '@/bootstrap/taskExecutionResourceDependencies'
import { composeTaskExecutionResourceBinding } from '@/modules/resource-catalog/composition/taskExecution'
import {
  createAgentExecutionQueries,
  createWorkflowExecutionQueries,
  workflowNameExpression,
} from '@/modules/resource-catalog/composition'
import {
  composeDynamicWorkflowLayerOneValidation,
  composeDynamicWorkflowValidationContext,
} from '@/modules/resource-catalog/composition/workflowOperations'
import { composeWorkgroupTurnsOperations } from '@/modules/task-execution/composition/workgroupTurns'
import { composeRuntimeSelectionParticipantInTx } from '@/modules/runtime-management/composition/runtimeSelection'
import {
  composeRepositoryPreparation,
  type RepositoryPreparationInput,
} from '@/modules/source-control/composition/repositoryPreparation'
import {
  createClarifyDirectiveStore,
  createClarifyFollowupActivity,
  createCollaborationCommandContext,
  createCollaborationRuntimeMechanics,
  createTaskDeletionCollaborationParticipantInTx,
} from '@/modules/collaboration/composition'
import {
  createClarifyDecisionCommand,
  createQuestionDispatchCommand,
  createReviewDecisionCommand,
  createTaskDagCollaborationOperations,
} from '@/modules/collaboration/composition/decisionCommands'
import { createWorkgroupClarifyAskGate } from '@/modules/collaboration/public/participants'
import type { CollaborationRouteContext } from '@/modules/collaboration/public/types'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import { composeWorkgroupHostLedgerParticipantFactory } from '@/modules/task-execution/composition/workgroupHostLedger'
import { composeTaskExecutionCatalogSources } from '@/modules/task-execution/composition/taskCatalogSources'
import {
  createTaskExecutionPersistence,
  createTaskExecutionResourceBinding,
} from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeAgentLaunchResourceOperations } from '@/modules/resource-catalog/composition/agentLaunchResources'
import { composeWorkgroupLaunchResourceOperations } from '@/modules/resource-catalog/composition/workgroupLaunchResources'
import { composeDynamicWorkflowPersistence } from '@/modules/task-execution/composition/dynamicWorkflowPersistence'
import { composeNodeRunRuntimePersistence } from '@/modules/task-execution/composition/nodeRunRuntime'
import {
  createTaskDriveCoordinatorFactory,
  createRoomContinuation,
} from '@/modules/task-execution/composition/taskDriveLegacy'
import { composeGateContinuationPreDrive } from '@/modules/task-execution/composition/gateContinuationPreDrive'
import { composeDeferredRepositoryPreparation } from '@/modules/task-execution/composition/deferredRepositoryPreparation'
import type { composePortArtifactOperations } from '@/modules/task-execution/composition/portArtifacts'
import type { composeTaskLaunchConfiguration } from '@/modules/task-execution/composition/launchConfiguration'
import {
  createGateContinuationDriver,
  composeWorktreeResumePreflight,
} from '@/modules/task-execution/public/participants'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import {
  composeTaskExecutionProviderRuntime,
  type TaskExecutionProviderRuntimeDependencies,
} from '@/modules/task-execution/composition/providerRuntime'
import type { TaskExecutionBinding } from '@/modules/task-execution/composition/taskExecutionBinding'
import type { DaemonProviderCore, Actor } from './providerCore'
import type { DaemonObservationModules } from './observation'
import type { DaemonResourceCatalogModules } from './resourceCatalog'
import type { DaemonRepositoryCredentials } from './repositoryCredentials'
import type { DaemonMemoryModules } from './memory'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import { attachTaskFactChanges } from '@/modules/task-execution/composition/processFacts'
import { attachCollaborationFactChanges } from '@/modules/collaboration/composition/processFacts'
import type {
  TaskArchiveObservationPort,
  TaskDeletionObservationPort,
} from '@/modules/task-execution/composition/taskArchiveMaintenance'

type ProviderDependencies = TaskExecutionProviderRuntimeDependencies
import type { DeploymentHostState, DeploymentSelections } from '../deploymentProfile'
type RouteInputs = ReturnType<ProviderDependencies['routes']>
type ReviewInputs = Parameters<typeof createReviewDecisionCommand>[0]

/** The graph is neutral; adapters supply only deployment lifetime/claim and process scope. */
export interface DaemonTaskExecutionAdapters<P extends DatabaseProvider = DatabaseProvider> {
  readonly provider: P
  execution(persistence: ProviderDependencies['persistence']): TaskExecutionBinding
  readonly processConcurrencyScope: object
}
export interface DaemonTaskExecutionInput<P extends DatabaseProvider = DatabaseProvider> {
  readonly content: ContentStore
  /** RFC-534: the session's terminal workspace prune policy (bootstrap composes integration's webhook policy once). */
  readonly terminalWorkspacePrune: TerminalWorkspacePrunePolicy
  /** RFC-649: the application's WebSocket revalidation after a committed task membership change. */
  readonly taskMembershipRealtime: TaskMembershipRealtimeRevalidation
  /**
   * RFC-669: the application's task topic (`realtimeTopics.task`): the lifecycle projector, the drives' node status and
   * the autonomous clarify dismissal publish on it.
   */
  readonly realtime: ProviderDependencies['realtime']
  /**
   * RFC-671: the application's tasks-list topic (`realtimeTopics.tasksList`): the lifecycle projector's list frames, the
   * deletion and the lifecycle alert notices publish on it.
   */
  readonly tasksList: ProviderDependencies['tasksList']
  readonly historyRestrictions: HistoryRestrictionPort
  readonly db: PersistenceDb
  readonly appHome: string
  /** RFC-710: the deployment profile's materialization leases (`hostState`): the preparations and effects write them. */
  readonly materializingSpaces: DeploymentHostState['materializingSpaces']
  readonly configPath: string
  readonly secretBox?: SecretBox
  readonly adapters: DaemonTaskExecutionAdapters<P>
  readonly taskLaunchConfiguration: ReturnType<typeof composeTaskLaunchConfiguration>
  readonly core: Pick<
    DaemonProviderCore,
    | 'identityAccess'
    | 'runtimeRegistry'
    | 'repositoryWorkspaceStore'
    | 'daemonActor'
    | 'accountReads'
  >
  readonly observation: Pick<
    DaemonObservationModules,
    'observationCalls' | 'workspacePresence' | 'runtimeSessionLeases'
  >
  readonly resources: Pick<
    DaemonResourceCatalogModules,
    'agentResourceIntegrity' | 'agentCatalog' | 'workflowCatalog' | 'agentLaunches'
  > & {
    readonly owners: Parameters<typeof composeTaskExecutionCatalogSources>[1]
  }
  readonly repository: Pick<
    DaemonRepositoryCredentials,
    'codeHostConnections' | 'repositoryPublicationTransport'
  >
  readonly memory: Pick<DaemonMemoryModules, 'memoryInjectionQueries' | 'memorySnapshots'> & {
    readonly memoryOperations: {
      // RFC-559: memory's own contract — collaboration's and task-execution's distill ports both accept it.
      readonly distillCommands: MemoryDistillEnqueuer
    }
  }
  readonly selection: Required<
    Pick<ProviderDependencies['runtime'], 'taskRunBinding' | 'workspaceExcludeProfilesFor'>
  > &
    Pick<ProviderDependencies['runtime'], 'isolationWorkspaces' | 'repositoryGitWorkspaces'> & {
      readonly nodeRunPrompts: RouteInputs['nodeRunPrompts']
      readonly portArtifacts: ReturnType<typeof composePortArtifactOperations>
      // RFC-431: the deployment's selections arrive stated (the optional ones are steps 3–4 or hosted-only).
      readonly archive: NonNullable<ProviderDependencies['archive']>
      readonly workspaceReads: ProviderDependencies['workspaceReads']
      readonly effects: NonNullable<RouteInputs['effects']>
      readonly archivedEvents: NonNullable<RouteInputs['archivedEvents']>
      readonly reviewArtifacts?: ReviewInputs['reviewArtifacts']
      readonly reviewRollbackSnapshots: NonNullable<ReviewInputs['rollbackSnapshots']>
      readonly workspaceUploads: NonNullable<
        ProviderDependencies['routeLaunch']['workspaceUploads']
      >
      readonly inputFiles: ProviderDependencies['routeLaunch']['inputFiles']
      /** RFC-432: the deployment's session factories, called with this session's preparation input. */
      readonly preparationEffects: DeploymentSelections['repositoryPreparationEffects']
      readonly scratchEffects: DeploymentSelections['scratchWorkspaceEffects']
      readonly recoverySelection: ProviderDependencies['recoverySelection']
      readonly fusionWorkspaces: ProviderDependencies['fusion']['workspaces']
    }
  readonly finalizeWorkspace: (taskId: string) => Promise<void>
  /**
   * RFC-633 §2.3 / §7: run observation's statistics projection halves this graph calls — the
   * "facts changed" sink attached to the session's database for task-execution's and
   * collaboration's event-less write sites, and the deletion and archive participants. Bootstrap
   * binds them (late: run observation is composed after this bundle). Absent: none.
   */
  readonly statistics?: {
    readonly factChanges: ProcessFactChangeSink
    readonly deletion: TaskDeletionObservationPort
    readonly archive: TaskArchiveObservationPort
  }
  /** Module-level scheduler fixtures only. Production never substitutes its session scheduler. */
  readonly testSeams?: {
    readonly schedulerDriver?: SchedulerDriverPort
  }
}

export function composeDaemonTaskExecutionModules<P extends DatabaseProvider>(
  input: DaemonTaskExecutionInput<P>,
) {
  const {
    db,
    appHome,
    materializingSpaces,
    configPath,
    secretBox,
    taskLaunchConfiguration,
    selection,
    core,
    observation,
    memory,
  } = input
  const executionPermits = createExecutionPermitRegistry()
  // RFC-711 (RFC-294 S20, task-execution): the application's review mutation queue, next to its permit registry. The
  // drives, the driver attach, the cancel, collaboration (through the participant bindings), the source termination and
  // the session's bindings (through this bundle) share it.
  const reviewMutationQueue = createTaskReviewMutationQueue()
  // RFC-633 §2.3 / D7: the event-less write sites of task-execution and collaboration read the
  // session's sink from the database they write on.
  if (input.statistics !== undefined) {
    attachTaskFactChanges(db, input.statistics.factChanges)
    attachCollaborationFactChanges(db, input.statistics.factChanges)
  }
  const closure = composeCrossContextClosure(
    db,
    executionPermits,
    observation.workspacePresence,
    input.terminalWorkspacePrune,
    reviewMutationQueue,
  )
  const log = createLogger('task')
  const resourceSnapshots = composeTaskExecutionResourceBinding(taskExecutionResourceDependencies)
  const resources = createTaskExecutionResourceBinding(db, resourceSnapshots)
  const persistence = createTaskExecutionPersistence(db, {
    content: input.content,
    historyRestrictions: input.historyRestrictions,
    humanGateOpen: closure.humanGateOpen,
    collaborationReads: closure.collaborationReads,
    activeUsers: closure.memberAdmission.activeUsers,
    workspacePresence: observation.workspacePresence,
    terminalWorkspacePrune: input.terminalWorkspacePrune,
    // RFC-665: system operations' recovery event rows (the recovery audit and its history).
    recoveryEvents: closure.recoveryEvents,
  })
  // RFC-533: the session's child-task budget, next to its permit registry: the child-call nodes get it through the run
  // options; the session's lifecycle consumer and the settings hot apply call the same one.
  const childTaskBudget = createChildTaskBudgetRuntime(persistence.childBudget)
  // RFC-535: the session's terminal watch, next to the budget: the child-call nodes (run options) and the action
  // executions (`hostTasks`) wait on it; the session's committed lifecycle consumer notifies the same one.
  const terminalWatch = createTaskTerminalWatch()
  // RFC-697 (RFC-294 S20, collaboration): the application's clarify follow-up registry, next to the watch: the quick
  // decision command and the continuation support (below) and the HTTP route operations (through this bundle) share it.
  const clarifyFollowups = createClarifyFollowupActivity()
  const collaboration: CollaborationRouteContext = createCollaborationCommandContext({
    taskExecutionParticipants: closure.taskExecutionParticipants,
    content: input.content,
    historyRestrictions: input.historyRestrictions,
    db,
    taskRolePolicy: closure.taskRolePolicy,
    taskLock: closure.taskLock,
    appHome,
    taskExecutionReadModels: persistence.reads,
    reviewArtifacts: selection.reviewArtifacts,
    reviewDecisions: createReviewDecisionCommand({
      taskExecutionParticipants: closure.taskExecutionParticipants,
      content: input.content,
      historyRestrictions: input.historyRestrictions,
      taskRolePolicy: closure.taskRolePolicy,
      taskLock: closure.taskLock,
      upstreamAgents: closure.upstreamAgents,
      db,
      appHome,
      reviewArtifacts: selection.reviewArtifacts,
      rollbackSnapshots: selection.reviewRollbackSnapshots,
    }),
    questionDispatches: createQuestionDispatchCommand(db, closure.taskLock, {
      taskExecutionParticipants: closure.taskExecutionParticipants,
      historyRestrictions: input.historyRestrictions,
    }),
    clarifyDecisions: createClarifyDecisionCommand(
      db,
      memory.memoryOperations.distillCommands,
      closure.taskLock,
      {
        taskExecutionParticipants: closure.taskExecutionParticipants,
        historyRestrictions: input.historyRestrictions,
        clarifyFollowups,
      },
    ),
  })
  const validationContext = composeDynamicWorkflowValidationContext(db)
  const workgroupClarify = composeWorkgroupTaskRoomClarifyParticipantFactory(
    closure.taskExecutionParticipants,
  )
  const agentLaunchResources = Object.freeze({
    resources: composeAgentLaunchResourceOperations({ db }),
    integrity: input.resources.agentResourceIntegrity.launch,
    // RFC-706: the resource-catalog bundle's reservation — the agent delete check of this application reads it.
    agentLaunches: input.resources.agentLaunches,
  })
  const resourceAuthorityFor = (actor: Actor) =>
    Object.freeze({
      actor,
      authority: core.identityAccess.directAuthority.authorityForLegacyProjection(actor),
      resources,
    })
  async function runConfiguration() {
    const fresh = await taskLaunchConfiguration.start()
    return Object.freeze({
      appHome,
      configPath,
      daemonGeneration: DAEMON_GENERATION,
      ...(fresh.subagentLiveCapture === undefined
        ? {}
        : { subagentLiveCapture: fresh.subagentLiveCapture }),
      ...(fresh.cloneTimeoutMs === undefined ? {} : { cloneTimeoutMs: fresh.cloneTimeoutMs }),
      ...(fresh.gitBaselineSyncWindowMs === undefined
        ? {}
        : { gitBaselineSyncWindowMs: fresh.gitBaselineSyncWindowMs }),
      ...runtimeConfigOpts({
        ...fresh,
        memoryDistillEnqueuer: memory.memoryOperations.distillCommands,
      }),
    })
  }
  const repositoryPreparationLookup = composeRepositoryPreparationLookup(db)
  const preparationInput: RepositoryPreparationInput = {
    taskPorts: composeRepositoryWorkspacePorts(db),
    db,
    appHome,
    materializingSpaces,
    secretBox,
    preparationConfiguration: {
      async read() {
        const current = await runConfiguration()
        return { cloneTimeoutMs: current.cloneTimeoutMs }
      },
    },
  }
  const repositoryPreparation = composeRepositoryPreparation({
    ...preparationInput,
    preparationEffects: selection.preparationEffects(preparationInput),
    scratchEffects: selection.scratchEffects(preparationInput),
  })
  const coordinatorFactory = createTaskDriveCoordinatorFactory({
    runConfiguration,
    lifecycle: {
      attach: (request) => provider.driverLifecycle.attach(request),
      releaseAndFinalize: (request) => provider.driverLifecycle.releaseAndFinalize(request),
    },
    gateContinuationPreDrive: composeGateContinuationPreDrive({
      persistence,
      ...composeGateContinuationSupport({
        taskExecutionParticipants: closure.taskExecutionParticipants,
        db,
        taskLock: closure.taskLock,
        historyRestrictions: input.historyRestrictions,
        memoryDistillEnqueuer: memory.memoryOperations.distillCommands,
        clarifyFollowups,
      }),
    }),
    repositoryPreparation: {
      async run(context) {
        const fresh = await runConfiguration()
        return composeDeferredRepositoryPreparation({
          repositoryPreparationLookup,
          db,
          // RFC-568: Resource Catalog's workflow read factory (the prepared task's detail names its workflow).
          createWorkflowExecutionQueries,
          terminalWorkspacePrune: input.terminalWorkspacePrune,
          appHome,
          secretBox,
          repositoryPreparation,
          cloneTimeoutMs: fresh.cloneTimeoutMs,
          gitBaselineSyncWindowMs: fresh.gitBaselineSyncWindowMs,
        }).run(context)
      },
    },
    engine: () => provider.runtime.schedulerDriver,
    failures: persistence,
    log,
  })
  const coordinator = coordinatorFactory.session
  const provider = composeTaskExecutionProviderRuntime({
    realtime: input.realtime,
    tasksList: input.tasksList,
    collaborationRepair: composeCollaborationRepairPorts(db, closure.taskExecutionParticipants),
    // RFC-658: the launches' active-user read and member rows, from their owners.
    memberAdmission: closure.memberAdmission,
    db,
    // RFC-567: Resource Catalog's workflow name fragment for the task list rows and the lifecycle WS projection.
    workflowName: workflowNameExpression,
    // RFC-676: Collaboration's member task ids subquery for the task visibility rule's read models.
    memberTaskIds: taskMembershipSubquery,
    // RFC-568: and its workflow read factory, for the task routes, the fusion task launch and the child task launch.
    createWorkflowExecutionQueries,
    historyRestrictions: input.historyRestrictions,
    archiveCollaboration: closure.collaborationReads.archive,
    archiveRecoveryEvents: closure.recoveryEvents,
    clarifyNav: closure.collaborationReads.clarifyNav,
    persistence,
    execution: input.adapters.execution(persistence),
    log,
    coordinatorFactory,
    schedulerDriver: input.testSeams?.schedulerDriver,
    archive: selection.archive,
    ...(input.statistics === undefined ? {} : { archiveObservation: input.statistics.archive }),
    workspaceReads: selection.workspaceReads,
    recoverySelection: selection.recoverySelection,
    runtime: {
      executionPermits,
      reviewMutationQueue,
      childTaskBudget,
      terminalWatch,
      processConcurrencyScope: input.adapters.processConcurrencyScope,
      taskRunBinding: selection.taskRunBinding,
      workspaceExcludeProfilesFor: selection.workspaceExcludeProfilesFor,
      isolationWorkspaces: selection.isolationWorkspaces,
      repositoryGitWorkspaces: selection.repositoryGitWorkspaces,
      workspacePresence: observation.workspacePresence,
      // RFC-526: every drive (root, child, resume) carries the local configuration file's operation settings, read at each
      // commit and each binary freeze — what the commit and freeze paths used to build from the run's `configPath`.
      operationConfiguration: createFileTaskOperationConfiguration(configPath),
      observationInvocations: observation.observationCalls,
      memorySnapshots: memory.memorySnapshots,
      memoryInjectionQueries: memory.memoryInjectionQueries,
      runtimeSessionLeases: observation.runtimeSessionLeases,
      runtimeRegistry: core.runtimeRegistry,
      nodeRunRuntime: composeNodeRunRuntimePersistence(db, composeRuntimeSelectionParticipantInTx),
      taskDagCollaboration: createTaskDagCollaborationOperations(
        db,
        closure.taskExecutionParticipants,
      ),
      collaborationRuntime: createCollaborationRuntimeMechanics(db, {
        taskExecutionParticipants: closure.taskExecutionParticipants,
        content: input.content,
        historyRestrictions: input.historyRestrictions,
        taskRolePolicy: closure.taskRolePolicy,
        taskLock: closure.taskLock,
        upstreamAgents: closure.upstreamAgents,
        reviewArtifacts: selection.reviewArtifacts,
        portArtifactReaderFor: () => selection.portArtifacts,
        realtime: input.realtime,
      }),
      workgroupTurns: composeWorkgroupTurnsOperations(
        db,
        composeWorkgroupHostLedgerParticipantFactory({ collaboration: workgroupClarify }),
        createWorkgroupClarifyAskGate(db, closure.taskExecutionParticipants),
        // RFC-568: Resource Catalog's agent read factory (member agents, read inside the snapshot transaction).
        createAgentExecutionQueries,
      ),
      identityAccess: {
        delegatedRequests: core.identityAccess.delegatedRequests,
        taskExecutionResources: resources,
      },
      dynamicWorkflow: {
        persistence: composeDynamicWorkflowPersistence(db, createAgentExecutionQueries),
        validation: composeDynamicWorkflowLayerOneValidation(db),
      },
      codeHostConnections: input.repository.codeHostConnections,
      // RFC-449 / RFC-450: integration's code-host request implementation, injected with the connections.
      codeHostRequests: codeHostNodeRequests,
      repositoryPublicationTransport: input.repository.repositoryPublicationTransport,
    },
    rootResumeRuntime: async () => ({ runConfig: await runConfiguration() }),
    routeLaunch: {
      inputFiles: selection.inputFiles,
      workspaceUploads: selection.workspaceUploads,
      configPath,
      gitCommitIdentity: core.identityAccess.getUserGitCommitIdentity,
      coordinator,
      resourceAuthorityFor,
      agent: agentLaunchResources,
      workgroup: composeWorkgroupLaunchResourceOperations({
        db,
        integrity: input.resources.agentResourceIntegrity.launch,
      }),
    },
    routeWorkspace: {
      sourceContexts: core.identityAccess.taskPreparationContext,
      appHome,
      materializingSpaces,
      secretBox,
      repositoryPreparation,
    },
    routes: () => ({
      archivedEvents: selection.archivedEvents,
      effects: selection.effects,
      nodeRunPrompts: selection.nodeRunPrompts,
      clarifyDirective: composeTaskClarifyDirectiveRouteOperations(
        collaboration,
        createClarifyDirectiveStore(
          closure.taskExecutionParticipants.createTaskClarifyDirectivePersistence(db),
        ),
      ),
      // RFC-659: the reviewer configuration reads the reviewers' accounts through identity-access on the root handle.
      reviewers: composeTaskReviewersPort(collaboration, core.accountReads(db)),
      // RFC-674: the members panel reads (and its writes check) the accounts through identity-access on the root handle.
      taskMembership: composeTaskMembershipOperations(
        db,
        closure.taskRolePolicy,
        closure.taskExecutionParticipants,
        input.taskMembershipRealtime,
        core.accountReads(db),
      ),
      // RFC-476: the deletion's collaboration half (audience snapshot, feedback rows), per transaction.
      taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,
      // RFC-633 §7.2: the deletion's run statistics half (tombstones, references, marks), in the same transaction.
      ...(input.statistics === undefined
        ? {}
        : { taskDeletionObservation: input.statistics.deletion }),
      memorySnapshots: memory.memorySnapshots,
      owners: input.resources.owners,
      appHome,
    }),
    // RFC-671: the automatic repair reports alert changes through the runtime's own notices (over `tasksList`).
    lifecycleRepair: {},
    fusion: { workspaces: selection.fusionWorkspaces },
    workgroupTaskRoom: { collaboration: workgroupClarify },
    finalizeWorkspace: input.finalizeWorkspace,
  })
  const hostTasks = Object.freeze({
    db,
    terminalWatch,
    launch: provider.routeLaunch.workflow,
    resolveActor: () => core.daemonActor('digital-employee-host-identity-not-admitted'),
    resourceAuthorityFor,
    cancelTask: (taskId: string) =>
      provider.cancellation.cancel({ taskId, cause: { kind: 'user' } }),
    readModels: provider.readModels,
    agents: Object.freeze({
      async get(id: string, errorCode = 'digital-employee-catalog-authority-not-admitted') {
        return input.resources.agentCatalog.queries.get(
          core.identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(
            await core.daemonActor(errorCode),
          ),
          { id },
        )
      },
    }),
    workflows: Object.freeze({
      async get(id: string) {
        return input.resources.workflowCatalog.queries.get(
          core.identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(
            await core.daemonActor('digital-employee-catalog-authority-not-admitted'),
          ),
          { id },
        )
      },
    }),
  })
  const gateContinuation = createGateContinuationDriver({
    isDriving: (taskId) => provider.executionModule.runtimeRegistry.hasTask(taskId),
    coordinator,
  })
  const roomContinuation = createRoomContinuation({
    assertResumable: composeWorktreeResumePreflight({
      getTask: provider.routes.tasks.get,
      taskRecoveryOperations: provider.recovery,
      worktreeExists: (reference) => observation.workspacePresence.exists(reference),
    }),
    gateContinuation,
    log,
  })
  return Object.freeze({
    ...provider,
    taskRolePolicy: closure.taskRolePolicy,
    executionPermits,
    reviewMutationQueue,
    childTaskBudget,
    terminalWatch,
    clarifyFollowups,
    terminalWorkspacePrune: input.terminalWorkspacePrune,
    processConcurrencyScope: input.adapters.processConcurrencyScope,
    hostTasks,
    collaboration,
    resourceSnapshots,
    resources,
    coordinator,
    coordinatorFactory,
    runConfiguration,
    validationContext,
    catalogSources: composeTaskExecutionCatalogSources(
      db,
      input.resources.owners,
      workflowNameExpression,
      taskMembershipSubquery,
    ),
    gateContinuation,
    roomContinuation,
    activeTaskIds: () =>
      provider.executionModule.runtimeRegistry.activeTokens().map((token) => token.taskId),
    isTaskActive: (taskId: string) => provider.executionModule.runtimeRegistry.hasTask(taskId),
  })
}
export type DaemonTaskExecutionModules<P extends DatabaseProvider = DatabaseProvider> = ReturnType<
  typeof composeDaemonTaskExecutionModules<P>
>
