// RFC-170 §6a / T-BOOT — what recovery does for each kind of operation an older version left behind.
//
// New writes go through the skill write scene (`skillAtomicApply.ts`, RFC-401 T5); nothing opens one of these any more.
// Each handler tells how its operation ran, because that decides what there is to put right. The registry is exhaustive:
// a missing kind is a compile-time error here and a fail-closed runtime error in `skillOperationRecovery.ts`.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  SkillVersionRecoveryContentStore,
  SkillVersionRecoveryPlan,
} from '../../application/skills/versionRecoveryContentStore'
import {
  assertSkillVersionWritePhase,
  committedSkillVersionHash,
  decodeSkillOperationIdentity,
  skillVersionWriteTarget,
  type SkillOpKind,
} from '../../domain/skills/skillOperationRecovery'
import { skillRowPath } from '../databaseSkillTrees'
import type { SkillOperationRow } from './skillOperationLog'
import type { OpRecoveryHandler, SkillOperationContent } from './skillOperationRecovery'

// --- delete ------------------------------------------------------------------
//
//   intent → fs-staged(rename the skill's ROOT → .trash/{skillId}-{opId}) →
//   db-committed(DELETE row, same tx) → done(rm trash).
// The whole ROOT (files/ + versions/) moved, so a rollback restores history too.
//
//   phase < db-committed → rollback: the delete never committed → rename the trash back to the root;
//   phase ≥ db-committed → rollforward: the row is gone → just drop the trash.
// The restore target rides in precondition_json, so recovery needs no DB lookup (the row may already be gone).

const deleteRecoveryHandler: OpRecoveryHandler = {
  rollbackFs: async ({ deletionContent }, op) => {
    const identity = decodeSkillOperationIdentity(op.preconditionJson, op.skillId)
    const plan = deletionContent.plan({
      ...identity,
      operationId: op.opId,
      recordedBackupRef: op.backupPath,
    })
    await deletionContent.rollback(plan, true)
  },
  rollForwardFs: async ({ deletionContent }, op) => {
    const plan = deletionContent.plan({
      skillId: op.skillId,
      operationId: op.opId,
      recordedBackupRef: op.backupPath,
    })
    await deletionContent.discard(plan)
  },
}

// --- reserve (creation) ----------------------------------------------------------
//
//   intent(insert 'reserving' row + lock) → fs-staged(write SKILL.md) → fs-published(version 1) →
//   db-committed(flip to 'ready') → done. A reserving row is invisible until 'ready', so a crash mid-create never
//   surfaced a partial skill.
//
//   phase < db-committed → rollback: the create never became visible → drop the reserving row + its files (nothing
//     depended on it);
//   phase ≥ db-committed → rollforward: 'ready' was set → ensure it (idempotent) and finish.

const reserveRecoveryHandler: OpRecoveryHandler = {
  // phase < db-committed: discard the never-published files.
  rollbackFs: async ({ creationContent }, op) => {
    const { skillId } = decodeSkillOperationIdentity(op.preconditionJson, op.skillId)
    await creationContent.discard(creationContent.plan(skillId))
  },
  recoverDb: async (tx, op, dir) => {
    const { skills } = tablesOf(tx)
    if (dir === 'rollback') {
      // Drop the reserving row (the create never completed).
      await tx.delete(skills).where(eq(skills.id, op.skillId))
    } else {
      // 'ready' should already be set in the db-committed tx; make sure of it.
      await tx.update(skills).set({ reservationState: 'ready' }).where(eq(skills.id, op.skillId))
    }
  },
}

// --- version-write -----------------------------------------------------------------
//
//   intent(lock) → fs-staged(build op-scoped staged) → fs-versioned(materialize versions/v<target>) → db-committed(bump
//   content_version + INSERT skill_versions, same tx) → fs-published(swapInStaged) → done. The staged dir + version dir
//   paths ride in the op columns (stagingPath, candidatePath) so recovery needs no path recomputation.
//
//   phase < db-committed → rollback: the version was never committed → discard the staged tree + the orphan
//     versions/v<target> (nothing references them);
//   phase ≥ db-committed → rollforward: the version row is durable. Verify its immutable version snapshot, finish or
//     rebuild the two-rename live publish, and only then remove exact op-scoped residue. The generic boot reconciler
//     cannot own this: it deliberately preserves an existing-but-stale live tree.

function recoveryOf({ versionRecovery }: SkillOperationContent, op: SkillOperationRow) {
  const target = skillVersionWriteTarget(op)
  return { plan: versionRecovery.plan(target), version: target.version, versionRecovery }
}

const versionWriteRecoveryHandler: OpRecoveryHandler = {
  rollbackFs: async (content, op, db) => {
    const { versionRecovery, plan, version } = recoveryOf(content, op)
    assertSkillVersionWritePhase(op, 'rollback', (await versionRow(db, op, version)) !== undefined)
    await versionRecovery.rollback(plan)
  },
  rollForwardFs: async (content, op, db) => {
    const { versionRecovery, plan, version } = recoveryOf(content, op)
    const row = await versionRow(db, op, version)
    assertSkillVersionWritePhase(op, 'rollforward', row !== undefined)
    await versionRecovery.rollForward(
      plan,
      await committedHash(db, versionRecovery, plan, op, version, row!),
    )
  },
}

async function versionRow(db: PersistenceDb, op: SkillOperationRow, version: number) {
  const { skillVersions } = tablesOf(db)
  return (
    await db
      .select({
        contentHash: skillVersions.contentHash,
        contentRefJson: skillVersions.contentRefJson,
        contentInlineBytes: skillVersions.contentInlineBytes,
      })
      .from(skillVersions)
      .where(and(eq(skillVersions.skillId, op.skillId), eq(skillVersions.versionIndex, version)))
      .limit(1)
  )[0]
}

async function committedHash(
  db: PersistenceDb,
  content: SkillVersionRecoveryContentStore,
  plan: SkillVersionRecoveryPlan,
  op: SkillOperationRow,
  version: number,
  row: NonNullable<Awaited<ReturnType<typeof versionRow>>>,
): Promise<string> {
  const { skills } = tablesOf(db)
  const skill = (
    await db
      .select({ contentVersion: skills.contentVersion })
      .from(skills)
      .where(eq(skills.id, op.skillId))
      .limit(1)
  )[0]
  const path = skillRowPath(row, op.skillId, `version:${version}`)
  return committedSkillVersionHash(op, {
    currentVersion: skill?.contentVersion ?? null,
    namesTheSameFiles: path !== null && content.matchesVersionReference(plan, path),
    contentHash: row.contentHash,
  })
}

// -----------------------------------------------------------------------------------

export const SKILL_OP_RECOVERY_REGISTRY = {
  delete: deleteRecoveryHandler,
  migrate: {
    recoverDb: async () => {
      throw new Error('skill-legacy-upgrade-requires-conversion')
    },
  },
  reserve: reserveRecoveryHandler,
  'version-write': versionWriteRecoveryHandler,
} satisfies Record<SkillOpKind, OpRecoveryHandler>
