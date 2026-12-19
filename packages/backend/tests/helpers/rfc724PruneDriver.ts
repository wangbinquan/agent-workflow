// RFC-724 T1: the one seam the workspace-prune parity transcript (`tests/rfc724-workspace-prune-parity.test.ts`) crosses.
// Recorded against HEAD `2ce6277fa` through the source-control maintenance command; after RFC-724 it binds Task
// Execution's reclamation (worktree / iso phases, recovery, finalization) and Source Control's three phases over the same
// filesystem, and the bootstrap job table whose Task Execution handlers run `worktreeGc` / `workspaceRecovery`.
import {
  composeMaintenanceJobBindings,
  type MaintenanceOwnerCommands,
} from '@/bootstrap/maintenanceJobBindings'
import type { WorkspaceMaintenanceEffectsFilesystem } from '@/modules/source-control/composition'
import { composeWorkspaceMaintenanceCommand } from '@/modules/source-control/composition/workspaceMaintenance'
import {
  composeTaskWorkspacePruneCommand,
  composeWorkspaceAnchorQueries,
} from '@/modules/task-execution/composition'
import type { TerminalMaintenanceStore } from '@/modules/task-execution/application/ports/terminalMaintenanceStore'
import type { TaskRecoveryOperations } from '@/modules/task-execution/application/ports/taskRecoveryOperations'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import { runMaintenanceJob } from '@/platform/background/maintenanceJobRunner'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { WorkspaceGcRequestForTest } from './workspaceMaintenance'

/** Everything the five phases, the recovery and the finalization ask of the selected filesystem. */
export type PruneDriverFilesystem = WorkspaceMaintenanceEffectsFilesystem
export type PruneDriverTerminalMaintenance = Pick<
  TerminalMaintenanceStore,
  'snapshotMembers' | 'claim' | 'transition' | 'complete' | 'listRecoverable'
>

type RecoveryInput = Parameters<ReturnType<typeof composeTaskWorkspacePruneCommand>['recover']>[0]

const unexpected = (): never => {
  throw new Error('rfc724: unexpected maintenance command')
}

function owners(
  workspace: MaintenanceOwnerCommands['workspace'],
  taskWorkspace: MaintenanceOwnerCommands['taskWorkspace'],
): MaintenanceOwnerCommands {
  return {
    workspace,
    taskWorkspace,
    developmentAutomation: { sweepExpiredUploads: unexpected, sweepRetention: unexpected },
    digitalEmployee: { sweepExpiredInputUploads: unexpected },
    atomicApply: { converge: unexpected },
    intent: {
      scratch: { sweep: unexpected },
      recovery: { bootTurnIds: unexpected, recover: unexpected },
    },
    pluginGenerationGc: { command: { run: unexpected }, executionFence: unexpected },
    integration: {
      gcWebhookDeliveries: unexpected,
      recoverInterruptedWebhookDeliveries: unexpected,
    },
    taskRecovery: new Proxy({} as TaskRecoveryOperations, { get: () => unexpected }),
    taskArchive: {
      runSweep: unexpected,
      preview: unexpected,
      runManual: unexpected,
      recover: unexpected,
    },
    tokenAudit: { pruneSlice: unexpected },
    system: {
      eventsArchive: { runSlice: unexpected },
      retention: { runSlice: unexpected },
      storage: { run: unexpected },
    },
  }
}

export function composePruneDriver(input: {
  readonly db: PersistenceDb
  readonly filesystem: PruneDriverFilesystem
  readonly terminalMaintenance?: PruneDriverTerminalMaintenance
}) {
  const terminalMaintenance =
    input.terminalMaintenance ?? new DrizzleTerminalMaintenancePersistence(input.db)
  const reclamation = composeTaskWorkspacePruneCommand({
    db: input.db,
    terminalMaintenance,
    reclamation: input.filesystem,
  })
  const phases = composeWorkspaceMaintenanceCommand({
    anchors: composeWorkspaceAnchorQueries(input.db),
    filesystem: input.filesystem,
  })
  const handlers = composeMaintenanceJobBindings(owners(phases, reclamation))
  return Object.freeze({
    runGcPhase: (gc: WorkspaceGcRequestForTest) => {
      const { phase } = gc
      return phase === 'worktree' || phase === 'iso'
        ? reclamation.runGcPhase({ ...gc, phase })
        : phases.runGcPhase({ ...gc, phase })
    },
    recover: (recovery: RecoveryInput) => reclamation.recover(recovery),
    finalize: (taskId: string, at?: number) => reclamation.finalizeClaimedWorkspace(taskId, at),
    runJob: (job: 'worktreeGc' | 'workspaceRecovery', payload: unknown, cursor?: unknown) =>
      runMaintenanceJob({
        handlers,
        appHome: '/rfc724/home',
        job,
        payload,
        ...(cursor === undefined ? {} : { cursor }),
      }),
  })
}
