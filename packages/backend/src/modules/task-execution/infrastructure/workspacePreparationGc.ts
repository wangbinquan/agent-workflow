// RFC-414 — the orphan / scratch GC phase over pre-materialized workspace preparations, moved verbatim from
// composition/workspacePreparationMaintenance.ts: scan the unadmitted pre-materialized plans of this application
// home, compensate the stale ones (24 h), and hand every plan still present to source-control as active so a partial
// cleanup never falls through to a generic removal. Runs inside the existing workspace orphan job.
import { and, eq, isNull } from 'drizzle-orm'
import type { WorkspaceMaintenanceCommand } from '@/modules/source-control/public/commands'
import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createLogger } from '@/platform/logging/logger'
import {
  compensatePreMaterializedRepository,
  preMaterializedAdmissionPrefix,
} from './preMaterializedRepositoryWorkspace'
import type { TaskRepositoryPreparationBinding } from './repositoryPreparationBinding'
import { compensateScratchWorkspace, scratchAdmissionPrefix } from './scratchWorkspacePreparation'

const log = createLogger('workspace-preparation-maintenance')
const MIN_AGE_MS = 24 * 60 * 60 * 1000

/** The `orphan` / `scratch` phase: this RFC's plans first, then the source-control phase with them protected. */
export async function runWorkspacePreparationGcPhase(
  input: {
    db: PersistenceDb
    appHome: string
    repositoryPreparation: TaskRepositoryPreparationBinding
    maintenance: WorkspaceMaintenanceCommand
  },
  request: Parameters<WorkspaceMaintenanceCommand['runGcPhase']>[0] & {
    readonly phase: 'orphan' | 'scratch'
  },
): ReturnType<WorkspaceMaintenanceCommand['runGcPhase']> {
  const scratch = request.phase === 'scratch'
  const prefix = scratch
    ? scratchAdmissionPrefix(input.appHome)
    : preMaterializedAdmissionPrefix(input.appHome)
  const { taskWorkspacePreparations } = tablesOf(input.db)
  const plans = (
    await input.db
      .select()
      .from(taskWorkspacePreparations)
      .where(
        and(
          eq(taskWorkspacePreparations.lane, 'pre-materialized'),
          isNull(taskWorkspacePreparations.admittedTaskId),
        ),
      )
  ).filter((row) => row.admissionKey.startsWith(prefix) && row.state !== 'cleaned')
  const active = new Set(request.activeTaskIds)
  const now = request.now ?? Date.now()
  let removed = 0
  let failure: MaintenancePieceFailure | undefined
  for (const plan of plans) {
    if (active.has(plan.id) || now - plan.createdAt < MIN_AGE_MS) continue
    try {
      const result = await (
        scratch ? compensateScratchWorkspace : compensatePreMaterializedRepository
      )({
        db: input.db,
        binding: input.repositoryPreparation,
        taskId: plan.id,
      })
      if (!result.complete)
        throw new Error(
          result.failures.map(({ path, message }) => `${path}: ${message}`).join('; '),
        )
      removed += 1
    } catch (error) {
      log.warn('workspace preparation compensation deferred', {
        taskId: plan.id,
        error: error instanceof Error ? error.message : String(error),
      })
      failure ??= maintenancePieceFailure(plan.id, error)
    }
  }
  // A partial cleanup must never fall through to generic rm: SC owns its
  // worktree identity and expected-old branch restoration evidence.
  const receipt = await input.maintenance.runGcPhase({
    ...request,
    activeTaskIds: [...new Set([...request.activeTaskIds, ...plans.map((plan) => plan.id)])],
  })
  return {
    scanned: receipt.scanned + plans.length,
    removed: receipt.removed + removed,
    skipped: receipt.skipped + plans.length - removed,
    failure: failure ?? receipt.failure,
  }
}

// RFC-423: moved verbatim from composition/workspacePreparationMaintenance.ts — the GC phase routing and the worker
// payload's protected task set; the composition keeps the two names the maintenance worker graph calls.
/** Runs inside the existing workspace orphan job. It never schedules new work. */
export function createWorkspacePreparationMaintenance(input: {
  db: PersistenceDb
  appHome: string
  repositoryPreparation: TaskRepositoryPreparationBinding
  maintenance: WorkspaceMaintenanceCommand
}): WorkspaceMaintenanceCommand {
  return Object.freeze<WorkspaceMaintenanceCommand>({
    ...input.maintenance,
    async runGcPhase(request: Parameters<WorkspaceMaintenanceCommand['runGcPhase']>[0]) {
      if (request.phase !== 'orphan' && request.phase !== 'scratch')
        return input.maintenance.runGcPhase(request)
      // RFC-414: the preparation scan and compensation are infrastructure.
      return runWorkspacePreparationGcPhase(input, { ...request, phase: request.phase })
    },
  })
}

/**
 * Worker payload supplies the active materialization snapshot for each GC phase. RFC-724: it wraps Source Control's three
 * phases (the only ones that ask whether a task is materializing); the reclamation and its recovery are Task Execution's
 * own command.
 */
export function createWorkerWorkspaceMaintenance(
  factory: (isMaterializingTask: (taskId: string) => boolean) => WorkspaceMaintenanceCommand,
): WorkspaceMaintenanceCommand {
  let protectedTaskIds = new Set<string>()
  const command = factory((taskId) => protectedTaskIds.has(taskId))
  return Object.freeze({
    async runGcPhase(input: Parameters<WorkspaceMaintenanceCommand['runGcPhase']>[0]) {
      protectedTaskIds = new Set(input.activeTaskIds)
      try {
        return await command.runGcPhase(input)
      } finally {
        protectedTaskIds.clear()
      }
    },
  })
}
