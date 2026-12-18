// RFC-395 II-b O3 — Doctor keeps the exact native read handles it opens today.
import type { NativeDatabaseReadSource } from '@/platform/persistence/nativeReadSource'

export type DoctorDatabaseSource = NativeDatabaseReadSource

export interface DoctorTaskLifecyclePort {
  countLifecycleStates(source: DoctorDatabaseSource): Promise<{
    readonly interrupted: number
    readonly failed: number
    readonly awaitingReview: number
    readonly awaitingHuman: number
    readonly quarantined: number
    /** RFC-656: unresolved lifecycle alerts, counted by task execution (the owner of `lifecycle_alerts`). */
    readonly openAlerts: number
  }>
}

/**
 * RFC-664 (RFC-294 S17 batch 8): the sealed repository URLs (RFC-213 AC-12) on the native handle the doctor opened.
 * Source control owns `cached_repos` and implements this; bootstrap binds it (system-operations → source-control is not an
 * offered edge, and the two contexts import nothing of each other). Whether each one still decrypts stays with the doctor.
 */
export interface DoctorRepositoryCredentialsPort {
  listSealedUrls(source: DoctorDatabaseSource): Promise<readonly string[]>
}

// RFC-562 / RFC-715: each owner normalizes only its own rows after a restore (hosted and standalone); task-execution
// implements this through its system-operations adapter.
export type { RestoreNormalizationParticipant } from '../application/ports/restoreNormalization'

// RFC-717: the archive members a backup carries and a restore puts back — resource-catalog (workflows, skills) and
// task-execution (worktrees) implement them structurally; bootstrap binds the bundle (`bootstrap/backupArchiveMembers.ts`).
export type {
  BackupArchiveMembers,
  SkillsArchiveIncoming,
  SkillsArchiveMember,
  WorkflowArchiveExport,
  WorktreeArchiveMember,
  WorktreeArchiveSkip,
  WorktreeCaptureSummary,
} from '../application/ports/backupArchiveMembers'
