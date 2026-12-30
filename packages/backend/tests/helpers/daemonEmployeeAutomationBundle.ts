import { uncheckedRounds } from './jobOutcomes'
import { openApplicationWork } from './applicationWorkFixture'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { testRealtimeTopics } from './realtimeTopics'
// RFC-383: real session bundles on each provider; no daemon, timers or external services.
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { ALWAYS_WRITABLE_DATABASE_SOURCE } from '@/platform/contracts/databaseSourceWriteWindow'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { composeDaemonProviderCore } from '@/bootstrap/daemonModules/providerCore'
import { DAEMON_PROVIDER_CORE_ADAPTERS } from '@/bootstrap/daemonModules/adapters'
import { composeDaemonRepositoryCredentials } from '@/bootstrap/daemonModules/repositoryCredentials'
import { composeDaemonIntegrationModules } from '@/bootstrap/daemonModules/integration'
import { composeDaemonScheduledTaskModules } from '@/bootstrap/daemonModules/scheduledTasks'
import {
  composeDaemonDigitalEmployeeModules,
  type DaemonDigitalEmployeeInput,
} from '@/bootstrap/daemonModules/digitalEmployee'
import { composeDaemonDevelopmentAutomationModules } from '@/bootstrap/daemonModules/developmentAutomation'
import { createNodeWorkspaceMaintenanceFilesystem } from '@/modules/source-control/composition'
import { composeTaskWorkspacePruneCommand } from '@/modules/task-execution/composition'
import { createEventAutomationDelegatedContextBinding } from '@/modules/identity-access/composition'
import { selectDevelopmentWorkspaceEffectBinding } from '@/modules/development-automation/composition'
import { composeDevelopmentPurposeRoot } from '@/bootstrap/developmentPurposeRoot'
import { standaloneSelections } from '@/bootstrap/standalone'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import { taskBundleInput } from './daemonTaskExecutionBundle'
import type { ProviderDatabaseHarness } from './eachProvider'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { QUIET_REVALIDATION } from './webSocketRevalidation'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
import { STAGED_RESTORES_ONLY } from '@/modules/system-operations/composition'
import { createWebhookDispatcher } from '@/modules/integration/composition/webhookDispatch'
import { composeMrTerminalControl } from '@/modules/integration/composition/webhookTerminalControl'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'

export function employeeAutomationFixture(harness: ProviderDatabaseHarness, appHome: string) {
  const binding = harness.applicationBinding,
    db = harness.db
  const secretBox = createSecretBoxFromKey(Buffer.alloc(32, 8))
  // RFC-431: the bundles receive the standalone profile's selections.
  const standalone = standaloneSelections({ appHome })
  const adapters =
    binding.provider === 'sqlite'
      ? DAEMON_PROVIDER_CORE_ADAPTERS.sqlite({
          members: composeBackupArchiveMembers(),
          schemaHistory: persistenceSchemaBinding.history,
          contract: getLogicalSchemaContract(),
          db: binding.db,
          appHome,
          secretBox,
        })
      : DAEMON_PROVIDER_CORE_ADAPTERS.postgresql({
          members: composeBackupArchiveMembers(),
          schemaHistory: persistenceSchemaBinding.history,
          contract: getLogicalSchemaContract(),
          db: binding.db,
          runtime: binding.runtime,
          databaseConfig: binding.databaseConfig,
          backup: standalone.databaseBackup,
          restore: STAGED_RESTORES_ONLY,
          appHome,
        })
  const core = composeDaemonProviderCore({
    sourceWriteWindow: ALWAYS_WRITABLE_DATABASE_SOURCE,
    db,
    appHome,
    secretBox,
    daemonToken: 'rfc383',
    // RFC-651: the fixture's daemon-token access, as the HTTP helper forwards it.
    legacyDaemonTestAccess: binding.legacyDaemonTestAccess,
    credentials: standalone.credentials,
    adapters,
    realtimePolicy: {
      resourceVisibility: { canViewResource: async () => false },
      memoryVisibility: { canViewMemory: async () => false },
      repoImportOwnerUserId: () => null,
      redactTaskEventPayload: (p) => p,
    },
    onCredentialRevoked() {},
    identityEvents: { authorityRevisionChanged() {} },
    presenceProjection: { publish() {} },
  })
  const tasks = taskBundleInput(harness, appHome)
  const taskExecution = tasks.compose()
  const developmentPurposeRoot = composeDevelopmentPurposeRoot({
    selection: standalone.developmentPurposes,
    evidenceArtifacts: standalone.evidenceArtifacts,
  })
  const repository = composeDaemonRepositoryCredentials({
    db,
    appHome,
    secretBox,
    developmentPurposeRoot,
    repositoryWorkspaceStore: core.repositoryWorkspaceStore,
    repositoryWorkspaceOperations: core.repositoryWorkspaceOperations,
    repositoryTransportCredentialRepository: core.repositoryTransportCredentialRepository,
    // RFC-432: the standalone session factories.
    repositoryPublicationTransport: standalone.repositoryPublicationTransport,
    developmentWorkspaceRepositoryPreparation: standalone.developmentWorkspaceRepositoryPreparation,
  })
  const scheduled = composeDaemonScheduledTaskModules({
    accounts: createAccountDirectoryReads,
    revalidation: QUIET_REVALIDATION,
    realtime: testRealtimeTopics().scheduledTasks,
    db,
    assertAgentIntegrity: (ids) =>
      tasks.resourceCatalog.agentResourceIntegrity.launch.assertUsable({ rootAgentIds: ids }),
  })
  const integration = composeDaemonIntegrationModules({
    db,
    terminalControlRounds: uncheckedRounds(),
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    secretBox,
    configuration: { read: async () => DEFAULT_CONFIG },
    scheduledTaskRuntime: scheduled.scheduledTaskRuntime,
    identityAccess: {
      ...core.identityAccess,
      integrationTriggerResources: scheduled.scheduledTaskRuntime.integrationTriggerResources,
      taskExecutionResources: taskExecution.resources,
    },
    bindEventAutomationContexts: createEventAutomationDelegatedContextBinding,
    runtimeRegistry: taskExecution.executionModule.runtimeRegistry,
    reviewMutationQueue: taskExecution.reviewMutationQueue,
    // RFC-724: the MR terminal control's claim finalization is Task Execution's reclamation command.
    workspaceMaintenance: composeTaskWorkspacePruneCommand({
      db,
      terminalMaintenance: taskExecution.persistence.terminalMaintenance,
      reclamation: createNodeWorkspaceMaintenanceFilesystem({
        appHome,
        isMaterializingTask: () => false,
        invalidateWorkspacePath() {},
      }),
    }),
    taskExecutions: taskExecution.trigger.taskExecutions,
    digitalEmployeeWorkStart: { launch: (request) => employee.workStart.launch(request) },
    developmentCodeHostBinding: repository.developmentCodeHost.binding,
    developmentPurposeRoot,
    adapters: {
      customObserverPrograms: standalone.customObserverPrograms,
      beforeEventObservationWrite: standalone.beforeEventObservationWrite,
      crewStationEvents: standalone.crewStationEvents,
      webhookDispatcher: createWebhookDispatcher,
      webhookTerminalControl: composeMrTerminalControl,
    },
  })
  const workspaceEffects = selectDevelopmentWorkspaceEffectBinding({
    actionWorkspaceEffects: standalone.actionWorkspaceEffects,
  })
  const employeeInput: DaemonDigitalEmployeeInput = {
    applicationWork: openApplicationWork(),
    processFactChanges: NO_PROCESS_FACT_CHANGES,
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    // RFC-671: the case frames' tasks-list topic (the application's role; nothing reads it here).
    tasksList: testRealtimeTopics().tasksList,
    // RFC-526: the task cancellation's presence is the deployment's (standalone: the local file presence).
    content: epoch2RuntimeTestPorts(db).content,
    writerInstallation: { activeGeneration: 2, updatedAt: 0 },
    graphAssist: {
      registry: core.runtimeRegistry,
      getDefaultRuntime: async () => DEFAULT_CONFIG.defaultRuntime,
      binding: composeLocalSystemAgentRunFamilySelection({ appHome: () => appHome }),
    },
    db,
    appHome,
    configuration: { read: async () => DEFAULT_CONFIG },
    log: { info() {}, warn() {} },
    core: {
      daemonActor: core.daemonActor,
      userDirectory: core.identityAccess.userDirectory,
      directAuthority: core.identityAccess.directAuthority,
    },
    resources: tasks.resourceCatalog,
    repository,
    integration,
    taskExecution,
    developmentPurposeRoot,
    workspaceEffects,
    verificationCommands: standalone.verificationCommands,
    repositoryRevisionContent: standalone.repositoryRevisionContent,
    repositoryBaselines: standalone.repositoryBaselines,
    evidenceArtifacts: standalone.evidenceArtifacts,
    graphDevelopmentArtifacts: standalone.graphDevelopmentArtifacts,
    repositoryCandidateEffects: standalone.repositoryCandidateEffects,
    conflictMergeWorkspaceEffects: standalone.conflictMergeWorkspaceEffects,
    adapters: {
      employeePrograms: standalone.employeePrograms,
      employeeInputArtifacts: standalone.employeeInputArtifacts,
      employeeCaseWorkspaceEffects: standalone.employeeCaseWorkspaceEffects,
      programFixtureProcess: standalone.programFixtureProcess,
    },
  }
  const employee = composeDaemonDigitalEmployeeModules(employeeInput)
  const automationInput = {
    db,
    appHome,
    log: employeeInput.log,
    repository,
    integration,
    hostTasks: taskExecution.hostTasks,
    writerCutover: employee.writerCutover,
    developmentPurposeRoot,
    workspaceEffects,
    verificationCommands: standalone.verificationCommands,
    repositoryBaselines: standalone.repositoryBaselines,
    repositoryCandidateEffects: standalone.repositoryCandidateEffects,
    conflictMergeWorkspaceEffects: standalone.conflictMergeWorkspaceEffects,
    evidenceArtifacts: standalone.evidenceArtifacts,
    actionWorkspaceEntries: standalone.actionWorkspaceEntries,
    // RFC-714: mission drives, terminal watches and observations run as the application's work.
    applicationWork: openApplicationWork(),
  }
  return {
    core,
    tasks,
    taskExecution,
    employeeInput,
    employee,
    automationInput,
    automation: composeDaemonDevelopmentAutomationModules(automationInput),
  }
}
