// RFC-170 T9 (§invariant④) — a managed skill whose snapshot did not verify this
// boot (unverified or quarantined) must NOT be injected into a runtime spawn.
// Thrown by the pre-spawn resolver / stageSkills terminal check; deliberately a
// distinct, NON-swallowable type so the claude best-effort staging path re-raises
// it (fail-closed) instead of silently continuing with a corrupt/missing skill.
//
// RFC-721 (RFC-294 W9-C2 step 1): resource-catalog's error, so it lives in its domain (it was in
// `platform/errors/domainErrors.ts`, which keeps no business vocabulary). Code, message, category and name unchanged.
import { DomainError } from '@/platform/errors/domainErrors'

export class SkillQuarantinedError extends DomainError {
  constructor(skillName: string, details?: unknown) {
    super(
      'skill-quarantined',
      `skill '${skillName}' is not available this boot (snapshot unverified or quarantined); it cannot be injected`,
      'conflict',
      details,
    )
    this.name = 'SkillQuarantinedError'
  }
}
