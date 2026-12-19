import { createWorkspaceMaintenanceCommand } from '../application/workspaceMaintenance'
import type {
  WorkspaceAnchorQueries,
  WorkspaceMaintenanceFilesystem,
} from '../application/ports/workspaceMaintenance'
import type { WorkspaceMaintenanceCommand } from '../public/commands'

interface WorkspaceMaintenanceCompositionInput {
  /** RFC-724: the one task fact the scratch and orphan phases need (Task Execution implements it; bootstrap binds it). */
  readonly anchors: WorkspaceAnchorQueries
  /**
   * The deployment's maintenance filesystem. RFC-527: required (standalone: the local filesystem, which carries the app
   * home and the materializing check itself).
   */
  readonly filesystem: WorkspaceMaintenanceFilesystem
}

/** RFC-724: the scratch, orphan-worktree and partial-clone phases; the task workspace reclamation is Task Execution's. */
export function composeWorkspaceMaintenanceCommand(
  input: WorkspaceMaintenanceCompositionInput,
): WorkspaceMaintenanceCommand {
  return createWorkspaceMaintenanceCommand({
    anchors: input.anchors,
    filesystem: input.filesystem,
  })
}
