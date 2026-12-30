import { trackTestDriverLifecycle } from './driverHeartbeatPorts'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { createScriptDepsBuilds } from '@/modules/task-execution/composition/localTaskScriptRunFamily'
import { testRealtimeTopics } from './realtimeTopics'
import { createNodeRunQueries } from '@/modules/task-execution/composition'
import { localTaskAgentRunProviders } from '@/bootstrap/runFamilyProviders'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { readTaskFixtures, taskFixture, workflowFixture } from './model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createMcpProbeEnvironment } from '@/modules/resource-catalog/composition/mcpProbeOperations'
import { createResourceOperationCoordinator } from '@/modules/resource-catalog/composition/resourceOperationCoordinators'
import {
  admitDaemonIdentity,
  actorOfDirectAuthority,
} from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
// RFC-382: compose the real provider task bundle with recorded scheduler delivery and real database participants.
import { DEFAULT_CONFIG, type Config } from '@agent-workflow/shared'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import {
  composeRepositoryWorkspaceStore,
  createFileWorkspacePresenceQueries,
  createFileFusionWorkspaceEffects,
} from '@/modules/source-control/composition'
import { composeRunObservationCalls } from '@/modules/run-observability/composition/runObservation'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import { createRuntimeSessionLeaseOperations } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeMemoryInjectionQueriesFor } from '@/modules/memory/composition'
import { composeLocalTaskRunSelection } from '@/modules/task-execution/composition/localTaskRunSelection'
import { composeTaskWorkspaceExcludeProfilesFor } from './taskWorkspaceExcludeProfiles'
import { bindTaskRunRootSelection } from '@/modules/task-execution/application/taskRunSelection'
import { standaloneSelections } from '@/bootstrap/standalone'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { composeTaskLaunchConfiguration } from '@/modules/task-execution/composition/launchConfiguration'
import { composeDaemonResourceCatalogModules } from '@/bootstrap/daemonModules/resourceCatalog'
import {
  composeDaemonTaskExecutionModules,
  type DaemonTaskExecutionInput,
} from '@/bootstrap/daemonModules/taskExecution'
import { DAEMON_TASK_EXECUTION_ADAPTERS } from '@/bootstrap/daemonModules/adapters'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import type { TaskDriveRequest } from '@/modules/task-execution/application/ports/taskExecutionTopology'
import type { ProviderDatabaseHarness } from './eachProvider'
import { composeRuntimeRegistryOperations } from './runtimeRegistryComposition'
import { createSqliteMemoryDistillEnqueuer, defaultDistillPolicy } from './memoryDistill'
import type { MemoryDistillPolicySource } from '@/modules/memory/application/distill/schedule'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createTestRepositoryPublicationTransport } from './taskExecutionTestTopology'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/composition/skillContentBinding'
import { createLocalPluginInstaller } from '@/modules/resource-catalog/composition/pluginOperations'
import { taskKnowledgeQueriesFor } from './taskKnowledge'
import { defaultMemoryInjectionBudget } from './memoryInjection'
import { createRepositoryIdentityQueries } from '@/modules/source-control/infrastructure/repositoryIdentityQueries'
import { QUIET_ACL_CHANGE_NOTICE, QUIET_MEMBERSHIP_REALTIME } from './webSocketRevalidation'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { testTaskRealtimeTopic, testTasksListRealtimeTopic } from './realtimeTopics'
import { composeTestIdentityAccess } from './identityAccessRuntime'
function unused<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`RFC-382 unexpected outbound dependency: ${name}`)
      },
    },
  ) as T
}
export function taskBundleInput(
  harness: Pick<ProviderDatabaseHarness, 'db' | 'applicationBinding'>,
  appHome: string,
  mode: 'local-sync' | 'selected' = 'local-sync',
  /** RFC-534: the memory enqueuer's distill policy (the fresh-install one unless a case exercises the gate). */
  distillPolicy: MemoryDistillPolicySource = defaultDistillPolicy,
) {
  const db = harness.db
  const binding = harness.applicationBinding
  const adapters =
    binding.provider === 'sqlite'
      ? DAEMON_TASK_EXECUTION_ADAPTERS.sqlite({ db: binding.db })
      : DAEMON_TASK_EXECUTION_ADAPTERS.postgresql({ db: binding.db, runtime: binding.runtime })
  let config: Config = { ...DEFAULT_CONFIG }
  const configuration = composeTaskLaunchConfiguration({
    read: mode === 'local-sync' ? () => config : async () => config,
  })
  const identityAccess = composeTestIdentityAccess(db)
  const runtimeRegistry = composeRuntimeRegistryOperations(db)
  const realtime = testRealtimeTopics()
  const resourceCatalog = composeDaemonResourceCatalogModules({
    accounts: createAccountDirectoryReads,
    aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
    realtime: { workflows: realtime.workflows, workgroups: realtime.workgroups },
    db,
    // RFC-525: the standalone deployment's binding and installer (what the standalone daemon passes).
    appHome,
    skillContent: createFileSkillContentBinding(db, appHome),
    pluginInstaller: createLocalPluginInstaller(),
    runtimeProfiles: { get: (name) => runtimeRegistry.getRuntime(name) },
    mcpRuntime: { prepareDelete: async () => {}, reconcileDurableIntents: async () => {} },
    // RFC-538: the application's MCP probe environment (no test options here).
    mcpProbe: createMcpProbeEnvironment(() => undefined),
    // RFC-706: the application's MCP operation coordinator (built beside the probe environment, as the root does).
    mcpOperationCoordinator: createResourceOperationCoordinator(),
  })
  const standalone = standaloneSelections({ appHome })
  const nodeRunPrompts = composeNodeRunPromptOperations(
    createFileNodeRunPromptContent(join(appHome, 'runs')),
  )
  const portArtifacts = composePortArtifactOperations(createFilePortArtifactContent(appHome))
  const driven: TaskDriveRequest[] = []
  const listeners = new Set<() => void>()
  const schedulerDriver: SchedulerDriverPort = {
    async drive(request) {
      driven.push(request)
      for (const notify of listeners) notify()
    },
    cancelChild: async () => {},
    resumeChild: async () => {},
    isTaskActive: () => false,
  }
  const distill = createSqliteMemoryDistillEnqueuer(db, distillPolicy)
  const input: DaemonTaskExecutionInput = {
    taskMembershipRealtime: QUIET_MEMBERSHIP_REALTIME,
    // RFC-669: the bundle's task topic (the application's role; nothing reads it here). RFC-671: and its tasks-list topic.
    realtime: testTaskRealtimeTopic(),
    tasksList: testTasksListRealtimeTopic(),
    ...epoch2RuntimeTestPorts(db),
    db,
    // Run observation is not part of this bundle: nobody hears of a change, and a deletion and an archive have no
    // statistics to see to.
    statistics: {
      factChanges: NO_PROCESS_FACT_CHANGES,
      deletion: { deletedInTx: async () => {}, afterDeletedCommit: () => {} },
      archive: { notReadyRoots: async () => new Set(), markArchivedInTx: async () => {} },
    },
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    appHome,
    // RFC-710: the profile's lease table, as the application hands it down.
    materializingSpaces: standalone.hostState.materializingSpaces,
    configPath: join(appHome, 'config.json'),
    adapters,
    taskLaunchConfiguration: configuration,
    core: {
      accountReads: createAccountDirectoryReads,
      identityAccess,
      async daemonActor(errorCode = 'digital-employee-host-identity-not-admitted') {
        const identity = await admitDaemonIdentity(identityAccess)
        if (identity === null) throw new Error(errorCode)
        return actorOfDirectAuthority(identity)
      },
      runtimeRegistry,
      repositoryWorkspaceStore: composeRepositoryWorkspaceStore(
        db,
        composeRepositoryWorkspacePorts(db),
      ),
    },
    observation: {
      workspacePresence: createFileWorkspacePresenceQueries(),
      observationCalls: composeRunObservationCalls(db, Date.now, NO_PROCESS_FACT_CHANGES),
      runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
    },
    resources: {
      ...resourceCatalog,
      agentResourceIntegrity: resourceCatalog.agentResourceIntegrity,
      owners: composeOwnerIdentityQueries(db),
    },
    memory: {
      memorySnapshots: composeTaskMemorySnapshotPort(),
      memoryInjectionQueries: composeMemoryInjectionQueriesFor(
        db,
        createNodeRunQueries(db),
        taskKnowledgeQueriesFor(db),
        createRepositoryIdentityQueries(db),
        defaultMemoryInjectionBudget,
      ),
      memoryOperations: {
        distillCommands: distill,
      },
    },
    repository: {
      codeHostConnections: unused('code-host'),
      repositoryPublicationTransport: createTestRepositoryPublicationTransport(),
    },
    selection: {
      taskRunBinding: bindTaskRunRootSelection(
        composeLocalTaskRunSelection({
          nodeRunPrompts,
          portArtifacts,
          taskAgentProviders: localTaskAgentRunProviders,
          // RFC-711: this bundle's host in-flight dependency builds (production: the standalone profile's).
          scriptDepsBuilds: createScriptDepsBuilds(),
        }),
      ).drive,
      workspaceExcludeProfilesFor: composeTaskWorkspaceExcludeProfilesFor(),
      nodeRunPrompts,
      portArtifacts,
      // RFC-431: the bundle receives the standalone profile's selections.
      archive: standalone.taskArchive,
      workspaceReads: standalone.workspaceReads,
      effects: standalone.taskDeletionEffects,
      archivedEvents: standalone.archivedNodeEvents,
      reviewRollbackSnapshots: standalone.reviewRollbackSnapshots,
      workspaceUploads: standalone.workspaceUploads,
      // RFC-527: the drive participant's workspace factories are required — the standalone profile's.
      isolationWorkspaces: standalone.isolationWorkspaces,
      repositoryGitWorkspaces: standalone.repositoryGitWorkspaces,
      workspaceGitOperations: standalone.workspaceGitOperations,
      // RFC-527: the two hosted-only capabilities, stated as standalone states them.
      inputFiles: standalone.taskInputFiles,
      recoverySelection: null,
      preparationEffects: standalone.repositoryPreparationEffects,
      scratchEffects: standalone.scratchWorkspaceEffects,
      fusionWorkspaces: createFileFusionWorkspaceEffects({ appHome }),
    },
    finalizeWorkspace: async () => {},
    testSeams: { schedulerDriver },
  }
  return {
    input,
    schedulerDriver,
    driven,
    identityAccess,
    resourceCatalog,
    update(value: Partial<Config>) {
      config = { ...config, ...value }
    },
    compose: () => {
      const modules = composeDaemonTaskExecutionModules(input)
      // RFC-711: the bundle's owner heartbeats are its port's; the shared pool's reset stops them (no dispose reaches them).
      trackTestDriverLifecycle(modules.driverLifecycle)
      return modules
    },
    async waitForDrive(count: number) {
      if (driven.length >= count) return
      await new Promise<void>((resolve) => {
        const notify = () => {
          if (driven.length >= count) {
            listeners.delete(notify)
            resolve()
          }
        }
        listeners.add(notify)
      })
    },
  }
}
export const emptyWorkflow = { $schema_version: 5, inputs: [], nodes: [], edges: [] } as const
export async function seedBundleTask(
  harness: ProviderDatabaseHarness,
  appHome: string,
  status: 'running' | 'pending' | 'interrupted' = 'running',
  intent = true,
) {
  const id = ulid(),
    workflowId = ulid(),
    intentId = ulid()
  const slot = JSON.stringify([
    { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: 1 },
  ])
  const { taskExecutionIntents } = tablesOf(harness.db)
  await workflowFixture(harness.db, {
    id: workflowId,
    name: workflowId,
    definition: JSON.stringify(emptyWorkflow),
    version: 1,
    schemaVersion: 5,
    visibility: 'public',
  })
  await taskFixture(harness.db, {
    id,
    name: id,
    workflowId,
    workflowSnapshot: JSON.stringify(emptyWorkflow),
    workflowVersion: 1,
    repoPath: appHome,
    worktreePath: appHome,
    baseBranch: 'main',
    branch: id,
    status,
    errorSummary: status === 'interrupted' ? 'daemon-restart' : null,
    inputs: '{}',
    startedAt: Date.now() - 600_000,
    runningSince: status === 'running' ? Date.now() - 600_000 : null,
    executionLineageId: id,
    lineageSlotPathJson: slot,
    spaceKind: 'internal',
  })
  if (intent)
    await insertOne(harness.db, taskExecutionIntents, {
      id: intentId,
      taskId: id,
      kind: 'launch',
      state: 'pending',
      source: 'rest',
      requestHash: id,
      payloadJson: '{}',
      executionLineageId: id,
      continuationSlotKey: `${id}:root`,
      slotPathJson: slot,
      operationGeneration: 0,
      expectedTaskRevision: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
  return {
    taskId: id,
    intentId,
    workflowId,
    async row() {
      return (await readTaskFixtures(harness.db, { id }))[0]!
    },
  }
}
