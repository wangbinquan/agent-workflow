// Which skills this session may hand out (RFC-170 §invariant④, RFC-652).
//
// A skill's current version snapshot is the authority on its files. That a row says `snapshot-authoritative` only records
// that the snapshot was trusted once; it does not say that it is still intact now. So a session starts with an empty set
// of verified skills, re-hashes every snapshot against its recorded digest, and lets a skill in when they agree. The set
// belongs to one session and is not persisted: bootstrap makes one instance per session and attaches it to the session's
// database (`infrastructure/skills/skillBootAvailability.ts`).

/** The minimal row shape the availability predicate needs. */
export interface SkillAvailabilityRow {
  readonly id: string
  readonly reservationState?: string | null
  readonly versionState?: string | null
}

export interface SkillBootAvailability {
  /** Production boot boundary: hide every persisted skill until this boot verifies it (clears, then activates). */
  activate(): void
  /** The gate restricts from here on and keeps the marks there are: the re-hashing pass, after the boot step cleared them. */
  ensureActive(): void
  /** A just-written / freshly-verified managed snapshot is available immediately. */
  markVerified(skillId: string): void
  /** A committed generation is hidden until its exact live publish is proven. */
  unmarkVerified(skillId: string): void
  /**
   * The ONE availability predicate shared by every skill entry point. True (no gating) until activated. Once active
   * (RFC-178: skills are managed-only): reservation 'ready' + version_state 'snapshot-authoritative' + verified this
   * boot (content re-hash passed) — a durable authoritative flag alone is NOT enough (G6-4).
   */
  isAvailable(row: SkillAvailabilityRow): boolean
  /**
   * The RUNTIME injection variant, keyed only on (id, sourceKind): a managed skill must be verified this boot to be
   * staged into a spawn; a `project` skill is not a platform snapshot and is not gated. True until activated.
   */
  isInjectable(skill: { readonly id: string; readonly sourceKind: 'managed' | 'project' }): boolean
}

export function createSkillBootAvailability(): SkillBootAvailability {
  /** Managed skillIds whose CURRENT snapshot passed integrity re-hash THIS boot. */
  const verified = new Set<string>()
  /** The gate only restricts once activated (production boot). */
  let active = false
  return Object.freeze<SkillBootAvailability>({
    activate() {
      verified.clear()
      active = true
    },
    ensureActive() {
      active = true
    },
    markVerified(skillId) {
      verified.add(skillId)
    },
    unmarkVerified(skillId) {
      verified.delete(skillId)
    },
    isAvailable(row) {
      if (!active) return true
      return (
        (row.reservationState ?? 'ready') === 'ready' &&
        row.versionState === 'snapshot-authoritative' &&
        verified.has(row.id)
      )
    },
    isInjectable(skill) {
      if (!active) return true
      if (skill.sourceKind === 'managed') return verified.has(skill.id)
      return true
    },
  })
}
