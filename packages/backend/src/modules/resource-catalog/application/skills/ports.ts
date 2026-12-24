import type {
  CombinedSaveSkill,
  CreateManagedSkill,
  DeleteSkill,
  FileNode,
  RestoreSkillVersion,
  Skill,
  SkillZipDecisionMap,
  WriteSkillFile,
} from '@agent-workflow/shared'
import type { ActorSource } from '../ports/actor'
import type { SkillOperationContext } from '../../public/participants'
import type {
  SkillCatalogContent,
  SkillCatalogVersion,
  SkillCatalogVersionContent,
  SkillCatalogVersionDiff,
} from '../../public/types'
import type {
  DeleteSkillFileCatalogReceipt,
  RestoreSkillVersionCatalogReceipt,
  CommitSkillZipCatalogReceipt,
  ParseSkillZipCatalogReceipt,
  WriteSkillFileCatalogReceipt,
} from './operationContracts'

export interface SkillRepository {
  list(): Promise<readonly Skill[]>
  get(id: string): Promise<Skill | null>
  create(authority: SkillOperationContext, input: CreateManagedSkill): Promise<Skill>
  save(
    authority: SkillOperationContext,
    current: Skill,
    input: CombinedSaveSkill,
  ): Promise<SkillCatalogContent>
  delete(authority: SkillOperationContext, current: Skill, input: DeleteSkill): Promise<void>
  readContent(id: string): Promise<SkillCatalogContent>
  listFiles(id: string): Promise<readonly FileNode[]>
  readFile(id: string, path: string): Promise<string>
  writeFile(
    authority: SkillOperationContext,
    current: Skill,
    path: string,
    input: WriteSkillFile,
  ): Promise<WriteSkillFileCatalogReceipt>
  deleteFile(
    authority: SkillOperationContext,
    current: Skill,
    path: string,
    expectedToken: string | undefined,
  ): Promise<DeleteSkillFileCatalogReceipt>
  listVersions(id: string): Promise<readonly SkillCatalogVersion[]>
  diffVersions(id: string, from: number, to: number): Promise<SkillCatalogVersionDiff>
  getVersionContent(id: string, version: number): Promise<SkillCatalogVersionContent>
  restoreVersion(
    authority: SkillOperationContext,
    current: Skill,
    version: number,
    input: RestoreSkillVersion,
  ): Promise<RestoreSkillVersionCatalogReceipt>
}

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

export interface SkillAccessPort {
  filterVisible(authority: SkillOperationContext, rows: readonly Skill[]): Promise<readonly Skill[]>
  canView(authority: SkillOperationContext, row: Skill): Promise<boolean>
  requireResourceEdit(authority: SkillOperationContext, row: Skill): Promise<void>
  requireResourceGovern(authority: SkillOperationContext, row: Skill): Promise<void>
}

export interface SkillDeleteConfirmationPort {
  assertResource(body: unknown, expectedName: string): void
  assertFile(body: unknown, expectedPath: string, source: ActorSource): void
}

/** Provider-owned ZIP mechanics behind the closed base64 public participant. */
export interface SkillZipImportPort {
  parse(authority: SkillOperationContext, archive: Uint8Array): Promise<ParseSkillZipCatalogReceipt>
  commit(
    authority: SkillOperationContext,
    archive: Uint8Array,
    decisions: SkillZipDecisionMap,
  ): Promise<CommitSkillZipCatalogReceipt>
}
