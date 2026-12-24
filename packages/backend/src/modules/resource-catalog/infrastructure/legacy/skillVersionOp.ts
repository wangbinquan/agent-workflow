import { skillRowPath } from '../databaseSkillTrees'
// RFC-170 §6a/T7② — boot recovery for a crashed `version-write` op.
//
// Forward (in commitSkillVersion): intent(lock) → fs-staged(build op-scoped
// staged) → fs-versioned(materialize versions/v<target>) → db-committed(bump
// content_version + INSERT skill_versions, same tx) → fs-published(swapInStaged) →
// done. The staged dir + version dir paths ride in the op columns (stagingPath,
// candidatePath) so recovery needs no path recomputation. Recovery:
//   phase < db-committed → rollback: the version was never committed → discard the
//     staged tree + the orphan versions/v<target> (nothing references them).
//   phase ≥ db-committed → rollforward: the version row is durable. Verify its
//     immutable version snapshot, finish/rebuild the two-rename live publish, and
//     only then remove exact op-scoped residue. The generic boot reconciler cannot
//     own this: it deliberately preserves an existing-but-stale live tree.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SkillOperationRow } from './skillOperations'
import type { OpRecoveryHandler, SkillOpFsOptions } from './skillOpRecoveryDriver'
import {
  assertSkillVersionWritePhase,
  committedSkillVersionHash,
  skillVersionWriteTarget,
} from '../../domain/skills/skillOperationRecovery'
import type {
  SkillVersionRecoveryContentStore,
  SkillVersionRecoveryPlan,
} from '../../application/skills/versionRecoveryContentStore'
import { createFileSkillVersionRecoveryContentStore } from '../local/fileSkillVersionRecoveryContentStore'

function selectedRecovery(fsOpts: SkillOpFsOptions, op: SkillOperationRow) {
  const target = skillVersionWriteTarget(op)
  const content =
    fsOpts.versionRecovery ?? createFileSkillVersionRecoveryContentStore(fsOpts.appHome)
  return { content, plan: content.plan(target), version: target.version }
}

export const versionWriteRecoveryHandler: OpRecoveryHandler = {
  rollbackFs: async (fsOpts, op, db) => {
    const { content, plan, version } = selectedRecovery(fsOpts, op)
    assertSkillVersionWritePhase(op, 'rollback', (await versionRow(db, op, version)) !== undefined)
    await content.rollback(plan)
  },
  rollForwardFs: async (fsOpts, op, db) => {
    const { content, plan, version } = selectedRecovery(fsOpts, op)
    const row = await versionRow(db, op, version)
    assertSkillVersionWritePhase(op, 'rollforward', row !== undefined)
    await content.rollForward(plan, await committedHash(db, content, plan, op, version, row!))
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
