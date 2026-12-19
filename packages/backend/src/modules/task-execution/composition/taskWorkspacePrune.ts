// RFC-724 (RFC-294 W5 step one): the task workspace reclamation over this module's own rows and claims, and the anchor
// query source-control's scratch / orphan phases take. Bootstrap hands in the terminal-maintenance store it already built
// and the deployment's reclamation participant (the same filesystem adapter its other maintenance uses).
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeWorkspaceAnchorQueries as bindWorkspaceAnchorQueries } from '../application/adapters/source-control-adapter'
import type {
  TaskWorkspaceReclamationParticipant,
  WorkspaceTerminalMaintenance,
} from '../application/ports/taskWorkspacePrune'
import { createTaskWorkspacePruneCommand } from '../application/taskWorkspacePrune'
import { TaskWorkspaceMaintenanceStore } from '../infrastructure/taskWorkspaceMaintenanceStore'
import { TaskWorkspacePruneStore } from '../infrastructure/taskWorkspacePruneStore'

export function composeTaskWorkspacePruneCommand(input: {
  readonly db: PersistenceDb
  readonly terminalMaintenance: WorkspaceTerminalMaintenance
  readonly reclamation: TaskWorkspaceReclamationParticipant
}) {
  return createTaskWorkspacePruneCommand({
    store: new TaskWorkspacePruneStore(new TaskWorkspaceMaintenanceStore(input.db)),
    terminalMaintenance: input.terminalMaintenance,
    reclamation: input.reclamation,
  })
}

export function composeWorkspaceAnchorQueries(db: PersistenceDb) {
  return bindWorkspaceAnchorQueries(new TaskWorkspaceMaintenanceStore(db))
}
