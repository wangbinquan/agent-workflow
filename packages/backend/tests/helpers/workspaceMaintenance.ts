import {
  composeTaskWorkspacePruneCommand,
  composeWorkspaceAnchorQueries,
} from '@/modules/task-execution/composition'
// RFC-395 II-pre：测试复用生产工作区维护装配，保留每个实例的 in-flight 状态。
// RFC-724: the production pair — Task Execution's reclamation (worktree / iso phases, recovery, finalization) and Source
// Control's three phases over one filesystem — behind the pre-move shape, so behaviour cases keep their assertions.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeWorkspaceMaintenanceCommand } from '@/modules/source-control/composition/workspaceMaintenance'
import type { WorkspaceMaintenanceEffectsFilesystem } from '@/modules/source-control/composition'
import { createNodeWorkspaceMaintenanceFilesystem } from '@/modules/source-control/infrastructure/nodeWorkspaceMaintenanceFilesystem'
import type { TaskWorkspacePruneCommand } from '@/modules/task-execution/application/ports/taskWorkspacePrune'
import type { WorkspaceMaintenanceCommand } from '@/modules/source-control/public/commands'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import {
  createMaterializingSpaces,
  type MaterializingSpaces,
} from '@/platform/workspace/materializingSpaces'
import { Paths } from '@/platform/configuration/installationPaths'

type PruneGcInput = Parameters<TaskWorkspacePruneCommand['runGcPhase']>[0]
type PhaseGcInput = Parameters<WorkspaceMaintenanceCommand['runGcPhase']>[0]
/** The five-phase request the `worktreeGc` handler routes (worktree / iso to Task Execution, the rest to Source Control). */
export type WorkspaceGcRequestForTest = Omit<PruneGcInput, 'phase'> & {
  readonly phase: PruneGcInput['phase'] | PhaseGcInput['phase']
}

/**
 * RFC-724: Task Execution's reclamation and Source Control's three phases over one filesystem (the bootstrap binding),
 * with `runGcPhase` routing the five phases the way the `worktreeGc` handler does. Each call builds a new pair — the
 * in-flight set is per reclamation instance, as in production.
 */
export function composeWorkspaceMaintenanceForTest(input: {
  readonly db: PersistenceDb
  readonly filesystem: WorkspaceMaintenanceEffectsFilesystem
  readonly terminalMaintenance: Parameters<
    typeof composeTaskWorkspacePruneCommand
  >[0]['terminalMaintenance']
}) {
  const reclamation = composeTaskWorkspacePruneCommand({
    db: input.db,
    terminalMaintenance: input.terminalMaintenance,
    reclamation: input.filesystem,
  })
  const phases = composeWorkspaceMaintenanceCommand({
    anchors: composeWorkspaceAnchorQueries(input.db),
    filesystem: input.filesystem,
  })
  return Object.freeze({
    runGcPhase(request: WorkspaceGcRequestForTest) {
      const { phase } = request
      return phase === 'worktree' || phase === 'iso'
        ? reclamation.runGcPhase({ ...request, phase })
        : phases.runGcPhase({ ...request, phase })
    },
    recover: reclamation.recover,
    finalizeClaimedWorkspace: reclamation.finalizeClaimedWorkspace,
  })
}

const instances = new WeakMap<
  PersistenceDb,
  Map<string, ReturnType<typeof composeWorkspaceMaintenanceForTest>>
>()

/**
 * The cached maintenance command of a database and app home. RFC-710: its filesystem reads a lease table of its own
 * (nothing writes it); a test that holds leases passes its table and gets a command over it (not cached).
 */
export function workspaceMaintenanceForTest(
  db: PersistenceDb,
  appHome = Paths.root,
  materializingSpaces?: MaterializingSpaces,
) {
  if (materializingSpaces !== undefined)
    return composeTestWorkspaceMaintenance(db, appHome, materializingSpaces)
  let byHome = instances.get(db)
  if (byHome === undefined) {
    byHome = new Map()
    instances.set(db, byHome)
  }
  let command = byHome.get(appHome)
  if (command === undefined) {
    command = composeTestWorkspaceMaintenance(db, appHome, createMaterializingSpaces())
    byHome.set(appHome, command)
  }
  return command
}

function composeTestWorkspaceMaintenance(
  db: PersistenceDb,
  appHome: string,
  materializingSpaces: MaterializingSpaces,
) {
  // RFC-527: the filesystem is required; the local one is what the command built from these arguments.
  return composeWorkspaceMaintenanceForTest({
    db,
    terminalMaintenance: new DrizzleTerminalMaintenancePersistence(db),
    filesystem: workspaceMaintenanceFilesystemForTest(appHome, materializingSpaces),
  })
}

/** The local maintenance filesystem over an app home; RFC-710: its predicate reads the given lease table (default: a fresh one). */
export function workspaceMaintenanceFilesystemForTest(
  appHome: string,
  materializingSpaces: MaterializingSpaces = createMaterializingSpaces(),
) {
  return createNodeWorkspaceMaintenanceFilesystem({
    appHome,
    isMaterializingTask: (taskId) => materializingSpaces.has(taskId),
    invalidateWorkspacePath: () => {},
  })
}
