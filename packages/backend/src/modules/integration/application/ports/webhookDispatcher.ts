// RFC-257 — provider-neutral dispatcher contract.
// RFC-437：自 services/webhook/dispatcherTypes.ts 迁入 integration 的 application/ports。
import type { WebhookEndpointRecord } from './webhookDispatchPersistence'
import type { TriggerContext } from '@agent-workflow/shared'

export type WebhookEndpointRow = WebhookEndpointRecord

export interface WebhookSubscriptionDispatchInput {
  readonly deliveryId: string
  readonly eventDeliveryId: string
  readonly eventSubscriptionId: string
  readonly triggerId: string
  readonly triggerContext: TriggerContext
}

export interface WebhookDispatcher {
  /**
   * Event Center consumer entrypoint. One durable delivery names exactly one
   * matched response rule, so this method must never rescan or fan out to the
   * other rules on the endpoint.
   */
  dispatchSubscription(input: WebhookSubscriptionDispatchInput): Promise<void>
}
