// RFC-349 — provider-neutral outer backup payload. Provider adapters write the versioned logical payload; this
// mechanism assembles the existing config / skills / workflow / worktree envelope and never guesses a provider from
// file presence.
//
// RFC-716: it only ASSEMBLES the payload into a directory it is given (the tar source of a backup attempt's staging
// directory). Where the archive is written, how it is read back and how it is published under its final name belong to
// System Operations' backup publication (`modules/system-operations/infrastructure/local/backupPublication.ts`); the
// members themselves move to their owners' participants in the next W9-E batch.

import { archiveEntry } from '@/platform/content/locations/directories'
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  type BackupKind,
  type BackupManifestV2,
  type LogicalBackupDatabaseManifest,
  type MigrationIdentity,
  currentAppVersion,
  writeManifest,
} from '@/platform/persistence/sqlite/systemBackupManifest'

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

/** What a worktree capture took and what it skipped, with the reason (recorded in the backup receipt). */
export interface WorktreeCaptureSummary {
  readonly captured: number
  readonly skipped: readonly { readonly taskId: string; readonly reason: string }[]
}

export interface PortableBackupApplicationAssets {
  exportWorkflows(destination: string): Promise<number>
  captureWorktrees(stagingDirectory: string): Promise<WorktreeCaptureSummary>
}

export interface PortableBackupDatabaseExportInput {
  readonly stagingDirectory: string
  readonly logicalArtifactRoot: string
  readonly operationId: string
}

export interface AssemblePortableBackupPayloadOptions {
  /** The (empty) directory that becomes the archive's root. */
  readonly root: string
  readonly appHome: string
  readonly kind: BackupKind
  readonly includeWorktrees: boolean
  /** The attempt's start: the manifest's `createdAt` and the logical export's operation id. */
  readonly createdAt: number
  readonly application: PortableBackupApplicationAssets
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

export function stampForFilename(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-').replace(/Z$/, '')
}

function countDirEntries(dir: string): number {
  if (!existsSync(dir)) return 0
  let count = 0
  const stack: string[] = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) stack.push(child)
      else count += 1
    }
  }
  return count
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
  let config = false
  let skills = 0
  const configSource = archiveEntry(join, options.appHome, 'config.json')
  if (existsSync(configSource)) {
    cpSync(configSource, archiveEntry(join, root, 'config.json'))
    config = true
  }
  const skillsSource = archiveEntry(join, options.appHome, 'skills')
  if (existsSync(skillsSource)) {
    const skillsDestination = archiveEntry(join, root, 'skills')
    cpSync(skillsSource, skillsDestination, { recursive: true })
    skills = countDirEntries(skillsDestination)
  }
  const workflowsDestination = archiveEntry(join, root, 'workflows')
  mkdirSync(workflowsDestination, { recursive: true })
  const workflows = await options.application.exportWorkflows(workflowsDestination)
  const worktrees = options.includeWorktrees
    ? await options.application.captureWorktrees(root)
    : null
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
