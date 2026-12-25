// RFC-349 — provider-neutral webhook delivery application facade. Database
// mechanics live in this module's infrastructure; ingress and recovery
// receive this explicit Promise port from bootstrap composition.
// RFC-437：自 services/webhook/deliveryStore.ts 迁入 integration application。
import type { Logger } from '@/platform/logging/logger'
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

/** Deliveries an earlier daemon was still working on when it ended. */
export async function recoverInterruptedDeliveries(
  persistence: Pick<WebhookDeliveryPersistencePort, 'recoverInterrupted'>,
  log: Pick<Logger, 'info'>,
): Promise<number> {
  const count = await persistence.recoverInterrupted()
  if (count > 0) log.info('webhook deliveries marked interrupted', { count })
  return count
}
