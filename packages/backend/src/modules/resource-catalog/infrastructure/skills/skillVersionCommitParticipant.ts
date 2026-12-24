// RFC-353 T6（RFC-294 W4-E3）—— 技能版本提交写入面的「读 live 行」那一半。判据全在
// `domain/skills/skillVersionCommit`；写入参与者、写入场景与融合的 tx-bound participant
// （`skillTreeVersionParticipant.ts`）共用这一份读取。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'

import type { PersistenceTx } from '@/platform/persistence/persistenceDb'

import type { SkillVersionCompositeLive } from '../../domain/skills/skillVersionCommit'

export async function readSkillVersionCompositeLive(
  transaction: PersistenceTx,
  skillId: string,
): Promise<SkillVersionCompositeLive | null> {
  const { skills } = tablesOf(transaction)
  const rows = await transaction
    .select({
      id: skills.id,
      contentVersion: skills.contentVersion,
      metaRevision: skills.metaRevision,
      ownerUserId: skills.ownerUserId,
      aclRevision: skills.aclRevision,
      visibility: skills.visibility,
    })
    .from(skills)
    .where(eq(skills.id, skillId))
    .limit(1)
  return rows[0] ?? null
}
