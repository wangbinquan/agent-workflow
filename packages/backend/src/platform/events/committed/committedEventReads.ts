// RFC-657 (RFC-294 S17 batch 4): the platform's read of committed events by type, for a producer's own projections.
// The statement moved verbatim from collaboration's WebSocket projection (`collaborationCommittedEventWsProjector.ts`
// at 624ed4885): a producer's events of one family and type from a moment on, oldest first (occurred, then created),
// bounded.
// RFC-683 (RFC-294 S15 batch 5a; the S17 ledger's last entry): the read of one operation's committed events of a type,
// for the producer that appended them. The statement moved verbatim from collaboration's clarify automatic dispatch
// (`infrastructure/clarify/autoDispatch.ts:627-638` at da32c89e7): the same four predicates in the same order, no
// `ORDER BY`, no `LIMIT`, on the handle it is given (the root handle there).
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

/** RFC-683: one operation's committed events of one producer, family and type (unordered, unbounded, as HEAD read them). */
export function listCommittedEventPayloadsByOperation(
  db: PersistenceDb,
  input: Readonly<{
    producer: CommittedEventProducer
    family: CommittedEventFamily
    operationRef: string
    eventType: string
  }>,
): PromiseLike<readonly { readonly payloadJson: string }[]> {
  const { committedEvents } = tablesOf(db)
  return db
    .select({ payloadJson: committedEvents.payloadJson })
    .from(committedEvents)
    .where(
      and(
        eq(committedEvents.producer, input.producer),
        eq(committedEvents.family, input.family),
        eq(committedEvents.operationRef, input.operationRef),
        eq(committedEvents.eventType, input.eventType),
      ),
    )
}
