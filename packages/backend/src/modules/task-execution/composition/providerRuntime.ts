import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type {
  TaskArchiveCollaborationSectionsPort,
  TaskNodeRunClarifyNavPort,
  TaskRecoveryEventRowsFactory,
} from './required-ports'
import type { TaskDriveCoordinatorFactory } from '../application/drive/taskDriveCoordinatorFactory'
import type { TaskRecoveryProviderSelection } from '../infrastructure/taskRecoverySelection'
import type { RepositoryWorkspaceReadQueries } from '@/modules/source-control/public/queries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { WorkflowExecutionQueriesFactory } from '../infrastructure/executionResourceReads'
import type { WorkflowNameExpression } from '../infrastructure/taskRepositorySql'
import type { TaskMembershipSubquery } from '../infrastructure/taskAuthorization'
import type { FusionEngineTaskOperations } from '../application/adapters/knowledge-evolution-adapter'
import type { CollaborationRepairPorts } from '../application/ports/collaborationRepair'
import type { TaskMemberAdmissionPorts } from '../application/ports/taskMemberAdmission'
import type { BuildScheduleLaunch } from '../application/ports/scheduledLaunch'
import type { CommittedEventConsumerDefinition } from '@/platform/events/committed/types'
import type { TaskExecutionModule } from '../composition'
import type { TaskExecutionBinding } from './taskExecutionBinding'
import type { TaskArchiveMaintenanceCommand } from '../application/ports/taskArchiveMaintenanceCommand'
import type {
  RepositoryPreparationRetryCommand,
  TaskAutoResumeCommand,
} from '../application/ports/taskAutoResumeCommand'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type { TaskExecutionRuntimeParticipants } from '../application/ports/taskExecutionRuntimeParticipants'
import type { TaskLifecycleAutoRepairCommand } from '../application/ports/taskLifecycleAutoRepairCommand'
import type { TaskRecoveryOperations } from '../application/ports/taskRecoveryOperations'
import type { TaskExecutionShutdownOperations } from '../application/ports/taskExecutionShutdownOperations'
import type {
  ChildResumeRuntime,
  SchedulerDriverPort,
} from '../application/ports/taskExecutionTopology'
import type { TaskRouteOperations } from '../public/commands'
import type {
  AgentRouteTaskLaunchOperations,
  WorkgroupRouteTaskLaunchOperations,
} from '../application/ports/subjectTaskLaunch'
import type { TaskCancellationCommand } from '../application/ports/taskCancellationCommand'
import type { TaskOverviewQuery } from '../application/ports/taskOverviewQuery'
import type { TaskChildrenQuery } from '../application/ports/taskChildren'
import { createTaskChildrenQuery } from '../application/taskChildren'
import { createTaskChildrenRead } from '../infrastructure/taskChildrenRead'
import type { TaskClarifyDirectiveRouteOperations, TaskExecutionReadModels } from '../public/types'
import {
  createTaskExecutionRuntimeParticipants,
  type TaskExecutionRuntimeParticipantsInput,
} from './taskExecutionRuntimeParticipants'
import {
  bindProviderTaskRunParticipantsInput,
  type ProviderTaskRunBindingSelection,
} from './localTaskRunSelection'
import {
  createTaskDriverLifecyclePort,
  type TaskDriverLifecycle,
} from '../infrastructure/taskDriverLifecycle'
import {
  composeTaskRouteOperations,
  type TaskRouteOperationsDependencies,
} from './taskRouteOperations'
import type { TaskArchiveContentBinding } from '../application/ports/taskArchiveContent'
import {
  createDrizzleTaskArchiveMaintenanceCommand,
  type TaskArchiveObservationPort,
} from './taskArchiveMaintenance'
import type { AutomaticTaskRepairOptions } from '../application/taskRepair'
import { createTaskLifecycleAutoRepairCommand } from './taskLifecycleRepair'
import { createDatabaseTaskLifecycleWsProjector } from '../infrastructure/taskLifecycleWsProjection'
import type { TaskRealtimeTopic, TasksListRealtimeTopic } from '../infrastructure/realtimeTopics'
import { createTaskLifecycleAlertNotices } from '../infrastructure/taskLifecycleAlertNotices'
import type { TaskLifecycleAlertNotices } from '../application/ports/taskDiagnostics'
import { createTaskOverviewQuery } from './taskOverview'
import { createFusionEngineTaskOperations } from '../application/launch/fusionEngineTasks'
import {
  createFusionEngineTaskDependencies,
  type FusionEngineTaskBinding,
} from '../infrastructure/taskLaunchStore'
import {
  createRootTaskLaunchKernel,
  type RootTaskLaunchKernel,
} from '../application/launch/rootTaskLaunch'
import { createTaskExecutionLaunchParticipant } from '../application/launch/taskExecutionLaunchParticipant'
import {
  createTaskRouteLaunchOperations,
  type TaskRouteLaunchDependencies,
} from '../application/launch/taskRouteLaunchOperations'
import { createRootTaskLaunchPorts, type TaskRouteLaunchAssembly } from './taskRouteLaunch'
import {
  createTaskRouteWorkspaceParticipant,
  type TaskRouteWorkspaceDependencies,
} from '../infrastructure/taskRouteWorkspaceParticipant'
import { createRepositoryPreparationRetryCommand } from '../application/repositoryPreparationRetry'
import { createRepositoryPreparationRetryStore } from '../infrastructure/taskContinuationStore'
import { composeTaskExecutionRuntime, type TaskExecutionRuntime } from './runtimeAssembly'
import { createServiceTaskResume } from '../application/recovery/serviceTaskResume'
import { composeTaskAutoResumeCommand } from './taskAutoResume'
import {
  createBuildScheduleLaunch,
  createTaskExecutionTriggerParticipant,
} from '../infrastructure/taskExecutionTrigger'
import type { TaskExecutionTriggerParticipant } from '../application/adapters/integration-adapter'
import {
  composeWorkgroupTaskRoomTaskParticipantFactory,
  type WorkgroupTaskRoomClarifyParticipantFactory,
  type WorkgroupTaskRoomTaskParticipantFactory,
} from './workgroupTaskRoomTask'
import { composeTaskPeriodicRounds } from './periodicRounds'
import { createTaskExecutionProviderBackground } from '../application/providerBackground'
import type { ProviderBackgroundControl } from '../application/ports/providerBackground'
import type { TaskPeriodicRounds } from '../application/ports/periodicRounds'
import type { TaskBackgroundConfigurationQuery } from '../application/ports/taskBackgroundConfiguration'

export interface SelectedTaskExecutionProviderRuntime {
  /**
   * RFC-711: the application's driver lifecycle. Its owner heartbeats end with the background's terminal stop / close
   * (registered below); a test fixture that disposes an application without stopping its background stops them itself.
   */
  readonly driverLifecycle: TaskDriverLifecycle
  readonly launches: ReturnType<typeof createTaskExecutionLaunchParticipant>
  readonly workgroupTaskRoom: WorkgroupTaskRoomTaskParticipantFactory
  readonly participants: TaskExecutionRuntimeParticipants
  readonly persistence: TaskExecutionPersistence
  readonly runtime: TaskExecutionRuntime
  readonly executionModule: TaskExecutionModule
  readonly readModels: TaskExecutionReadModels
  readonly recovery: TaskRecoveryOperations
  readonly shutdown: TaskExecutionShutdownOperations
  readonly archive: TaskArchiveMaintenanceCommand
  readonly autoResume: TaskAutoResumeCommand
  readonly repositoryPreparationRetry: RepositoryPreparationRetryCommand
  readonly lifecycleRepair: TaskLifecycleAutoRepairCommand
  /**
   * RFC-671: the application's lifecycle alert notices over its tasks-list topic, built once here; the automatic repair
   * below and the diagnose / repair routes (bootstrap's HTTP composition) share them (the session's maintenance deltas
   * use the same two frame writers, `taskLifecycleAlertNotices.ts`).
   */
  readonly lifecycleAlerts: TaskLifecycleAlertNotices
  readonly lifecycleProjector: CommittedEventConsumerDefinition
  readonly overview: TaskOverviewQuery
  readonly fusion: FusionEngineTaskOperations
  readonly cancellation: TaskCancellationCommand
  readonly trigger: Readonly<{
    readonly taskExecutions: TaskExecutionTriggerParticipant
    readonly buildScheduleLaunch: BuildScheduleLaunch
  }>
  readonly routeLaunch: Readonly<{
    agent: AgentRouteTaskLaunchOperations
    workgroup: WorkgroupRouteTaskLaunchOperations
    /** Workflow route performs its own workflow/OCC checks before this kernel. */
    workflow: RootTaskLaunchKernel
  }>
  readonly routes: Readonly<{
    readonly tasks: TaskRouteOperations
    readonly children: TaskChildrenQuery
    readonly clarifyDirective: TaskClarifyDirectiveRouteOperations
  }>
  readonly background: ProviderBackgroundControl
  /** RFC-737: one round of each periodic task job; the daemon's lifecycle program runs them. */
  readonly periodicRounds: (configuration: TaskBackgroundConfigurationQuery) => TaskPeriodicRounds
  /** RFC-737: one round over the tasks a hosted platform asked to be recovered; null on a standalone deployment. */
  readonly recoveryRequests: { tick(): Promise<void> } | null
}

/** Late route composition breaks the Collaboration↔TaskExecution read-model cycle. */
export interface TaskExecutionProviderRouteContext {
  readonly readModels: TaskExecutionReadModels
  readonly recovery: TaskRecoveryOperations
}

/**
 * RFC-359 AC-1（第 13 刀收尾）：`/api/tasks` 的依赖里**由组合根自己装**的那几格。
 *
 * 两支逐字相同——它们全是本文件手里现成的装配产物（运行时参与者、持久化、拓扑、启动参与者、
 * 资源权威与静态校验门），调用方的 `routes` 回调只需要补剩下那几格（协作上下文 / owner 目录 /
 * appHome 之类）。合并之前这份清单两支各写一份、还不一样长。
 */
type ProviderRouteOperationsAssembled =
  | 'executionPermits'
  | 'historyRestrictions'
  | 'clarifyNav'
  | 'workspaceReads'
  | 'workspaceGitOperations'
  | 'db'
  | 'workflowName'
  | 'memberTaskIds'
  | 'createWorkflowExecutionQueries'
  | 'persistence'
  | 'children'
  | 'activity'
  | 'topology'
  | 'resumeRuntimeFor'
  | 'repositoryPreparationRetry'
  | 'resourceAuthorityFor'
  | 'validateHostWorkflow'
  | 'canViewWorkflow'
  | 'readWorkflow'
  | 'launches'
  | 'repair'
  | 'tasksList'

function cancellationCommand(
  participants: TaskExecutionRuntimeParticipants,
): TaskCancellationCommand {
  return Object.freeze({
    async cancel(input: Parameters<TaskCancellationCommand['cancel']>[0]) {
      await participants.children.cancel(input)
    },
  })
}

/** RFC-388: one passive graph; callers select deployment bindings and shared participants. */
export interface TaskExecutionProviderRuntimeDependencies {
  readonly db: PersistenceDb
  /**
   * RFC-669: the application's task topic (the composition root builds it once per application and gives the channel
   * table the same instance): the lifecycle projector and the runtime participants publish on it.
   */
  readonly realtime: TaskRealtimeTopic
  /**
   * RFC-671: the application's tasks-list topic (the same instance the channel table subscribes on): the lifecycle
   * projector's list frames, the deletion's `task.deleted` frames and the lifecycle alert notices go there.
   */
  readonly tasksList: TasksListRealtimeTopic
  /**
   * RFC-567: Resource Catalog's same-statement workflow name fragment, for the task list route rows and the lifecycle WS
   * projection (bootstrap hands over the owner's implementation from resource-catalog's composition).
   */
  readonly workflowName: WorkflowNameExpression
  /**
   * RFC-676: Collaboration's same-statement member task ids subquery, for the task visibility rule's read models built here
   * (the task routes' list and multipart launch, the replay visibility, the overview counts, the children page and the
   * workgroup task room); bootstrap hands over the owner's implementation from collaboration's composition.
   */
  readonly memberTaskIds: TaskMembershipSubquery
  /**
   * RFC-568: Resource Catalog's workflow read factory, for the task routes, the fusion task launch and the child task
   * launch (a factory reference — each call site passes the handle it holds).
   */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly historyRestrictions: HistoryRestrictionPort
  readonly persistence: TaskExecutionPersistence
  readonly execution: TaskExecutionBinding
  readonly collaborationRepair: CollaborationRepairPorts
  /**
   * RFC-658: identity-access's active-user read and collaboration's member rows, for the root, child and fusion launches
   * (both) and the workgroup task room (the member rows); bootstrap hands the owners' factories over.
   */
  readonly memberAdmission: TaskMemberAdmissionPorts
  readonly finalizeWorkspace: (taskId: string) => Promise<void>
  readonly log: TaskExecutionRuntimeParticipantsInput['log']
  readonly coordinatorFactory: TaskDriveCoordinatorFactory
  readonly schedulerDriver?: SchedulerDriverPort
  readonly archiveCollaboration: TaskArchiveCollaborationSectionsPort
  /** RFC-665: system operations' recovery event rows, archived with the task section (required). */
  readonly archiveRecoveryEvents: TaskRecoveryEventRowsFactory
  readonly clarifyNav: TaskNodeRunClarifyNavPort
  /** RFC-526: the deployment's archive content binding (required; the daemon always gives it). */
  readonly archive: TaskArchiveContentBinding
  /** RFC-633 §7.3: run observation's archive participant, bound by the composition root (absent: none). */
  readonly archiveObservation?: TaskArchiveObservationPort
  /** RFC-527: hosted task recovery; standalone states `null`. */
  readonly recoverySelection: TaskRecoveryProviderSelection | null
  /** RFC-431: the deployment's selection, never re-defaulted here. */
  readonly workspaceReads: RepositoryWorkspaceReadQueries
  readonly runtime: Omit<
    TaskExecutionRuntimeParticipantsInput,
    | 'db'
    | 'createWorkflowExecutionQueries'
    | 'historyRestrictions'
    | 'persistence'
    | 'childLaunchWorkgroup'
    | 'memberAdmission'
    | 'taskRunBinding'
    | 'workspaceExcludeProfilesFor'
    | 'log'
    | 'realtime'
  > &
    Required<
      Pick<TaskExecutionRuntimeParticipantsInput, 'codeHostConnections' | 'codeHostRequests'>
    > &
    ProviderTaskRunBindingSelection &
    Pick<TaskExecutionRuntimeParticipantsInput, 'workspaceExcludeProfilesFor'>
  readonly rootResumeRuntime: (taskId: string) => ChildResumeRuntime | Promise<ChildResumeRuntime>
  readonly routeLaunch: TaskRouteLaunchAssembly
  readonly routeWorkspace: Omit<TaskRouteWorkspaceDependencies, 'db'>
  readonly routes: (context: TaskExecutionProviderRouteContext) => Omit<
    TaskRouteOperationsDependencies,
    ProviderRouteOperationsAssembled
  > & {
    readonly clarifyDirective: TaskClarifyDirectiveRouteOperations
  }
  readonly lifecycleRepair: Omit<AutomaticTaskRepairOptions, 'resume' | 'notices'>
  readonly fusion: Omit<
    FusionEngineTaskBinding,
    'db' | 'coordinator' | 'cancellation' | 'createWorkflowExecutionQueries' | 'memberAdmission'
  >
  readonly workgroupTaskRoom: Readonly<{
    readonly collaboration: WorkgroupTaskRoomClarifyParticipantFactory
  }>
}

export function composeTaskExecutionProviderRuntime(
  dependencies: TaskExecutionProviderRuntimeDependencies,
): SelectedTaskExecutionProviderRuntime {
  const { db, persistence, execution, finalizeWorkspace, log } = dependencies
  const workspaceReads = dependencies.workspaceReads
  const executionModule = execution.module
  const driverLifecycle = createTaskDriverLifecyclePort({
    db,
    module: executionModule,
    claim: execution.claim,
    legacyConnection: execution.legacyConnection,
    persistence,
    log,
    finalizeWorkspace,
    // RFC-711: the application's review mutation queue (the package builds it next to the permit registry).
    reviewMutationQueue: dependencies.runtime.reviewMutationQueue,
  })
  const activity = Object.freeze({
    isActive: (taskId: string) => executionModule.runtimeRegistry.hasTask(taskId),
    // 不能是空桩：共用实现靠它做两阶段停机的等待（见 `resumeTaskProjection` 的头注）。
    awaitReleasedSettled: (taskId: string) =>
      executionModule.runtimeRegistry.awaitReleasedSettled(taskId),
  })
  const participants = createTaskExecutionRuntimeParticipants(
    bindProviderTaskRunParticipantsInput({
      ...dependencies.runtime,
      db,
      createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
      historyRestrictions: dependencies.historyRestrictions,
      persistence,
      log,
      childLaunchWorkgroup: dependencies.routeLaunch.workgroup,
      memberAdmission: dependencies.memberAdmission,
      coordinatorFactory: dependencies.coordinatorFactory,
      activity,
      stop: executionModule.runtimeRegistry,
      realtime: dependencies.realtime,
    }),
  )
  const composedRuntime = composeTaskExecutionRuntime({
    participants,
    readModels: persistence.reads,
  })
  const runtime =
    dependencies.schedulerDriver === undefined
      ? composedRuntime
      : Object.freeze({
          ...composedRuntime,
          schedulerDriver: dependencies.schedulerDriver,
          topology: Object.freeze({ schedulerDriver: dependencies.schedulerDriver }),
        })
  const workspaceDependencies: TaskRouteWorkspaceDependencies = {
    db,
    ...dependencies.routeWorkspace,
  }
  const routeWorkspace = createTaskRouteWorkspaceParticipant(workspaceDependencies)
  // RFC-486: the launch use case takes ports, not the provider db or the config path; composition builds them here.
  const { configPath, workspaceUploads, inputFiles, ...routeLaunchInput } = dependencies.routeLaunch
  const taskRouteLaunchDependencies = {
    workspace: routeWorkspace,
    ...routeLaunchInput,
  }
  const routeLaunchDependencies: TaskRouteLaunchDependencies = {
    ...taskRouteLaunchDependencies,
    ...createRootTaskLaunchPorts({
      db,
      configPath,
      workspaceUploads,
      inputFiles,
      memberAdmission: dependencies.memberAdmission,
      memberTaskIds: dependencies.memberTaskIds,
    }),
  }
  const routeLaunch = createTaskRouteLaunchOperations(routeLaunchDependencies)
  // RFC-359 AC-1（plan §5hn 批次二 ⑥）：装配一次，路由（JSON / multipart）与触发器三处共用。
  const launches = createTaskExecutionLaunchParticipant(routeLaunchDependencies)
  // RFC-694: the retry is task-execution's application use case over its store (the continuation runner on this handle).
  const repositoryPreparationRetry = createRepositoryPreparationRetryCommand({
    store: createRepositoryPreparationRetryStore({
      db,
      historyRestrictions: dependencies.historyRestrictions,
    }),
    coordinator: dependencies.coordinatorFactory.session,
    isTaskActive: participants.activity.isActive,
    awaitTaskSettled: participants.activity.awaitReleasedSettled,
  })
  const routeDependencies = dependencies.routes({
    readModels: persistence.reads,
    recovery: persistence.recoveryAdministration,
  })
  const taskRoutes = composeTaskRouteOperations({
    executionPermits: dependencies.runtime.executionPermits,
    db,
    tasksList: dependencies.tasksList,
    workflowName: dependencies.workflowName,
    memberTaskIds: dependencies.memberTaskIds,
    createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
    clarifyNav: dependencies.clarifyNav,
    persistence,
    children: participants.children,
    activity: participants.activity,
    topology: runtime.topology,
    // The REST / MCP actor reaches the continuation: only an actor command may
    // authorize replaying an operation of unknown outcome (RFC-370 hosted
    // acceptance, 2026-10-17; the SQLite route passes it the same way).
    resumeRuntimeFor: async (actor, taskId) => ({
      ...(await dependencies.rootResumeRuntime(taskId)),
      actorUserId: actor.user.id,
    }),
    repositoryPreparationRetry,
    resourceAuthorityFor: taskRouteLaunchDependencies.resourceAuthorityFor,
    validateHostWorkflow: (definition, candidate) =>
      taskRouteLaunchDependencies.agent.resources.validateHostWorkflow(definition, candidate),
    canViewWorkflow: (actor, workflow) =>
      taskRouteLaunchDependencies.agent.resources.canViewWorkflow(actor, workflow),
    readWorkflow: (workflowId) =>
      taskRouteLaunchDependencies.agent.resources.readWorkflow(workflowId),
    launches,
    repair: {
      collaborationRuntime: dependencies.runtime.collaborationRuntime,
      ...dependencies.collaborationRepair,
    },
    ...routeDependencies,
    historyRestrictions: dependencies.historyRestrictions,
    workspaceReads,
    // RFC-725: the deployment's workspace git operations the runtime participants carry (the route's node rollback).
    workspaceGitOperations: dependencies.runtime.workspaceGitOperations,
  })
  const cancellation = cancellationCommand(participants)
  const taskExecutions = createTaskExecutionTriggerParticipant({
    launches,
    cancellation,
  })
  const resume = createServiceTaskResume({
    children: participants.children,
    topology: runtime.topology,
    runtimeOf: (taskId) => dependencies.rootResumeRuntime(taskId),
  })
  const autoResume = composeTaskAutoResumeCommand({
    recovery: persistence.recoveryAdministration,
    resume,
    repositoryPreparation: repositoryPreparationRetry,
  })
  const lifecycleAlerts = createTaskLifecycleAlertNotices(dependencies.tasksList)
  const lifecycleRepair = createTaskLifecycleAutoRepairCommand({
    ...taskRoutes.automaticRepair({
      resume,
      notices: lifecycleAlerts,
      ...dependencies.lifecycleRepair,
    }),
    operations: persistence.recoveryAdministration,
    ...(dependencies.lifecycleRepair.now === undefined
      ? {}
      : { now: dependencies.lifecycleRepair.now }),
  })
  const buildScheduleLaunch = createBuildScheduleLaunch(taskExecutions)
  const recoverySelection = dependencies.recoverySelection
  const recoveryRequests =
    recoverySelection === null
      ? null
      : recoverySelection({
          db,
          assertManualExecutionAllowed: taskRoutes.assertManualExecutionAllowed,
          async resumeTaskAs(actor, taskId) {
            // RFC-663: a recovery consumer's resume is not an inbound request; it carries no context.
            await taskRoutes.resume({ actor, taskId, context: null })
          },
        })
  const background = createTaskExecutionProviderBackground({
    module: executionModule,
    autoResume,
    // RFC-711: the port's owner heartbeats end with the background's terminal stop / close (after the drivers drained).
    driverLifecycle,
  })
  return Object.freeze({
    driverLifecycle,
    launches,
    participants,
    persistence,
    runtime,
    executionModule,
    readModels: persistence.reads,
    recovery: persistence.recoveryAdministration,
    shutdown: persistence.shutdown,
    archive: createDrizzleTaskArchiveMaintenanceCommand(
      db,
      dependencies.archiveCollaboration,
      dependencies.archiveRecoveryEvents,
      dependencies.archive,
      dependencies.archiveObservation,
    ),
    autoResume,
    repositoryPreparationRetry,
    lifecycleRepair,
    lifecycleAlerts,
    lifecycleProjector: createDatabaseTaskLifecycleWsProjector(
      db,
      dependencies.workflowName,
      dependencies.realtime,
      dependencies.tasksList,
    ),
    overview: createTaskOverviewQuery(db, dependencies.memberTaskIds),
    fusion: createFusionEngineTaskOperations(
      createFusionEngineTaskDependencies({
        db,
        createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
        ...dependencies.fusion,
        memberAdmission: dependencies.memberAdmission,
        coordinator: dependencies.coordinatorFactory.session,
        cancellation,
      }),
    ),
    cancellation,
    trigger: Object.freeze({
      taskExecutions,
      buildScheduleLaunch,
    }),
    routeLaunch: Object.freeze({
      ...routeLaunch,
      workflow: createRootTaskLaunchKernel(routeLaunchDependencies),
    }),
    routes: Object.freeze({
      tasks: taskRoutes,
      children: createTaskChildrenQuery(createTaskChildrenRead(db, dependencies.memberTaskIds)),
      clarifyDirective: routeDependencies.clarifyDirective,
    }),
    workgroupTaskRoom: composeWorkgroupTaskRoomTaskParticipantFactory({
      collaboration: dependencies.workgroupTaskRoom.collaboration,
      seedMembers: dependencies.memberAdmission.seedMembers,
      memberTaskIds: dependencies.memberTaskIds,
    }),
    background,
    periodicRounds: (configuration: TaskBackgroundConfigurationQuery) =>
      composeTaskPeriodicRounds(
        {
          lifecycleRepair,
          recovery: persistence.recoveryAdministration,
          taskHasDriver: runtime.schedulerDriver.isTaskActive,
        },
        configuration,
      ),
    recoveryRequests,
  })
}
