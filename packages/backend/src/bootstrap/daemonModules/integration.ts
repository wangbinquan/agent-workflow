import { taskSourceRegistration } from '@agent-workflow/shared'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { DeploymentSelections } from '../deploymentProfile'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createMissionCodeHostEventContinuation } from '@/modules/development-automation/composition'
import { developmentEmployeeTypePackage } from '@/modules/development-automation/composition/employeeTypePackage'
import { graphEmployeeTypePackage } from '@/modules/development-automation/composition/graphDevelopment'
import { createEmployeeAutomationWorkStartProvider } from '@/modules/digital-employee/composition'
import type { TerminalWorkspacePrunePolicy } from '@/modules/task-execution/public/types'
import { digitalEmployeeLifecycleEventCatalogJson } from '@/modules/digital-employee/public/events'
import { collaborationCommittedEventCatalogJson } from '@/modules/collaboration/public/events'
import { createTaskMembershipProbe } from '@/modules/collaboration/composition'
import {
  composeEventCenter,
  createEventAutomationWorkIntentStore,
  createProcessSubjectEvents,
} from '@/modules/event-center/composition'
import {
  createCodeHostWebhookDeliveryConsumer,
  createCodeHostWebhookRoutingDirectory,
  createWebhookTriggerValidation,
} from '@/modules/integration/composition'
import { createDevelopmentAdapterDefinitionRows } from '@/modules/development-automation/composition/developmentAdapterDefinitionRows'
import { composeSelectedApprovalGatewayRunnerFor } from '@/modules/integration/composition/approvalGateway'
import { composeDevelopmentEmployeeEventObserver } from '@/modules/integration/composition/digitalEmployeeEventObserver'
import { composeDevelopmentToolConnectionCatalog } from '@/modules/integration/composition/digitalEmployeeToolConnections'
import { createForeignResourceGrantRows } from '@/modules/resource-catalog/composition/foreignResourceGrantRows'
import {
  composeWebhookDispatchCore,
  composeWebhookTriggerServiceDependenciesFor,
  createWebhookDispatchExecutionRuntime,
} from '@/modules/integration/composition/webhookDispatch'
import { composeWebhookDeliveryPersistenceFor } from '@/modules/integration/composition/webhookDelivery'
import { composeWebhookEndpointServiceDependencies } from '@/modules/integration/composition/webhookEndpoints'
import { composeWebhookDeliveryRuntimeFor } from '@/modules/integration/composition/webhookIngress'
import type { composeMrTerminalControl } from '@/modules/integration/composition/webhookTerminalControl'
import { createCrewStationEventSources } from '@/modules/integration/composition/crewstationEvents'
import { codeHostEventCatalogJson } from '@/modules/integration/public/events'
import { createWebhookCachedRepositoryLookup } from '@/modules/source-control/composition'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import { createTaskTriggerQueries } from '@/modules/task-execution/composition'
import {
  composeTaskSourceTermination,
  finalizeKeepingClaim,
} from '@/modules/task-execution/composition/sourceTermination'
import { createTaskAutomationWorkStartProvider } from '@/modules/task-execution/composition/taskRouteLaunch'
import { taskLifecycleEventCatalogJson } from '@/modules/task-execution/public/events'
import type { TaskWorkspaceFinalizationCommand } from '@/modules/task-execution/public/commands'
import type { createWebhookDispatcher } from '@/modules/integration/composition/webhookDispatch'
import { type WebhookDispatchDeps } from '@/modules/integration/composition/webhookDispatch'
import { createLogger } from '@/platform/logging/logger'
import type { DaemonScheduledTaskModules } from './scheduledTasks'

const log = createLogger('daemon-integration')

type EventAutomationContexts = Parameters<
  typeof createTaskAutomationWorkStartProvider
>[0]['contexts'] &
  Parameters<typeof createEmployeeAutomationWorkStartProvider>[0]['contexts'] & {
    readonly factory: Extract<
      Parameters<typeof composeEventCenter>[0]['automation'],
      { readonly kind: 'automation' }
    >['delegatedContexts']
  }

export function composeDaemonIntegrationModules(input: {
  readonly db: PersistenceDb
  readonly secretBox: SecretBox
  /** RFC-534: the session's terminal workspace prune policy (source termination's cancel claims the workspace with it). */
  readonly terminalWorkspacePrune: TerminalWorkspacePrunePolicy
  readonly configuration: ApplicationConfigurationQueries
  readonly scheduledTaskRuntime: DaemonScheduledTaskModules['scheduledTaskRuntime']
  readonly identityAccess: WebhookDispatchDeps['identityAccess']
  // Keep the IA composition import in the roots; this bundle owns the single binding instance.
  readonly bindEventAutomationContexts: (
    delegatedRequests: WebhookDispatchDeps['identityAccess']['delegatedRequests'],
  ) => EventAutomationContexts
  /** RFC-747: where the MR terminal control says how its rounds end. */
  readonly terminalControlRounds: Parameters<typeof composeMrTerminalControl>[0]['rounds']
  // RFC-530: required at the participant too (no process-level registry to fall back to).
  readonly runtimeRegistry: Parameters<typeof composeTaskSourceTermination>[0]['runtimeRegistry']
  /** RFC-711 (RFC-294 S20): the application's review mutation queue (Task Execution's). */
  readonly reviewMutationQueue: Parameters<
    typeof composeTaskSourceTermination
  >[0]['reviewMutationQueue']
  /** RFC-724: Task Execution's claim finalization (the MR terminal control's no-driver path). */
  readonly workspaceMaintenance: TaskWorkspaceFinalizationCommand
  readonly taskExecutions: Parameters<
    typeof createWebhookDispatchExecutionRuntime
  >[0]['taskExecutions']
  readonly digitalEmployeeWorkStart: Parameters<
    typeof createWebhookDispatchExecutionRuntime
  >[0]['digitalEmployeeWorkStart']
  /** RFC-471: the repository → code-host binding integration composed for development delivery. */
  readonly developmentCodeHostBinding: Parameters<
    typeof composeDevelopmentEmployeeEventObserver
  >[0]['binding']
  readonly developmentPurposeRoot: {
    readonly approval: Parameters<typeof composeSelectedApprovalGatewayRunnerFor>[1]
  }
  // RFC-431: the observer programs and the observation write hook are the deployment's selections.
  // RFC-433: the CrewStation event ingress is a hosted-only capability (standalone states null).
  readonly adapters: Pick<
    DeploymentSelections,
    'customObserverPrograms' | 'beforeEventObservationWrite' | 'crewStationEvents'
  > & {
    /** The two factories a test may replace; the application names the real ones otherwise. */
    readonly webhookDispatcher: typeof createWebhookDispatcher
    readonly webhookTerminalControl: typeof composeMrTerminalControl
  }
}) {
  const webhookTerminalControl = input.adapters.webhookTerminalControl({
    db: input.db,
    taskTermination: composeTaskSourceTermination({
      db: input.db,
      runtimeRegistry: input.runtimeRegistry,
      reviewMutationQueue: input.reviewMutationQueue,
      finalizeWithoutDriver: finalizeKeepingClaim(input.workspaceMaintenance, log),
      terminalWorkspacePrune: input.terminalWorkspacePrune,
    }),
    rounds: input.terminalControlRounds,
  })
  // RFC-565: Task Execution's trigger read, built once on the root db for the dispatch persistence and the delivery read
  // model (they used to build it from their own handle on every call).
  const taskTriggers = createTaskTriggerQueries(input.db)
  // RFC-638: the webhook repository lookup reads source-control's `cached_repos` and unseals there; integration keeps the rules.
  const dispatchCore = composeWebhookDispatchCore(
    input.db,
    createWebhookCachedRepositoryLookup({ db: input.db, secretBox: input.secretBox }),
    input.scheduledTaskRuntime.operations,
    taskTriggers,
  )
  const webhookDeliveryPersistence = composeWebhookDeliveryPersistenceFor(input.db)
  const webhookDispatcher = input.adapters.webhookDispatcher({
    ...dispatchCore,
    identityAccess: input.identityAccess,
    getDefaultRuntime: async () => (await input.configuration.read()).defaultRuntime,
    terminalControl: webhookTerminalControl,
    ...createWebhookDispatchExecutionRuntime({
      taskExecutions: input.taskExecutions,
      digitalEmployeeWorkStart: input.digitalEmployeeWorkStart,
    }),
  })
  const eventAutomationWorkIntents = createEventAutomationWorkIntentStore(input.db)
  const eventAutomationContexts = input.bindEventAutomationContexts(
    input.identityAccess.delegatedRequests,
  )
  const taskAutomationWorkStart = createTaskAutomationWorkStartProvider({
    db: input.db,
    origins: eventAutomationWorkIntents,
    contexts: eventAutomationContexts,
    resources: input.identityAccess.taskExecutionResources,
    launch: (request) => input.taskExecutions.launch(request),
  })
  const employeeAutomationWorkStart = createEmployeeAutomationWorkStartProvider({
    db: input.db,
    origins: eventAutomationWorkIntents,
    contexts: eventAutomationContexts,
    launchWork: (request) => input.digitalEmployeeWorkStart.launch(request),
  })
  const developmentApprovalGateway = composeSelectedApprovalGatewayRunnerFor(
    input.db,
    input.developmentPurposeRoot.approval,
    createDevelopmentAdapterDefinitionRows,
  )
  const missionEventContinuation = createMissionCodeHostEventContinuation(input.db)
  const eventCenter = composeEventCenter({
    db: input.db,
    beforeObservationWrite: input.adapters.beforeEventObservationWrite,
    customObserverPrograms: input.adapters.customObserverPrograms,
    typePackageDescriptorJsons: [
      developmentEmployeeTypePackage.descriptorJson,
      graphEmployeeTypePackage.descriptorJson,
      codeHostEventCatalogJson,
      taskLifecycleEventCatalogJson,
      collaborationCommittedEventCatalogJson,
      digitalEmployeeLifecycleEventCatalogJson,
    ],
    // RFC-317 T30: a rule that starts a digital employee asks for the permission starting one takes; the task kinds ask
    // for nothing beyond editing rules.
    targetLaunchPermissions: {
      workflow: null,
      agent: null,
      workgroup: null,
      'digital-employee': taskSourceRegistration('digital-employee').creation.requiredPermission,
    },
    observer: composeDevelopmentEmployeeEventObserver({
      binding: input.developmentCodeHostBinding,
      gateway: developmentApprovalGateway,
    }),
    routingSubscriptions: createCodeHostWebhookRoutingDirectory(input.db, missionEventContinuation),
    automation: {
      kind: 'automation',
      workIntents: eventAutomationWorkIntents,
      delegatedContexts: eventAutomationContexts.factory,
      taskWorkStart: taskAutomationWorkStart,
      employeeWorkStart: employeeAutomationWorkStart,
    },
    deliveryConsumers: [
      createCodeHostWebhookDeliveryConsumer(input.db, webhookDispatcher, missionEventContinuation),
    ],
    deliveryRetryLimits: { current: () => input.configuration.read() },
  })
  // RFC-657: the delivery detail's membership probe is Collaboration's, built on the same root db.
  const webhookDeliveryRuntime = composeWebhookDeliveryRuntimeFor(
    input.db,
    taskTriggers,
    createTaskMembershipProbe(input.db),
  )
  return Object.freeze({
    webhookTerminalControl,
    webhookDeliveryPersistence,
    webhookDeliveryRuntime,
    webhookIngressPersistence: webhookDeliveryRuntime,
    webhookEndpointService: composeWebhookEndpointServiceDependencies(input),
    webhookTriggerService: composeWebhookTriggerServiceDependenciesFor(
      input.db,
      createWebhookTriggerValidation(input.scheduledTaskRuntime.operations, input.configuration),
      taskTriggers,
    ),
    eventAutomationWorkIntents,
    eventAutomationContexts,
    taskAutomationWorkStart,
    employeeAutomationWorkStart,
    eventCenter,
    developmentApprovalGateway,
    // RFC-660: the adapter grantees are Resource Catalog's grant rows on the same handle.
    // RFC-680: the adapter rows are development automation's definition rows.
    developmentToolConnections: composeDevelopmentToolConnectionCatalog(
      input.db,
      createForeignResourceGrantRows(input.db),
      createDevelopmentAdapterDefinitionRows,
    ),
    crewStationEvents: input.adapters.crewStationEvents,
    // RFC-739: what the event center empties before each of its cycles.
    eventSources: createCrewStationEventSources(input.adapters.crewStationEvents, {
      observe: (observation) => eventCenter.commands.observe(observation),
      wakeTerminalControl: (effectId) => webhookTerminalControl.wake(effectId),
    }),
    // RFC-616: the event history of subjects, offered to process metrics.
    processSubjectEvents: createProcessSubjectEvents(input.db),
  })
}
export type DaemonIntegrationModules = ReturnType<typeof composeDaemonIntegrationModules>
