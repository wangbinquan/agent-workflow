// RFC-657 (RFC-294 S17 batch 4): the platform's read of committed events by type, for a producer's own projections.
// The statement moved verbatim from collaboration's WebSocket projection (`collaborationCommittedEventWsProjector.ts`
// at 624ed4885): a producer's events of one family and type from a moment on, oldest first (occurred, then created),
// bounded.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, asc, eq, gte } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CommittedEventFamily, CommittedEventProducer } from './types'

export async function listCommittedEventPayloadsSince(
  db: PersistenceDb,
  input: Readonly<{
    producer: CommittedEventProducer
    family: CommittedEventFamily
    eventType: string
    occurredAtFrom: number
    limit: number
  }>,
): Promise<readonly { readonly payloadJson: string }[]> {
  const { committedEvents } = tablesOf(db)
  return await db
    .select({ payloadJson: committedEvents.payloadJson })
    .from(committedEvents)
    .where(
      and(
        eq(committedEvents.producer, input.producer),
        eq(committedEvents.family, input.family),
        eq(committedEvents.eventType, input.eventType),
        gte(committedEvents.occurredAt, input.occurredAtFrom),
      ),
    )
    .orderBy(asc(committedEvents.occurredAt), asc(committedEvents.createdAt))
    .limit(input.limit)
}
