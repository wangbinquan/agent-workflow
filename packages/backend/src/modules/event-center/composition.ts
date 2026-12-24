import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { EventCenterService } from './application/eventCenterService'
import {
  createEventCenterCatalogQueries,
  createEventCenterOperationsQueries,
  createEventCenterParticipant,
} from './application/eventCenterViews'
import { joinRoutingDirectories } from './application/routingDirectories'
import {
  createEventResponseDeliveryConsumer,
  createEventResponseRoutingDirectory,
  EventResponseRuleService,
  type TargetLaunchPermissions,
} from './application/eventResponseRules'
import type {
  EmployeeAutomationWorkStartPort,
  EventAutomationDelegatedContextFactory,
  EventDeliveryConsumerPort,
  EventDeliveryRetryLimitsPort,
  EventObserverProgramPort,
  EventRoutingSubscriptionDirectoryPort,
  TaskAutomationWorkStartPort,
} from './composition/required-ports'
import {
  composeCustomEventObserverProgram,
  type CustomObserverProgramFactory,
} from './composition/customObserverProgram'
/** RFC-431: the standalone selection runs custom observer programs on this host. */
export { createLocalCustomObserverProgramFactory } from './composition/localCustomObserverProgram'
import { createCustomEventSourceStore } from './infrastructure/customEventSourceStore'
import { createEventStore } from './infrastructure/eventStore'
import { createEventResponseRuleStore } from './infrastructure/eventResponseRuleStore'
import type { EventAutomationWorkIntentStorePort } from './application/ports/eventAutomationWorkIntentStore'
import type { EventCenterModule } from './application/ports/eventCenterModule'
import { createCommittedEventDeliveryPersistence } from '@/platform/events/committed/deliveryPersistence'

export { runEventCenterCycle } from './application/eventCenterWorker'
// RFC-616: the event history of subjects, offered to process metrics through the platform contract.
export { createProcessSubjectEvents } from './composition/processFacts'
export { createEventAutomationWorkIntentStore } from './infrastructure/eventAutomationWorkIntentStore'
// RFC-370 M2: the hosted observer program receiver (task image) and its
// CrewStation factory, reached by bootstrap through this exact entry.
export { createCrewStationObserverProgramFactory } from './infrastructure/crewstation/observerProgram'
export {
  executeTaskImageObserver,
  TASK_IMAGE_OBSERVER_OPERATIONS,
} from './infrastructure/crewstation/taskImageObserver'
export type { CustomObserverProgramFactory }
/** RFC-436: the HTTP binding is this module's own inbound adapter, mounted by
 * `bootstrap/httpRoutes.ts`. */
export { mountEventCenterRoutes } from './inbound/http/eventCenterRoutes'

export type EventCenterAutomationCapability =
  | Readonly<{ kind: 'observation-only' }>
  | Readonly<{
      kind: 'automation'
      workIntents: EventAutomationWorkIntentStorePort
      delegatedContexts: EventAutomationDelegatedContextFactory
      taskWorkStart: TaskAutomationWorkStartPort
      employeeWorkStart: EmployeeAutomationWorkStartPort
    }>

export interface ComposeEventCenterOptions {
  /** RFC-431: `null` (standalone) — the observation transaction runs without a pre-write check. */
  readonly beforeObservationWrite?: ((tx: PersistenceDb) => Promise<void>) | null
  readonly db: PersistenceDb
  readonly typePackageDescriptorJsons: readonly string[]
  /**
   * RFC-317 T30: the permission a rule's author needs for each kind of work the rule may start. The words belong to the
   * contexts that own the work, so the assembly states them (RFC-737: there is no built-in table to fall back to).
   */
  readonly targetLaunchPermissions: TargetLaunchPermissions
  /** RFC-522: the deployment states the observer program and the custom observer program factory. */
  readonly observer: EventObserverProgramPort
  readonly customObserverPrograms: CustomObserverProgramFactory
  /** The selectors other contexts keep; the response rules of this context are always asked first. */
  readonly routingSubscriptions: EventRoutingSubscriptionDirectoryPort
  /** Who takes deliveries beside the response rules. */
  readonly deliveryConsumers: readonly EventDeliveryConsumerPort[]
  readonly deliveryRetryLimits: EventDeliveryRetryLimitsPort
  readonly automation: EventCenterAutomationCapability
  readonly now?: () => number
  readonly id?: () => string
  readonly workerId?: string
  readonly observerLeaseMs?: number
  readonly deliveryLeaseMs?: number
}

export function composeEventCenter(options: ComposeEventCenterOptions): EventCenterModule {
  const { db } = options
  const eventStore = createEventStore(db, options.beforeObservationWrite)
  const customSources = createCustomEventSourceStore(db)
  const responseRuleStore = createEventResponseRuleStore(db)
  const committedEvents = createCommittedEventDeliveryPersistence(db)
  const responseRules = new EventResponseRuleService({
    rules: responseRuleStore,
    events: eventStore,
    targetLaunchPermissions: options.targetLaunchPermissions,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.id === undefined ? {} : { id: options.id }),
  })
  const service = new EventCenterService({
    store: eventStore,
    customSources,
    typePackageDescriptorJsons: options.typePackageDescriptorJsons,
    observer: options.observer,
    customObserver: composeCustomEventObserverProgram({
      store: customSources,
      programs: options.customObserverPrograms,
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
    routingSubscriptions: joinRoutingDirectories([
      createEventResponseRoutingDirectory(responseRuleStore),
      options.routingSubscriptions,
    ]),
    deliveryConsumers: [
      ...(options.automation.kind === 'observation-only'
        ? []
        : [
            createEventResponseDeliveryConsumer({
              workIntents: options.automation.workIntents,
              delegatedContexts: options.automation.delegatedContexts,
              taskWorkStart: options.automation.taskWorkStart,
              employeeWorkStart: options.automation.employeeWorkStart,
              ...(options.now === undefined ? {} : { now: options.now }),
            }),
          ]),
      ...options.deliveryConsumers,
    ],
    deliveryRetryLimits: options.deliveryRetryLimits,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.workerId === undefined ? {} : { workerId: options.workerId }),
    ...(options.observerLeaseMs === undefined ? {} : { observerLeaseMs: options.observerLeaseMs }),
    ...(options.deliveryLeaseMs === undefined ? {} : { deliveryLeaseMs: options.deliveryLeaseMs }),
  })
  const participant = createEventCenterParticipant(service)

  let initialization: Promise<void> | undefined
  return {
    // RFC-379: composing reads and writes nothing. The daemon registers the catalog as a start-up step of its own.
    initialize: () => (initialization ??= service.initialize()),
    commands: { observe: participant.observe },
    participant,
    observerControl: { nudgeSource: async (sourceRef) => await service.nudgeSource(sourceRef) },
    queries: {
      catalog: createEventCenterCatalogQueries(service),
      operations: createEventCenterOperationsQueries(service),
    },
    customSources: {
      commands: {
        create: (input, ownerUserId) => service.createCustomSource(input, ownerUserId),
        update: (id, input) => service.updateCustomSource(id, input),
        validate: (id) => service.validateCustomSource(id),
        publish: (id, actorUserId) => service.publishCustomSource(id, actorUserId),
        retire: (id) => service.retireCustomSource(id),
      },
      queries: {
        list: () => service.listCustomSources(),
        get: (id) => service.getCustomSource(id),
      },
    },
    responseRules: {
      commands: {
        create: (input, principal) => responseRules.create(input, principal),
        update: (id, input, principal) => responseRules.update(id, input, principal),
        remove: (id, principal) => responseRules.remove(id, principal),
      },
      queries: {
        list: () => responseRules.list(),
        get: (id) => responseRules.get(id),
      },
    },
    worker: {
      runOneDueObserver: () => service.runOneDueObserver(),
      runOneNotification: (deliveryId) => service.runOneNotification(deliveryId),
    },
    committedEvents: {
      queries: { deliveryPage: async (input) => await committedEvents.deliveryPage(input) },
      commands: { retry: async (input) => await committedEvents.retry(input) },
    },
  }
}
