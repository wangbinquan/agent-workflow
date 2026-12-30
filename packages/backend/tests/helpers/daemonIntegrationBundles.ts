// RFC-381: passive bundle fixtures keep the database/provider real; unused outbound effects fail explicitly.
import { uncheckedRounds } from './jobOutcomes'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createTaskReviewMutationQueue } from '@/modules/task-execution/infrastructure/reviewMutationQueue'
import { testRealtimeTopics } from './realtimeTopics'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { composeDaemonScheduledTaskModules } from '@/bootstrap/daemonModules/scheduledTasks'
import { composeDaemonIntegrationModules } from '@/bootstrap/daemonModules/integration'
import { composeDaemonFusionModules } from '@/bootstrap/daemonModules/fusion'
import { createEventAutomationDelegatedContextBinding } from '@/modules/identity-access/composition'
import { composeMemoryCatalogOperations } from '@/modules/memory/infrastructure/memoryCatalogOperations'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import { composeDevelopmentPurposeRoot } from '@/bootstrap/developmentPurposeRoot'
import { standaloneSelections } from '@/bootstrap/standalone'
import { taskExecutionResourceBinding } from './integrationTriggerResourceBinding'
import {
  TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  TEST_RESOURCE_SCOPE_AUTHORIZATION,
} from './resourceScopeAuthority'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/composition/skillContentBinding'
import { createTaskExecutionTestModule } from './taskExecutionModule'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { QUIET_REVALIDATION } from './webSocketRevalidation'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeTestIdentityAccess } from './identityAccessRuntime'
import { createWebhookDispatcher } from '@/modules/integration/composition/webhookDispatch'
import type { WebhookDispatcher } from '@/modules/integration/application/ports/webhookDispatcher'
import { composeMrTerminalControl } from '@/modules/integration/composition/webhookTerminalControl'

type IntegrationInput = Parameters<typeof composeDaemonIntegrationModules>[0]
export function integrationBundleFixture(
  db: PersistenceDb,
  appHome: string,
  overrides: Partial<
    Pick<
      IntegrationInput,
      | 'runtimeRegistry'
      | 'reviewMutationQueue'
      | 'workspaceMaintenance'
      | 'adapters'
      | 'taskExecutions'
      // RFC-534: the session's terminal workspace prune policy (never, unless a case exercises reclamation).
      | 'terminalWorkspacePrune'
    >
  > = {},
) {
  const configuration = composeApplicationConfigurationBinding({
    kind: 'file',
    configPath: `${appHome}/config.json`,
  })

  const standalone = standaloneSelections({ appHome })
  const scheduledTaskModules = composeDaemonScheduledTaskModules({
    accounts: createAccountDirectoryReads,
    revalidation: QUIET_REVALIDATION,
    realtime: testRealtimeTopics().scheduledTasks,
    db,
    assertAgentIntegrity: async () => {},
  })
  const identityAccess = Object.freeze({
    ...composeTestIdentityAccess(db),
    integrationTriggerResources:
      scheduledTaskModules.scheduledTaskRuntime.integrationTriggerResources,
    taskExecutionResources: taskExecutionResourceBinding(db),
  })
  // The bundle keeps its dispatcher to itself; a case delivers through the one it composed.
  let webhookDispatcher: WebhookDispatcher | undefined
  const integrationModules = composeDaemonIntegrationModules({
    db,
    terminalControlRounds: uncheckedRounds(),
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    secretBox: createSecretBoxFromKey(Buffer.alloc(32, 17)),
    configuration: configuration.queries,
    scheduledTaskRuntime: scheduledTaskModules.scheduledTaskRuntime,
    identityAccess,
    bindEventAutomationContexts: createEventAutomationDelegatedContextBinding,
    runtimeRegistry: createTaskExecutionTestModule().runtimeRegistry,
    // RFC-711: a separate application's review mutation queue, as the separate module above.
    reviewMutationQueue: createTaskReviewMutationQueue(),
    workspaceMaintenance: { finalizeClaimedWorkspace: async () => {} },
    taskExecutions: {
      launch: async () => {
        throw new Error('unexpected test task launch')
      },
      cancel: async () => {},
    },
    digitalEmployeeWorkStart: {
      launch: async () => {
        throw new Error('unexpected test employee launch')
      },
    },
    // These tests never execute an external code-host observer.
    developmentCodeHostBinding: {} as IntegrationInput['developmentCodeHostBinding'],
    // RFC-431: the bundle receives the standalone profile's selections.
    developmentPurposeRoot: composeDevelopmentPurposeRoot({
      selection: standalone.developmentPurposes,
      evidenceArtifacts: standalone.evidenceArtifacts,
    }),
    adapters: {
      customObserverPrograms: standalone.customObserverPrograms,
      beforeEventObservationWrite: standalone.beforeEventObservationWrite,
      crewStationEvents: standalone.crewStationEvents,
      webhookDispatcher: (dependencies) =>
        (webhookDispatcher = createWebhookDispatcher(dependencies)),
      webhookTerminalControl: composeMrTerminalControl,
    },
    ...overrides,
  })
  if (webhookDispatcher === undefined) throw new Error('the bundle composed no webhook dispatcher')
  const fusionModules = composeDaemonFusionModules({
    db,
    // RFC-525: the standalone deployment's content binding (what the standalone daemon passes).
    skillContent: createFileSkillContentBinding(db, appHome),
    memories: composeMemoryCatalogOperations({
      accounts: createAccountDirectoryReads,
      realtime: testRealtimeTopics().memories,
      db,
      contexts: identityAccess.contexts,
      authorization: TEST_RESOURCE_SCOPE_AUTHORIZATION,
      repositoryScopes: TEST_REPOSITORY_SCOPE_AUTHORIZATION,
    }),
    tasks: {
      launch: async () => {
        throw new Error('unexpected test fusion launch')
      },
      load: async () => null,
      collect: async () => null,
      release: async () => {},
      cancel: async () => {},
    },
  })
  return {
    scheduledTaskModules,
    integrationModules,
    webhookDispatcher,
    fusionModules,
    identityAccess,
    configuration,
  }
}
