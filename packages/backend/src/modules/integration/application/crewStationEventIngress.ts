// RFC-370 H8 / v3 V8 — hosted code-host event ingress.
//
// `receive` makes a CrewStation delivery durable before it is acknowledged.
// `runPending` then works through the frozen targets one at a time: a target's
// channel and its endpoint decide whether the event is admitted through the
// same verified-delivery fact as a direct webhook, and an admitted target
// publishes its two observations and finalizes its delivery with the shared
// outcome. A failing target is retried later without holding back the others;
// RFC-747: until then it is reported as not received, like a webhook that one
// machine cannot take in.
import type {
  EventObservationInput,
  EventObservationReceipt,
} from '@/modules/event-center/public/types'
import { MAX_PIECES_PER_JOB } from '@/platform/background/jobOutcomes'
import { ConflictError, DomainError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import type {
  CrewStationEventInboxPort,
  CrewStationInboundDelivery,
  CrewStationPendingTarget,
  CrewStationTargetDecision,
} from './ports/crewStationEventInbox'
import { webhookDeliveryOutcome } from './webhookDeliveryOutcome'
import { codeHostEventObservations } from './codeHostEvents'
import { eventDeliveryName, type UnreceivedWebhookDeliveries } from './unreceivedDeliveries'

const log = createLogger('crewstation-events')

export interface CrewStationEventPublisher {
  observe(input: EventObservationInput): Promise<EventObservationReceipt>
  wakeTerminalControl(effectId: string | null): void
}

/** What one frozen target becomes; the decision is the same on every retry. */
export function decideCrewStationTarget(
  target: CrewStationPendingTarget,
): CrewStationTargetDecision {
  const endpointId = target.endpointId
  if (target.endpoint === null)
    return { kind: 'close', stage: 'source-deleted', reason: 'Frozen logical endpoint was deleted' }
  if (!target.endpoint.enabled || target.endpoint.provider !== target.provider)
    return {
      kind: 'close',
      stage: 'rejected',
      reason: 'Frozen logical endpoint is disabled or changed provider',
    }
  const normalized = target.normalized
  if (!normalized.ok)
    return {
      kind: 'close',
      stage: normalized.reason === 'unsupported-event' ? 'ignored' : 'rejected',
      reason: normalized.detail,
    }
  if (target.channel === 'shadow')
    return {
      kind: 'close',
      stage: 'shadow',
      reason: `normalized:${normalized.event.eventType}; no business admission`,
    }
  const event = normalized.event
  return {
    kind: 'admit',
    delivery: { ...target.delivery, endpointId, event },
    observations: (deliveryId) =>
      codeHostEventObservations({ endpointId, deliveryId, event, occurredAt: target.occurredAt }),
  }
}

/** One pass over the targets that are due. */
export interface CrewStationEventPass extends UnreceivedWebhookDeliveries {
  /** How many targets it worked on. */
  readonly worked: number
}

export interface CrewStationEventIngressCommands {
  receive(delivery: CrewStationInboundDelivery): Promise<void>
  runPending(publisher: CrewStationEventPublisher, limit?: number): Promise<CrewStationEventPass>
}

export function createCrewStationEventIngress(deps: {
  readonly inbox: CrewStationEventInboxPort
}): CrewStationEventIngressCommands {
  const processTarget = async (targetId: string, publisher: CrewStationEventPublisher) => {
    const admitted = await deps.inbox.admit(targetId, decideCrewStationTarget)
    if (admitted === null) return
    publisher.wakeTerminalControl(admitted.effectId)
    for (const [index, observation] of admitted.observations.entries()) {
      if (admitted.published.includes(index)) continue
      // observe is idempotent by the observation's dedupe key: a crash after it
      // commits and before the receipt below is repaired by that same key.
      const receipt = await publisher.observe(observation)
      await deps.inbox.recordPublication({
        targetId,
        index,
        receipt,
        finalize: (receipts, effectId) =>
          webhookDeliveryOutcome({
            deliveryCount: receipts.reduce((total, entry) => total + entry.deliveryCount, 0),
            effectId,
          }),
      })
    }
  }
  return Object.freeze({
    async receive(delivery: CrewStationInboundDelivery) {
      const outcome = await deps.inbox.record(delivery)
      if (outcome.kind === 'conflict')
        throw new ConflictError(
          'event-identity-content-conflict',
          'this delivery or event was already received with different content',
        )
      if (outcome.kind === 'unroutable')
        throw new DomainError(outcome.code, outcome.code, outcome.category)
    },
    async runPending(publisher: CrewStationEventPublisher, limit = 32) {
      const due = await deps.inbox.due(Math.max(1, Math.min(limit, 100)))
      const failures = new Map<string, unknown>()
      for (const targetId of due) {
        try {
          await processTarget(targetId, publisher)
        } catch (error) {
          const message = error instanceof Error ? error.message : 'event-worker-error'
          // The deferral runs under the execution fence too: an instance that
          // lost authority neither records an error nor retires another's work.
          await deps.inbox.defer(targetId, message.slice(0, 2000))
          failures.set(targetId, error)
          log.warn('an event could not be taken in; it is tried again', {
            targetId,
            error: message,
          })
        }
      }
      const failed: { readonly delivery: string; readonly error: unknown }[] = []
      const open: string[] = []
      for (const target of await deps.inbox.retrying(MAX_PIECES_PER_JOB)) {
        const delivery = eventDeliveryName(target.endpoint, new Date(target.arrivedAt))
        if (failures.has(target.targetId))
          failed.push({ delivery, error: failures.get(target.targetId) })
        else open.push(delivery)
      }
      return { worked: due.length, failed, open }
    },
  })
}
