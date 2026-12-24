import type { ResourceVisibility, Skill, SkillVersion } from '@agent-workflow/shared'
import type { AclRow, DisclosedRefs } from '../../domain/resourceAccess'
import type {
  SkillVersionCompositeExpectation,
  SkillVersionCompositeLive,
} from '../../domain/skills/skillVersionCommit'
import type { SkillOperationContext } from '../../public/participants'
import type { ActorSource } from '../ports/actor'
import type { ReferencingResource } from '../ports/referenceLookup'
import type { SkillInitialContent } from './creationContentStore'
import type { SkillVersionContentChange } from './versionContentStore'

// --- rows ------------------------------------------------------------------------

export interface SkillRowReads {
  /** Published skills this process may hand out: oldest first, then by name and id. */
  list(): Promise<readonly Skill[]>
  /** One of them, by the same two conditions. */
  get(skillId: string): Promise<Skill | null>
  /** What a precondition token and a deletion are checked against, read at once; whatever the boot check says. */
  snapshot(skillId: string): Promise<SkillRowSnapshot | null>
  /** Whether the owner already has a skill of this name, published or not. */
  nameTaken(ownerUserId: string | null, name: string): Promise<boolean>
  /** Every version of the skill, in no particular order. */
  versions(skill: Pick<Skill, 'id' | 'name'>): Promise<readonly SkillVersion[]>
  /** Import targets carrying one of these names, whoever owns them. */
  importTargets(names: readonly string[]): Promise<readonly SkillImportTarget[]>
  importTarget(skillId: string): Promise<SkillImportTarget | null>
}

/** The values a write checks again in its transaction, and the description that belongs to them. */
export interface SkillRowSnapshot extends SkillVersionCompositeLive {
  readonly description: string
}

/** An existing skill as an import sees it. */
export interface SkillImportTarget {
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: ResourceVisibility
  readonly aclRevision: number
  readonly contentVersion: number
  readonly metaRevision: number
  /** Published, and this process may hand it out. A skill that is not still keeps its name. */
  readonly available: boolean
}

// --- files -----------------------------------------------------------------------

/** The live tree as file writes address it: under each store's own rules for a path. */
export interface SkillLiveFiles {
  /** Whether it has this file or directory. */
  has(skillId: string, path: string): boolean | Promise<boolean>
  /**
   * Whether the path is SKILL.md under another name (a link, or a file system that folds case). A path the store would
   * refuse is not: `has` and the write that follows are the ones to refuse it.
   */
  isMain(skillId: string, path: string): boolean | Promise<boolean>
}

// --- writes ----------------------------------------------------------------------

/**
 * A skill's content and rows, changed together. Each write is one record a restart can finish or take back, holds the
 * skill's lock while it runs (409 `skill-operation-busy` for the second), and checks its fence in the transaction that
 * commits it (409 `resource-operation-stale`).
 */
export interface SkillWriteStore {
  /** Version 1; answers the new skill's id. */
  create(request: SkillCreateRequest): Promise<string>
  /** The next version, unless the content is what the live tree already holds. */
  advance(request: SkillAdvanceRequest): Promise<void>
  /** A new version with an earlier one's content. Which fused memories that takes back is decided in the same transaction. */
  restore(request: SkillRestoreRequest): Promise<SkillRestoreReceipt>
  /** The agents that refer to the skill at the moment it would go; none: it is gone. */
  delete(request: SkillDeleteRequest): Promise<readonly ReferencingResource[]>
}

export interface SkillCreateRequest {
  readonly name: string
  readonly description: string
  readonly ownerUserId: string | null
  readonly authorUserId: string | null
  readonly initial: SkillInitialContent
}

/** A save, a file written or deleted, an import over an existing skill: the version list calls all of them edits. */
export interface SkillAdvanceRequest {
  readonly skillId: string
  readonly change: SkillVersionContentChange
  /** Left out: the skill keeps the description it has. */
  readonly description?: string
  readonly authorUserId: string | null
  readonly fence: SkillVersionCompositeExpectation
}

export interface SkillRestoreRequest {
  readonly skillId: string
  readonly version: number
  /** What the version list says about it. */
  readonly summary: string
  /** What the restored SKILL.md declares, empty when it declares none; it becomes the skill's description. */
  readonly description: string
  readonly authorUserId: string | null
  readonly fence: SkillVersionCompositeExpectation
}

export interface SkillRestoreReceipt {
  readonly versionIndex: number
  readonly unfusedMemoryIds: readonly string[]
}

export interface SkillDeleteRequest {
  readonly skillId: string
  readonly fence: SkillVersionCompositeExpectation
}

// --- who may ---------------------------------------------------------------------

export interface SkillAccessPort {
  filterVisible(authority: SkillOperationContext, rows: readonly Skill[]): Promise<readonly Skill[]>
  canView(authority: SkillOperationContext, row: AclRow): Promise<boolean>
  canEdit(authority: SkillOperationContext, row: AclRow): Promise<boolean>
  /** The skills the caller may change by a grant: what deciding for many rows at once starts from. */
  writableIds(authority: SkillOperationContext): Promise<ReadonlySet<string>>
  requireResourceEdit(authority: SkillOperationContext, row: Skill): Promise<void>
  requireResourceGovern(authority: SkillOperationContext, row: Skill): Promise<void>
  /** Those of the agents the caller may see by name, and how many more there are. */
  discloseReferences(
    authority: SkillOperationContext,
    references: readonly ReferencingResource[],
  ): Promise<DisclosedRefs>
}

export interface SkillDeleteConfirmationPort {
  assertResource(body: unknown, expectedName: string): void
  assertFile(body: unknown, expectedPath: string, source: ActorSource): void
}
