// RFC-170 §6a — skill_operations two-phase-commit state machine primitives.
//
// The composable DB layer every structural skill op (reserve / migrate / delete /
// version-write) is built on. Pure DB (no FS): the
// caller interleaves FS side effects between phase commits per §6a invariants:
//   ① before ANY FS side effect, the phase='intent' row is COMMITted (locks
//      acquired in the SAME tx);
//   ② each FS step is followed by its own phase-advance COMMIT;
//   ③ phase='db-committed' shares the tx with the authoritative skills write;
//   ⑤ finishOperation sets phase='done' + active=0 and releases locks same-tx.
//
// skill_operation_locks is the UNIVERSAL exclusion primitive (G6-2): EVERY op
// inserts one lock row for its skillId. PK conflict → ConflictError (409 busy).
// Locks are held until phase='done' (released in finishOperation's tx), so a
// swap-committed-but-backup-not-cleaned window still excludes a new-id op.
//
// All mutators take a PersistenceTx so they compose into the caller's transaction;
// read helpers accept either a tx or the database handle.
//
// RFC-359 W4-D23b：这一层从 `dbTxSync` 的**同步** SQLite 面迁到中立事务原语
// （`platform/persistence/databaseTransaction.ts`），两个 provider 才可能共用同一套崩溃安全机器。
// 语义逐条不变：阶段边界仍是各自独立的一笔提交，锁仍与意图行同事务、活到 done 为止。
//
// RFC-401 T5：写入改走 skill 写入场景的 journal 之后，没有代码再开新的 operation。这里留下的是把旧版本留下的 operation
// 推进、收尾、放弃的几步，以及两种写入共用的技能锁。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { eq, inArray } from 'drizzle-orm'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'

/**
 * The managed structural op kinds. RFC-178 removed `replace` (source-conflict —
 * source skills gone) and `adopt-managed` (external adoption — external skills
 * gone); neither was ever produced (no operation was ever opened with them). The DB CHECK
 * from migration 0090 keeps the wider superset (harmless — no row ever carries the
 * removed kinds). RFC-279 narrowed the physical CHECK to this same set.
 */
export type SkillOpKind = 'reserve' | 'migrate' | 'delete' | 'version-write'

/** Ordered lifecycle phases. Not every kind uses every phase (see §6a per-kind
 *  tables); the set is the union. `intent` < ... < `db-committed` is the rollback
 *  vs roll-forward boundary (db-committed is the roll-forward side). */
export type SkillOpPhase =
  | 'intent'
  | 'fs-staged'
  | 'fs-captured'
  | 'fs-versioned'
  | 'fs-published'
  | 'db-committed'
  | 'done'

export type SkillOperationRow = PersistenceTables['skillOperations']['$inferSelect']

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

function ops(dbOrTx: PersistenceDb | PersistenceTx): PersistenceTx {
  return dbOrTx as PersistenceTx
}

/** All active ops (boot recovery iterates these while locks are still held). */
export async function listActiveOps(
  dbOrTx: PersistenceDb | PersistenceTx,
): Promise<SkillOperationRow[]> {
  const { skillOperations } = tablesOf(ops(dbOrTx))
  return await ops(dbOrTx).select().from(skillOperations).where(eq(skillOperations.active, 1))
}

/**
 * Orphan locks — GC'd AFTER active-op recovery (§6a). RFC-401 T5：技能锁的持有者有两种，旧 skill operation 与 skill 写入场景的
 * journal（op_id = `skill_apply_journal.id`）。只回收两者都不认领的锁：journal 未记为 failed 时锁仍归它——终态结算（failed，
 * 或尾部完成）与释放锁在同一事务，所以尾部已完成的 journal 不会再持有锁；未结算的由 AtomicApply 恢复在终态写回里释放。
 */
export async function listOrphanLocks(
  dbOrTx: PersistenceDb | PersistenceTx,
): Promise<PersistenceTables['skillOperationLocks']['$inferSelect'][]> {
  const t = ops(dbOrTx)
  const { skillOperations, skillOperationLocks, skillApplyJournal } = tablesOf(t)
  const active = await t
    .select({ opId: skillOperations.opId })
    .from(skillOperations)
    .where(eq(skillOperations.active, 1))
  const owned = new Set(active.map((r) => r.opId))
  const journals = await t
    .select({ id: skillApplyJournal.id })
    .from(skillApplyJournal)
    .where(inArray(skillApplyJournal.state, ['prepared', 'applying', 'committed']))
  for (const journal of journals) owned.add(journal.id)
  const locks = await t.select().from(skillOperationLocks)
  return locks.filter((lock) => !owned.has(lock.opId))
}

/** GC orphan locks (post-recovery). Deletes locks not owned by any active op. */
export async function gcOrphanLocks(tx: PersistenceTx): Promise<number> {
  const orphans = await listOrphanLocks(tx)
  if (orphans.length === 0) return 0
  const { skillOperationLocks } = tablesOf(tx)
  await tx.delete(skillOperationLocks).where(
    inArray(
      skillOperationLocks.lockedSkillId,
      orphans.map((o) => o.lockedSkillId),
    ),
  )
  return orphans.length
}

/** 唯一冲突的判别交给引擎能力面——驱动错误形状是 provider 差异的唯一容身处（RFC-359）。 */
function isUniqueViolation(tx: PersistenceTx, err: unknown): boolean {
  return engineOf(tx).classifyError(err) === 'unique-violation'
}
