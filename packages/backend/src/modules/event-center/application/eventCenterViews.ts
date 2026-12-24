// RFC-737: what Event Center shows of its rows. A stored delivery carries its lease and its payload digest, a stored
// activation its cursor; the documents below leave them out, so that each field of an answer is stated here once.
import type { EventCenterParticipant } from '../public/participants'
import type { EventDeliveryEnvelope } from '../public/types'
import type { EventCenterService } from './eventCenterService'
import type {
  EventCenterCatalogQueryPort,
  EventCenterOperationsQueryPort,
  EventDeliveryStatusDocument,
  EventRecordAuditDocument,
  ObserverHealthDocument,
} from './ports/eventCenterPorts'

type RowOf<T extends (...args: never[]) => Promise<readonly unknown[]>> = Awaited<
  ReturnType<T>
>[number]

export function deliveryEnvelope(
  delivery: RowOf<EventCenterService['pendingDeliveries']>,
): EventDeliveryEnvelope {
  return {
    deliveryId: delivery.deliveryId,
    eventId: delivery.eventId,
    subscriptionId: delivery.subscriptionId,
    eventTypeRef: delivery.eventTypeRef,
    sourceRef: delivery.sourceRef,
    subject: delivery.subject,
    deliveryClass: delivery.deliveryClass,
    occurredAt: delivery.occurredAt,
    summary: delivery.summary,
    payloadArtifactRef: delivery.payloadArtifactRef,
  }
}

export function deliveryStatusDocument(
  delivery: RowOf<EventCenterService['listDeliveryStatuses']>,
): EventDeliveryStatusDocument {
  return {
    deliveryId: delivery.deliveryId,
    eventId: delivery.eventId,
    subscriptionId: delivery.subscriptionId,
    subscriber: delivery.subscriber,
    eventTypeRef: delivery.eventTypeRef,
    subject: delivery.subject,
    state: delivery.state,
    attemptCount: delivery.attemptCount,
    nextAttemptAt: delivery.nextAttemptAt,
    lastError: delivery.lastError,
    createdAt: delivery.createdAt,
  }
}

export function eventRecordDocument(
  event: Awaited<ReturnType<EventCenterService['listEventRecordPage']>>['items'][number],
): EventRecordAuditDocument {
  return {
    eventId: event.eventId,
    eventTypeRef: event.eventTypeRef,
    sourceRef: event.sourceRef,
    subject: event.subject,
    occurredAt: event.occurredAt,
    observedAt: event.observedAt,
    summary: event.summary,
    payloadArtifactRef: event.payloadArtifactRef,
  }
}

export function observerHealthDocument(
  activation: RowOf<EventCenterService['observerHealth']>,
): ObserverHealthDocument {
  return {
    sourceRef: activation.sourceRef,
    subscriberCount: activation.subscriberCount,
    state: activation.state,
    nextScanAt: activation.nextScanAt,
    lastSuccessAt: activation.lastSuccessAt,
    lastErrorCode: activation.lastErrorCode,
  }
}

/** What the other contexts take part with. */
export function createEventCenterParticipant(
  service: Pick<
    EventCenterService,
    'subscribe' | 'unsubscribe' | 'observe' | 'pendingDeliveries' | 'acceptDelivery'
  >,
): EventCenterParticipant {
  return {
    subscribe: async (input) => await service.subscribe(input),
    unsubscribe: async (subscriptionId) => await service.unsubscribe(subscriptionId),
    observe: async (input) => await service.observe(input),
    pendingDeliveries: async (subscriber, limit) =>
      (await service.pendingDeliveries(subscriber, limit)).map(deliveryEnvelope),
    acceptDelivery: async (deliveryId) => await service.acceptDelivery(deliveryId),
  }
}

/** The catalog and the subscriptions cross to the routes as canonical JSON. */
export function createEventCenterCatalogQueries(
  service: Pick<EventCenterService, 'listCatalog' | 'listSubscriptions' | 'listSubscriptionPage'>,
): EventCenterCatalogQueryPort {
  return {
    catalogJson: async () => JSON.stringify(await service.listCatalog()),
    subscriptionsJson: async (subscriberRef) =>
      JSON.stringify(await service.listSubscriptions(subscriberRef ?? undefined)),
    subscriptionPageJson: async (input) =>
      JSON.stringify(
        await service.listSubscriptionPage({
          page: input.page,
          limit: input.limit,
          ...(input.subscriberRef === null ? {} : { subscriberRef: input.subscriberRef }),
        }),
      ),
  }
}

export function createEventCenterOperationsQueries(
  service: Pick<
    EventCenterService,
    'listDeliveryStatuses' | 'listDeliveryStatusPage' | 'listEventRecordPage' | 'observerHealth'
  >,
): EventCenterOperationsQueryPort {
  return {
    deliveryStatuses: async () =>
      (await service.listDeliveryStatuses()).map(deliveryStatusDocument),
    deliveryStatusPage: async (input) => {
      const page = await service.listDeliveryStatusPage({
        page: input.page,
        limit: input.limit,
        ...(input.state === null ? {} : { state: input.state }),
        ...(input.subscriberRef === null ? {} : { subscriberRef: input.subscriberRef }),
      })
      return { ...page, items: page.items.map(deliveryStatusDocument) }
    },
    eventRecordPage: async (input) => {
      const page = await service.listEventRecordPage({
        page: input.page,
        limit: input.limit,
        ...(input.sourceId === null ? {} : { sourceId: input.sourceId }),
      })
      return { ...page, items: page.items.map(eventRecordDocument) }
    },
    observerHealth: async () => (await service.observerHealth()).map(observerHealthDocument),
  }
}
