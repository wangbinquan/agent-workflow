// RFC-735 — an operation that a release before RFC-401 left behind, as boot recovery finds it.
//
// Production opens no `skill_operations` row any more: a skill write goes through the journal of the skill write scene
// (`infrastructure/skills/skillAtomicApply.ts`), which takes the same per-skill lock. Rows of an older release are still drained
// at boot (`recoverSkillOperations`), so the cases about that drain lay one down here: the row in phase `intent` and its
// lock, in the caller's transaction. The lock goes through production's own `acquireOpLocks`, so a busy skill is refused
// here exactly as it is for a write.
import { ulid } from 'ulid'

import { acquireOpLocks } from '@/modules/resource-catalog/infrastructure/skills/skillLocks'
import {
  listActiveOps,
  type SkillOperationRow,
} from '@/modules/resource-catalog/infrastructure/skills/skillOperationLog'
import { type SkillOpKind } from '@/modules/resource-catalog/domain/skills/skillOperationRecovery'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

export interface PlantedSkillOperation extends Partial<
  Pick<
    SkillOperationRow,
    'stagingPath' | 'candidatePath' | 'targetVersion' | 'ownerUserId' | 'preconditionJson'
  >
> {
  readonly skillId: string
  readonly kind: SkillOpKind
}

/** Lay the operation down: its lock first, then its row in phase `intent`. Returns the operation's id. */
export async function plantSkillOperation(
  tx: PersistenceTx,
  operation: PlantedSkillOperation,
): Promise<string> {
  const opId = ulid()
  await acquireOpLocks(tx, opId, [operation.skillId])
  await insertOne(tx, tablesOf(tx).skillOperations, {
    ...operation,
    opId,
    phase: 'intent',
    active: 1,
  })
  return opId
}

/** The skill's unfinished operation, out of the list boot recovery works through. */
export async function activeSkillOperation(
  db: PersistenceDb,
  skillId: string,
): Promise<SkillOperationRow | null> {
  return (await listActiveOps(db)).find((operation) => operation.skillId === skillId) ?? null
}
