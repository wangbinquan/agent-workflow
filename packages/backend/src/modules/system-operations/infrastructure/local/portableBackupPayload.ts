// RFC-349 / RFC-716 / RFC-717 — the portable backup payload, assembled into the directory a backup attempt gives it
// (the tar source of its staging directory; publication, read-back and receipt are `backupPublication.ts`'s).
//
// RFC-717 (RFC-294 W9-E, third batch): moved here from `platform/persistence/portableBackupArchive.ts`. System Operations
// keeps the envelope — the provider's database export, `config.json` (its own member) and `manifest.json` — and the
// order; every other member is its owner's participant (`application/ports/backupArchiveMembers.ts`): the skills tree
// and the workflow YAML (resource-catalog), the worktree capture (task-execution). The order and the bytes are the ones
// the platform assembly wrote (RFC-717 T1's oracle, `tests/rfc717-archive-member-oracle.test.ts`): database snapshot →
// config → skills → workflows → worktrees → manifest.
import { archiveEntry } from '@/platform/content/locations/directories'
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  type BackupKind,
  type BackupManifestV2,
  type LogicalBackupDatabaseManifest,
  type MigrationIdentity,
  currentAppVersion,
  writeManifest,
} from '@/platform/persistence/sqlite/systemBackupManifest'
import type {
  SkillsArchiveMember,
  WorkflowArchiveExport,
  WorktreeArchiveMember,
  WorktreeCaptureSummary,
} from '../../application/ports/backupArchiveMembers'
import { stampForFilename } from './backupPublication'

export interface PortableBackupContents {
  readonly workflows: number
  readonly skills: number
  readonly config: boolean
  readonly db: boolean
}

export interface PortableBackupDatabaseReceipt {
  readonly database: LogicalBackupDatabaseManifest
  readonly migration: MigrationIdentity
}

export interface PortableBackupDatabaseExportInput {
  readonly stagingDirectory: string
  readonly logicalArtifactRoot: string
  readonly operationId: string
}

/**
 * The members an assembly carries. The hosted builder has no skills tree or worktrees (its skills and configuration
 * live in the database, its workspaces on platform volumes): it binds `workflows` only.
 */
export interface PortableBackupMembers {
  readonly workflows: WorkflowArchiveExport
  readonly skills: SkillsArchiveMember | null
  readonly worktrees: WorktreeArchiveMember | null
}

export interface AssemblePortableBackupPayloadOptions {
  /** The (empty) directory that becomes the archive's root. */
  readonly root: string
  readonly appHome: string
  readonly kind: BackupKind
  readonly includeWorktrees: boolean
  /** The attempt's start: the manifest's `createdAt` and the logical export's operation id. */
  readonly createdAt: number
  /** The live database the members read (workflow rows, live task rows). */
  readonly db: PersistenceDb
  readonly members: PortableBackupMembers
  readonly exportDatabase: (
    input: PortableBackupDatabaseExportInput,
  ) => Promise<PortableBackupDatabaseReceipt>
  readonly now?: () => number
}

export interface PortableBackupPayload {
  readonly contents: PortableBackupContents
  readonly manifest: BackupManifestV2
  readonly worktrees: WorktreeCaptureSummary | null
  /** When the database snapshot was established. */
  readonly snapshotAt: number
}

/** System Operations' own member: the application configuration file, copied verbatim when the home has one. */
export function contributeConfigMember(root: string, appHome: string): boolean {
  const source = archiveEntry(join, appHome, 'config.json')
  if (!existsSync(source)) return false
  cpSync(source, archiveEntry(join, root, 'config.json'))
  return true
}

export async function assemblePortableBackupPayload(
  options: AssemblePortableBackupPayloadOptions,
): Promise<PortableBackupPayload> {
  const now = options.now ?? Date.now
  const root = options.root
  mkdirSync(root, { recursive: true })
  const database = await options.exportDatabase({
    stagingDirectory: root,
    logicalArtifactRoot: join(root, 'database', 'logical'),
    operationId: `dbm_backup_${stampForFilename(options.createdAt)}`,
  })
  const snapshotAt = now()
  const config = contributeConfigMember(root, options.appHome)
  const skills =
    options.members.skills === null
      ? 0
      : (await options.members.skills.contribute(root, options.appHome)).files
  const workflowsDestination = archiveEntry(join, root, 'workflows')
  mkdirSync(workflowsDestination, { recursive: true })
  const workflows = await options.members.workflows.exportWorkflows(
    workflowsDestination,
    options.db,
  )
  let worktrees: WorktreeCaptureSummary | null = null
  if (options.includeWorktrees) {
    if (options.members.worktrees === null) throw new Error('backup-worktrees-unsupported')
    worktrees = await options.members.worktrees.capture(root, options.db)
  }
  const manifest: BackupManifestV2 = {
    manifestVersion: 2,
    kind: options.kind,
    createdAt: options.createdAt,
    appVersion: currentAppVersion(),
    includesWorktrees: options.includeWorktrees,
    migration: database.migration,
    database: database.database,
  }
  writeManifest(root, manifest)
  return Object.freeze({
    contents: Object.freeze({ workflows, skills, config, db: true }),
    manifest,
    worktrees,
    snapshotAt,
  })
}
