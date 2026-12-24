// The operations older versions wrote a skill through (RFC-170 §6a): reserve, migrate, delete and version-write, one row
// each, with the phase it had reached. RFC-401 T5 moved every write onto the records of the skill write scene, so nothing
// opens one any more. What is left are the steps that settle what an older version left behind: at boot
// (`skillOperationRecovery.ts`), and in the roll-forward of old package and Intent records.
//
// The rules they were written by, which recovery reads a row's phase with:
//   ① before ANY FS side effect, the phase='intent' row is COMMITted (locks
//      acquired in the SAME tx);
//   ② each FS step is followed by its own phase-advance COMMIT;
//   ③ phase='db-committed' shares the tx with the authoritative skills write;
//   ⑤ finishOperation sets phase='done' + active=0 and releases locks same-tx.
//
// All mutators take a PersistenceTx so they compose into the caller's transaction;
// read helpers accept either a tx or the database handle.
//
// RFC-359 W4-D23b：这一层从 `dbTxSync` 的**同步** SQLite 面迁到中立事务原语
// （`platform/persistence/databaseTransaction.ts`），两个 provider 才可能共用同一套崩溃安全机器。
// 语义逐条不变：阶段边界仍是各自独立的一笔提交，锁仍与意图行同事务、活到 done 为止。

import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { SkillOpPhase } from '../../domain/skills/skillOperationRecovery'
import { releaseOpLocks } from './skillLocks'

export type SkillOperationRow = PersistenceTables['skillOperations']['$inferSelect']

/**
 * §6a step ②: advance the phase after an FS side effect (its own COMMIT), or —
 * for db-committed — inside the caller's authoritative-write tx. `patch` lets a
 * step persist newly-produced paths/fingerprints (e.g. candidate_fingerprint
 * after capture). Throws if the op is absent or already inactive.
 */
export async function advancePhase(
  tx: PersistenceTx,
  opId: string,
  phase: SkillOpPhase,
  patch: Partial<
    Pick<
      SkillOperationRow,
      | 'stagingPath'
      | 'backupPath'
      | 'candidatePath'
      | 'candidateFingerprint'
      | 'backupFingerprint'
      | 'targetVersion'
      | 'generation'
    >
  > = {},
): Promise<void> {
  const { skillOperations } = tablesOf(tx)
  // Read-then-check inside the caller's tx (the update result carries no affected-row
  // count across both engines). Atomic within the surrounding transaction.
  const existing = (
    await tx
      .select({ active: skillOperations.active })
      .from(skillOperations)
      .where(eq(skillOperations.opId, opId))
      .limit(1)
  )[0]
  if (!existing || existing.active !== 1) {
    throw new ValidationError(
      'skill-operation-inactive',
      `skill operation ${opId} not found or already inactive`,
    )
  }
  await tx
    .update(skillOperations)
    .set({ phase, ...patch })
    .where(eq(skillOperations.opId, opId))
}

/**
 * §6a step ⑤: terminal success. Sets phase='done' + active=0 and releases the
 * op's locks in ONE tx (invariant: locks live until done, not db-committed).
 */
export async function finishOperation(tx: PersistenceTx, opId: string): Promise<void> {
  const { skillOperations } = tablesOf(tx)
  await tx
    .update(skillOperations)
    .set({ phase: 'done', active: 0 })
    .where(eq(skillOperations.opId, opId))
  await releaseOpLocks(tx, opId)
}

/**
 * Rollback terminal: mark the op inactive and release its locks. The row is
 * retained (active=0) for audit; recovery treats absent-or-inactive identically.
 */
export async function abandonOperation(tx: PersistenceTx, opId: string): Promise<void> {
  const { skillOperations } = tablesOf(tx)
  await tx.update(skillOperations).set({ active: 0 }).where(eq(skillOperations.opId, opId))
  await releaseOpLocks(tx, opId)
}

/** All active ops (boot recovery iterates these while locks are still held). */
export async function listActiveOps(
  dbOrTx: PersistenceDb | PersistenceTx,
): Promise<SkillOperationRow[]> {
  const t = dbOrTx as PersistenceTx
  const { skillOperations } = tablesOf(t)
  return await t.select().from(skillOperations).where(eq(skillOperations.active, 1))
}
