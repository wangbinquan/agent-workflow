// What a test reads off one session's skill boot availability. The instance answers only the predicates production asks,
// so "this boot verified the skill" is asked as "the skill may be injected", which says the same while the gate is on.
import type { SkillBootAvailability } from '@/modules/resource-catalog/infrastructure/legacy/skillBootVerify'

/** The gate restricts: an id nobody marked is hidden. */
export function gateIsOn(availability: SkillBootAvailability): boolean {
  return !availability.isInjectable({ id: 'never-marked', sourceKind: 'managed' })
}

export function isVerified(availability: SkillBootAvailability, skillId: string): boolean {
  if (!gateIsOn(availability)) throw new Error('the gate is off: every skill reads as verified')
  return availability.isInjectable({ id: skillId, sourceKind: 'managed' })
}
