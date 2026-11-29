import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

const drains = new WeakMap<PersistenceDb, () => Promise<void>>()

/**
 * RFC-634 Track A2: zero-runtime-import WeakMap leaf so `eachProvider.ts` does not eagerly pull
 * `taskLifecycleCommittedEvents.ts` (327 transitive modules) into every isolated backend test.
 */
export function registerTaskLifecycleEffectDrain(
  db: PersistenceDb,
  drain: () => Promise<void>,
): void {
  drains.set(db, drain)
}

/** Drain outside the serialized projector: a terminal sweep publishes a new receipt itself. */
export async function drainTaskLifecycleTestEffects(db: PersistenceDb): Promise<void> {
  await drains.get(db)?.()
  drains.delete(db)
}
