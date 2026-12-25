import { NO_CODE_HOST_REQUESTS, UNWATCHED_AGENT_RUNS } from './driveParticipants'
import { testExecutionPermits } from './executionPermits'
import { localWorkspaceGitOperations } from './workspaceGitOperations'
import { Paths } from '@/platform/configuration/installationPaths'
import { testChildTaskBudget } from './childTaskBudget'
import { testTaskTerminalWatch } from './taskTerminalWatch'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
// RFC-395 II-pre：GC 改接生产 workspaceMaintenance，断言其回执及实际目录 / 行状态。
import { workspaceMaintenanceForTest } from './workspaceMaintenance'
import { testDriveFactory } from './taskDriveCoordinatorFactory'
import { composeLocalTaskAgentRunFamilyFor } from '@/modules/task-execution/composition/localTaskAgentRunFamily'
import { localTaskAgentRunProviders } from '@/bootstrap/runFamilyProviders'
import {
  composeLocalTaskScriptRunFamily,
  createScriptDepsBuilds,
} from '@/modules/task-execution/composition/localTaskScriptRunFamily'
import { testReviewMutationQueue } from './reviewMutationQueue'
import { join } from 'node:path'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { requireNodeRunPromptOperations } from '@/modules/task-execution/application/nodeRunPrompt'
import {
  createFileRepositoryGitWorkspaceFactory,
  createFileWorkspacePresenceQueries,
  createLocalIsolationWorkspaceFactory,
} from '@/modules/source-control/composition'
import {
  selectIsolationWorkspaceFactory,
  selectRepositoryGitWorkspaceFactory,
} from '@/modules/source-control/public/participants'
import { composeRunObservationCalls } from '@/modules/run-observability/composition/runObservation'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import { composeNodeRunRuntimePersistence } from './nodeRunRuntime'
import type { DbClient } from '../../src/platform/persistence/sqlite/databaseClient'
import { createTaskDagCollaborationOperations } from '../../src/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { createCollaborationRuntimeMechanics } from '../../src/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import type { SchedulerDriverPort } from '../../src/modules/task-execution/public/commands'
import type { SchedulerRuntimeTopology } from '@/modules/task-execution/application/ports/taskExecutionTopology'
import { composeTaskExecutionRuntime } from '../../src/modules/task-execution/composition/runtimeAssembly'
import { createTaskExecutionPersistence } from '../../src/modules/task-execution/composition/taskExecutionPersistence'
import { createTaskExecutionRuntimeParticipants } from '../../src/modules/task-execution/composition/taskExecutionRuntimeParticipants'
import { createRuntimeSessionLeaseOperations } from '../../src/modules/task-execution/infrastructure/runtimeSessionLeaseOperations'
import { driveTaskEngineApplication } from '../../src/modules/task-execution/composition/taskEngineApplication'
import { composeLegacyTaskRunDriveBinding } from './legacyTaskRunDriveBinding'
import { composeTaskWorkspaceExcludeProfilesFor } from './taskWorkspaceExcludeProfiles'
import type { RunTaskOptions } from '../../src/modules/task-execution/composition/taskEngineRuntimeOptions'
import { pickInheritableRunConfig } from '../../src/modules/task-execution/application/ports/taskExecutionTopology'
import { composeTaskExecutionResourceBinding } from '../../src/modules/resource-catalog/composition/taskExecution'
import { taskExecutionResourceDependencies } from '../../src/bootstrap/taskExecutionResourceDependencies'
import { createTaskExecutionResourceBinding } from '../../src/modules/task-execution/infrastructure/taskExecutionResourceSnapshots'
import { runGit } from '../../src/platform/execution/local/gitProcess'
import { sqliteMemoryInjectionQueries } from './memoryInjection'
import { composeRuntimeRegistryOperations } from './runtimeRegistryComposition'
import { createWorkgroupClarifyAskGate } from '../../src/modules/collaboration/composition'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '../../src/modules/collaboration/composition/workgroupTaskRoomClarify'
import { composeWorkgroupTurnsOperations } from '../../src/modules/task-execution/composition/workgroupTurns'
import { composeWorkgroupHostLedgerParticipantFactory } from '../../src/modules/task-execution/composition/workgroupHostLedger'
import { composeWorkgroupLaunchResourceOperations } from '../../src/modules/resource-catalog/composition/workgroupLaunchResources'
import { createChildExecutionLaunchOperations } from './childFusionLaunch'

import { composeResourceCatalogFor } from '../../src/modules/resource-catalog/composition/providerResourceCatalog'
import {
  composeAgentResourceIntegrity,
  composeDatabaseAgentResourceInventorySource,
} from '../../src/modules/resource-catalog/composition/agentResourceIntegrity'
import { createLogger } from '../../src/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeDynamicWorkflowPersistence } from '../../src/modules/task-execution/composition/dynamicWorkflowPersistence'
import { composeDynamicWorkflowLayerOneValidation } from '../../src/modules/resource-catalog/composition/workflowOperations'
import type { CodeHostConnectionsService } from '../../src/modules/integration/application/ports/codeHostConnections'
import { codeHostNodeRequests } from '../../src/modules/integration/composition'
import { testTaskExecutionModule as taskExecutionModule } from './taskExecutionModule'
import { createDatabaseTaskDriverLifecyclePort } from './taskDriverLifecycle'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import type { TerminalWorkspacePrunePolicy } from '@/modules/task-execution/public/types'
import {
  createAgentExecutionQueries,
  createWorkflowExecutionQueries,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { TEST_MEMBER_ADMISSION } from './memberAdmission'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import type { TaskRealtimeTopic } from '../../src/modules/task-execution/infrastructure/realtimeTopics'
import { createNodeStatusEvents } from '../../src/modules/task-execution/infrastructure/nodeStatusEvents'
import { testTaskRealtimeTopic } from './realtimeTopics'
import { composeTestIdentityAccess } from './identityAccessRuntime'
type TaskDriveRequest = Parameters<SchedulerDriverPort['drive']>[0]

export function createTestRepositoryPublicationTransport(runNetwork: typeof runGit = runGit) {
  return Object.freeze({
    async open(input: { readonly remoteUrl: string }) {
      return {
        ok: true as const,
        session: {
          endpointUrl: input.remoteUrl,
          receipt: {
            credentialSource: 'legacy' as const,
            credentialRevision: null,
            endpointSource: 'local-fixture' as const,
            endpointBindingDigest: null,
          },
          runNetwork,
          close() {},
        },
      }
    },
  })
}

export function createTaskExecutionTestIdentity(db: DbClient) {
  const identityAccess = composeTestIdentityAccess(db)
  return Object.freeze({
    identityAccess,
    resources: Object.freeze({
      delegatedRequests: identityAccess.delegatedRequests,
      taskExecutionResources: createTaskExecutionResourceBinding(
        db,
        composeTaskExecutionResourceBinding(taskExecutionResourceDependencies),
      ),
    }),
  })
}

/**
 * RFC-359 AC-1（plan §5hn 批次二 ⑤）：子任务铸造机的工作组资源面。
 * 与 `bootstrap/daemonModules/taskExecution.ts` 同形——走**同一份** `composeWorkgroupLaunchResourceOperations`，
 * 别在测试里手拼 ACL 读法（批次二 ① 实撞过：手拼的那版认不出委派 actor，PG 上 500）。
 */
export function composeTestChildLaunchWorkgroup(db: PersistenceDb) {
  return composeWorkgroupLaunchResourceOperations({
    db,
    integrity: composeAgentResourceIntegrity(
      composeDatabaseAgentResourceInventorySource({
        db,
        authorization: composeResourceCatalogFor({
          aclContributions: composeResourceAclContributions(),
          accounts: createAccountDirectoryReads,
          db,
        }).authorization,
      }),
    ).launch,
  })
}

/**
 * RFC-359 AC-1（第 12 刀）：单进程部署形态的那几格端口。
 *
 * 参与者合一之后，「谁在跑 / 怎么认领 / 怎么请它停」由装配方交；测试拓扑按**生产同形**取——
 * 与 `composeTaskExecutionProviderRuntime` 逐字相同的进程级单例认领 + 进程内注册表。
 */
export function singleProcessDeploymentPorts(
  db: DbClient,
  /** RFC-534: the session's terminal workspace prune policy for the driver lifecycle's persistence. */
  terminalWorkspacePrune: TerminalWorkspacePrunePolicy = neverPruneTerminalWorkspaces,
) {
  const log = createLogger('task')
  return {
    workspacePresence: createFileWorkspacePresenceQueries(),
    taskDagCollaboration: createTaskDagCollaborationOperations(db, taskExecutionParticipants),
    executionPermits: testExecutionPermits,
    // RFC-711: the legacy fixtures' shared review mutation queue, as the shared permit registry above.
    reviewMutationQueue: testReviewMutationQueue,
    processConcurrencyScope: db,
    log,
    coordinatorFactory: testDriveFactory(
      db,
      createDatabaseTaskDriverLifecyclePort({
        terminalWorkspacePrune,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        db,
        log,
        finalizeWorkspace: async (taskId: string) => {
          await workspaceMaintenanceForTest(db).finalizeClaimedWorkspace(taskId)
        },
      }),
    ),
    activity: {
      isActive: (taskId: string) => taskExecutionModule.runtimeRegistry.hasTask(taskId),
      awaitReleasedSettled: (taskId: string) =>
        taskExecutionModule.runtimeRegistry.awaitReleasedSettled(taskId),
    },
    stop: taskExecutionModule.runtimeRegistry,
  }
}

/** Shared direct-runtime helper: test schedulers use the same admitted owner. */
export function composeTaskExecutionTestRuntime(
  db: DbClient,
  options: Readonly<{
    codeHostConnections?: CodeHostConnectionsService
    /** RFC-534: the session's terminal workspace prune policy (never, unless a case exercises reclamation). */
    terminalWorkspacePrune?: TerminalWorkspacePrunePolicy
    /** RFC-669: the task topic the drives publish on (a case that reads the frames passes its own). */
    realtime?: TaskRealtimeTopic
    /**
     * RFC-725: the storage root of the local isolation factory (the binding no longer carries the drive's app home);
     * `Paths.root` as the daemon roots it, unless a case roots its scenes elsewhere.
     */
    appHome?: string
  }> = {},
) {
  const realtime = options.realtime ?? testTaskRealtimeTopic()
  const identity = createTaskExecutionTestIdentity(db)
  const terminalWorkspacePrune = options.terminalWorkspacePrune ?? neverPruneTerminalWorkspaces
  // RFC-711: this runtime's host in-flight dependency builds (production: the standalone profile's).
  const scriptDepsBuilds = createScriptDepsBuilds()
  const persistence = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  return composeTaskExecutionRuntime({
    readModels: persistence.reads,
    participants: createTaskExecutionRuntimeParticipants({
      memberAdmission: TEST_MEMBER_ADMISSION,
      memorySnapshots: composeTaskMemorySnapshotPort(),
      agentRunSettled: UNWATCHED_AGENT_RUNS,
      childTaskBudget: testChildTaskBudget(persistence.childBudget),
      terminalWatch: testTaskTerminalWatch(db),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      taskRunBinding: composeLegacyTaskRunDriveBinding({
        taskAgentRunsFor: (binding) =>
          composeLocalTaskAgentRunFamilyFor(binding, localTaskAgentRunProviders),
        taskScriptRunsFor: (request) => composeLocalTaskScriptRunFamily(scriptDepsBuilds, request),
        nodeRunPromptsFor: (appHome) =>
          composeNodeRunPromptOperations(createFileNodeRunPromptContent(join(appHome, 'runs'))),
        portArtifactsFor: (appHome) =>
          composePortArtifactOperations(createFilePortArtifactContent(appHome)),
      }),
      workspaceExcludeProfilesFor: composeTaskWorkspaceExcludeProfilesFor(),
      // RFC-527: the local workspace factories the drive participant used to build.
      isolationWorkspaces: createLocalIsolationWorkspaceFactory({
        appHome: options.appHome ?? Paths.root,
      }),
      repositoryGitWorkspaces: createFileRepositoryGitWorkspaceFactory(),
      workspaceGitOperations: localWorkspaceGitOperations,
      db,
      createWorkflowExecutionQueries,
      ...singleProcessDeploymentPorts(db, terminalWorkspacePrune),
      childLaunchWorkgroup: composeTestChildLaunchWorkgroup(db),
      identityAccess: identity.resources,
      observationInvocations: composeRunObservationCalls(db, Date.now, NO_PROCESS_FACT_CHANGES),
      memoryInjectionQueries: sqliteMemoryInjectionQueries(db),
      collaborationRuntime: createCollaborationRuntimeMechanics(db, {
        portArtifactReaderFor: (appHome: string) =>
          composePortArtifactOperations(createFilePortArtifactContent(appHome)),
        taskExecutionParticipants,
        taskRolePolicy: composeCollaborationTaskRolePolicy(),
        ...epoch2RuntimeTestPorts(db),
        taskLock: o2Ports(db).taskLock,
        ...{ upstreamAgents: o2Ports(db).upstreamAgents },
        realtime,
      }),
      persistence,
      workgroupTurns: composeWorkgroupTurnsOperations(
        db,
        composeWorkgroupHostLedgerParticipantFactory({
          collaboration:
            composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
        }),
        createWorkgroupClarifyAskGate(db, taskExecutionParticipants),
        createAgentExecutionQueries,
      ),
      runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
      runtimeRegistry: composeRuntimeRegistryOperations(db),
      nodeRunRuntime: composeNodeRunRuntimePersistence(db),
      dynamicWorkflow: {
        persistence: composeDynamicWorkflowPersistence(db, createAgentExecutionQueries),
        validation: composeDynamicWorkflowLayerOneValidation(db),
      },
      ...(options.codeHostConnections === undefined
        ? {}
        : { codeHostConnections: options.codeHostConnections }),
      // RFC-449 / RFC-450: the production request implementation, injected the way the daemon does.
      codeHostRequests: codeHostNodeRequests,
      repositoryPublicationTransport: createTestRepositoryPublicationTransport(),
      realtime,
    }),
  })
}

export interface RecordingSchedulerDriver {
  readonly driver: SchedulerDriverPort
  readonly kicks: TaskDriveRequest[]
  readonly cancellations: Array<Parameters<SchedulerDriverPort['cancelChild']>[0]>
  readonly resumptions: Array<Parameters<SchedulerDriverPort['resumeChild']>[0]>
  readonly activeChecks: string[]
}

export function createRecordingSchedulerDriver(
  active: (taskId: string) => boolean = () => false,
): RecordingSchedulerDriver {
  const kicks: TaskDriveRequest[] = []
  const cancellations: RecordingSchedulerDriver['cancellations'] = []
  const resumptions: RecordingSchedulerDriver['resumptions'] = []
  const activeChecks: string[] = []
  return {
    kicks,
    cancellations,
    resumptions,
    activeChecks,
    driver: {
      async drive(request) {
        kicks.push(request)
      },
      async cancelChild(input) {
        cancellations.push(input)
      },
      async resumeChild(input) {
        resumptions.push(input)
      },
      isTaskActive(taskId) {
        activeChecks.push(taskId)
        return active(taskId)
      },
    },
  }
}

export function createNoopSchedulerDriver(): SchedulerDriverPort {
  return {
    async drive() {},
    async cancelChild() {},
    async resumeChild() {},
    isTaskActive: () => false,
  }
}

export function createPoisonSchedulerDriver(
  label = 'unexpected scheduler driver call',
): SchedulerDriverPort {
  const fail = (): never => {
    throw new TypeError(label)
  }
  return {
    drive: async () => fail(),
    cancelChild: async () => fail(),
    resumeChild: async () => fail(),
    isTaskActive: fail,
  }
}

/**
 * RFC-331 test-only instance factory. Every direct task fixture chooses its
 * driver deliberately; production never imports this module and has no
 * implicit no-op/fallback path.
 */
export function createTaskExecutionTestTopology(input: {
  readonly db: DbClient
  readonly driver: 'real' | 'noop' | 'poison' | SchedulerDriverPort
  /**
   * RFC-725: the storage root of the runtime's local isolation factory (`Paths.root` by default, as the daemon roots it).
   * A case whose drives run under their own app home passes it, so a resumed drive finds the scenes its first drive made.
   */
  readonly appHome?: string
}): SchedulerRuntimeTopology {
  const topology = composeTaskExecutionTestRuntime(
    input.db,
    input.appHome === undefined ? {} : { appHome: input.appHome },
  ).topology
  const schedulerDriver =
    input.driver === 'real'
      ? topology.schedulerDriver
      : input.driver === 'noop'
        ? createNoopSchedulerDriver()
        : input.driver === 'poison'
          ? createPoisonSchedulerDriver()
          : input.driver
  return { ...topology, schedulerDriver }
}

/** Direct scheduler fixtures explicitly select the real instance topology. */
export function runTaskWithRealTestTopology(
  options: RunTaskOptions & { readonly db: DbClient },
): Promise<void> {
  const identity =
    options.identityAccess === undefined ? createTaskExecutionTestIdentity(options.db) : undefined
  const identityAccess = options.identityAccess ?? identity?.resources
  if (identityAccess === undefined) throw new Error('task-execution-test-identity-missing')
  const memoryInjectionQueries =
    options.memoryInjectionQueries ?? sqliteMemoryInjectionQueries(options.db)
  const observationInvocations =
    options.observationInvocations ??
    composeRunObservationCalls(options.db, Date.now, NO_PROCESS_FACT_CHANGES)
  const persistence =
    options.persistence ??
    createTaskExecutionPersistence(options.db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(options.db).historyRestrictions,
      collaborationReads: o2Ports(options.db).collaborationReads,
      activeUsers: o2Ports(options.db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(options.db).recoveryEvents,
    })
  const runtimeSessionLeases =
    options.runtimeSessionLeases ?? createRuntimeSessionLeaseOperations(options.db)
  // RFC-526: the case's operations, or the local ones the removed `select*` helpers built (same roots, same check).
  const nodeRunPrompts =
    options.nodeRunPrompts ??
    composeNodeRunPromptOperations(createFileNodeRunPromptContent(join(options.appHome, 'runs')))
  requireNodeRunPromptOperations(nodeRunPrompts)
  const portArtifacts =
    options.portArtifacts ??
    composePortArtifactOperations(createFilePortArtifactContent(options.appHome))
  const nodeRunRuntime = options.nodeRunRuntime ?? composeNodeRunRuntimePersistence(options.db)
  const runtimeRegistry = options.runtimeRegistry ?? composeRuntimeRegistryOperations(options.db)
  // RFC-669: the drive's task topic and the node status port over it (a case that reads frames passes `realtime`).
  const realtime = options.realtime ?? testTaskRealtimeTopic()
  const nodeStatus = options.nodeStatus ?? createNodeStatusEvents(realtime)
  const taskAgentRuns =
    options.taskAgentRuns ??
    composeLocalTaskAgentRunFamilyFor(
      {
        request: options,
        nodeRunRuntime,
        runtimeRegistry,
        nodeRunPrompts,
        portArtifacts,
        nodeStatus,
      },
      localTaskAgentRunProviders,
    )
  // RFC-711: this drive's host in-flight dependency builds (production: the standalone profile's).
  const scriptDepsBuilds = createScriptDepsBuilds()
  const taskScriptRuns =
    options.taskScriptRuns ?? composeLocalTaskScriptRunFamily(scriptDepsBuilds, options)
  const workspaceExcludeProfilesFor = composeTaskWorkspaceExcludeProfilesFor(
    options.workspaceExcludeProfiles,
  )
  const workspaceExcludeProfiles = workspaceExcludeProfilesFor(options)
  const repositoryPublicationTransport =
    options.repositoryPublicationTransport ?? createTestRepositoryPublicationTransport()
  // RFC-527: the local workspace factories the selections used to build when a test gave none.
  const isolationWorkspaces = selectIsolationWorkspaceFactory(
    options.isolationWorkspaces ??
      createLocalIsolationWorkspaceFactory({ appHome: options.appHome }),
  )
  // RFC-725: the standalone deployment's workspace git operations, unless a case gives its own.
  const workspaceGitOperations = options.workspaceGitOperations ?? localWorkspaceGitOperations
  const repositoryGitWorkspaces = selectRepositoryGitWorkspaceFactory(
    options.repositoryGitWorkspaces ?? createFileRepositoryGitWorkspaceFactory(),
  )
  const dynamicWorkflow =
    options.dynamicWorkflow ??
    Object.freeze({
      persistence: composeDynamicWorkflowPersistence(options.db, createAgentExecutionQueries),
      validation: composeDynamicWorkflowLayerOneValidation(options.db),
    })
  const runtime = composeTaskExecutionRuntime({
    readModels: persistence.reads,
    participants: createTaskExecutionRuntimeParticipants({
      memberAdmission: TEST_MEMBER_ADMISSION,
      memorySnapshots: composeTaskMemorySnapshotPort(),
      agentRunSettled: options.agentRunSettled ?? UNWATCHED_AGENT_RUNS,
      codeHostRequests: options.codeHostRequests ?? NO_CODE_HOST_REQUESTS,
      childTaskBudget: testChildTaskBudget(persistence.childBudget),
      terminalWatch: testTaskTerminalWatch(options.db),
      historyRestrictions: epoch2RuntimeTestPorts(options.db).historyRestrictions,
      taskRunBinding: composeLegacyTaskRunDriveBinding({
        taskAgentRunsFor: (binding) =>
          options.taskAgentRuns ??
          composeLocalTaskAgentRunFamilyFor(binding, localTaskAgentRunProviders),
        taskScriptRunsFor: (request) =>
          options.taskScriptRuns ?? composeLocalTaskScriptRunFamily(scriptDepsBuilds, request),
        nodeRunPromptsFor: () => nodeRunPrompts,
        portArtifactsFor: () => portArtifacts,
      }),
      workspaceExcludeProfilesFor,
      db: options.db,
      createWorkflowExecutionQueries,
      ...singleProcessDeploymentPorts(options.db),
      childLaunchWorkgroup: composeTestChildLaunchWorkgroup(options.db),
      identityAccess,
      memoryInjectionQueries,
      observationInvocations,
      collaborationRuntime: createCollaborationRuntimeMechanics(options.db, {
        taskExecutionParticipants,
        taskRolePolicy: composeCollaborationTaskRolePolicy(),
        ...epoch2RuntimeTestPorts(options.db),
        taskLock: o2Ports(options.db).taskLock,
        ...{
          upstreamAgents: o2Ports(options.db).upstreamAgents,
          ...{
            portArtifactReaderFor: () => portArtifacts,
          },
        },
        realtime,
      }),
      persistence,
      workgroupTurns: composeWorkgroupTurnsOperations(
        options.db,
        composeWorkgroupHostLedgerParticipantFactory({
          collaboration:
            composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
        }),
        createWorkgroupClarifyAskGate(options.db, taskExecutionParticipants),
        createAgentExecutionQueries,
      ),
      runtimeSessionLeases,
      runtimeRegistry,
      nodeRunRuntime,
      dynamicWorkflow,
      repositoryPublicationTransport,
      isolationWorkspaces,
      repositoryGitWorkspaces,
      workspaceGitOperations,
      realtime,
    }),
  })
  return driveTaskEngineApplication(
    {
      memorySnapshots: composeTaskMemorySnapshotPort(),
      ...options,
      agentRunSettled: options.agentRunSettled ?? UNWATCHED_AGENT_RUNS,
      codeHostRequests: options.codeHostRequests ?? NO_CODE_HOST_REQUESTS,
      realtime,
      nodeStatus,
      nodeRunPrompts,
      portArtifacts,
      taskAgentRuns,
      taskScriptRuns,
      workspaceExcludeProfiles,
      workspaceGitOperations,
      identityAccess,
      memoryInjectionQueries,
      observationInvocations,
      persistence,
      runtimeSessionLeases,
      runtimeRegistry,
      nodeRunRuntime,
      taskDagCollaboration:
        options.taskDagCollaboration ??
        createTaskDagCollaborationOperations(options.db, taskExecutionParticipants),
      collaborationRuntime:
        options.collaborationRuntime ??
        createCollaborationRuntimeMechanics(options.db, {
          taskExecutionParticipants,
          taskRolePolicy: composeCollaborationTaskRolePolicy(),
          ...epoch2RuntimeTestPorts(options.db),
          taskLock: o2Ports(options.db).taskLock,
          ...{
            upstreamAgents: o2Ports(options.db).upstreamAgents,
            ...{
              portArtifactReaderFor: () => portArtifacts,
            },
          },
          realtime,
        }),
      workgroupTurns:
        options.workgroupTurns ??
        composeWorkgroupTurnsOperations(
          options.db,
          composeWorkgroupHostLedgerParticipantFactory({
            collaboration:
              composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
          }),
          createWorkgroupClarifyAskGate(options.db, taskExecutionParticipants),
          createAgentExecutionQueries,
        ),
      childLaunch:
        options.childLaunch ??
        createChildExecutionLaunchOperations({
          memberAdmission: TEST_MEMBER_ADMISSION,
          db: options.db,
          createWorkflowExecutionQueries,
          coordinatorFactory: testDriveFactory(
            options.db,
            createDatabaseTaskDriverLifecyclePort({
              humanGateOpen: composeHumanGateOpenParticipantFactory(),
              historyRestrictions: epoch2RuntimeTestPorts(options.db).historyRestrictions,
              db: options.db,
              log: createLogger('task'),
              finalizeWorkspace: async (taskId) => {
                await workspaceMaintenanceForTest(options.db).finalizeClaimedWorkspace(taskId)
              },
            }),
            () => ({
              ...pickInheritableRunConfig(options),
              commitPushModel: options.commitPushModel,
              commitPushRuntime: options.commitPushRuntime,
              mergeAgentModel: options.mergeAgentModel,
              mergeAgentRuntime: options.mergeAgentRuntime,
              commitPushMaxRepairRetries: options.commitPushMaxRepairRetries,
              commitPushDiffMaxBytes: options.commitPushDiffMaxBytes,
              commitPushLang: options.commitPushLang,
            }),
          ),
          workgroup: composeTestChildLaunchWorkgroup(options.db),
        }),
      dynamicWorkflow,
      executionPermits: options.executionPermits ?? testExecutionPermits,
      reviewMutationQueue: testReviewMutationQueue,
      childTaskBudget: testChildTaskBudget(persistence.childBudget),
      terminalWatch: testTaskTerminalWatch(options.db),
      processConcurrencyScope: options.processConcurrencyScope ?? options.db,
      repositoryPublicationTransport,
      isolationWorkspaces,
      repositoryGitWorkspaces,
    },
    runtime.topology,
    runtime,
  )
}
