// RFC-349 — provider-neutral webhook delivery application facade. Database
// mechanics live in this module's infrastructure; ingress and recovery
// receive this explicit Promise port from bootstrap composition.
// RFC-437：自 services/webhook/deliveryStore.ts 迁入 integration application。
import type {
  WebhookDeliveryInsertInput,
  WebhookDeliveryInsertReceipt,
  WebhookDeliveryPersistencePort,
} from './ports/webhookDeliveryPersistence'

export type InsertDeliveryInput = WebhookDeliveryInsertInput
export type InsertDeliveryResult = WebhookDeliveryInsertReceipt

export function insertDelivery(
  persistence: WebhookDeliveryPersistencePort,
  input: InsertDeliveryInput,
): Promise<InsertDeliveryResult> {
  return persistence.insert(input)
}

export function recoverInterruptedDeliveries(
  persistence: WebhookDeliveryPersistencePort,
): Promise<number> {
  return persistence.recoverInterrupted()
}
