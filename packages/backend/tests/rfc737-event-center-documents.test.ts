// RFC-737: what event center answers with, and in which order it asks for the rules a fact matches. Both used to be
// written between the wires of its composition.
import { describe, expect, test } from 'bun:test'
import type { EventCenterService } from '@/modules/event-center/application/eventCenterService'
import {
  createEventCenterCatalogQueries,
  createEventCenterOperationsQueries,
  createEventCenterParticipant,
} from '@/modules/event-center/application/eventCenterViews'
import { joinRoutingDirectories } from '@/modules/event-center/application/routingDirectories'
import type { EventRoutingSubscriptionDirectoryPort } from '@/modules/event-center/composition/required-ports'

describe('the rules a fact is matched against', () => {
  const directory = (name: string, steps: string[], wait: number) =>
    ({
      async list() {
        steps.push(`${name}?`)
        await Bun.sleep(wait)
        steps.push(`${name}.`)
        return [`${name}-1`, `${name}-2`]
      },
      async match(fact: { readonly id: string }) {
        return fact.id === 'nobody' ? [] : [`${name}:${fact.id}`]
      },
    }) as unknown as EventRoutingSubscriptionDirectoryPort

  test("the answer keeps the order of the directories, the context's own rules first", async () => {
    const steps: string[] = []
    const joined = joinRoutingDirectories([
      directory('own', steps, 3),
      directory('webhooks', steps, 0),
    ])
    expect((await joined.list()) as readonly unknown[]).toEqual([
      'own-1',
      'own-2',
      'webhooks-1',
      'webhooks-2',
    ])
    expect(steps).toEqual(['own?', 'own.', 'webhooks?', 'webhooks.'])
    expect((await joined.match({ id: 'f' } as never)) as readonly unknown[]).toEqual([
      'own:f',
      'webhooks:f',
    ])
    expect(await joined.match({ id: 'nobody' } as never)).toEqual([])
  })
})

describe('documents', () => {
  const subject = { typeRef: 'repo', id: 'g/r' }
  const delivery = {
    deliveryId: 'd-1',
    eventId: 'e-1',
    subscriptionId: 's-1',
    subscriber: { kind: 'integration-trigger', id: 'consumer' },
    eventTypeRef: { id: 'pushed', revision: 1 },
    sourceRef: { id: 'code-host.activity', revision: 1 },
    subject,
    deliveryClass: 'normal',
    occurredAt: 1,
    summary: 'pushed',
    payloadArtifactRef: null,
    state: 'retry',
    attemptCount: 2,
    nextAttemptAt: 9,
    lastError: 'busy',
    createdAt: 4,
  }
  const kept = { leaseOwner: 'worker-7', leaseUntil: 99, payloadDigest: 'abc', cursorJson: '{}' }
  const service = (asked: unknown[] = []) =>
    ({
      pendingDeliveries: async (subscriber: unknown, limit: unknown) => {
        asked.push([subscriber, limit])
        return [{ ...delivery, ...kept }]
      },
      listDeliveryStatuses: async () => [{ ...delivery, ...kept }],
      listDeliveryStatusPage: async (input: unknown) => {
        asked.push(input)
        return { items: [{ ...delivery, ...kept }], page: 2, pageCount: 3, total: 5 }
      },
      listEventRecordPage: async (input: unknown) => {
        asked.push(input)
        return {
          items: [
            {
              eventId: 'e-1',
              eventTypeRef: delivery.eventTypeRef,
              sourceRef: delivery.sourceRef,
              subject,
              occurredAt: 1,
              observedAt: 2,
              summary: 'pushed',
              payloadArtifactRef: null,
              ...kept,
            },
          ],
          page: 1,
          pageCount: 1,
          total: 1,
        }
      },
      observerHealth: async () => [
        {
          sourceRef: delivery.sourceRef,
          subscriberCount: 1,
          state: 'active',
          nextScanAt: 3,
          lastSuccessAt: 2,
          lastErrorCode: null,
          ...kept,
        },
      ],
      listCatalog: async () => ({ sources: [1] }),
      listSubscriptions: async (subscriberRef?: string) => {
        asked.push(subscriberRef)
        return ['s-1']
      },
      listSubscriptionPage: async (input: unknown) => {
        asked.push(input)
        return { items: ['s-1'], total: 1 }
      },
    }) as unknown as EventCenterService

  const never = Object.keys(kept)
  const namesOf = (row: object) => Object.keys(row)

  test('a consumer is handed the event, not who holds its delivery', async () => {
    const asked: unknown[] = []
    const [row] = await createEventCenterParticipant(service(asked)).pendingDeliveries(
      delivery.subscriber as never,
      7,
    )
    expect(asked).toEqual([[delivery.subscriber, 7]])
    expect(row).toMatchObject({ deliveryId: 'd-1', subject, payloadArtifactRef: null } as never)
    for (const name of [...never, 'state', 'attemptCount', 'lastError', 'subscriber'])
      expect(namesOf(row!)).not.toContain(name)
  })

  test('the operation pages leave out leases, cursors and digests', async () => {
    const queries = createEventCenterOperationsQueries(service())
    const page = { page: 2, limit: 50 }
    const statuses = await queries.deliveryStatusPage({ ...page, state: null, subscriberRef: null })
    expect(statuses).toMatchObject({ page: 2, pageCount: 3, total: 5 })
    const records = await queries.eventRecordPage({ ...page, sourceId: null })
    const rows = [
      ...(await queries.deliveryStatuses()),
      ...statuses.items,
      ...records.items,
      ...(await queries.observerHealth()),
    ]
    expect(rows).toHaveLength(4)
    for (const row of rows) for (const name of never) expect(namesOf(row)).not.toContain(name)
    expect(rows[0]).toMatchObject({ state: 'retry', attemptCount: 2, lastError: 'busy' } as never)
    expect(rows[2]).toMatchObject({ eventId: 'e-1', observedAt: 2 } as never)
    expect(rows[3]).toMatchObject({ state: 'active', subscriberCount: 1 } as never)
  })

  // Every value of the stand-in is different, so that a field taken from its neighbour shows.
  test('each field of a document is the field of that name', async () => {
    const queries = createEventCenterOperationsQueries(service())
    const [envelope] = await createEventCenterParticipant(service()).pendingDeliveries(
      delivery.subscriber as never,
      7,
    )
    const { state, attemptCount, nextAttemptAt, lastError, createdAt, subscriber, ...event } =
      delivery
    expect(envelope).toEqual(event as never)
    const { sourceRef, deliveryClass, occurredAt, summary, payloadArtifactRef, ...status } = event
    expect(await queries.deliveryStatuses()).toEqual([
      { ...status, subscriber, state, attemptCount, nextAttemptAt, lastError, createdAt },
    ] as never)
    expect((await queries.eventRecordPage({ page: 1, limit: 5, sourceId: null })).items).toEqual([
      {
        eventId: 'e-1',
        eventTypeRef: delivery.eventTypeRef,
        sourceRef,
        subject,
        occurredAt,
        observedAt: 2,
        summary,
        payloadArtifactRef,
      },
    ] as never)
    expect(await queries.observerHealth()).toEqual([
      {
        sourceRef,
        subscriberCount: 1,
        state: 'active',
        nextScanAt: 3,
        lastSuccessAt: 2,
        lastErrorCode: null,
      },
    ] as never)
    expect(deliveryClass).toBe('normal')
  })

  test('a filter that was not set is not a filter for nothing', async () => {
    const asked: unknown[] = []
    const operations = createEventCenterOperationsQueries(service(asked))
    const catalog = createEventCenterCatalogQueries(service(asked))
    await operations.deliveryStatusPage({ page: 1, limit: 5, state: null, subscriberRef: null })
    await operations.deliveryStatusPage({ page: 1, limit: 5, state: 'pending', subscriberRef: 'c' })
    await operations.eventRecordPage({ page: 1, limit: 5, sourceId: null })
    await operations.eventRecordPage({ page: 1, limit: 5, sourceId: 'code-host.activity' })
    await catalog.subscriptionPageJson({ page: 1, limit: 5, subscriberRef: null })
    await catalog.subscriptionPageJson({ page: 1, limit: 5, subscriberRef: 'c' })
    await catalog.subscriptionsJson(null)
    await catalog.subscriptionsJson('c')
    expect(asked).toEqual([
      { page: 1, limit: 5 },
      { page: 1, limit: 5, state: 'pending', subscriberRef: 'c' },
      { page: 1, limit: 5 },
      { page: 1, limit: 5, sourceId: 'code-host.activity' },
      { page: 1, limit: 5 },
      { page: 1, limit: 5, subscriberRef: 'c' },
      undefined,
      'c',
    ])
  })

  test('catalog and subscriptions cross to the routes as JSON', async () => {
    const catalog = createEventCenterCatalogQueries(service())
    expect(await catalog.catalogJson()).toBe('{"sources":[1]}')
    expect(await catalog.subscriptionsJson(null)).toBe('["s-1"]')
    expect(await catalog.subscriptionPageJson({ page: 1, limit: 5, subscriberRef: null })).toBe(
      '{"items":["s-1"],"total":1}',
    )
  })
})
