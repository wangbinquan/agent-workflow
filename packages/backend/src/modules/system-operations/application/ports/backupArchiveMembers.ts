// RFC-717 (RFC-294 W9-E, third batch) — the members of a portable backup archive, each implemented by its owner.
//
// System Operations assembles and restores the archive (the envelope: manifest, database, `config.json`) and drives
// the members through these narrow, consumer-owned ports; the owners read and write their own data:
//
//   workflows/<id>.yaml              resource-catalog (the `workflows` table)
//   skills/                          resource-catalog (the skills filesystem; the `skills` table decides the door)
//   worktrees/<taskId>.{json,tar.gz} task-execution (the live task rows; capture and reconstruction)
//
// The owners satisfy these interfaces structurally (they import nothing of System Operations — RFC-562); bootstrap binds
// them once per assembly (`bootstrap/backupArchiveMembers.ts`). The database client is passed per call: the SQLite CLI
// opens its database lazily, and a restore's verification opens the restored generation itself.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

/** `workflows/<id>.yaml`: every catalog workflow as YAML, its definition migrated to the latest schema. */
export interface WorkflowArchiveExport {
  /** Writes one file per workflow into `destination` (which exists); returns how many. */
  exportWorkflows(destination: string, db: PersistenceDb): Promise<number>
}

/** The incoming database a restore door judges the skills payload against (neutral facts, read by the provider). */
export interface SkillsArchiveIncoming {
  /** Row count per logical table (a portable archive's logical manifest), or null. */
  readonly tableRows: Readonly<Record<string, number>> | null
  /** The incoming raw SQLite database file (SQLite restores), or null. */
  readonly rawDatabase: string | null
}

export interface SkillsArchiveMember {
  /** Copy the home's `skills/` into the archive root; returns the number of files (the receipt's `skillsFiles`). */
  contribute(root: string, appHome: string): Promise<{ readonly files: number }>
  /**
   * The restore door (and its re-check at stage): an archive whose database has skill rows but no `skills/` tree is
   * refused (`<refusal>: backup contains skill rows but no matching skills filesystem payload`); skipped with
   * `--skip-integrity-check` (CLI only).
   */
  validate(
    extracted: string,
    incoming: SkillsArchiveIncoming,
    options: {
      readonly skipIntegrityCheck: boolean
      readonly refusal: 'stage refused' | 'restore refused'
    },
  ): Promise<void>
  /** Stage the archive's tree (an empty one when the archive has none) into `staged/skills`. */
  stage(extracted: string, staged: string): Promise<{ readonly restored: boolean }>
  /** Replacement step `skills-swapped`: park the live tree under `previous/skills`, move the staged one in. Idempotent. */
  swap(staged: string, previous: string, appHome: string): Promise<void>
  /** Rollback (SQLite): put the parked tree back. Idempotent. */
  rollback(previous: string, appHome: string): Promise<void>
}

export interface WorktreeArchiveSkip {
  readonly taskId: string
  readonly reason: string
}

/** What a capture took and what it skipped, with the reason (recorded in the backup receipt). */
export interface WorktreeCaptureSummary {
  readonly captured: number
  readonly skipped: readonly WorktreeArchiveSkip[]
}

export interface WorktreeArchiveMember {
  /** `backup --include-worktrees`: each live task's worktree into `<root>/worktrees/`. */
  capture(root: string, db: PersistenceDb): Promise<WorktreeCaptureSummary>
  /**
   * Verification, after the owners' normalization: rebuild every captured worktree that is missing on disk. The member
   * records the worktrees it creates in `work` (the operation's work directory): a resumed restore redoes one it left
   * half-built and never touches a worktree that existed before the restore. `reconstructed` covers every attempt.
   */
  reconstruct(
    db: PersistenceDb,
    extracted: string,
    work: string,
    options?: { readonly checkpoint?: (point: string) => Promise<void> },
  ): Promise<{
    readonly reconstructed: readonly string[]
    readonly skipped: readonly WorktreeArchiveSkip[]
  }>
  /**
   * Rollback (SQLite): park the worktrees this operation created under `parkedRoot/<taskId>/` and unregister them from
   * their mirrors (`git worktree prune`); worktrees that existed before the restore are never touched. Idempotent:
   * `parked` names every folder under `parkedRoot` (`<taskId>` or `<taskId>-<n>`), so a retried rollback still reports
   * what an earlier attempt parked.
   */
  rollback(work: string, parkedRoot: string): Promise<{ readonly parked: readonly string[] }>
}

/** The bundle bootstrap binds (the hosted builder binds only `workflows`). */
export interface BackupArchiveMembers {
  readonly workflows: WorkflowArchiveExport
  readonly skills: SkillsArchiveMember
  readonly worktrees: WorktreeArchiveMember
}
