// RFC-170 §9/§6a — boot recovery for a crashed `reserve` (creation) op.
//
// Forward (in createManagedSkill): intent(insert 'reserving' row + lock) →
// fs-staged(write SKILL.md) → fs-published(commitSkillVersion v1) →
// db-committed(flip to 'ready') → done. The reserving row is invisible to
// getSkill/list until 'ready', so a crash mid-create never surfaces a partial
// skill. Recovery:
//   phase < db-committed → rollback: the create never became visible → drop the
//     reserving row + its files (nothing depended on it).
//   phase ≥ db-committed → rollforward: 'ready' was set → ensure it (idempotent)
//     and finish. The skill is a complete, published skill.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
import type { OpRecoveryHandler } from '@/modules/resource-catalog/infrastructure/legacy/skillOpRecoveryDriver'
import { decodeSkillOperationIdentity } from '../../domain/skills/skillOperationRecovery'

export const reserveRecoveryHandler: OpRecoveryHandler = {
  // phase < db-committed: discard the never-published files.
  rollbackFs: async ({ creationContent }, op) => {
    const { skillId } = decodeSkillOperationIdentity(op.preconditionJson, op.skillId)
    await creationContent.discard(creationContent.plan(skillId))
  },
  recoverDb: async (tx, op, dir) => {
    if (dir === 'rollback') {
      const { skills } = tablesOf(tx)
      // Drop the reserving row (the create never completed).
      await tx.delete(skills).where(eq(skills.id, op.skillId))
    } else {
      const { skills } = tablesOf(tx)
      // 'ready' should already be set in the db-committed tx; make sure of it.
      await tx.update(skills).set({ reservationState: 'ready' }).where(eq(skills.id, op.skillId))
    }
  },
}
