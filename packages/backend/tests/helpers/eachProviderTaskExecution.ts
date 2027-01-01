import { UNWATCHED_AGENT_RUNS } from './driveParticipants'
import { createHumanGateContinuationWorkerDefinition } from '@/modules/collaboration/composition/committedEvents'
import { createGateContinuationDriver } from '@/modules/task-execution/public/participants'
import { startManagedWorkerDefinition } from '@/platform/events/committed/workerDefinitions'
import { uncheckedRounds } from './jobOutcomes'
import type { AgentRunSettledObserver } from '@/modules/task-execution/application/ports/agentRunSettledObserver'
import { localActionWorkspaceEntries } from '@/modules/task-execution/infrastructure/local/localActionWorkspaceEntries'
import { openApplicationWork } from './applicationWorkFixture'
import { localWorkspaceGitOperations } from './workspaceGitOperations'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { testExecutionPermits } from './executionPermits'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { testReviewMutationQueue } from './reviewMutationQueue'
import { trackTestDriverLifecycle } from './driverHeartbeatPorts'
import { testChildTaskBudget } from './childTaskBudget'
import { testTaskTerminalWatch } from './taskTerminalWatch'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import {
  composeCollaborationRepairPorts,
  composeHumanGateOpenParticipantFactory,
  composeTaskReviewersPort,
  composeTaskClarifyDirectiveRouteOperations,
} from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports, withO2Closure, o2TaskMembership } from './o2Closure'
import { withLocalRepositoryPreparation } from './sourceControlTaskPorts'
// RFC-395 II-pre：GC 改接生产 workspaceMaintenance，断言其回执及实际目录 / 行状态。

import { readAgentFixtures } from './model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { launchTestTask } from './productionTaskLaunch'
import { workspaceMaintenanceForTest } from './workspaceMaintenance'
import {
  composeProcessTaskExecutionBinding,
  composeSessionTaskExecutionBinding,
} from '@/modules/task-execution/composition/taskExecutionBinding'
// RFC-530: the SQLite runtime here drives the tests' shared execution module (as it drove the process-level instance).
import { testProcessTaskExecutionBinding } from './taskExecutionModule'

import { testDriveFactory } from './taskDriveCoordinatorFactory'
import { composeLocalTaskAgentRunFamilyFor } from '@/modules/task-execution/composition/localTaskAgentRunFamily'
import { localTaskAgentRunProviders } from '@/bootstrap/runFamilyProviders'
import {
  composeLocalTaskScriptRunFamily,
  createScriptDepsBuilds,
} from '@/modules/task-execution/composition/localTaskScriptRunFamily'
import {
  composeLegacyTaskRunDriveBinding,
  type LegacyTaskRunComposition,
} from './legacyTaskRunDriveBinding'
import { composeTaskWorkspaceExcludeProfilesFor } from './taskWorkspaceExcludeProfiles'
import type { TaskRunRootSelection } from '@/modules/task-execution/application/ports/taskRunSelection'
import { bindTaskRunRootSelection } from '@/modules/task-execution/application/taskRunSelection'
import type { WorkspaceExcludeProfileFactory } from '@/modules/source-control/public/participants'
import {
  createFileRepositoryGitWorkspaceFactory,
  createFileRepositoryWorkspaceReadQueries,
  createFileWorkspacePresenceQueries,
  createLocalIsolationWorkspaceFactory,
  createFileWorkspaceUploadContentFactory,
} from '@/modules/source-control/composition'
import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'
import type {
  IsolationWorkspaceFactory,
  RepositoryPublicationTransport,
} from '@/modules/source-control/public/types'
import { composeRunObservationCalls } from '@/modules/run-observability/composition/runObservation'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import { composeNodeRunRuntimePersistence } from './nodeRunRuntime'
// RFC-359 W5-T21b: construct the complete provider runtime, then use its real
// launch, ownership, driver, read model and maintenance bindings on each engine.
// The caller owns the temporary Git directory. Both launchers borrow it using
// the same production lease used by development-automation host tasks.

import {
  WorkflowDefinitionSchema,
  type StartTask,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { validateWorkflowDef } from '@/modules/resource-catalog/domain/workflowValidator'
import { composeAgentLaunchResourceOperations } from '@/modules/resource-catalog/composition/agentLaunchResources'
import { createAgentLaunchReservation } from '@/modules/resource-catalog/application/agents/agentLaunchReservation'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { eq } from 'drizzle-orm'
import { join } from 'node:path'
import {
  createFileTaskOperationConfiguration,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createFileTaskArchiveContent } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { composeStandaloneTaskDeletionEffects } from './standaloneTaskDeletionEffects'
import { ulid } from 'ulid'

import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { actorOfDirectAuthority } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { createWorkgroupClarifyAskGate } from '@/modules/collaboration/composition'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import { composeTaskExecutionResourceBinding } from '@/modules/resource-catalog/composition/taskExecution'
import { composeWorkgroupTurnsOperations } from '@/modules/task-execution/composition/workgroupTurns'
import { loadAgentPersistenceRows } from '@/modules/resource-catalog/infrastructure/agentPersistence'
import { mcpFromPersistenceRow } from '@/modules/resource-catalog/infrastructure/mcpPersistence'
import { createPluginRepository } from '@/modules/resource-catalog/infrastructure/pluginRepository'
import { listSkills } from './skillUseCases'
import { DefaultTaskDriveCoordinator } from '@/modules/task-execution/application/drive/taskDriveCoordinator'
import { skipRepositoryPreparation } from './taskDriveTestApplication'
import {
  resolveTaskDriveConfig,
  type TaskDriveCompletionMode,
} from '@/modules/task-execution/application/drive/taskDriveTypes'
import type { TaskDriveRuntimeOptions } from '@/modules/task-execution/application/ports/taskExecutionTopology'
import { borrowedWorkspace } from '@/modules/task-execution/infrastructure/hostTaskLaunch'
import { createRootTaskLaunchKernel } from '@/modules/task-execution/application/launch/rootTaskLaunch'
import { createTestHostTaskLaunchKernel } from './hostTaskLaunchKernel'
import type { ActionExecutionEnvironment } from '@/modules/task-execution/application/ports/actionExecution'
import { composeAgentActionExecution } from '@/modules/task-execution/composition/agentActionExecution'
import { composeScriptActionExecution } from '@/modules/task-execution/composition/scriptActionExecution'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeDynamicWorkflowPersistence } from '@/modules/task-execution/composition/dynamicWorkflowPersistence'
import type { BoundRunTaskOptions } from '@/modules/task-execution/composition/taskEngineRuntimeOptions'
import {
  composeTaskExecutionProviderRuntime,
  type SelectedTaskExecutionProviderRuntime,
} from '@/modules/task-execution/composition/providerRuntime'
import { composeWorkgroupHostLedgerParticipantFactory } from '@/modules/task-execution/composition/workgroupHostLedger'
import { createRuntimeSessionLeaseOperations } from '@/modules/task-execution/infrastructure/runtimeSessionLeaseOperations'
import { composeRuntimeRegistryOperations } from './runtimeRegistryComposition'
import { createTaskExecutionResourceBinding } from '@/modules/task-execution/infrastructure/taskExecutionResourceSnapshots'
import { taskExecutionResourceDependencies } from '@/bootstrap/taskExecutionResourceDependencies'

import type { PostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createLogger } from '@/platform/logging/logger'
import { admitTestDirectAuthority } from './identityAccessAuthority'
import type { ProviderHarness } from './eachProvider'
import {
  composeTestChildLaunchWorkgroup,
  createTestRepositoryPublicationTransport,
} from './taskExecutionTestTopology'
import { sqliteMemoryInjectionQueries } from './memoryInjection'
import { createFileFusionWorkspaceEffects } from '@/modules/source-control/composition'
import { createRootTaskLaunchKernelPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import {
  createAgentExecutionQueries,
  createWorkflowExecutionQueries,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { TEST_MEMBER_ADMISSION } from './memberAdmission'

import { testTaskRealtimeTopic, testTasksListRealtimeTopic } from './realtimeTopics'
import { taskMembershipSubquery } from './taskMembershipFacts'
import { wsRef } from './workspaceRefs'
import { composeTestIdentityAccess } from './identityAccessRuntime'

/** RFC-729: the borrowed scene, handed over as the reference development automation would hand it. */
const borrowedScene = (workspace: {
  readonly workspacePath: string
  readonly baselineSha: string
}) => ({
  ...workspace,
  workspacePath: wsRef(workspace.workspacePath),
})

/** Real catalog rows and owner decoders supply the validation inventory on either DB. */
export async function loadTestDynamicWorkflowInventory(db: PersistenceDb) {
  const plugins = createPluginRepository({ db }).repository
  const { mcps } = tablesOf(db)
  const [agentRows, skills, mcpRows, pluginRows] = await Promise.all([
    loadAgentPersistenceRows(db, (tx) => readAgentFixtures(tx)),
    listSkills(db),
    db.select().from(mcps),
    plugins.list(),
  ])
  return {
    agents: agentRows,
    skills,
    mcps: mcpRows.map(mcpFromPersistenceRow),
    plugins: [...pluginRows],
  }
}

/** RFC-410: the generation engine receives the generic validator over this inventory (one load per pass). */
export function createTestDynamicWorkflowOperations(
  db: PersistenceDb,
): BoundRunTaskOptions['dynamicWorkflow'] {
  return Object.freeze({
    persistence: composeDynamicWorkflowPersistence(db, createAgentExecutionQueries),
    validation: Object.freeze({
      async load() {
        const inventory = await loadTestDynamicWorkflowInventory(db)
        return (definition: WorkflowDefinition) => validateWorkflowDef(definition, inventory)
      },
    }),
  })
}

/** The tested workflow has no code-host or child-launch node.
 * Unexpected use fails explicitly; database and task execution are never mocked. */
function unusedCapability<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`execution-chain fixture unexpectedly used ${name}`)
      },
    },
  ) as T
}

/**
 * The daemon's worker that carries accepted answers and decisions on (`bootstrap/daemonSession.ts`), over one composition.
 * A case starts it; without it they wait, as while the daemon is away.
 */
function decisionWorkerOf(
  db: PersistenceDb,
  provider: SelectedTaskExecutionProviderRuntime,
  runConfiguration: () => TaskDriveRuntimeOptions,
) {
  let running: ReturnType<typeof startManagedWorkerDefinition> | undefined
  const failures: unknown[] = []
  return {
    /** What went wrong when it carried one on; it tries again. */
    failures: failures as readonly unknown[],
    start(): void {
      running ??= startManagedWorkerDefinition(
        createHumanGateContinuationWorkerDefinition({
          listPending: () => provider.persistence.intents.listPendingGateContinuations(),
          drive: createGateContinuationDriver({
            isDriving: (taskId) => provider.executionModule.runtimeRegistry.hasTask(taskId),
            coordinator: testDriveFactory(
              db,
              provider.driverLifecycle,
              runConfiguration,
            ).coordinatorFor({ engine: provider.runtime.schedulerDriver }),
          }),
          rounds: uncheckedRounds(),
          onError: ({ error }) => failures.push(error),
          reconcileMs: 20,
        }).definition,
        'decision-worker',
      )
    },
    async stop(): Promise<void> {
      const ending = running
      running = undefined
      await ending?.stop()
    },
  }
}

export async function createEachProviderTaskExecution(
  harness: Pick<ProviderHarness, 'db' | 'capabilities'>,
  runConfig: TaskDriveRuntimeOptions,
  userId: string,
  options: {
    readonly completionMode?: TaskDriveCompletionMode
    readonly workspacePresence?: WorkspacePresenceQueries
    /** Complete explicit family replacement exercised by actual provider drives. */
    readonly taskAgentRunsFor?: (
      binding: Parameters<typeof composeLocalTaskAgentRunFamilyFor>[0],
    ) => ReturnType<typeof composeLocalTaskAgentRunFamilyFor>
    readonly taskScriptRunsFor?: LegacyTaskRunComposition['taskScriptRunsFor']
    readonly nodeRunPromptsFor?: LegacyTaskRunComposition['nodeRunPromptsFor']
    readonly portArtifactsFor?: LegacyTaskRunComposition['portArtifactsFor']
    readonly taskRunSelection?: TaskRunRootSelection
    readonly workspaceExcludeProfiles?: WorkspaceExcludeProfileFactory
    readonly isolationWorkspaces?: IsolationWorkspaceFactory
    /** The way to the remotes; without it git reaches them itself. */
    readonly repositoryPublicationTransport?: RepositoryPublicationTransport
    /** Hears of every settled agent run (the daemon hands memory's distillation). */
    readonly agentRunSettled?: AgentRunSettledObserver
    /**
     * One of several services over the same database, as after a restart: it has its own execution module. (The process
     * deployment's compositions share the tests' one otherwise; a session's is always its own.)
     */
    readonly ownExecutionModule?: boolean
    /**
     * RFC-359 AC-1（第 9 刀第 1 步）：SQLite 的路由壳在调用 `retryNode` / `resumeTask`
     * **之前**就展开这个对象，所以缺省那个「一调用就炸」的桩会让 retry / resume 两个动词
     * 在 SQLite lane 上根本驱动不起来（对拍拿不到真实答案）。要驱动它们的用例把真的交进来；
     * 其余用例保持原样——不该被调用到的依赖仍然当场炸，而不是静默走假路径。
     */
  } = {},
) {
  const completionMode = options.completionMode ?? 'await-settle'
  const repositoryPublicationTransport =
    options.repositoryPublicationTransport ?? createTestRepositoryPublicationTransport()
  // RFC-711: this composition's host in-flight dependency builds (production: the standalone profile's).
  const scriptDepsBuilds = createScriptDepsBuilds()
  const taskRunRoot =
    options.taskRunSelection === undefined
      ? undefined
      : bindTaskRunRootSelection(options.taskRunSelection)
  const runBinding =
    taskRunRoot === undefined
      ? {
          // RFC-613: the provider runtime requires its drive binding; the legacy per-drive binding is a test helper.
          taskRunBinding: composeLegacyTaskRunDriveBinding({
            taskAgentRunsFor:
              options.taskAgentRunsFor ??
              ((binding) => composeLocalTaskAgentRunFamilyFor(binding, localTaskAgentRunProviders)),
            taskScriptRunsFor:
              options.taskScriptRunsFor ??
              ((request) => composeLocalTaskScriptRunFamily(scriptDepsBuilds, request)),
            // RFC-526: the legacy arm gives its prompt and artifact owners — the local ones the provider runtime used to
            // default to, unless the case gave its own.
            nodeRunPromptsFor:
              options.nodeRunPromptsFor ??
              ((root: string) =>
                composeNodeRunPromptOperations(createFileNodeRunPromptContent(join(root, 'runs')))),
            portArtifactsFor:
              options.portArtifactsFor ??
              ((root: string) =>
                composePortArtifactOperations(createFilePortArtifactContent(root))),
          }),
        }
      : { taskRunBinding: taskRunRoot.drive }
  const workspaceExcludeProfilesFor = composeTaskWorkspaceExcludeProfilesFor(
    options.workspaceExcludeProfiles,
  )
  const workspacePresence = options.workspacePresence ?? createFileWorkspacePresenceQueries()
  const { db } = harness
  const identityAccess = composeTestIdentityAccess(db)
  const admitted = await admitTestDirectAuthority(identityAccess.directAuthority, {
    source: 'session',
    userId,
  })
  if (admitted === null) throw new Error('execution-chain fixture identity unavailable')
  const actor = actorOfDirectAuthority(admitted)
  const resources = createTaskExecutionResourceBinding(
    db,
    composeTaskExecutionResourceBinding(taskExecutionResourceDependencies),
  )
  const launchResources = Object.freeze({
    actor,
    authority: identityAccess.directAuthority.authorityForLegacyProjection(actor),
    resources,
  })
  const persistence = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const dynamicWorkflow = createTestDynamicWorkflowOperations(db)
  const appHome = runConfig.appHome
  const configPath = join(appHome, 'config.json')
  // RFC-710: the harness's lease table — its route workspace and preparation binding share it, as the host does.
  const materializingSpaces = createMaterializingSpaces()
  // RFC-669: one task topic for the composition (mechanics, provider runtime) — the application's role.
  const realtime = testTaskRealtimeTopic()
  // RFC-671: and one tasks-list topic (the provider runtime's projector, deletion and alert notices).
  const tasksList = testTasksListRealtimeTopic()
  const collaborationRuntime = createCollaborationRuntimeMechanics(db, {
    portArtifactReaderFor: (appHome: string) =>
      composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    taskExecutionParticipants,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    ...epoch2RuntimeTestPorts(db),
    taskLock: o2Ports(db).taskLock,
    ...{ upstreamAgents: o2Ports(db).upstreamAgents },
    realtime,
  })
  const workgroupClarify =
    composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants)
  const workgroupTurns = composeWorkgroupTurnsOperations(
    db,
    composeWorkgroupHostLedgerParticipantFactory({ collaboration: workgroupClarify }),
    createWorkgroupClarifyAskGate(db, taskExecutionParticipants),
    createAgentExecutionQueries,
  )
  const runtimeIdentity = {
    delegatedRequests: identityAccess.delegatedRequests,
    taskExecutionResources: resources,
  }
  // Production-shaped: the root resume runtime serves boot / auto resumes and
  // carries no actor; a REST / MCP resume adds its actor in the provider
  // runtime (rfc359-w10 J locks that the route does).
  const rootResumeRuntime = () => ({ runConfig })
  const unavailable = (name: string): never => {
    throw new Error(`execution-chain fixture unexpectedly invoked ${name}`)
  }

  /**
   * RFC-359 AC-1（plan §5hh）—— **用启动内核启动一次，两个引擎都走这一条**。
   *
   * 为什么要有它：下面按引擎分叉的 `launch` 各走各的机制（SQLite = `launchTestTask` +
   * `preCreatedWorktree`，PostgreSQL = 启动内核 + 借用工作区租约），于是
   * 「内核 + SQLite 库」这个组合**全仓没有任何地方在跑**（plan §5hg 的表）。
   * 而把两份 action 执行装配面合一时取的正是内核那半——合并之后**生产 SQLite 就会走它**。
   * 先让这个组合在测试里真跑起来，合并才从赌变成接线。
   *
   * 协调器用记录式桩：本用例要证的是**启动事务本身**在这个引擎上成立
   * （开事务、插 task 行、借用工作区的租约 commit、返回 id），
   * 「任务被真正驱动到 done」由 `rfc359-w5-t21b-execution-chain` 覆盖，不在这里重复。
   */
  async function launchViaKernel(
    task: StartTask,
    workspace: { readonly workspacePath: string; readonly baselineSha: string },
  ): Promise<{ readonly taskId: string; readonly submitted: readonly string[] }> {
    const { workflows } = tablesOf(db)
    const [workflow] = await db
      .select()
      .from(workflows)
      .where(eq(workflows.id, task.workflowId))
      .limit(1)
    if (workflow === undefined) throw new Error('kernel-launch fixture workflow missing')
    const submitted: string[] = []
    const kernel = createRootTaskLaunchKernel({
      ...createRootTaskLaunchKernelPorts({
        memberAdmission: TEST_MEMBER_ADMISSION,
        workspaceUploads: createFileWorkspaceUploadContentFactory(),
        inputFiles: null,
        db,
      }),
      gitCommitIdentity: identityAccess.getUserGitCommitIdentity,
      // 借用工作区的启动走 `internal.workspace`，这个物化面不会被调用到。
      workspace: { prepare: () => unavailable('kernel workspace.prepare') },
      coordinator: {
        async submit(request: { readonly taskId: string }) {
          submitted.push(request.taskId)
        },
      },
    } as unknown as Parameters<typeof createRootTaskLaunchKernel>[0])
    const launched = await kernel.launch({
      actor,
      resourceAuthority: launchResources,
      invoker: { type: 'user', launchKind: 'direct-json' },
      task,
      internal: { workspace: borrowedWorkspace(borrowedScene(workspace)) },
      subject: {
        subject: { kind: 'workflow' as const, sourceId: workflow.id },
        workflowName: workflow.name,
        workflowVersion: workflow.version,
        workflowSnapshot: WorkflowDefinitionSchema.parse(JSON.parse(workflow.definition)),
      },
    } as unknown as Parameters<typeof kernel.launch>[0])
    return { taskId: launched.id, submitted }
  }

  if (harness.capabilities.isolation === 'exclusive') {
    const sqlite = db as unknown as DbClient
    const provider: SelectedTaskExecutionProviderRuntime = composeTaskExecutionProviderRuntime(
      withO2Closure({
        realtime,
        tasksList,
        memberAdmission: TEST_MEMBER_ADMISSION,
        collaborationRepair: composeCollaborationRepairPorts(db, taskExecutionParticipants),
        // RFC-567: Resource Catalog's workflow name fragment, as bootstrap hands it over.
        workflowName: workflowNameExpression,
        memberTaskIds: taskMembershipSubquery,
        archiveCollaboration: o2Ports(sqlite).collaborationReads.archive,
        archiveRecoveryEvents: o2Ports(sqlite).recoveryEvents,
        // RFC-526: the archive binding is required — the local archive content the provider runtime used to build.
        archive: { content: createFileTaskArchiveContent() },
        // RFC-527: hosted task recovery is a nullable capability; this harness is standalone.
        recoverySelection: null,
        clarifyNav: o2Ports(sqlite).collaborationReads.clarifyNav,
        db: sqlite,
        createWorkflowExecutionQueries,
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        // RFC-431: the provider runtime takes the deployment's workspace reads as stated.
        workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome }),
        persistence,
        execution:
          options.ownExecutionModule === true
            ? composeProcessTaskExecutionBinding({
                db: sqlite,
                daemonGeneration: `own-module-${ulid()}`,
              })
            : testProcessTaskExecutionBinding(sqlite),
        log: createLogger('task'),
        finalizeWorkspace: async (taskId) => {
          await workspaceMaintenanceForTest(sqlite).finalizeClaimedWorkspace(taskId)
        },
        workgroupTaskRoom: { collaboration: workgroupClarify },
        coordinatorFactory: testDriveFactory(
          db,
          {
            attach: (request) => provider.driverLifecycle.attach(request),
            releaseAndFinalize: (request) => provider.driverLifecycle.releaseAndFinalize(request),
          },
          () => ({ configPath, ...runConfig }),
        ),
        runtime: {
          // RFC-526: every drive carries the configuration file's operation settings, as the daemon gives them.
          operationConfiguration: createFileTaskOperationConfiguration(configPath),
          memorySnapshots: composeTaskMemorySnapshotPort(),
          agentRunSettled: options.agentRunSettled ?? UNWATCHED_AGENT_RUNS,
          taskDagCollaboration: createTaskDagCollaborationOperations(db, taskExecutionParticipants),
          executionPermits: testExecutionPermits,
          // RFC-711: the legacy fixtures' shared review mutation queue, as the shared permit registry above.
          reviewMutationQueue: testReviewMutationQueue,
          childTaskBudget: testChildTaskBudget(persistence.childBudget),
          terminalWatch: testTaskTerminalWatch(sqlite),
          processConcurrencyScope: sqlite,
          ...runBinding,
          workspaceExcludeProfilesFor,
          // RFC-527: the local workspace factories the drive participant used to build when a test gave none.
          isolationWorkspaces:
            options.isolationWorkspaces ?? createLocalIsolationWorkspaceFactory({ appHome }),
          repositoryGitWorkspaces: createFileRepositoryGitWorkspaceFactory(),
          workspaceGitOperations: localWorkspaceGitOperations,
          workspacePresence,
          identityAccess: runtimeIdentity,
          memoryInjectionQueries: sqliteMemoryInjectionQueries(sqlite),
          collaborationRuntime,
          workgroupTurns,
          dynamicWorkflow,
          runtimeSessionLeases: createRuntimeSessionLeaseOperations(sqlite),
          observationInvocations: composeRunObservationCalls(
            sqlite,
            Date.now,
            NO_PROCESS_FACT_CHANGES,
          ),
          runtimeRegistry: composeRuntimeRegistryOperations(sqlite),
          nodeRunRuntime: composeNodeRunRuntimePersistence(sqlite),
          repositoryPublicationTransport,
          codeHostConnections: unusedCapability('code-host connection'),
          codeHostRequests: unusedCapability('code-host requests'),
        },
        routeLaunch: {
          configPath,
          // RFC-527: the upload content is required (the local one); no hosted input file retention.
          workspaceUploads: createFileWorkspaceUploadContentFactory(),
          inputFiles: null,
          // RFC-359 AC-1（plan §5hn 批次一）：单代理启动臂现在也要根内核的那套依赖。
          // 本 harness 不经路由启动 agent（它直接用 `launch` / `launchViaKernel`），
          // 所以这几格给到不会被调用到的最小形状——真被调用会当场炸，而不是静默走假路径。
          gitCommitIdentity: identityAccess.getUserGitCommitIdentity,
          agent: {
            // RFC-359 AC-1（第 13 刀下）：`resources` 交**生产那一份**——`syncWorkflow` 合一之后
            // 它的静态校验门就是这里的 `validateHostWorkflow`（两个引擎同一份、只收中立句柄）。
            // 此前这一格是「一碰就炸」的桩，于是本 harness 上的 sync 一调用就撞桩。
            resources: composeAgentLaunchResourceOperations({ db }),
            integrity: unusedCapability('agent route launch integrity'),
            // RFC-706: the harness's own reservation (the agent arm is not driven here).
            agentLaunches: createAgentLaunchReservation(),
          },
          resourceAuthorityFor: () => launchResources,
          coordinator: { submit: () => unavailable('agent route coordinator') },
          // Of these a workflow that calls a group needs the agents that are its members.
          workgroup: composeTestChildLaunchWorkgroup(db),
        },
        routeWorkspace: {
          sourceContexts: identityAccess.taskPreparationContext,
          appHome,
          materializingSpaces,
          repositoryPreparation: composeRepositoryPreparation(
            withLocalRepositoryPreparation({ db, appHome, materializingSpaces }),
          ),
        },
        // RFC-359 AC-1（第 13 刀下）：`startDepsFor` 整格消失——`syncWorkflow` 是这条路上
        // 最后一个要 legacy `TaskContinuationDependencies` 的路由动词，合一之后路由层不再持有它。
        routes: () => ({
          reviewers: composeTaskReviewersPort(unusedCapability('collaboration route'), {} as never),
          clarifyDirective: composeTaskClarifyDirectiveRouteOperations(
            unusedCapability('collaboration route'),
            unusedCapability('clarify directive store'),
          ),
          taskMembership: o2TaskMembership(db),
          taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,
          memorySnapshots: composeTaskMemorySnapshotPort(),
          multipart: unusedCapability('multipart upload'),
          resourceAuthorityFor: () => launchResources,
          owners: composeOwnerIdentityQueries(db),
          assertWorkflowLaunchable: async () => unavailable('workflow route validation'),
          appHome,
          // RFC-526: the route operations' prompt operations and deletion effects are required — the local ones they used
          // to build (prompts under `<appHome>/runs`), unless the run root selected its own prompts.
          nodeRunPrompts:
            taskRunRoot === undefined
              ? composeNodeRunPromptOperations(
                  createFileNodeRunPromptContent(join(appHome, 'runs')),
                )
              : taskRunRoot.nodeRunPrompts,
          effects: composeStandaloneTaskDeletionEffects(),
        }),
        lifecycleRepair: {},
        fusion: { workspaces: createFileFusionWorkspaceEffects({ appHome }) },
        rootResumeRuntime,
      }),
    )
    // RFC-711: this runtime's owner heartbeats are its port's; the shared pool's reset stops them (no dispose reaches them).
    trackTestDriverLifecycle(provider.driverLifecycle)
    return {
      db,
      appHome,
      provider,
      actor,
      identityAccess,
      // RFC-710: the harness's lease table (what its route workspace and binding write).
      materializingSpaces,
      launchResources,
      persistence: provider.persistence,
      realtime,
      composeLegacyMissionLaunchers(options: LegacyMissionActionLauncherOptions) {
        // RFC-359 AC-1（plan §5hi）：SQLite 这一支也走启动内核，和 PG 同一个装配面
        // （生产侧对应 `bootstrap/daemonModules/developmentAutomation.ts`）。协调器是真的——本 harness 的
        // `rfc359-w14-legacy-mission-execution` 要把任务驱到终态，不能用记录式桩。
        const deps = {
          db: sqlite,
          resolveActor: async () => actor,
          resourceAuthorityFor: () => launchResources,
          launch: createTestHostTaskLaunchKernel({
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            db: sqlite,
            appHome,
            materializingSpaces,
            gitCommitIdentity: identityAccess.getUserGitCommitIdentity,
            coordinatorDeps: {
              db: sqlite,
              ...runConfig,
              schedulerDriver: provider.runtime.schedulerDriver,
            },
            persistence: provider.persistence,
            completionMode,
          }),
          cancelTask: (taskId: string) =>
            provider.cancellation.cancel({ taskId, cause: { kind: 'user' } }),
          readModels: provider.readModels,
          terminalWatch: testTaskTerminalWatch(sqlite),
          agents: options.agents,
          terminalPollMs: options.terminalPollMs,
          // RFC-714: the terminal watch runs as admitted application work.
          work: options.work ?? openApplicationWork(),
          workspaceEntries: localActionWorkspaceEntries,
        }
        return {
          agentLauncher: composeAgentActionExecution({
            ...deps,
            createWorkflowExecutionQueries,
            onTerminal: options.onAgentTerminal,
          }),
          scriptLauncher: composeScriptActionExecution({
            ...deps,
            createWorkflowExecutionQueries,
            onTerminal: options.onScriptTerminal,
          }),
        }
      },
      async launch(
        task: StartTask,
        workspace: { readonly workspacePath: string; readonly baselineSha: string },
      ) {
        return await launchTestTask(task, {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db: sqlite,
          ...runConfig,
          schedulerDriver: provider.runtime.schedulerDriver,
          taskRecoveryOperations: provider.recovery,
          identityAccess,
          launchResources,
          actorUserId: actor.user.id,
          launchProvenance: { kind: 'direct-json', initiator: 'api' },
          awaitScheduler: completionMode === 'await-settle',
          internalSource: {
            kind: 'local-path',
            repoPath: workspace.workspacePath,
            baseBranch: workspace.baselineSha,
          },
          preCreatedWorktree: {
            taskId: ulid(),
            worktreePath: workspace.workspacePath,
            branch: '',
            baseCommit: workspace.baselineSha,
            cleanup: { kind: 'borrowed' },
          },
        })
      },
      launchViaKernel,
      isActive: provider.runtime.schedulerDriver.isTaskActive,
      decisionWorker: decisionWorkerOf(db, provider, () => ({ configPath, ...runConfig })),
      overview: () => provider.overview.load({ actor, since: 0 }),
      shutdown: () => identityAccess.shutdown(),
    }
  }

  const postgresql = db as unknown as PostgresqlDatabaseClient
  const log = createLogger('rfc359-execution-chain')
  const provider: SelectedTaskExecutionProviderRuntime = composeTaskExecutionProviderRuntime(
    withO2Closure({
      realtime,
      tasksList,
      memberAdmission: TEST_MEMBER_ADMISSION,
      collaborationRepair: composeCollaborationRepairPorts(db, taskExecutionParticipants),
      workflowName: workflowNameExpression,
      memberTaskIds: taskMembershipSubquery,
      archiveCollaboration: o2Ports(postgresql).collaborationReads.archive,
      archiveRecoveryEvents: o2Ports(postgresql).recoveryEvents,
      // RFC-526: the archive binding is required — the local archive content the provider runtime used to build.
      archive: { content: createFileTaskArchiveContent() },
      // RFC-527: hosted task recovery is a nullable capability; this harness is standalone.
      recoverySelection: null,
      clarifyNav: o2Ports(postgresql).collaborationReads.clarifyNav,
      db: postgresql,
      createWorkflowExecutionQueries,
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome }),
      persistence,
      execution: composeSessionTaskExecutionBinding({
        daemonGeneration: `rfc359-execution-chain-${ulid()}`,
        persistence,
      }),
      log,
      finalizeWorkspace: async () => {},
      coordinatorFactory: testDriveFactory(
        db,
        {
          attach: (request) => provider.driverLifecycle.attach(request),
          releaseAndFinalize: (request) => provider.driverLifecycle.releaseAndFinalize(request),
        },
        () => ({ configPath, ...runConfig }),
      ),
      runtime: {
        // RFC-526: every drive carries the configuration file's operation settings, as the daemon gives them.
        operationConfiguration: createFileTaskOperationConfiguration(configPath),
        memorySnapshots: composeTaskMemorySnapshotPort(),
        agentRunSettled: options.agentRunSettled ?? UNWATCHED_AGENT_RUNS,
        ...runBinding,
        workspaceExcludeProfilesFor,
        // RFC-527: the local workspace factories the drive participant used to build when a test gave none.
        isolationWorkspaces:
          options.isolationWorkspaces ?? createLocalIsolationWorkspaceFactory({ appHome }),
        repositoryGitWorkspaces: createFileRepositoryGitWorkspaceFactory(),
        workspaceGitOperations: localWorkspaceGitOperations,
        workspacePresence,
        observationInvocations: composeRunObservationCalls(db, Date.now, NO_PROCESS_FACT_CHANGES),
        runtimeRegistry: composeRuntimeRegistryOperations(db),
        nodeRunRuntime: composeNodeRunRuntimePersistence(db),
        runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
        memoryInjectionQueries: sqliteMemoryInjectionQueries(db),
        taskDagCollaboration: createTaskDagCollaborationOperations(db, taskExecutionParticipants),
        collaborationRuntime,
        workgroupTurns,
        dynamicWorkflow,
        identityAccess: runtimeIdentity,
        repositoryPublicationTransport,
        codeHostConnections: unusedCapability('code-host connection'),
        codeHostRequests: unusedCapability('code-host requests'),
        executionPermits: testExecutionPermits,
        // RFC-711: the legacy fixtures' shared review mutation queue, as the shared permit registry above.
        reviewMutationQueue: testReviewMutationQueue,
        childTaskBudget: testChildTaskBudget(persistence.childBudget),
        terminalWatch: testTaskTerminalWatch(postgresql),
        processConcurrencyScope: {},
      },
      routeLaunch: {
        configPath,
        // RFC-527: the upload content is required (the local one); no hosted input file retention.
        workspaceUploads: createFileWorkspaceUploadContentFactory(),
        inputFiles: null,
        gitCommitIdentity: identityAccess.getUserGitCommitIdentity,
        resourceAuthorityFor: () => launchResources,
        coordinator: {
          submit: (request) => coordinator.submit({ ...request, completionMode }),
        },
        agent: {
          // RFC-359 AC-1（第 13 刀下）：与 SQLite 泳道**同一份**——`syncWorkflow` 的静态校验门。
          resources: composeAgentLaunchResourceOperations({ db }),
          integrity: unusedCapability('agent route integrity'),
          // RFC-706: the harness's own reservation (the agent arm is not driven here).
          agentLaunches: createAgentLaunchReservation(),
        },
        workgroup: composeTestChildLaunchWorkgroup(db),
      },
      routeWorkspace: {
        sourceContexts: identityAccess.taskPreparationContext,
        appHome,
        materializingSpaces,
        repositoryPreparation: composeRepositoryPreparation(
          withLocalRepositoryPreparation({ db, appHome, materializingSpaces }),
        ),
      },
      routes: () => ({
        reviewers: composeTaskReviewersPort(unusedCapability('collaboration route'), {} as never),
        clarifyDirective: composeTaskClarifyDirectiveRouteOperations(
          unusedCapability('collaboration route'),
          unusedCapability('clarify directive store'),
        ),
        taskMembership: o2TaskMembership(db),
        taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,
        memorySnapshots: composeTaskMemorySnapshotPort(),
        users: unusedCapability('task user directory'),
        owners: unusedCapability('task owner directory'),
        membershipEvents: unusedCapability('task member events'),
        deletionEvents: unusedCapability('task deletion events'),
        appHome,
        // RFC-526: as above — the route operations' prompt operations and deletion effects are required.
        nodeRunPrompts:
          taskRunRoot === undefined
            ? composeNodeRunPromptOperations(createFileNodeRunPromptContent(join(appHome, 'runs')))
            : taskRunRoot.nodeRunPrompts,
        effects: composeStandaloneTaskDeletionEffects(),
      }),
      lifecycleRepair: {},
      fusion: { workspaces: createFileFusionWorkspaceEffects({ appHome }) },
      rootResumeRuntime,
      workgroupTaskRoom: { collaboration: workgroupClarify },
    }),
  )
  // RFC-711: as above — the shared pool's reset stops this runtime's owner heartbeats.
  trackTestDriverLifecycle(provider.driverLifecycle)
  const coordinator = new DefaultTaskDriveCoordinator({
    runtime: resolveTaskDriveConfig(runConfig),
    lifecycle: provider.driverLifecycle,
    repositoryPreparation: skipRepositoryPreparation,
    engineOrchestrator: {
      async drive(context) {
        await provider.runtime.schedulerDriver.drive({
          taskId: context.taskId,
          appHome: context.runtime.appHome,
          ...context.runtime.runtime,
          signal: context.signal,
          executionContext: context.execution,
        })
      },
    },
    failureReporter: {
      async report({ taskId, error, execution }) {
        await persistence.runtimeLifecycle.trySet({
          taskId,
          to: 'failed',
          allowedFrom: ['pending', 'running'],
          extra: {
            finishedAt: Date.now(),
            errorSummary: 'task drive failed',
            errorMessage: error instanceof Error ? error.message : String(error),
          },
          executionContext: execution,
          now: Date.now(),
          reason: 'task-drive',
        })
      },
    },
  })
  return {
    db,
    appHome,
    provider,
    actor,
    identityAccess,
    // RFC-710: the harness's lease table (what its route workspace and binding write).
    materializingSpaces,
    launchResources,
    persistence: provider.persistence,
    realtime,
    composeLegacyMissionLaunchers(options: LegacyMissionActionLauncherOptions) {
      const deps = {
        db: postgresql,
        resolveActor: async () => actor,
        resourceAuthorityFor: () => launchResources,
        launch: provider.routeLaunch.workflow,
        cancelTask: (taskId: string) =>
          provider.cancellation.cancel({ taskId, cause: { kind: 'user' } }),
        readModels: provider.readModels,
        terminalWatch: testTaskTerminalWatch(postgresql),
        agents: options.agents,
        terminalPollMs: options.terminalPollMs,
        // RFC-714: the terminal watch runs as admitted application work.
        work: options.work ?? openApplicationWork(),
        workspaceEntries: localActionWorkspaceEntries,
      }
      return {
        agentLauncher: composeAgentActionExecution({
          ...deps,
          createWorkflowExecutionQueries,
          onTerminal: options.onAgentTerminal,
        }),
        scriptLauncher: composeScriptActionExecution({
          ...deps,
          createWorkflowExecutionQueries,
          onTerminal: options.onScriptTerminal,
        }),
      }
    },
    async launch(
      task: StartTask,
      workspace: { readonly workspacePath: string; readonly baselineSha: string },
    ) {
      const { workflows } = tablesOf(db)
      const [workflow] = await db
        .select()
        .from(workflows)
        .where(eq(workflows.id, task.workflowId))
        .limit(1)
      if (workflow === undefined) throw new Error('execution-chain fixture workflow missing')
      return await provider.routeLaunch.workflow.launch({
        actor,
        resourceAuthority: launchResources,
        invoker: { type: 'user', launchKind: 'direct-json' },
        task,
        internal: { workspace: borrowedWorkspace(borrowedScene(workspace)) },
        subject: {
          subject: { kind: 'workflow' as const, sourceId: workflow.id },
          workflowName: workflow.name,
          // fixture 用的是普通工作流行，不是平台合成宿主。
          builtin: false,
          workflowVersion: workflow.version,
          workflowSnapshot: WorkflowDefinitionSchema.parse(JSON.parse(workflow.definition)),
        },
      })
    },
    launchViaKernel,
    isActive: provider.participants.activity.isActive,
    decisionWorker: decisionWorkerOf(db, provider, () => ({ configPath, ...runConfig })),
    overview: () => provider.overview.load({ actor, since: 0 }),
    shutdown: () => identityAccess.shutdown(),
  }
}

export interface LegacyMissionActionLauncherOptions {
  readonly agents: ActionExecutionEnvironment['agents']
  readonly onAgentTerminal: (executionRef: string) => void | Promise<void>
  readonly onScriptTerminal: (executionRef: string) => void | Promise<void>
  readonly terminalPollMs?: number
  /** RFC-714: the application work admission the terminal watch runs on (default: an open one per launcher pair). */
  readonly work?: ApplicationWork
}
