// RFC-666 (RFC-294 S17 batch 10) — the skill rows knowledge-evolution's fusion persistence reads: the target skill (ready
// only) its decision claim, apply re-check and access view read, the actor's grant on it, and the versions a fusion
// recorded (decision recovery after a restart). Resource Catalog owns `skills`, `skill_versions` and `resource_grants`;
// the statements moved here verbatim from `knowledge-evolution/infrastructure/fusionRepository.ts` (the grant read is
// `foreignResourceGrantRows`'s, the same statement). Bootstrap hands the factory over; the fusion persistence binds the
// handle it holds — its own transaction, the skill write scene's committing transaction for the apply re-check, or its
// root handle. What a stale token, a missing grant or an untrustworthy version means stays with the fusion.

import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, desc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createForeignResourceGrantRows } from '../foreignResourceGrantRows'

export function createFusionSkillRows(db: PersistenceDb) {
  return Object.freeze({
    /** The skill with this id whose reservation is `ready` (every column), or undefined. */
    async readySkill(skillId: string) {
      const { skills } = tablesOf(db)
      return await first(
        db
          .select()
          .from(skills)
          .where(and(eq(skills.id, skillId), eq(skills.reservationState, 'ready'))),
      )
    },
    /** The user's grant level on the skill, or null. */
    async grantLevel(skillId: string, userId: string) {
      return await createForeignResourceGrantRows(db).grantLevel('skill', skillId, userId)
    },
    /** Every version row the fusion recorded (every column), highest version first. */
    async fusionVersions(fusionId: string) {
      const { skillVersions } = tablesOf(db)
      return await db
        .select()
        .from(skillVersions)
        .where(eq(skillVersions.fusionId, fusionId))
        .orderBy(desc(skillVersions.versionIndex))
    },
  })
}
