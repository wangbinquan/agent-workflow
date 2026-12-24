// The rows of `skills` and `skill_versions` as the skill use cases read them.

import { and, asc, eq, inArray } from 'drizzle-orm'

import type { Skill, SkillVersion } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'

import type { SkillImportTarget, SkillRowReads } from '../../application/skills/ports'
import { skillRowPath } from '../databaseSkillTrees'
import { ownerScopedNameWhere } from '../ownerScopedName'
import { skillFromPersistenceRow } from '../skillPersistence'
import { skillBootAvailabilityOf } from './skillBootAvailability'

type SkillRow = PersistenceTables['skills']['$inferSelect']

export function createSkillRowReads(db: PersistenceDb): SkillRowReads {
  /** A skill whose version the boot check has not passed this time stays out of sight, as an unfinished one does. */
  const isAvailable = (row: Pick<SkillRow, 'id' | 'versionState'>): boolean =>
    skillBootAvailabilityOf(db).isAvailable(row)

  /** The columns of an import target, and the two that decide whether it can be used. */
  function importColumns() {
    const { skills } = tablesOf(db)
    return {
      id: skills.id,
      name: skills.name,
      ownerUserId: skills.ownerUserId,
      visibility: skills.visibility,
      aclRevision: skills.aclRevision,
      contentVersion: skills.contentVersion,
      metaRevision: skills.metaRevision,
      reservationState: skills.reservationState,
      versionState: skills.versionState,
    }
  }
  const importTargetOf = ({
    reservationState,
    versionState,
    ...row
  }: Omit<SkillImportTarget, 'available'> &
    Pick<SkillRow, 'reservationState' | 'versionState'>): SkillImportTarget => ({
    ...row,
    available: reservationState === 'ready' && isAvailable({ id: row.id, versionState }),
  })

  return Object.freeze({
    async list() {
      const { skills } = tablesOf(db)
      const rows = await db
        .select()
        .from(skills)
        .where(eq(skills.reservationState, 'ready'))
        .orderBy(asc(skills.createdAt), asc(skills.name), asc(skills.id))
      return rows.filter(isAvailable).map(skillOfRow)
    },

    async get(skillId) {
      const { skills } = tablesOf(db)
      const [row] = await db
        .select()
        .from(skills)
        .where(and(eq(skills.id, skillId), eq(skills.reservationState, 'ready')))
        .limit(1)
      return row === undefined || !isAvailable(row) ? null : skillOfRow(row)
    },

    async snapshot(skillId) {
      const { skills } = tablesOf(db)
      const [row] = await db
        .select({
          id: skills.id,
          contentVersion: skills.contentVersion,
          metaRevision: skills.metaRevision,
          ownerUserId: skills.ownerUserId,
          aclRevision: skills.aclRevision,
          visibility: skills.visibility,
          description: skills.description,
        })
        .from(skills)
        .where(eq(skills.id, skillId))
        .limit(1)
      return row ?? null
    },

    async nameTaken(ownerUserId, name) {
      const { skills } = tablesOf(db)
      const rows = await db
        .select({ id: skills.id })
        .from(skills)
        .where(ownerScopedNameWhere(skills.ownerUserId, skills.name, ownerUserId, name))
        .limit(1)
      return rows.length > 0
    },

    async versions(skill) {
      const { skillVersions } = tablesOf(db)
      const rows = await db.select().from(skillVersions).where(eq(skillVersions.skillId, skill.id))
      return rows.map(
        (row): SkillVersion => ({
          id: row.id,
          skillName: skill.name,
          versionIndex: row.versionIndex,
          source: row.source,
          summary: row.summary,
          fusionId: row.fusionId,
          restoredFromVersion: row.restoredFromVersion,
          authorUserId: row.authorUserId,
          contentHash: row.contentHash,
          createdAt: row.createdAt,
        }),
      )
    },

    async importTargets(names) {
      if (names.length === 0) return []
      const { skills } = tablesOf(db)
      const rows = await db
        .select(importColumns())
        .from(skills)
        .where(inArray(skills.name, [...new Set(names)]))
      return rows.map(importTargetOf)
    },

    async importTarget(skillId) {
      const { skills } = tablesOf(db)
      const [row] = await db
        .select(importColumns())
        .from(skills)
        .where(eq(skills.id, skillId))
        .limit(1)
      return row === undefined ? null : importTargetOf(row)
    },
  } satisfies SkillRowReads)
}

function skillOfRow(row: SkillRow): Skill {
  return skillFromPersistenceRow({ ...row, managedPath: skillRowPath(row, row.id, 'live') }, 'tail')
}
