import { composeSourceControlTaskPorts } from '@/modules/task-execution/composition'
// RFC-395 II-pre：测试复用生产工作区维护装配，保留每个实例的 in-flight 状态。
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeWorkspaceMaintenanceCommand } from '@/modules/source-control/composition/workspaceMaintenance'
import { createNodeWorkspaceMaintenanceFilesystem } from '@/modules/source-control/infrastructure/nodeWorkspaceMaintenanceFilesystem'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import {
  createMaterializingSpaces,
  type MaterializingSpaces,
} from '@/platform/workspace/materializingSpaces'
import { Paths } from '@/platform/configuration/installationPaths'

const instances = new WeakMap<
  PersistenceDb,
  Map<string, ReturnType<typeof composeWorkspaceMaintenanceCommand>>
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
  return composeWorkspaceMaintenanceCommand({
    ...composeSourceControlTaskPorts(db),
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
