// RFC-359 W4-B6 —— 事件中心事件存储：一份实现，两个 provider 共用。
// 四笔多语句写走统一事务原语；观察者认领扫描按 SQLite 的 NULL 落位（从未扫过的排最前）经能力矩阵表达。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { queryWrite, first } from '@/platform/persistence/queryHelpers'
import { and, asc, count, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import { TriggerContextSchema } from '@agent-workflow/shared'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { insertInBatches } from '@/platform/persistence/batchInsert'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import { chunkedAll } from '@/platform/persistence/sqlChunk'
import type { EventStorePort, ObservationStoreReceipt } from '../application/ports/eventStore'
import {
  eventSourceDescriptorSchema,
  eventTypeContentDigest,
  eventTypeDescriptorSchema,
  type EventDeliveryRecord,
  type EventDeliveryStatusRecord,
  type EventRecordAuditRecord,
  type EventExactRef,
  type EventSubject,
  type EventSubscriber,
  type EventSubscriptionRecord,
  type MatchedFilteredEventSubscription,
  type ObserverActivationRecord,
} from '../domain/model'

declare const AW_E2E_BUILD: boolean | undefined

/**
 * RFC-631: E2E-build-only observer poll interval cap. Production binaries define
 * `AW_E2E_BUILD=false` (dead-code eliminated) and source `bun test` leaves it
 * undefined, so production polling intervals are never altered.
 */
export function effectiveObserverPollIntervalMs(
  configuredMs: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isE2eBuild: boolean = typeof AW_E2E_BUILD === 'boolean' && AW_E2E_BUILD,
): number {
  if (!isE2eBuild) return configuredMs
  const raw = env.AW_E2E_OBSERVER_POLL_CAP_MS?.trim()
  if (!raw || !/^[1-9]\d*$/.test(raw)) return configuredMs
  const capMs = Number(raw)
  if (!Number.isSafeInteger(capMs) || capMs <= 0) return configuredMs
  return Math.min(configuredMs, capMs)
}

function sourceWhere(db: object, ref: EventExactRef) {
  const { eventSources } = tablesOf(db)
  return and(eq(eventSources.sourceId, ref.id), eq(eventSources.revision, ref.revision))
}

function typeWhere(db: object, ref: EventExactRef) {
  const { eventTypeCatalog } = tablesOf(db)
  return and(eq(eventTypeCatalog.eventTypeId, ref.id), eq(eventTypeCatalog.revision, ref.revision))
}

/**
 * RFC-359 W6-T25 —— 把命中的路由规则物化成 filtered 订阅行，并按**匹配顺序**取回它们
 * （投递 id 按这个顺序逐个铸造，所以顺序是落库结果的一部分）。
 *
 * 合一前这段在 `recordObservation`（每个入站 webhook 请求跑 2 次）与 `settleObserver`
 * （1 Hz 的观测轮，观测数 × 匹配数）里近乎逐字重复了两份，且都是**逐行 INSERT + 逐行回读**
 * ⇒ 2N 条语句。现在是「一条批量 upsert + 一条按 id 集合的回读」⇒ 2 条。
 *
 * 语义逐字保持：
 *   · `onConflictDoNothing` 的批量写在两个引擎上都是**首行赢**，与逐行同义（PG 的「同一行不能在
 *     一条语句里被改两次」只管 DO UPDATE，所以这里不需要按键压平）；
 *   · 回读**按 match 逐条回填**，同一个 materializedSubscriptionId 出现两次就回填两次——这与逐行写
 *     逐字相同（下游的投递扇出会因此撞唯一键，那是改批之前就有的收场，不在这里偷偷改掉）。
 */
async function materializeFilteredSubscriptions(
  tx: PersistenceTx,
  subject: EventSubject,
  matches: readonly MatchedFilteredEventSubscription[],
): Promise<Array<PersistenceTables['eventSubscriptions']['$inferSelect']>> {
  if (matches.length === 0) return []
  const { eventSubscriptions } = tablesOf(tx)
  await insertInBatches(
    tx,
    eventSubscriptions,
    matches.map((match) => {
      const definition = match.definition
      return {
        id: match.materializedSubscriptionId,
        eventTypeId: match.eventTypeRef.id,
        eventTypeRevision: match.eventTypeRef.revision,
        sourceId: definition.sourceRef.id,
        sourceRevision: definition.sourceRef.revision,
        subjectType: subject.typeId,
        subjectRef: subject.subjectRef,
        subscriberKind: definition.subscriber.kind,
        subscriberRef: definition.subscriber.subscriberRef,
        mode: 'filtered' as const,
        originKind: 'routing-rule',
        originRef: definition.id,
        definitionRevision: definition.definitionRevision,
        displayNameJson: JSON.stringify(definition.displayName),
        selectorKind: definition.selector.kind,
        selectorJson: JSON.stringify(definition.selector.config),
        activeIdentityKey: null,
        state: 'active' as const,
        createdAt: definition.createdAt,
        updatedAt: definition.updatedAt,
        cancelledAt: null,
      }
    }),
    (batch) => {
      return queryWrite(
        tx
          .insert(eventSubscriptions)
          .values([...batch])
          .onConflictDoNothing(),
      )
    },
  )
  const ids = [...new Set(matches.map((match) => match.materializedSubscriptionId))]
  const stored = await chunkedAll(ids, (chunk) => {
    return tx.select().from(eventSubscriptions).where(inArray(eventSubscriptions.id, chunk))
  })
  const byId = new Map(stored.map((row) => [row.id, row]))
  const out: Array<PersistenceTables['eventSubscriptions']['$inferSelect']> = []
  for (const match of matches) {
    const row = byId.get(match.materializedSubscriptionId)
    if (row !== undefined) out.push(row)
  }
  return out
}

function subscriptionRecord(
  row: PersistenceTables['eventSubscriptions']['$inferSelect'],
): EventSubscriptionRecord {
  const origin =
    row.originKind === null || row.originRef === null || row.definitionRevision === null
      ? null
      : {
          kind: row.originKind,
          ref: row.originRef,
          definitionRevision: row.definitionRevision,
        }
  return {
    id: row.id,
    eventTypeRef: { id: row.eventTypeId, revision: row.eventTypeRevision },
    sourceRef: { id: row.sourceId, revision: row.sourceRevision },
    subject: { typeId: row.subjectType, subjectRef: row.subjectRef },
    subscriber: {
      kind: row.subscriberKind as EventSubscriber['kind'],
      subscriberRef: row.subscriberRef,
    },
    mode: row.mode,
    origin,
    displayName:
      row.displayNameJson === null
        ? null
        : (JSON.parse(row.displayNameJson) as EventSubscriptionRecord['displayName']),
    selector:
      row.selectorKind === null || row.selectorJson === null
        ? null
        : {
            kind: row.selectorKind,
            config: JSON.parse(row.selectorJson) as NonNullable<
              EventSubscriptionRecord['selector']
            >['config'],
          },
    state: row.state,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    cancelledAt: row.cancelledAt,
  }
}

function eventDocument(summaryJson: string): {
  readonly summary: string
  readonly routingFacts: EventDeliveryRecord['routingFacts']
  readonly triggerContext: EventDeliveryRecord['triggerContext']
} {
  const parsed = JSON.parse(summaryJson) as {
    summary: string
    routingFacts?: EventDeliveryRecord['routingFacts']
    triggerContext?: unknown
  }
  return {
    summary: parsed.summary,
    routingFacts: parsed.routingFacts ?? null,
    triggerContext:
      parsed.triggerContext === undefined || parsed.triggerContext === null
        ? null
        : TriggerContextSchema.parse(parsed.triggerContext),
  }
}

async function loadDeliveryRecord(
  db: PersistenceDb,
  deliveryId: string,
): Promise<EventDeliveryRecord | null> {
  const { eventDeliveries, eventRecords } = tablesOf(db)
  const row = await first(
    db
      .select({
        deliveryId: eventDeliveries.id,
        eventId: eventDeliveries.eventId,
        subscriptionId: eventDeliveries.subscriptionId,
        subscriberKind: eventDeliveries.subscriberKind,
        subscriberRef: eventDeliveries.subscriberRef,
        eventTypeId: eventRecords.eventTypeId,
        eventTypeRevision: eventRecords.eventTypeRevision,
        sourceId: eventRecords.sourceId,
        sourceRevision: eventRecords.sourceRevision,
        subjectType: eventRecords.subjectType,
        subjectRef: eventRecords.subjectRef,
        deliveryClass: eventDeliveries.deliveryClass,
        occurredAt: eventRecords.occurredAt,
        summaryJson: eventRecords.summaryJson,
        payloadArtifactRef: eventRecords.payloadArtifactRef,
        attemptCount: eventDeliveries.attemptCount,
        createdAt: eventDeliveries.createdAt,
      })
      .from(eventDeliveries)
      .innerJoin(eventRecords, eq(eventRecords.id, eventDeliveries.eventId))
      .where(eq(eventDeliveries.id, deliveryId)),
  )
  if (row === undefined) return null
  const document = eventDocument(row.summaryJson)
  return {
    deliveryId: row.deliveryId,
    eventId: row.eventId,
    subscriptionId: row.subscriptionId,
    subscriber: {
      kind: row.subscriberKind as EventSubscriber['kind'],
      subscriberRef: row.subscriberRef,
    },
    eventTypeRef: { id: row.eventTypeId, revision: row.eventTypeRevision },
    sourceRef: { id: row.sourceId, revision: row.sourceRevision },
    subject: { typeId: row.subjectType, subjectRef: row.subjectRef },
    deliveryClass: row.deliveryClass,
    occurredAt: row.occurredAt,
    summary: document.summary,
    payloadArtifactRef: row.payloadArtifactRef,
    routingFacts: document.routingFacts,
    triggerContext: document.triggerContext,
    attemptCount: row.attemptCount,
    createdAt: row.createdAt,
  }
}

function activationRecord(
  row: PersistenceTables['observerActivations']['$inferSelect'],
): ObserverActivationRecord {
  return {
    sourceRef: { id: row.sourceId, revision: row.sourceRevision },
    subscriberCount: row.subscriberCount,
    state: row.state,
    generation: row.generation,
    wakeEpoch: row.wakeEpoch,
    cursorJson: row.cursorJson,
    leaseOwner: row.leaseOwner,
    leaseEpoch: row.leaseEpoch,
    leaseExpiresAt: row.leaseExpiresAt,
    nextScanAt: row.nextScanAt,
    lastScanAt: row.lastScanAt,
    lastSuccessAt: row.lastSuccessAt,
    lastErrorCode: row.lastErrorCode,
    updatedAt: row.updatedAt,
  }
}

function uniqueSubjects(
  rows: readonly { subjectType: string; subjectRef: string }[],
): EventSubject[] {
  const seen = new Set<string>()
  const result: EventSubject[] = []
  for (const row of rows) {
    const key = `${row.subjectType}\u0000${row.subjectRef}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ typeId: row.subjectType, subjectRef: row.subjectRef })
  }
  return result
}

function rotatingSubjectBatch(
  subjects: readonly EventSubject[],
  batchSize: number,
  completedLeaseEpochs: number,
): EventSubject[] {
  if (subjects.length <= batchSize) return [...subjects]
  const start = (completedLeaseEpochs * batchSize) % subjects.length
  return Array.from(
    { length: batchSize },
    (_, offset) => subjects[(start + offset) % subjects.length]!,
  )
}

export function createEventStore(
  db: PersistenceDb,
  beforeObservationWrite?: ((tx: PersistenceDb) => Promise<void>) | null,
): EventStorePort {
  return {
    async registerSource(descriptor, digest, now) {
      const { eventSources } = tablesOf(db)
      const existing = await first(
        db
          .select({ digest: eventSources.descriptorDigest })
          .from(eventSources)
          .where(sourceWhere(db, descriptor.sourceRef)),
      )
      if (existing !== undefined) {
        if (existing.digest !== digest) {
          throw new Error(
            `immutable event source revision conflict: ${descriptor.sourceRef.id}@${descriptor.sourceRef.revision}`,
          )
        }
        return
      }
      await insertOne(db, eventSources, {
        sourceId: descriptor.sourceRef.id,
        revision: descriptor.sourceRef.revision,
        descriptorJson: JSON.stringify(descriptor),
        descriptorDigest: digest,
        state: 'published',
        registeredAt: now,
      })
    },

    async registerEventType(descriptor, digest, now) {
      const { eventTypeCatalog } = tablesOf(db)
      const existing = await first(
        db
          .select({
            descriptorJson: eventTypeCatalog.descriptorJson,
            digest: eventTypeCatalog.descriptorDigest,
          })
          .from(eventTypeCatalog)
          .where(typeWhere(db, descriptor.eventTypeRef)),
      )
      if (existing !== undefined) {
        const existingDescriptor = eventTypeDescriptorSchema.parse(
          JSON.parse(existing.descriptorJson) as unknown,
        )
        if (eventTypeContentDigest(existingDescriptor) !== digest) {
          throw new Error(
            `immutable event type revision conflict: ${descriptor.eventTypeRef.id}@${descriptor.eventTypeRef.revision}`,
          )
        }
        await db
          .update(eventTypeCatalog)
          .set({
            descriptorJson: JSON.stringify(descriptor),
            descriptorDigest: digest,
            catalogVisibility: descriptor.catalogVisibility ?? 'public',
          })
          .where(typeWhere(db, descriptor.eventTypeRef))
        return
      }
      await insertOne(db, eventTypeCatalog, {
        eventTypeId: descriptor.eventTypeRef.id,
        revision: descriptor.eventTypeRef.revision,
        sourceId: descriptor.sourceRef.id,
        sourceRevision: descriptor.sourceRef.revision,
        descriptorJson: JSON.stringify(descriptor),
        descriptorDigest: digest,
        catalogVisibility: descriptor.catalogVisibility ?? 'public',
        state: 'published',
        registeredAt: now,
      })
    },

    async getSource(ref) {
      const { eventSources } = tablesOf(db)
      const row = await first(db.select().from(eventSources).where(sourceWhere(db, ref)))
      return row === undefined
        ? null
        : eventSourceDescriptorSchema.parse(JSON.parse(row.descriptorJson) as unknown)
    },

    async getEventType(ref) {
      const { eventTypeCatalog } = tablesOf(db)
      const row = await first(db.select().from(eventTypeCatalog).where(typeWhere(db, ref)))
      if (row === undefined) return null
      const descriptor = eventTypeDescriptorSchema.parse(JSON.parse(row.descriptorJson) as unknown)
      return eventTypeDescriptorSchema.parse({
        ...descriptor,
        ...(row.catalogVisibility === 'public'
          ? { catalogVisibility: undefined }
          : { catalogVisibility: row.catalogVisibility }),
      })
    },

    async listSources() {
      const { eventSources } = tablesOf(db)
      const rows = await db
        .select()
        .from(eventSources)
        .where(eq(eventSources.state, 'published'))
        .orderBy(asc(eventSources.sourceId), desc(eventSources.revision))
      return rows.map((row) =>
        eventSourceDescriptorSchema.parse(JSON.parse(row.descriptorJson) as unknown),
      )
    },

    async listEventTypes() {
      const { eventTypeCatalog } = tablesOf(db)
      const rows = await db
        .select()
        .from(eventTypeCatalog)
        .where(eq(eventTypeCatalog.state, 'published'))
        .orderBy(asc(eventTypeCatalog.eventTypeId), desc(eventTypeCatalog.revision))
      return rows.map((row) => {
        const descriptor = eventTypeDescriptorSchema.parse(
          JSON.parse(row.descriptorJson) as unknown,
        )
        return eventTypeDescriptorSchema.parse({
          ...descriptor,
          ...(row.catalogVisibility === 'public'
            ? { catalogVisibility: undefined }
            : { catalogVisibility: row.catalogVisibility }),
        })
      })
    },

    async subscribe(input) {
      const { eventSubscriptions } = tablesOf(db)
      const existing = await first(
        db
          .select()
          .from(eventSubscriptions)
          .where(eq(eventSubscriptions.activeIdentityKey, input.identityKey)),
      )
      if (existing !== undefined) {
        return {
          record: subscriptionRecord(existing),
          created: false,
          observerTransition: 'none',
        }
      }

      return await databaseSessionFor(db).transaction(async (tx) => {
        const { eventSubscriptions, eventRecords, eventDeliveries, observerActivations } =
          tablesOf(tx)
        const insertedSubscription = await first(
          tx
            .insert(eventSubscriptions)
            .values({
              id: input.id,
              eventTypeId: input.eventType.eventTypeRef.id,
              eventTypeRevision: input.eventType.eventTypeRef.revision,
              sourceId: input.source.sourceRef.id,
              sourceRevision: input.source.sourceRef.revision,
              subjectType: input.subject.typeId,
              subjectRef: input.subject.subjectRef,
              subscriberKind: input.subscriber.kind,
              subscriberRef: input.subscriber.subscriberRef,
              mode: 'exact',
              activeIdentityKey: input.identityKey,
              state: 'active',
              createdAt: input.now,
              updatedAt: input.now,
            })
            .onConflictDoNothing()
            .returning({ id: eventSubscriptions.id }),
        )
        if (insertedSubscription === undefined) {
          const concurrent = await first(
            tx
              .select()
              .from(eventSubscriptions)
              .where(eq(eventSubscriptions.activeIdentityKey, input.identityKey)),
          )
          if (concurrent === undefined) {
            throw new Error('event subscription conflict did not expose the active subscription')
          }
          return {
            record: subscriptionRecord(concurrent),
            created: false,
            observerTransition: 'none' as const,
          }
        }

        const latestEvent = input.replayLatest
          ? await first(
              tx
                .select({ id: eventRecords.id })
                .from(eventRecords)
                .where(
                  and(
                    eq(eventRecords.eventTypeId, input.eventType.eventTypeRef.id),
                    eq(eventRecords.eventTypeRevision, input.eventType.eventTypeRef.revision),
                    eq(eventRecords.sourceId, input.source.sourceRef.id),
                    eq(eventRecords.sourceRevision, input.source.sourceRef.revision),
                    eq(eventRecords.subjectType, input.subject.typeId),
                    eq(eventRecords.subjectRef, input.subject.subjectRef),
                  ),
                )
                .orderBy(
                  desc(eventRecords.occurredAt),
                  desc(eventRecords.observedAt),
                  desc(eventRecords.id),
                ),
            )
          : undefined
        if (latestEvent !== undefined) {
          await tx
            .insert(eventDeliveries)
            .values({
              id: `${input.id}:replay`,
              eventId: latestEvent.id,
              subscriptionId: input.id,
              subscriberKind: input.subscriber.kind,
              subscriberRef: input.subscriber.subscriberRef,
              deliveryClass: input.eventType.deliveryClass,
              state: 'pending',
              attemptCount: 0,
              nextAttemptAt: input.now,
              createdAt: input.now,
            })
            .onConflictDoNothing()
        }

        let observerTransition: 'none' | 'started' = 'none'
        if (input.source.observationMode !== 'passive') {
          const activation = await first(
            tx
              .select()
              .from(observerActivations)
              .where(
                and(
                  eq(observerActivations.sourceId, input.source.sourceRef.id),
                  eq(observerActivations.sourceRevision, input.source.sourceRef.revision),
                ),
              ),
          )
          if (activation === undefined) {
            await insertOne(tx, observerActivations, {
              sourceId: input.source.sourceRef.id,
              sourceRevision: input.source.sourceRef.revision,
              subscriberCount: 1,
              state: 'active',
              generation: 1,
              nextScanAt: input.now,
              updatedAt: input.now,
            })
            observerTransition = 'started'
          } else {
            const restarting = activation.subscriberCount === 0
            await tx
              .update(observerActivations)
              .set({
                subscriberCount: activation.subscriberCount + 1,
                state: 'active',
                generation: restarting ? activation.generation + 1 : activation.generation,
                cursorJson: restarting ? null : activation.cursorJson,
                nextScanAt: restarting ? input.now : activation.nextScanAt,
                lastErrorCode: null,
                updatedAt: input.now,
              })
              .where(
                and(
                  eq(observerActivations.sourceId, activation.sourceId),
                  eq(observerActivations.sourceRevision, activation.sourceRevision),
                ),
              )
            if (restarting) observerTransition = 'started'
          }
        }

        return {
          record: subscriptionRecord({
            id: input.id,
            eventTypeId: input.eventType.eventTypeRef.id,
            eventTypeRevision: input.eventType.eventTypeRef.revision,
            sourceId: input.source.sourceRef.id,
            sourceRevision: input.source.sourceRef.revision,
            subjectType: input.subject.typeId,
            subjectRef: input.subject.subjectRef,
            subscriberKind: input.subscriber.kind,
            subscriberRef: input.subscriber.subscriberRef,
            mode: 'exact',
            originKind: null,
            originRef: null,
            definitionRevision: null,
            displayNameJson: null,
            selectorKind: null,
            selectorJson: null,
            activeIdentityKey: input.identityKey,
            state: 'active',
            createdAt: input.now,
            updatedAt: input.now,
            cancelledAt: null,
          }),
          created: true,
          observerTransition,
        }
      })
    },

    async cancelSubscription(id, now) {
      const { eventSubscriptions } = tablesOf(db)
      const current = await first(
        db
          .select()
          .from(eventSubscriptions)
          .where(
            and(
              eq(eventSubscriptions.id, id),
              eq(eventSubscriptions.mode, 'exact'),
              eq(eventSubscriptions.state, 'active'),
            ),
          ),
      )
      if (current === undefined) return null

      return await databaseSessionFor(db).transaction(async (tx) => {
        const { eventSubscriptions, observerActivations } = tablesOf(tx)
        await tx
          .update(eventSubscriptions)
          .set({
            state: 'cancelled',
            activeIdentityKey: null,
            cancelledAt: now,
            updatedAt: now,
          })
          .where(and(eq(eventSubscriptions.id, id), eq(eventSubscriptions.state, 'active')))

        let observerTransition: 'none' | 'stopped' = 'none'
        const activation = await first(
          tx
            .select()
            .from(observerActivations)
            .where(
              and(
                eq(observerActivations.sourceId, current.sourceId),
                eq(observerActivations.sourceRevision, current.sourceRevision),
              ),
            ),
        )
        if (activation !== undefined) {
          const count = Math.max(0, activation.subscriberCount - 1)
          const stopped = count === 0
          await tx
            .update(observerActivations)
            .set({
              subscriberCount: count,
              state: stopped ? 'draining' : activation.state,
              generation: stopped ? activation.generation + 1 : activation.generation,
              nextScanAt: stopped ? now : activation.nextScanAt,
              updatedAt: now,
            })
            .where(
              and(
                eq(observerActivations.sourceId, activation.sourceId),
                eq(observerActivations.sourceRevision, activation.sourceRevision),
              ),
            )
          if (stopped) observerTransition = 'stopped'
        }

        return {
          record: subscriptionRecord({
            ...current,
            activeIdentityKey: null,
            state: 'cancelled',
            cancelledAt: now,
            updatedAt: now,
          }),
          created: false,
          observerTransition,
        }
      })
    },

    async nudgeObserver(sourceRef, now) {
      const { observerActivations } = tablesOf(db)
      return (
        (await first(
          db
            .update(observerActivations)
            .set({
              wakeEpoch: sql`${observerActivations.wakeEpoch} + 1`,
              nextScanAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(observerActivations.sourceId, sourceRef.id),
                eq(observerActivations.sourceRevision, sourceRef.revision),
                eq(observerActivations.state, 'active'),
                sql`${observerActivations.subscriberCount} > 0`,
              ),
            )
            .returning({ sourceId: observerActivations.sourceId }),
        )) !== undefined
      )
    },

    async listSubscriptions(subscriberRef) {
      const { eventSubscriptions } = tablesOf(db)
      const subscriberCondition =
        subscriberRef === undefined
          ? sql`1 = 1`
          : eq(eventSubscriptions.subscriberRef, subscriberRef)
      const rows = await db
        .select()
        .from(eventSubscriptions)
        .where(and(eq(eventSubscriptions.mode, 'exact'), subscriberCondition))
        .orderBy(desc(eventSubscriptions.createdAt))
      return rows.map(subscriptionRecord)
    },

    async listSubscriptionPage(input) {
      const { eventSubscriptions } = tablesOf(db)
      const where = and(
        eq(eventSubscriptions.mode, 'exact'),
        ...(input.subscriberRef === undefined
          ? []
          : [eq(eventSubscriptions.subscriberRef, input.subscriberRef)]),
      )
      const total = Number(
        (await first(db.select({ count: count() }).from(eventSubscriptions).where(where)))?.count ??
          0,
      )
      const items = (
        await db
          .select()
          .from(eventSubscriptions)
          .where(where)
          .orderBy(desc(eventSubscriptions.updatedAt), desc(eventSubscriptions.id))
          .limit(Math.max(1, Math.min(100_000, input.limit)))
          .offset(Math.max(0, input.offset))
      ).map(subscriptionRecord)
      return { items, total }
    },

    async activeSubscriptionCountsBySource() {
      const { eventSubscriptions } = tablesOf(db)
      return new Map(
        (
          await db
            .select({
              sourceId: eventSubscriptions.sourceId,
              sourceRevision: eventSubscriptions.sourceRevision,
              count: count(),
            })
            .from(eventSubscriptions)
            .where(
              and(eq(eventSubscriptions.mode, 'exact'), eq(eventSubscriptions.state, 'active')),
            )
            .groupBy(eventSubscriptions.sourceId, eventSubscriptions.sourceRevision)
        ).map((row) => [`${row.sourceId}@${row.sourceRevision}`, Number(row.count)] as const),
      )
    },

    async recordObservation(input) {
      const { eventRecords, eventDeliveries } = tablesOf(db)
      const existing = await first(
        db
          .select({ id: eventRecords.id })
          .from(eventRecords)
          .where(
            and(
              eq(eventRecords.sourceId, input.observation.sourceRef.id),
              eq(eventRecords.sourceRevision, input.observation.sourceRef.revision),
              eq(eventRecords.dedupeKey, input.observation.dedupeKey),
            ),
          ),
      )
      if (existing !== undefined) {
        const deliveries = await db
          .select({ id: eventDeliveries.id })
          .from(eventDeliveries)
          .where(eq(eventDeliveries.eventId, existing.id))
        return {
          eventId: existing.id,
          duplicate: true,
          deliveryCount: deliveries.length,
          deliveryIds: deliveries.map((delivery) => delivery.id),
        }
      }

      return await databaseSessionFor(db).transaction(
        async (tx): Promise<ObservationStoreReceipt> => {
          await beforeObservationWrite?.(tx)
          const { eventRecords, eventSubscriptions, eventDeliveries } = tablesOf(tx)
          const inserted = await first(
            tx
              .insert(eventRecords)
              .values({
                id: input.eventId,
                eventTypeId: input.observation.eventTypeRef.id,
                eventTypeRevision: input.observation.eventTypeRef.revision,
                sourceId: input.observation.sourceRef.id,
                sourceRevision: input.observation.sourceRef.revision,
                subjectType: input.observation.subject.typeId,
                subjectRef: input.observation.subject.subjectRef,
                occurredAt: input.observation.occurredAt,
                observedAt: input.observedAt,
                dedupeKey: input.observation.dedupeKey,
                summaryJson: JSON.stringify({
                  summary: input.observation.summary,
                  routingFacts: input.observation.routingFacts,
                  triggerContext: input.triggerContext,
                }),
                payloadArtifactRef: input.observation.payloadArtifactRef,
              })
              .onConflictDoNothing()
              .returning({ id: eventRecords.id }),
          )
          if (inserted === undefined) {
            const duplicate = await first(
              tx
                .select({ id: eventRecords.id })
                .from(eventRecords)
                .where(
                  and(
                    eq(eventRecords.sourceId, input.observation.sourceRef.id),
                    eq(eventRecords.sourceRevision, input.observation.sourceRef.revision),
                    eq(eventRecords.dedupeKey, input.observation.dedupeKey),
                  ),
                ),
            )
            if (duplicate === undefined) {
              throw new Error('event observation conflict did not expose the existing event')
            }
            const deliveries = await tx
              .select({ id: eventDeliveries.id })
              .from(eventDeliveries)
              .where(eq(eventDeliveries.eventId, duplicate.id))
            return {
              eventId: duplicate.id,
              duplicate: true,
              deliveryCount: deliveries.length,
              deliveryIds: deliveries.map((delivery) => delivery.id),
            }
          }
          const exactSubscriptions = await tx
            .select()
            .from(eventSubscriptions)
            .where(
              and(
                eq(eventSubscriptions.mode, 'exact'),
                eq(eventSubscriptions.eventTypeId, input.observation.eventTypeRef.id),
                eq(eventSubscriptions.eventTypeRevision, input.observation.eventTypeRef.revision),
                eq(eventSubscriptions.subjectType, input.observation.subject.typeId),
                eq(eventSubscriptions.subjectRef, input.observation.subject.subjectRef),
                eq(eventSubscriptions.state, 'active'),
              ),
            )
          const filteredSubscriptions = await materializeFilteredSubscriptions(
            tx,
            input.observation.subject,
            input.routingSubscriptions,
          )
          const subscriptions = [...exactSubscriptions, ...filteredSubscriptions]
          // RFC-359 W6-T25 —— 投递扇出按批。id 仍按订阅顺序逐个铸造，落库行与顺序不变。
          const deliveryRows = subscriptions.map((subscription) => ({
            id: input.nextId(),
            eventId: input.eventId,
            subscriptionId: subscription.id,
            subscriberKind: subscription.subscriberKind,
            subscriberRef: subscription.subscriberRef,
            deliveryClass: input.eventType.deliveryClass,
            state: 'pending' as const,
            attemptCount: 0,
            nextAttemptAt: input.observedAt,
            createdAt: input.observedAt,
          }))
          await insertInBatches(tx, eventDeliveries, deliveryRows, (batch) => {
            return tx.insert(eventDeliveries).values([...batch])
          })
          return {
            eventId: input.eventId,
            duplicate: false,
            deliveryCount: subscriptions.length,
            deliveryIds: deliveryRows.map((row) => row.id),
          }
        },
      )
    },

    async listPendingDeliveries(subscriber, limit) {
      const { eventDeliveries, eventRecords } = tablesOf(db)
      const rows = await db
        .select({
          deliveryId: eventDeliveries.id,
          eventId: eventDeliveries.eventId,
          subscriptionId: eventDeliveries.subscriptionId,
          subscriberKind: eventDeliveries.subscriberKind,
          subscriberRef: eventDeliveries.subscriberRef,
          eventTypeId: eventRecords.eventTypeId,
          eventTypeRevision: eventRecords.eventTypeRevision,
          sourceId: eventRecords.sourceId,
          sourceRevision: eventRecords.sourceRevision,
          subjectType: eventRecords.subjectType,
          subjectRef: eventRecords.subjectRef,
          deliveryClass: eventDeliveries.deliveryClass,
          occurredAt: eventRecords.occurredAt,
          summaryJson: eventRecords.summaryJson,
          payloadArtifactRef: eventRecords.payloadArtifactRef,
          attemptCount: eventDeliveries.attemptCount,
          createdAt: eventDeliveries.createdAt,
        })
        .from(eventDeliveries)
        .innerJoin(eventRecords, eq(eventRecords.id, eventDeliveries.eventId))
        .where(
          and(
            eq(eventDeliveries.subscriberKind, subscriber.kind),
            eq(eventDeliveries.subscriberRef, subscriber.subscriberRef),
            eq(eventDeliveries.state, 'pending'),
          ),
        )
        .orderBy(asc(eventRecords.occurredAt), asc(eventRecords.id))
        .limit(Math.max(1, Math.min(1_000, limit)))
      return rows.map((row): EventDeliveryRecord => {
        const document = eventDocument(row.summaryJson)
        return {
          deliveryId: row.deliveryId,
          eventId: row.eventId,
          subscriptionId: row.subscriptionId,
          subscriber: {
            kind: row.subscriberKind as EventSubscriber['kind'],
            subscriberRef: row.subscriberRef,
          },
          eventTypeRef: { id: row.eventTypeId, revision: row.eventTypeRevision },
          sourceRef: { id: row.sourceId, revision: row.sourceRevision },
          subject: { typeId: row.subjectType, subjectRef: row.subjectRef },
          deliveryClass: row.deliveryClass,
          occurredAt: row.occurredAt,
          summary: document.summary,
          payloadArtifactRef: row.payloadArtifactRef,
          routingFacts: document.routingFacts,
          triggerContext: document.triggerContext,
          attemptCount: row.attemptCount,
          createdAt: row.createdAt,
        }
      })
    },

    async listDeliveryStatusPage(input) {
      const { eventDeliveries, eventRecords } = tablesOf(db)
      const where = and(
        ...(input.state === undefined ? [] : [eq(eventDeliveries.state, input.state)]),
        ...(input.subscriberRef === undefined
          ? []
          : [eq(eventDeliveries.subscriberRef, input.subscriberRef)]),
      )
      const total = Number(
        (await first(db.select({ count: count() }).from(eventDeliveries).where(where)))?.count ?? 0,
      )
      const items = (
        await db
          .select({
            deliveryId: eventDeliveries.id,
            eventId: eventDeliveries.eventId,
            subscriptionId: eventDeliveries.subscriptionId,
            subscriberKind: eventDeliveries.subscriberKind,
            subscriberRef: eventDeliveries.subscriberRef,
            eventTypeId: eventRecords.eventTypeId,
            eventTypeRevision: eventRecords.eventTypeRevision,
            subjectType: eventRecords.subjectType,
            subjectRef: eventRecords.subjectRef,
            state: eventDeliveries.state,
            attemptCount: eventDeliveries.attemptCount,
            nextAttemptAt: eventDeliveries.nextAttemptAt,
            claimedBy: eventDeliveries.claimedBy,
            claimExpiresAt: eventDeliveries.claimExpiresAt,
            lastError: eventDeliveries.lastError,
            createdAt: eventDeliveries.createdAt,
            acceptedAt: eventDeliveries.acceptedAt,
            deadLetterAt: eventDeliveries.deadLetterAt,
          })
          .from(eventDeliveries)
          .innerJoin(eventRecords, eq(eventRecords.id, eventDeliveries.eventId))
          .where(where)
          .orderBy(desc(eventDeliveries.createdAt), desc(eventDeliveries.id))
          .limit(Math.max(1, Math.min(200, input.limit)))
          .offset(Math.max(0, input.offset))
      ).map(
        (row): EventDeliveryStatusRecord => ({
          deliveryId: row.deliveryId,
          eventId: row.eventId,
          subscriptionId: row.subscriptionId,
          subscriber: {
            kind: row.subscriberKind as EventSubscriber['kind'],
            subscriberRef: row.subscriberRef,
          },
          eventTypeRef: { id: row.eventTypeId, revision: row.eventTypeRevision },
          subject: { typeId: row.subjectType, subjectRef: row.subjectRef },
          state: row.state,
          attemptCount: row.attemptCount,
          nextAttemptAt: row.nextAttemptAt,
          claimedBy: row.claimedBy,
          claimExpiresAt: row.claimExpiresAt,
          lastError: row.lastError,
          createdAt: row.createdAt,
          acceptedAt: row.acceptedAt,
          deadLetterAt: row.deadLetterAt,
        }),
      )
      return { items, total }
    },

    async listEventRecordPage(input) {
      const { eventTypeCatalog, eventRecords } = tablesOf(db)
      const where = and(
        eq(eventTypeCatalog.catalogVisibility, 'public'),
        ...(input.sourceId === undefined ? [] : [eq(eventRecords.sourceId, input.sourceId)]),
      )
      const total = Number(
        (
          await first(
            db
              .select({ count: count() })
              .from(eventRecords)
              .innerJoin(
                eventTypeCatalog,
                and(
                  eq(eventTypeCatalog.eventTypeId, eventRecords.eventTypeId),
                  eq(eventTypeCatalog.revision, eventRecords.eventTypeRevision),
                ),
              )
              .where(where),
          )
        )?.count ?? 0,
      )
      const items = (
        await db
          .select({
            eventId: eventRecords.id,
            eventTypeId: eventRecords.eventTypeId,
            eventTypeRevision: eventRecords.eventTypeRevision,
            sourceId: eventRecords.sourceId,
            sourceRevision: eventRecords.sourceRevision,
            subjectType: eventRecords.subjectType,
            subjectRef: eventRecords.subjectRef,
            occurredAt: eventRecords.occurredAt,
            observedAt: eventRecords.observedAt,
            summaryJson: eventRecords.summaryJson,
            payloadArtifactRef: eventRecords.payloadArtifactRef,
          })
          .from(eventRecords)
          .innerJoin(
            eventTypeCatalog,
            and(
              eq(eventTypeCatalog.eventTypeId, eventRecords.eventTypeId),
              eq(eventTypeCatalog.revision, eventRecords.eventTypeRevision),
            ),
          )
          .where(where)
          .orderBy(desc(eventRecords.observedAt), desc(eventRecords.id))
          .limit(Math.max(1, Math.min(200, input.limit)))
          .offset(Math.max(0, input.offset))
      ).map(
        (row): EventRecordAuditRecord => ({
          eventId: row.eventId,
          eventTypeRef: { id: row.eventTypeId, revision: row.eventTypeRevision },
          sourceRef: { id: row.sourceId, revision: row.sourceRevision },
          subject: { typeId: row.subjectType, subjectRef: row.subjectRef },
          occurredAt: row.occurredAt,
          observedAt: row.observedAt,
          summary: eventDocument(row.summaryJson).summary,
          payloadArtifactRef: row.payloadArtifactRef,
        }),
      )
      return { items, total }
    },

    async acceptDelivery(deliveryId, now) {
      const { eventDeliveries } = tablesOf(db)
      const result = await first(
        db
          .update(eventDeliveries)
          .set({
            state: 'accepted',
            acceptedAt: now,
            claimedBy: null,
            claimExpiresAt: null,
            lastError: null,
          })
          .where(and(eq(eventDeliveries.id, deliveryId), eq(eventDeliveries.state, 'pending')))
          .returning({ id: eventDeliveries.id }),
      )
      if (result !== undefined) return true
      return (
        (await first(
          db
            .select({ id: eventDeliveries.id })
            .from(eventDeliveries)
            .where(and(eq(eventDeliveries.id, deliveryId), eq(eventDeliveries.state, 'accepted'))),
        )) !== undefined
      )
    },

    async claimNotificationDelivery(input) {
      if (input.subscriberKinds.length === 0) return null
      const { eventDeliveries } = tablesOf(db)
      const due = or(
        and(eq(eventDeliveries.state, 'pending'), lte(eventDeliveries.nextAttemptAt, input.now)),
        and(
          eq(eventDeliveries.state, 'claimed'),
          or(
            isNull(eventDeliveries.claimExpiresAt),
            lte(eventDeliveries.claimExpiresAt, input.now),
          ),
        ),
      )
      const candidates = await db
        .select({ id: eventDeliveries.id })
        .from(eventDeliveries)
        .where(
          and(
            inArray(eventDeliveries.subscriberKind, input.subscriberKinds),
            due,
            ...(input.deliveryId === undefined ? [] : [eq(eventDeliveries.id, input.deliveryId)]),
          ),
        )
        .orderBy(asc(eventDeliveries.nextAttemptAt), asc(eventDeliveries.createdAt))
        .limit(input.deliveryId === undefined ? 20 : 1)
      for (const candidate of candidates) {
        const claimed = await first(
          db
            .update(eventDeliveries)
            .set({
              state: 'claimed',
              attemptCount: sql`${eventDeliveries.attemptCount} + 1`,
              claimedBy: input.leaseOwner,
              claimExpiresAt: input.now + input.leaseMs,
              lastError: null,
            })
            .where(and(eq(eventDeliveries.id, candidate.id), due))
            .returning({ id: eventDeliveries.id }),
        )
        if (claimed !== undefined) return await loadDeliveryRecord(db, candidate.id)
      }
      return null
    },

    async settleNotificationDelivery(input) {
      const terminal = input.state !== 'pending'
      const { eventDeliveries } = tablesOf(db)
      const result = await first(
        db
          .update(eventDeliveries)
          .set({
            state: input.state,
            nextAttemptAt: input.nextAttemptAt,
            claimedBy: null,
            claimExpiresAt: null,
            lastError: input.error,
            acceptedAt: input.state === 'accepted' ? input.now : null,
            deadLetterAt: input.state === 'dead-letter' ? input.now : null,
            ...(terminal ? {} : { acceptedAt: null, deadLetterAt: null }),
          })
          .where(
            and(
              eq(eventDeliveries.id, input.deliveryId),
              eq(eventDeliveries.state, 'claimed'),
              eq(eventDeliveries.claimedBy, input.leaseOwner),
              eq(eventDeliveries.attemptCount, input.attemptCount),
            ),
          )
          .returning({ id: eventDeliveries.id }),
      )
      return result !== undefined
    },

    async listObserverActivations() {
      const { observerActivations } = tablesOf(db)
      const rows = await db
        .select()
        .from(observerActivations)
        .orderBy(asc(observerActivations.sourceId), desc(observerActivations.sourceRevision))
      return rows.map(activationRecord)
    },

    async claimDueObserver(input) {
      const { observerActivations, eventSources, eventSubscriptions, eventObserverRuns } =
        tablesOf(db)
      const candidates = await db
        .select()
        .from(observerActivations)
        .where(
          and(
            inArray(observerActivations.state, ['active', 'draining']),
            or(
              isNull(observerActivations.nextScanAt),
              lte(observerActivations.nextScanAt, input.now),
            ),
            or(
              isNull(observerActivations.leaseExpiresAt),
              lte(observerActivations.leaseExpiresAt, input.now),
            ),
          ),
        )
        // WHERE 里**故意**收了 nextScanAt IS NULL（还没扫过的 observer）。PostgreSQL
        // 默认把 NULL 排最后，due 的存量填满 LIMIT 20 后新 observer 永远扫不到。
        .orderBy(
          engineOf(db).ascNullsFirst(observerActivations.nextScanAt),
          asc(observerActivations.sourceId),
        )
        .limit(20)

      for (const candidate of candidates) {
        if (candidate.subscriberCount === 0 || candidate.state === 'draining') {
          await db
            .update(observerActivations)
            .set({
              state: 'idle',
              nextScanAt: null,
              leaseOwner: null,
              leaseExpiresAt: null,
              updatedAt: input.now,
            })
            .where(
              and(
                eq(observerActivations.sourceId, candidate.sourceId),
                eq(observerActivations.sourceRevision, candidate.sourceRevision),
                eq(observerActivations.generation, candidate.generation),
              ),
            )
          continue
        }
        const sourceRow = await first(
          db
            .select()
            .from(eventSources)
            .where(
              and(
                eq(eventSources.sourceId, candidate.sourceId),
                eq(eventSources.revision, candidate.sourceRevision),
                eq(eventSources.state, 'published'),
              ),
            ),
        )
        if (sourceRow === undefined) continue
        const source = eventSourceDescriptorSchema.parse(
          JSON.parse(sourceRow.descriptorJson) as unknown,
        )
        const subjectRows = await db
          .select({
            subjectType: eventSubscriptions.subjectType,
            subjectRef: eventSubscriptions.subjectRef,
          })
          .from(eventSubscriptions)
          .where(
            and(
              eq(eventSubscriptions.mode, 'exact'),
              eq(eventSubscriptions.sourceId, candidate.sourceId),
              eq(eventSubscriptions.sourceRevision, candidate.sourceRevision),
              eq(eventSubscriptions.state, 'active'),
            ),
          )
        const subjects = uniqueSubjects(subjectRows)
        const leaseEpoch = candidate.leaseEpoch + 1
        const claimed = await first(
          db
            .update(observerActivations)
            .set({
              leaseOwner: input.leaseOwner,
              leaseEpoch,
              leaseExpiresAt: input.now + input.leaseMs,
              lastScanAt: input.now,
              updatedAt: input.now,
            })
            .where(
              and(
                eq(observerActivations.sourceId, candidate.sourceId),
                eq(observerActivations.sourceRevision, candidate.sourceRevision),
                eq(observerActivations.generation, candidate.generation),
                eq(observerActivations.leaseEpoch, candidate.leaseEpoch),
                or(
                  isNull(observerActivations.leaseExpiresAt),
                  lte(observerActivations.leaseExpiresAt, input.now),
                ),
              ),
            )
            .returning({ sourceId: observerActivations.sourceId }),
        )
        if (claimed === undefined) continue
        await insertOne(db, eventObserverRuns, {
          id: input.runId,
          sourceId: candidate.sourceId,
          sourceRevision: candidate.sourceRevision,
          generation: candidate.generation,
          leaseEpoch,
          wakeEpoch: candidate.wakeEpoch,
          cursorBeforeJson: candidate.cursorJson,
          state: 'running',
          startedAt: input.now,
        })
        return {
          runId: input.runId,
          source,
          generation: candidate.generation,
          leaseOwner: input.leaseOwner,
          leaseEpoch,
          wakeEpoch: candidate.wakeEpoch,
          cursorJson: candidate.cursorJson,
          subjects: rotatingSubjectBatch(subjects, source.batchSize, candidate.leaseEpoch),
        }
      }
      return null
    },

    async settleObserver(input) {
      return await databaseSessionFor(db).transaction(async (tx) => {
        const {
          observerActivations,
          eventRecords,
          eventSubscriptions,
          eventDeliveries,
          eventObserverRuns,
        } = tablesOf(tx)
        // 读—改—写：下面两处 `nextScanAt` 都由这次读到的 `activation.wakeEpoch` 决定，而 UPDATE 的
        // where 只围 `leaseEpoch`——`wakeEpoch` 恰恰是**不持租约**的 `nudgeObserver` 在写。不先锁住
        // 激活行，PG 的 READ COMMITTED 下一次跑到半途的 nudge 会被结算悄悄抹掉：下一次扫描被推到
        // 整整一个 poll 间隔之后而不是立刻（tests/rfc359-w8-t28-lost-update.test.ts L3）。
        // 主键是 (sourceId, sourceRevision)；按 sourceId 取锁是它的超集，同源的所有版本一起串行化。
        // 加锁顺序（激活行 → 订阅行）与 `subscribe` / `cancelSubscription`（订阅行 → 激活行）相反，
        // 但两边**锁的订阅行不相交**：那两条只碰 `mode = 'exact'` 的行，这里只插 routing 物化出来的
        // `mode = 'filtered'` 行，读 exact 订阅走的是不加锁的普通 SELECT。因此构不成环。
        await engineOf(tx).lockAggregateRoot(
          tx,
          observerActivations,
          observerActivations.sourceId,
          input.run.source.sourceRef.id,
        )
        const activation = await first(
          tx
            .select()
            .from(observerActivations)
            .where(
              and(
                eq(observerActivations.sourceId, input.run.source.sourceRef.id),
                eq(observerActivations.sourceRevision, input.run.source.sourceRef.revision),
              ),
            ),
        )
        const current =
          activation !== undefined &&
          activation.generation === input.run.generation &&
          activation.leaseOwner === input.run.leaseOwner &&
          activation.leaseEpoch === input.run.leaseEpoch &&
          activation.subscriberCount > 0 &&
          activation.state === 'active'
        if (!current) {
          await tx
            .update(eventObserverRuns)
            .set({ state: 'obsolete', finishedAt: input.now })
            .where(eq(eventObserverRuns.id, input.run.runId))
          return 'obsolete' as const
        }

        if (input.errorCode !== null) {
          const nudgedDuringRun = activation.wakeEpoch > input.run.wakeEpoch
          await tx
            .update(eventObserverRuns)
            .set({
              state: 'failed',
              finishedAt: input.now,
              errorCode: input.errorCode,
              errorDetail: input.errorDetail,
            })
            .where(eq(eventObserverRuns.id, input.run.runId))
          await tx
            .update(observerActivations)
            .set({
              leaseOwner: null,
              leaseExpiresAt: null,
              nextScanAt: nudgedDuringRun
                ? input.now
                : input.now +
                  effectiveObserverPollIntervalMs(
                    Math.min(input.run.source.pollIntervalMs, 30_000),
                  ),
              lastErrorCode: input.errorCode,
              updatedAt: input.now,
            })
            .where(
              and(
                eq(observerActivations.sourceId, input.run.source.sourceRef.id),
                eq(observerActivations.sourceRevision, input.run.source.sourceRef.revision),
                eq(observerActivations.leaseEpoch, input.run.leaseEpoch),
              ),
            )
          return 'failed' as const
        }

        for (const item of input.observations) {
          const existing = await first(
            tx
              .select({ id: eventRecords.id })
              .from(eventRecords)
              .where(
                and(
                  eq(eventRecords.sourceId, item.observation.sourceRef.id),
                  eq(eventRecords.sourceRevision, item.observation.sourceRef.revision),
                  eq(eventRecords.dedupeKey, item.observation.dedupeKey),
                ),
              ),
          )
          if (existing !== undefined) continue
          const inserted = await first(
            tx
              .insert(eventRecords)
              .values({
                id: item.eventId,
                eventTypeId: item.observation.eventTypeRef.id,
                eventTypeRevision: item.observation.eventTypeRef.revision,
                sourceId: item.observation.sourceRef.id,
                sourceRevision: item.observation.sourceRef.revision,
                subjectType: item.observation.subject.typeId,
                subjectRef: item.observation.subject.subjectRef,
                occurredAt: item.observation.occurredAt,
                observedAt: input.now,
                dedupeKey: item.observation.dedupeKey,
                summaryJson: JSON.stringify({
                  summary: item.observation.summary,
                  routingFacts: item.observation.routingFacts,
                  triggerContext: item.triggerContext,
                }),
                payloadArtifactRef: item.observation.payloadArtifactRef,
              })
              .onConflictDoNothing()
              .returning({ id: eventRecords.id }),
          )
          if (inserted === undefined) continue
          const exactSubscriptions = await tx
            .select()
            .from(eventSubscriptions)
            .where(
              and(
                eq(eventSubscriptions.mode, 'exact'),
                eq(eventSubscriptions.eventTypeId, item.observation.eventTypeRef.id),
                eq(eventSubscriptions.eventTypeRevision, item.observation.eventTypeRef.revision),
                eq(eventSubscriptions.subjectType, item.observation.subject.typeId),
                eq(eventSubscriptions.subjectRef, item.observation.subject.subjectRef),
                eq(eventSubscriptions.state, 'active'),
              ),
            )
          const filteredSubscriptions = await materializeFilteredSubscriptions(
            tx,
            item.observation.subject,
            item.routingSubscriptions,
          )
          const subscriptions = [...exactSubscriptions, ...filteredSubscriptions]
          // RFC-359 W6-T25 —— 投递扇出按批（一次观测轮的行数 = 观测数 × 订阅数）。
          await insertInBatches(
            tx,
            eventDeliveries,
            subscriptions.map((subscription) => ({
              id: input.nextId(),
              eventId: item.eventId,
              subscriptionId: subscription.id,
              subscriberKind: subscription.subscriberKind,
              subscriberRef: subscription.subscriberRef,
              deliveryClass: item.eventType.deliveryClass,
              state: 'pending' as const,
              attemptCount: 0,
              nextAttemptAt: input.now,
              createdAt: input.now,
            })),
            (batch) => {
              return tx.insert(eventDeliveries).values([...batch])
            },
          )
        }

        await tx
          .update(eventObserverRuns)
          .set({
            state: 'completed',
            cursorAfterJson: input.cursorJson,
            observationCount: input.observations.length,
            finishedAt: input.now,
          })
          .where(eq(eventObserverRuns.id, input.run.runId))
        const nudgedDuringRun = activation.wakeEpoch > input.run.wakeEpoch
        await tx
          .update(observerActivations)
          .set({
            cursorJson: input.cursorJson,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextScanAt: nudgedDuringRun
              ? input.now
              : input.now + effectiveObserverPollIntervalMs(input.run.source.pollIntervalMs),
            lastSuccessAt: input.now,
            lastErrorCode: null,
            updatedAt: input.now,
          })
          .where(
            and(
              eq(observerActivations.sourceId, input.run.source.sourceRef.id),
              eq(observerActivations.sourceRevision, input.run.source.sourceRef.revision),
              eq(observerActivations.leaseEpoch, input.run.leaseEpoch),
            ),
          )
        return 'completed' as const
      })
    },
  }
}
