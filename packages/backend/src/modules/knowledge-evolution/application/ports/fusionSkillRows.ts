// RFC-666 (RFC-294 S17 batch 10) — the skill rows the fusion persistence reads: the target skill (ready only), the
// actor's grant on it and the versions a fusion recorded. Resource Catalog owns `skills`, `skill_versions` and
// `resource_grants` and implements this port (`createFusionSkillRows`); knowledge-evolution owns the port (a consumer-owned
// SPI) and binds it to the handle it holds — the decision claim's and access view's transactions, the skill write scene's
// committing transaction for the apply re-check, its root handle otherwise. Bootstrap hands the factory over.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

/** The fields of the target skill's row the fusion reads. */
export interface FusionSkillRow {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly contentVersion: number
  readonly metaRevision: number
  readonly ownerUserId: string | null
  readonly visibility: 'private' | 'public'
  readonly aclRevision: number
}

/** The fields of a recorded version the decision recovery reads. */
export interface FusionSkillVersionRow {
  readonly skillId: string
  readonly versionIndex: number
  readonly source: string
}

export interface FusionSkillRows {
  /** The skill with this id whose reservation is `ready`, or undefined. */
  readySkill(skillId: string): Promise<FusionSkillRow | undefined>
  /** The user's grant level on the skill, or null. */
  grantLevel(skillId: string, userId: string): Promise<'read' | 'write' | null>
  /** The versions the fusion recorded, highest version first. */
  fusionVersions(fusionId: string): Promise<readonly FusionSkillVersionRow[]>
}

export type FusionSkillRowsFactory = (db: PersistenceDb) => FusionSkillRows
