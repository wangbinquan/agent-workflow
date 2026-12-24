// RFC-735: how a code-host webhook reaches the dispatcher. The verified ingress stores the delivery and publishes it to the Event
// Center, the routing directory names the rules the event matches, and every match becomes one event delivery that the integration
// consumer hands to `dispatchSubscription`. This is that path without HTTP, for tests that wait for what the dispatcher did.
import type { CodeHostEvent } from '@agent-workflow/shared'

import {
  createCodeHostWebhookDeliveryConsumer,
  createCodeHostWebhookRoutingDirectory,
} from '@/modules/integration/composition'
import {
  composeWebhookIngressPersistenceFor,
  composeWebhookIngressTransport,
} from '@/modules/integration/composition/webhookIngress'
import type { WebhookDispatcher } from '@/modules/integration/application/ports/webhookDispatcher'
import { CODE_HOST_ADAPTERS } from '@/modules/integration/domain/codeHostAdapters'
import { codeHostEventCatalogJson } from '@/modules/integration/public/events'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { memoryWebhookDeliverySpool } from './applicationWorkFixture'
import { composeEventCenter, standaloneEventCenterSelections } from './eventCenter'

/** The event header and the body the provider sends for the event; the dispatcher reads the stored body, not the event. */
function providerRequest(event: CodeHostEvent): {
  readonly header: string
  readonly body: Record<string, unknown>
} {
  if (event.provider === 'github' && event.eventType === 'note') {
    return {
      header: 'issue_comment',
      body: {
        action: 'created',
        repository: {
          full_name: event.repoPath,
          clone_url: event.repoHttpUrl,
          ssh_url: event.repoSshUrl,
        },
        issue: { number: Number(event.mrIid), title: event.mrTitle, pull_request: {} },
        comment: { body: event.commentText },
        sender: { login: event.author.username },
      },
    }
  }
  const common = {
    user: { username: event.author.username },
    project: {
      ...(event.projectId === undefined ? {} : { id: Number(event.projectId) }),
      path_with_namespace: event.repoPath,
      git_http_url: event.repoHttpUrl,
      git_ssh_url: event.repoSshUrl,
    },
  }
  const mergeRequest = {
    iid: Number(event.mrIid),
    title: event.mrTitle,
    source_branch: event.branch,
    target_branch: event.targetBranch ?? 'main',
  }
  if (event.provider === 'gitlab' && event.eventType === 'pipeline_failed') {
    return {
      header: 'Pipeline Hook',
      body: {
        ...common,
        object_kind: 'pipeline',
        object_attributes: { id: 1, ref: event.branch, status: 'failed' },
        ...(event.mrIid === undefined ? {} : { merge_request: mergeRequest }),
      },
    }
  }
  if (event.provider === 'gitlab' && event.eventType === 'mr_opened') {
    return {
      header: 'Merge Request Hook',
      body: {
        ...common,
        object_kind: 'merge_request',
        object_attributes: { ...mergeRequest, action: 'open' },
      },
    }
  }
  if (event.provider === 'gitlab' && event.eventType === 'note') {
    return {
      header: 'Note Hook',
      body: {
        ...common,
        object_kind: 'note',
        object_attributes: { noteable_type: 'MergeRequest', note: event.commentText },
        merge_request: mergeRequest,
      },
    }
  }
  throw new Error(`no ${event.provider} request for ${event.eventType}`)
}

export interface WebhookPath {
  /** Receive the event at the endpoint. Resolves with the delivery's id once every rule it matched has been served. */
  deliver(endpointId: string, event: CodeHostEvent): Promise<string>
}

export async function composeWebhookPath(
  db: PersistenceDb,
  dispatcher: WebhookDispatcher,
): Promise<WebhookPath> {
  const { work, control } = createApplicationWork()
  const { verifiedIngress } = composeWebhookIngressTransport({
    work,
    spool: memoryWebhookDeliverySpool(),
    webhookIngressPersistence: composeWebhookIngressPersistenceFor(db),
    crewStationEvents: null,
    secretBox: createSecretBoxFromKey(Buffer.alloc(32, 1)),
    digitalEmployeeEventCenter: await composeEventCenter({
      ...standaloneEventCenterSelections(),
      db,
      typePackageDescriptorJsons: [codeHostEventCatalogJson],
      automation: { kind: 'observation-only' },
      routingSubscriptions: createCodeHostWebhookRoutingDirectory(db),
      deliveryConsumers: [createCodeHostWebhookDeliveryConsumer(db, dispatcher)],
    }),
    webhookTerminalControl: { wake() {} },
  })
  if (verifiedIngress === null) throw new Error('the webhook ingress is not composed')
  return {
    async deliver(endpointId, event) {
      const adapter = CODE_HOST_ADAPTERS[event.provider]
      if (adapter === undefined) throw new Error(`no adapter for ${event.provider}`)
      const { header, body } = providerRequest(event)
      const headers = {
        [adapter.eventHeader]: header,
        [adapter.deliveryIdHeader]: event.eventUuid ?? undefined,
      }
      const normalized = adapter.normalize(headers, body)
      if (!normalized.ok) throw new Error(normalized.detail)
      const rawBodyText = JSON.stringify(body)
      const { deliveryId } = await verifiedIngress.receive({
        endpointId,
        event: normalized.event,
        rawBodyBytes: new TextEncoder().encode(rawBodyText),
        rawBodyText,
        eventHeader: header,
        objectKind: adapter.summaryKindOf(headers, body),
      })
      const drained = await control.drain(Date.now() + 60_000)
      if (!drained.drained) throw new Error(`still running: ${JSON.stringify(drained.inFlight)}`)
      return deliveryId
    },
  }
}
