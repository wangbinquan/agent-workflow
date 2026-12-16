import type { CrewStationEventIngress } from './crewstationEvents'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { WebhookIngressEventCenter } from '../application/ports/webhookIngressEventCenter'
import {
  supportsEventCenterCodeHostDelivery,
  type WebhookDispatcher,
} from '../application/ports/webhookDispatcher'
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
import { createLocalWebhookDeliverySpool } from '../infrastructure/local/webhookDeliverySpool'

export type { WebhookDeliveryRuntime }
export type { WebhookSpoolReplay } from '../application/webhookSpoolReplay'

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

/**
 * Bootstrap binds the existing transport availability gate and downstream
 * workers. RFC-370 v3 V8: a hosted deployment (one that supplies the
 * CrewStation event ingress) receives code-host events only through
 * CrewStation, so it has no direct webhook ingress at all.
 */
export function composeWebhookIngressTransport(input: {
  readonly webhookIngressPersistence: WebhookIngressPersistence
  /** RFC-527: the deployment's selection, given explicitly; standalone states `null`. */
  readonly crewStationEvents: CrewStationEventIngress | null
  readonly secretBox?: SecretBox
  readonly digitalEmployeeEventCenter?: WebhookIngressEventCenter
  readonly webhookDispatcher?: WebhookDispatcher
  readonly webhookTerminalControl?: MrTerminalControl
  /** RFC-437：入站接收的限流器；缺省按两档默认速率新建（用例注入假时钟时传入）。 */
  readonly limiters?: WebhookRateLimiters
  /** RFC-712: the application's work admission — the recording and its detached effects run through it. */
  readonly work: ApplicationWork
  /** RFC-712: where a verified delivery waits while the admission is closed. */
  readonly spool: WebhookDeliverySpool
}) {
  const eventCenter = input.digitalEmployeeEventCenter
  const enabled =
    input.crewStationEvents === null &&
    !!input.secretBox &&
    !!input.webhookDispatcher &&
    supportsEventCenterCodeHostDelivery(input.webhookDispatcher) &&
    eventCenter !== undefined
  const verifiedIngress =
    !enabled || eventCenter === undefined
      ? undefined
      : createVerifiedWebhookIngress({
          persistence: {
            accept: (command) => input.webhookIngressPersistence.acceptVerifiedDelivery(command),
          },
          audit: input.webhookIngressPersistence.deliveries,
          events: {
            observe: async (observation) => await eventCenter.commands.observe(observation),
            notify: (deliveryId) => eventCenter.worker.runOneNotification(deliveryId),
            nudge: () =>
              eventCenter.observerControl.nudgeSource({ id: 'code-host.activity', revision: 1 }),
          },
          wakeTerminalControl: (effectId) => input.webhookTerminalControl?.wake(effectId),
          now: () => Date.now(),
          work: input.work,
        })
  const secretBox = input.secretBox
  // RFC-437：入站接收用例。装配缺件（无密钥箱或无已验证接收）时不构造，绑定随之不挂载入站面——
  // 对齐 OIDC 的自我跳过惯例：管理面会以显式错误提示，而不是留一个必 500 的公开路由。
  const receiver =
    secretBox === undefined || verifiedIngress === undefined
      ? undefined
      : createCodeHostWebhookReceiver({
          persistence: input.webhookIngressPersistence,
          unseal: (secretEnc) => secretBox.unseal(secretEnc),
          verifiedIngress,
          limiters: input.limiters ?? createWebhookRateLimiters(),
          work: input.work,
          spool: input.spool,
        })
  return Object.freeze({
    webhookIngressPersistence: input.webhookIngressPersistence,
    crewStationEvents: input.crewStationEvents,
    secretBox,
    verifiedIngress,
    receiver,
    // RFC-712: the spool's replay through this ingress, run by the application's `webhook-spool-replay` handle.
    spoolReplay: createWebhookSpoolReplay({ spool: input.spool, receiver, work: input.work }),
  })
}

/**
 * RFC-437：投递重放的可用性与原路由同一条件——事件中心与分发器都已接线，且分发器支持事件中心投递；
 * 不看密钥箱与托管事件入口。不可用时返回 undefined，绑定报 409 `webhook-ingress-unavailable`。
 */
export function composeWebhookDeliveryReplay(input: {
  readonly webhookDeliveryRuntime: WebhookDeliveryRuntime
  readonly digitalEmployeeEventCenter?: WebhookIngressEventCenter
  readonly webhookDispatcher?: WebhookDispatcher
  readonly webhookTerminalControl?: MrTerminalControl
  /** RFC-712: the replay's event notifications run through the application's work admission. */
  readonly work: ApplicationWork
}): WebhookDeliveryReplay | undefined {
  const eventCenter = input.digitalEmployeeEventCenter
  if (
    eventCenter === undefined ||
    input.webhookDispatcher === undefined ||
    !supportsEventCenterCodeHostDelivery(input.webhookDispatcher)
  ) {
    return undefined
  }
  return createWebhookDeliveryReplay({
    runtime: input.webhookDeliveryRuntime,
    events: {
      observe: async (observation) => await eventCenter.commands.observe(observation),
      notify: (deliveryId) => eventCenter.worker.runOneNotification(deliveryId),
    },
    wakeTerminalControl: (effectId) => input.webhookTerminalControl?.wake(effectId),
    now: () => Date.now(),
    work: input.work,
  })
}
