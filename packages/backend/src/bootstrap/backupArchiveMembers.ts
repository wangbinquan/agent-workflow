// RFC-717 (RFC-294 W9-E, third batch) — the one place the archive members are bound to System Operations' ports: the
// owners implement them structurally (resource-catalog: workflow YAML and the skills tree; task-execution: the worktree
// capture and reconstruction), System Operations orchestrates. Every assembly that backs up or restores takes this
// bundle — both daemons (they run the restore door of `POST /api/restore`, whose skills check is the skills member),
// the CLI backup and restore, the boot's restore step and the test helpers; the hosted builder takes the workflow export
// only.
import type {
  BackupArchiveMembers,
  WorkflowArchiveExport,
} from '@/modules/system-operations/composition/required-ports'
import {
  createSkillsArchiveMember,
  createWorkflowArchiveExport,
} from '@/modules/resource-catalog/composition/archiveMembers'
import { createWorktreeArchiveMember } from '@/modules/task-execution/composition'

export function composeBackupArchiveMembers(options?: {
  /** Tests cap the per-task worktree capture; production uses the member's default. */
  readonly maxWorktreeBytes?: number
}): BackupArchiveMembers {
  return Object.freeze({
    workflows: createWorkflowArchiveExport(),
    skills: createSkillsArchiveMember(),
    worktrees: createWorktreeArchiveMember(options),
  })
}

/** The hosted builder's only member (its skills and configuration live in the database, its workspaces on volumes). */
export function composeHostedWorkflowArchiveExport(): WorkflowArchiveExport {
  return createWorkflowArchiveExport()
}
