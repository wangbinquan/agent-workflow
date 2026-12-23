import type { Skill } from '@agent-workflow/shared'

export interface SkillPersistenceRow {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly managedPath: string | null
  readonly ownerUserId: string | null
  readonly visibility: 'private' | 'public'
  readonly schemaVersion: number
  readonly contentVersion: number
  readonly aclRevision: number
  readonly metaRevision: number
  readonly reservationState: 'reserving' | 'ready'
  readonly versionState:
    | 'legacy-unbackfilled'
    | 'snapshot-unverified'
    | 'snapshot-authoritative'
    | 'quarantined'
  readonly createdAt: number
  readonly updatedAt: number
}

export function skillFromPersistenceRow(
  row: SkillPersistenceRow,
  managedPathPlacement: 'inline' | 'tail' = 'inline',
): Skill {
  const out: Skill = {
    id: row.id,
    name: row.name,
    description: row.description,
    ownerUserId: row.ownerUserId,
    visibility: row.visibility,
    aclRevision: row.aclRevision,
    sourceKind: 'managed',
    ...(managedPathPlacement === 'inline' && row.managedPath !== null
      ? { managedPath: row.managedPath }
      : {}),
    schemaVersion: row.schemaVersion,
    contentVersion: row.contentVersion,
    metaRevision: row.metaRevision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
  if (managedPathPlacement === 'tail' && row.managedPath !== null) {
    out.managedPath = row.managedPath
  }
  return out
}
