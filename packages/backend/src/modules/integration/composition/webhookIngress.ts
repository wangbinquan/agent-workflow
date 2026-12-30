import type { CrewStationEventIngress } from './crewstationEvents'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { WebhookIngressEventCenter } from '../application/ports/webhookIngressEventCenter'
import type { VerifiedWebhookIngressDependencies } from '../application/ports/verifiedWebhookIngress'
import { createCodeHostWebhookReceiver } from '../application/receiveCodeHostWebhook'
import {
  createWebhookDeliveryReplay,
  type WebhookDeliveryReplay,
} from '../application/replayWebhookDelivery'
import {
  createWebhookRateLimiters,
  type WebhookRateLimiters,
} from '../application/webhookRateLimiter'
import { createVerifiedWebhookIngress } from '../application/verifiedWebhookIngress'
import type { TaskTriggerQueries } from '@/modules/task-execution/public/queries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { WebhookDeliveryRuntime } from '../application/ports/webhookDeliveryRuntime'
import type { WebhookDeliveryTaskMembership } from '../application/ports/webhookDeliveryQueries'
import type { WebhookIngressPersistence } from '../application/ports/webhookIngressPersistence'
import { createVerifiedWebhookDeliveryPersistence } from '../infrastructure/verifiedWebhookDeliveryPersistence'
import { createWebhookDeliveryPersistence } from '../infrastructure/webhookDeliveryPersistence'
import { createWebhookDeliveryQueries } from '../infrastructure/webhookDeliveryQueries'
import { createWebhookEndpointAdministration } from '../infrastructure/webhookEndpointAdministration'
import type { MrTerminalControl } from '../application/ports/mrTerminalControl'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { WebhookDeliverySpool } from '../application/ports/webhookDeliverySpool'
import { createWebhookSpoolReplay } from '../application/webhookSpoolReplay'
export { runWebhookSpoolReplayRound } from '../application/webhookSpoolReplay'
import { createLocalWebhookDeliverySpool } from '../infrastructure/local/webhookDeliverySpool'

/** RFC-712: the host-level webhook spool under the application home (the switch's source and candidate share it). */
export function composeLocalWebhookDeliverySpool(appHome: string): WebhookDeliverySpool {
  return createLocalWebhookDeliverySpool(appHome)
}

export function composeWebhookIngressPersistence(
  persistence: WebhookIngressPersistence,
): WebhookIngressPersistence {
  return persistence
}

/** RFC-359 W4-D2：端点管理 / 投递持久化 / 已验证投递接收都是中立实现，两个 provider 装同一份。 */
export function composeWebhookIngressPersistenceFor(db: PersistenceDb): WebhookIngressPersistence {
  const verified = createVerifiedWebhookDeliveryPersistence(db)
  return composeWebhookIngressPersistence({
    endpoints: createWebhookEndpointAdministration(db),
    deliveries: createWebhookDeliveryPersistence(db),
    acceptVerifiedDelivery: (input) => verified.accept(input),
  })
}

/**
 * RFC-565: the delivery read model takes Task Execution's trigger read (bootstrap builds it on the same root db);
 * RFC-657: and Collaboration's task membership read, built the same way.
 */
export function composeWebhookDeliveryRuntimeFor(
  db: PersistenceDb,
  taskTriggers: Pick<TaskTriggerQueries, 'terminalWorkspaces'>,
  members: WebhookDeliveryTaskMembership,
): WebhookDeliveryRuntime {
  const ingress = composeWebhookIngressPersistenceFor(db)
  return Object.freeze({
    ...ingress,
    queries: createWebhookDeliveryQueries(db, taskTriggers, members),
  })
}

/** What a received or replayed delivery tells the event center. */
function deliveryEvents(eventCenter: WebhookIngressEventCenter) {
  return {
    observe: (observation) => eventCenter.commands.observe(observation),
    notify: (deliveryId) => eventCenter.worker.runOneNotification(deliveryId),
    nudge: () => eventCenter.observerControl.nudgeSource({ id: 'code-host.activity', revision: 1 }),
  } satisfies VerifiedWebhookIngressDependencies['events']
}

interface WebhookIngressTransportInput {
  readonly webhookIngressPersistence: WebhookIngressPersistence
  /** RFC-527: the deployment's selection, given explicitly; standalone states `null`. */
  readonly crewStationEvents: CrewStationEventIngress | null
  readonly secretBox: SecretBox
  readonly digitalEmployeeEventCenter: WebhookIngressEventCenter
  readonly webhookTerminalControl: Pick<MrTerminalControl, 'wake'>
  /** RFC-437：入站接收的限流器；缺省按两档默认速率新建（用例注入假时钟时传入）。 */
  readonly limiters?: WebhookRateLimiters
  /** RFC-712: the application's work admission — the recording and its detached effects run through it. */
  readonly work: ApplicationWork
  /** RFC-712: where a verified delivery waits while the admission is closed. */
  readonly spool: WebhookDeliverySpool
}

/** RFC-437：直接入口的两件——已验证投递的接收，和它前面的入站接收用例。 */
function composeDirectIngress(input: WebhookIngressTransportInput) {
  const verifiedIngress = createVerifiedWebhookIngress({
    persistence: {
      accept: (command) => input.webhookIngressPersistence.acceptVerifiedDelivery(command),
    },
    audit: input.webhookIngressPersistence.deliveries,
    events: deliveryEvents(input.digitalEmployeeEventCenter),
    wakeTerminalControl: (effectId) => input.webhookTerminalControl.wake(effectId),
    now: () => Date.now(),
    work: input.work,
  })
  const receiver = createCodeHostWebhookReceiver({
    persistence: input.webhookIngressPersistence,
    unseal: (secretEnc) => input.secretBox.unseal(secretEnc),
    verifiedIngress,
    limiters: input.limiters ?? createWebhookRateLimiters(),
    work: input.work,
    spool: input.spool,
  })
  return { verifiedIngress, receiver }
}

/**
 * RFC-370 v3 V8: a hosted deployment (one that supplies the CrewStation event ingress) receives code-host events only
 * through CrewStation, so it has no direct webhook ingress at all (`null`; the binding then mounts no route).
 */
export function composeWebhookIngressTransport(input: WebhookIngressTransportInput) {
  const { verifiedIngress, receiver } =
    input.crewStationEvents === null
      ? composeDirectIngress(input)
      : { verifiedIngress: null, receiver: null }
  return Object.freeze({
    crewStationEvents: input.crewStationEvents,
    verifiedIngress,
    receiver,
    // RFC-712: the spool's replay through this ingress, run by the application's `webhook-spool-replay` handle.
    spoolReplay: createWebhookSpoolReplay({
      spool: input.spool,
      receiver,
      work: input.work,
      endpoints: input.webhookIngressPersistence.endpoints,
    }),
  })
}

/** RFC-437：投递重放。两种部署都有，与有没有直接入口无关。 */
export function composeWebhookDeliveryReplay(input: {
  readonly webhookDeliveryRuntime: WebhookDeliveryRuntime
  readonly digitalEmployeeEventCenter: WebhookIngressEventCenter
  readonly webhookTerminalControl: Pick<MrTerminalControl, 'wake'>
  /** RFC-712: the replay's event notifications run through the application's work admission. */
  readonly work: ApplicationWork
}): WebhookDeliveryReplay {
  return createWebhookDeliveryReplay({
    runtime: input.webhookDeliveryRuntime,
    events: deliveryEvents(input.digitalEmployeeEventCenter),
    wakeTerminalControl: (effectId) => input.webhookTerminalControl.wake(effectId),
    now: () => Date.now(),
    work: input.work,
  })
}
