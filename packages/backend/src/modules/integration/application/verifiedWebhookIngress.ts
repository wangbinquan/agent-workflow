// RFC-370: verified transport deliveries use the same admission/publication
// path. Provider parsing and transport authentication belong to inbound adapters.
import { createLogger } from '@/platform/logging/logger'
import type {
  VerifiedWebhookIngressCommands,
  VerifiedWebhookIngressDependencies,
} from './ports/verifiedWebhookIngress'
import { webhookDeliveryOutcome } from './webhookDeliveryOutcome'
import { codeHostEventObservations } from './codeHostEvents'

const log = createLogger('webhook-ingress')

export function createVerifiedWebhookIngress(
  deps: VerifiedWebhookIngressDependencies,
): VerifiedWebhookIngressCommands {
  return Object.freeze({
    async receive(input) {
      const insert = await deps.persistence.accept(input)
      const deliveryId = insert.deliveryId
      deps.wakeTerminalControl(insert.effectId)
      let published: { deliveryCount: number; deliveryIds: readonly string[] }
      try {
        const occurredAt = deps.now()
        const receipts = await Promise.all(
          codeHostEventObservations({
            endpointId: input.endpointId,
            deliveryId,
            event: input.event,
            occurredAt,
          }).map((observation) => deps.events.observe(observation)),
        )
        published = {
          deliveryCount: receipts.reduce((total, receipt) => total + receipt.deliveryCount, 0),
          deliveryIds: receipts.flatMap((receipt) => receipt.deliveryIds),
        }
      } catch (error) {
        // Preserve resend repair: only a newly inserted audit row releases its
        // provider UUID after publication failure; a duplicate keeps its history.
        if (insert.kind === 'inserted') {
          await deps.audit
            .mark({ deliveryId, status: 'failed', reason: 'internal-error' })
            .catch(() => {})
        }
        throw error
      }
      for (const eventDeliveryId of published.deliveryIds) {
        // RFC-712: admitted, so a provider switch drains it; skipped while closed (the row stays pending and the
        // serving application's event-center handle delivers it).
        void deps.work
          .run('event-notify', async () => await deps.events.notify(eventDeliveryId))
          .catch((error: unknown) => {
            log.error('event notification delivery failed', {
              deliveryId,
              eventDeliveryId,
              error: String(error),
            })
          })
      }
      await deps.audit.mark({
        deliveryId,
        ...webhookDeliveryOutcome({
          deliveryCount: published.deliveryCount,
          effectId: insert.effectId,
        }),
      })
      if (insert.kind === 'duplicate') {
        return { deliveryId, status: 'duplicate', attemptCount: insert.attemptCount }
      }
      if (input.event.mrIid !== undefined) {
        // RFC-712: the nudge writes the observer's next run; admitted like the notifications, and no longer an
        // unhandled rejection when it fails.
        void deps.work
          .run('event-notify', async () => await deps.events.nudge())
          .catch((error: unknown) => {
            log.warn('digital employee event observer nudge failed', {
              deliveryId,
              error: String(error),
            })
          })
      }
      const touchedAt = deps.now()
      void deps.work
        .run(
          'webhook-ingress',
          async () => await deps.audit.touchEndpointLastDelivery(input.endpointId, touchedAt),
        )
        .catch(() => {})
      return { deliveryId, status: 'received' }
    },
  } satisfies VerifiedWebhookIngressCommands)
}
