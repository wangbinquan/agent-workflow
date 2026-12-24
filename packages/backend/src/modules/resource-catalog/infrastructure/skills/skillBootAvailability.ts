// Which instance of the boot availability (`domain/skills/skillBootAvailability.ts`) speaks for a database.
//
// RFC-652: one per session, attached to the session's database handle before any module is composed and activated before
// any consumer or HTTP can observe persisted rows. A handle with none attached is ungated (maintenance worker, CLI, unit
// tests).

import { databaseStateKey, databaseStateOf } from '@/platform/persistence/sessionTables'
import type { SkillBootAvailability } from '../../domain/skills/skillBootAvailability'

/** A handle no session attached an instance to (maintenance worker, CLI, tests): never gated, marks ignored. */
const UNGATED: SkillBootAvailability = Object.freeze({
  activate() {
    throw new Error('skill-boot-availability-unattached')
  },
  ensureActive() {
    throw new Error('skill-boot-availability-unattached')
  },
  markVerified: () => undefined,
  unmarkVerified: () => undefined,
  isAvailable: () => true,
  isInjectable: () => true,
})

interface SkillBootAvailabilityState {
  availability: SkillBootAvailability
}
const skillBootAvailabilityState = databaseStateKey<SkillBootAvailabilityState>(() => ({
  availability: UNGATED,
}))

/**
 * Attach the session's instance to its own database (RFC-548 per-database state). Returns the detach, which restores
 * the ungated default only while this exact instance is still the attached one.
 */
export function attachSkillBootAvailability(
  db: object,
  availability: SkillBootAvailability,
): () => void {
  const state = databaseStateOf(db, skillBootAvailabilityState)
  state.availability = availability
  return () => {
    if (state.availability === availability) state.availability = UNGATED
  }
}

/** The instance attached to `handle`'s database (its transactions share it); the ungated default when none is. */
export function skillBootAvailabilityOf(handle: object): SkillBootAvailability {
  return databaseStateOf(handle, skillBootAvailabilityState).availability
}
