// RFC-399 B1: owner-owned maintenance bodies; slicing and result projection are unchanged.
import { join } from 'node:path'
import type {
  TaskRecoveryOperations,
  TaskLifecycleInvariantScope,
  TaskLifecycleAlertProjection,
  TaskLifecycleAlertReconciliation,
} from './ports/taskRecoveryOperations'
import type {
  ScriptEnvironmentGcCommand,
  ScriptEnvironmentGcReceipt,
} from './ports/scriptEnvironments'
import type { TaskArchiveMaintenanceCommand } from './ports/taskArchiveMaintenanceCommand'
import type { TaskWorkspacePruneCommand } from './ports/taskWorkspacePrune'
import type { WorkspaceMaintenanceCommand } from '@/modules/source-control/public/commands'
import type {
  MaintenanceJobExecutionResult,
  MaintenanceJobHandlers,
} from '@/platform/contracts/maintenanceJob'
import type { MaintenanceWorkerDelta } from '@/platform/background/maintenanceProtocol'
import {
  parseMaintenanceJobPayload,
  type MaintenanceJobPayload,
} from '@/platform/background/maintenanceJobPayload'

// These consumer-owned function contracts describe only the inputs and projection
// used by maintenance. Bootstrap supplies the existing runners unchanged.
interface TaskMaintenanceAlertCallbacks {
  readonly operations: TaskRecoveryOperations
  readonly onAlert: (
    row: Pick<TaskLifecycleAlertProjection, 'taskId' | 'rule' | 'severity'>,
    transition: 'new' | 'promoted',
  ) => void
  readonly onResolved: (taskId: string) => void
}
type TaskMaintenanceAlertResult = Pick<
  TaskLifecycleAlertReconciliation,
  'newAlerts' | 'promotedAlerts' | 'resolvedAlerts'
> & {
  readonly scanned: number
  readonly openAlerts: readonly unknown[]
}
export type TaskLifecycleInvariantsRunner = (
  input: TaskMaintenanceAlertCallbacks & {
    readonly scope: TaskLifecycleInvariantScope
  },
) => Promise<TaskMaintenanceAlertResult>
export type TaskStuckTaskDetectorRunner = (
  input: TaskMaintenanceAlertCallbacks & {
    readonly stuckThresholdMs?: number
    readonly pendingThresholdMs?: number
  },
) => Promise<TaskMaintenanceAlertResult>

const NONE: MaintenanceWorkerDelta = { kind: 'none' }

// RFC-724 (RFC-294 W5 step one): the `worktreeGc` / `workspaceRecovery` bodies moved verbatim from source-control
// `application/maintenanceJobs.ts` with the reclamation protocol. Cursor, phase order, counters and continuation are
// unchanged; the worktree and iso phases run this module's command, the next three Source Control's. RFC-746: the last one
// deletes the dependency environments of script nodes, and is the only phase that may need several slices.
const WORKTREE_GC_PHASES = [
  'worktree',
  'iso',
  'scratch',
  'orphan',
  'partial',
  'script-environments',
] as const
type WorktreeGcPhase = (typeof WORKTREE_GC_PHASES)[number]

function worktreeGcPhase(value: unknown): WorktreeGcPhase {
  if (value === undefined || value === null) return 'worktree'
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as { version?: unknown }).version !== 1 ||
    !WORKTREE_GC_PHASES.includes((value as { phase?: WorktreeGcPhase }).phase as WorktreeGcPhase)
  ) {
    throw new Error('maintenance-worktree-gc-cursor-invalid')
  }
  return (value as { phase: WorktreeGcPhase }).phase
}

function nextWorktreeGcPhase(phase: WorktreeGcPhase): WorktreeGcPhase | null {
  const index = WORKTREE_GC_PHASES.indexOf(phase)
  return WORKTREE_GC_PHASES[index + 1] ?? null
}

async function runScriptEnvironmentsPhase(
  command: ScriptEnvironmentGcCommand,
  limits: MaintenanceJobPayload<'worktreeGc'>['scriptEnvironments'],
): Promise<MaintenanceJobExecutionResult> {
  // A job queued before this phase existed does not say how long environments are kept, so it deletes none.
  const { removed, failure }: ScriptEnvironmentGcReceipt =
    limits === undefined ? { removed: 0 } : await command.runSlice({ ...limits, now: Date.now() })
  return {
    counters: { scriptEnvironmentsRemoved: removed },
    delta: NONE,
    failure,
    ...(removed === 0
      ? {}
      : {
          continuation: {
            cursor: { version: 1, phase: 'script-environments' satisfies WorktreeGcPhase },
            resumeAfterMs: 25,
          },
        }),
  }
}

export async function runLifecycleInvariantsMaintenanceJob(input: {
  readonly run: TaskLifecycleInvariantsRunner
  readonly operations: TaskRecoveryOperations
  readonly payload: unknown
}): Promise<MaintenanceJobExecutionResult> {
  const payload = parseMaintenanceJobPayload('lifecycleInvariants', input.payload)
  const alerts: Array<{
    taskId: string
    rule: string
    severity: 'warning' | 'error'
    transition: 'new' | 'promoted'
  }> = []
  const resolvedTaskIds: string[] = []
  const result = await input.run({
    operations: input.operations,
    scope: payload.scope,
    onAlert: (row, transition) => {
      alerts.push({
        taskId: row.taskId,
        rule: row.rule,
        severity: row.severity,
        transition,
      })
    },
    onResolved: (taskId) => resolvedTaskIds.push(taskId),
  })
  return {
    counters: {
      scanned: result.scanned,
      newAlerts: result.newAlerts,
      promotedAlerts: result.promotedAlerts,
      resolvedAlerts: result.resolvedAlerts,
      openAlerts: result.openAlerts.length,
    },
    delta: { kind: 'lifecycle-alerts', alerts, resolvedTaskIds },
  }
}

export async function runStuckTaskDetectorMaintenanceJob(input: {
  readonly run: TaskStuckTaskDetectorRunner
  readonly operations: TaskRecoveryOperations
  readonly payload: unknown
}): Promise<MaintenanceJobExecutionResult> {
  const payload = parseMaintenanceJobPayload('stuckTaskDetector', input.payload)
  const alerts: Array<{
    taskId: string
    rule: string
    severity: 'warning' | 'error'
    transition: 'new' | 'promoted'
  }> = []
  const resolvedTaskIds: string[] = []
  const result = await input.run({
    operations: input.operations,
    ...(payload.stuckThresholdMs === undefined
      ? {}
      : { stuckThresholdMs: payload.stuckThresholdMs }),
    ...(payload.pendingThresholdMs === undefined
      ? {}
      : { pendingThresholdMs: payload.pendingThresholdMs }),
    onAlert: (row, transition) =>
      alerts.push({
        taskId: row.taskId,
        rule: row.rule,
        severity: row.severity,
        transition,
      }),
    onResolved: (taskId) => resolvedTaskIds.push(taskId),
  })
  return {
    counters: {
      scanned: result.scanned,
      newAlerts: result.newAlerts,
      promotedAlerts: result.promotedAlerts,
      resolvedAlerts: result.resolvedAlerts,
      openAlerts: result.openAlerts.length,
    },
    delta: { kind: 'lifecycle-alerts', alerts, resolvedTaskIds },
  }
}

export function createTaskExecutionMaintenanceJobHandlers(
  commands: {
    readonly taskRecovery: TaskRecoveryOperations
    readonly taskArchive: TaskArchiveMaintenanceCommand
    /** RFC-724: the reclamation's worktree / iso phases and recovery. */
    readonly taskWorkspace: TaskWorkspacePruneCommand
    /** RFC-724: Source Control's scratch / orphan / partial phases. */
    readonly sourceControlWorkspace: WorkspaceMaintenanceCommand
    readonly scriptEnvironments: ScriptEnvironmentGcCommand
  },
  runners: {
    readonly runLifecycleInvariants: TaskLifecycleInvariantsRunner
    readonly runStuckTaskDetector: TaskStuckTaskDetectorRunner
  },
): Pick<
  MaintenanceJobHandlers,
  'taskArchive' | 'lifecycleInvariants' | 'stuckTaskDetector' | 'worktreeGc' | 'workspaceRecovery'
> {
  return {
    async worktreeGc(input) {
      const payload = parseMaintenanceJobPayload('worktreeGc', input.payload)
      const phase = worktreeGcPhase(input.cursor)
      if (phase === 'script-environments')
        return runScriptEnvironmentsPhase(commands.scriptEnvironments, payload.scriptEnvironments)
      const request = {
        activeTaskIds: payload.activeTaskIds,
        worktreeAutoGc: payload.worktreeAutoGc,
        gitCloneTimeoutMs: payload.gitCloneTimeoutMs ?? 0,
        now: Date.now(),
      }
      const result =
        phase === 'worktree' || phase === 'iso'
          ? await commands.taskWorkspace.runGcPhase({ phase, ...request })
          : await commands.sourceControlWorkspace.runGcPhase({ phase, ...request })
      const nextPhase = nextWorktreeGcPhase(phase)
      return {
        counters: { scanned: result.scanned, removed: result.removed, skipped: result.skipped },
        delta: NONE,
        failure: result.failure,
        ...(nextPhase === null
          ? {}
          : {
              continuation: {
                cursor: { version: 1, phase: nextPhase },
                resumeAfterMs: 25,
              },
            }),
      }
    },
    async workspaceRecovery(input) {
      const payload = parseMaintenanceJobPayload('workspaceRecovery', input.payload)
      const { failure, ...counters } = await commands.taskWorkspace.recover({
        activeTaskIds: payload.activeTaskIds,
        now: Date.now(),
      })
      return { counters, delta: NONE, failure }
    },
    async taskArchive(input) {
      const { appHome } = input
      const payload = parseMaintenanceJobPayload('taskArchive', input.payload)
      const result = await commands.taskArchive.runSweep(payload, {
        archiveDir: join(appHome, 'archive', 'tasks'),
        runsDir: join(appHome, 'runs'),
        logsDir: join(appHome, 'logs'),
      })
      return {
        counters: {
          trees: result.archived.length,
          tasks: result.archived.reduce((sum, tree) => sum + tree.taskIds.length, 0),
          skipped: result.skipped,
        },
        delta: NONE,
        failure: result.failure,
      }
    },
    async lifecycleInvariants(input) {
      return runLifecycleInvariantsMaintenanceJob({
        run: runners.runLifecycleInvariants,
        operations: commands.taskRecovery,
        payload: input.payload,
      })
    },
    async stuckTaskDetector(input) {
      return runStuckTaskDetectorMaintenanceJob({
        run: runners.runStuckTaskDetector,
        operations: commands.taskRecovery,
        payload: input.payload,
      })
    },
  }
}
