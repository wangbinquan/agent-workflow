// RFC-717 T1 — the byte oracle's seam onto the archive members (`tests/rfc717-archive-member-oracle.test.ts`).
//
// The oracle test file is the same before and after RFC-717 moves the members to their owners; only this shim follows
// the move. Before it the members were platform's `portableApplicationAssets.ts` and the hosted builder's composition took
// no member input; now they are the owners' participants, bound as bootstrap binds them (`bootstrap/backupArchiveMembers.ts`).
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  composeBackupArchiveMembers,
  composeHostedWorkflowArchiveExport,
} from '@/bootstrap/backupArchiveMembers'
import { composeCrewStationDatabaseBackups } from '@/modules/system-operations/composition/crewstationDatabaseBackups'

/** The workflow member: every catalog workflow as `<destination>/<id>.yaml` (the directory exists). */
export async function oracleExportWorkflows(
  db: PersistenceDb,
  destination: string,
): Promise<number> {
  return await composeBackupArchiveMembers().workflows.exportWorkflows(destination, db)
}

/** The worktree member's capture into `<root>/worktrees/`. */
export async function oracleCaptureWorktrees(
  db: PersistenceDb,
  root: string,
): Promise<{
  readonly captured: number
  readonly skipped: readonly { readonly taskId: string; readonly reason: string }[]
}> {
  return await composeBackupArchiveMembers().worktrees.capture(root, db)
}

/** The worktree member's reconstruction from `<extracted>/worktrees/` (`work`: the restore operation's work directory). */
export async function oracleReconstructWorktrees(
  db: PersistenceDb,
  extracted: string,
  work: string,
): Promise<{
  readonly reconstructed: readonly string[]
  readonly skipped: readonly { readonly taskId: string; readonly reason: string }[]
}> {
  return await composeBackupArchiveMembers().worktrees.reconstruct(db, extracted, work)
}

/** The hosted builder's composition (it exports the workflow member into its archive), bound as bootstrap binds it. */
export function oracleHostedBackups(
  input: Omit<Parameters<typeof composeCrewStationDatabaseBackups>[0], 'workflows'>,
): ReturnType<typeof composeCrewStationDatabaseBackups> {
  return composeCrewStationDatabaseBackups({
    ...input,
    workflows: composeHostedWorkflowArchiveExport(),
  })
}
