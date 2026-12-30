// One writer per skill (RFC-170 §6a). Every write of a skill's content, a deletion too, inserts a lock row for it in the
// transaction that records the write; a second writer runs into the primary key and answers 409. The lock goes in the
// transaction that settles its holder, so a write that is committed but not yet published still keeps others out.
//
// RFC-401 T5: the holder is the record of the skill write scene (`op_id` = `skill_apply_journal.id`).

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { ConflictError } from '@/platform/errors/domainErrors'

/**
 * Acquire the exclusion locks for an op: one row per affected skillId. PK
 * conflict on ANY id (another active op holds it) → ConflictError. Must run in
 * the SAME tx as the INSERT of the row that owns `opId` (for a write that is the
 * journal row of the skill write scene).
 */
export async function acquireOpLocks(
  tx: PersistenceTx,
  opId: string,
  skillIds: readonly string[],
): Promise<void> {
  const unique = [...new Set(skillIds)]
  for (const id of unique) {
    try {
      const { skillOperationLocks } = tablesOf(tx)
      await insertOne(tx, skillOperationLocks, { lockedSkillId: id, opId })
    } catch (err) {
      // PRIMARY KEY / UNIQUE violation → the skill is busy under another op.
      if (isUniqueViolation(tx, err)) {
        throw new ConflictError(
          'skill-operation-busy',
          `skill ${id} is busy under another operation`,
        )
      }
      throw err
    }
  }
}

/** Release every lock held by this op (finish or rollback). Same-tx as the
 *  terminal state write. */
export async function releaseOpLocks(tx: PersistenceTx, opId: string): Promise<void> {
  const { skillOperationLocks } = tablesOf(tx)
  await tx.delete(skillOperationLocks).where(eq(skillOperationLocks.opId, opId))
}

/** 唯一冲突的判别交给引擎能力面——驱动错误形状是 provider 差异的唯一容身处（RFC-359）。 */
function isUniqueViolation(tx: PersistenceTx, err: unknown): boolean {
  return engineOf(tx).classifyError(err) === 'unique-violation'
}
