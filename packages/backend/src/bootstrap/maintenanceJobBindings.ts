import type { AtomicApplyConvergenceReceipt } from '@/platform/contracts/atomicApply'

import type { DevelopmentAutomationMaintenanceCommands } from '@/modules/development-automation/public/commands'
import type { DigitalEmployeeMaintenanceCommands } from '@/modules/digital-employee/public/commands'
import type { IntegrationMaintenanceCommands } from '@/modules/integration/public/commands'
import type { IntentMaintenanceCommands } from '@/modules/intent/public/commands'
import type { PluginGenerationGcCommand } from '@/modules/resource-catalog/public/commands'
import type { WorkspaceMaintenanceCommand } from '@/modules/source-control/public/commands'

import type { MaintenanceSystemOperations } from '@/modules/system-operations/composition'
import type { MaintenanceJobHandlers } from '@/platform/contracts/maintenanceJob'
import { createIntegrationMaintenanceJobHandlers } from '@/modules/integration/composition'
import { createDevelopmentAutomationMaintenanceJobHandlers } from '@/modules/development-automation/composition'
import { createDigitalEmployeeMaintenanceJobHandlers } from '@/modules/digital-employee/composition'
import { createIntentMaintenanceJobHandlers } from '@/modules/intent/composition'
import { createResourceCatalogMaintenanceJobHandlers } from '@/modules/resource-catalog/composition'
import {
  createTaskExecutionMaintenanceJobHandlers,
  runLifecycleInvariants,
  runStuckTaskDetector,
} from '@/modules/task-execution/composition'
import { createSystemOperationsMaintenanceJobHandlers } from '@/modules/system-operations/composition'
import {
  createTokenAuditMaintenanceJobHandlers,
  type TokenCallAuditParticipant,
} from '@/modules/identity-access/composition'

import { runPluginGenerationGc } from '@/modules/resource-catalog/composition/pluginGenerationGc'

type TaskExecutionMaintenanceCommands = Parameters<
  typeof createTaskExecutionMaintenanceJobHandlers
>[0]

export interface MaintenanceOwnerCommands {
  /** RFC-724: Source Control's scratch / orphan / partial phases (Task Execution's `worktreeGc` handler runs them). */
  readonly workspace: WorkspaceMaintenanceCommand
  /** RFC-724: Task Execution's workspace reclamation — the worktree / iso phases and `workspaceRecovery`. */
  readonly taskWorkspace: TaskExecutionMaintenanceCommands['taskWorkspace']
  /** RFC-746: the last phase of `worktreeGc`. */
  readonly scriptEnvironments: TaskExecutionMaintenanceCommands['scriptEnvironments']
  readonly developmentAutomation: DevelopmentAutomationMaintenanceCommands
  readonly digitalEmployee: DigitalEmployeeMaintenanceCommands
  readonly atomicApply: {
    // RFC-401 T5：第三个场景是 skill 写入（maintenanceWorkerGraph 注册的三个场景）。
    converge(
      activeByScene: Readonly<Record<'intent' | 'resource-package' | 'skill', readonly string[]>>,
    ): Promise<AtomicApplyConvergenceReceipt>
  }
  readonly intent: IntentMaintenanceCommands
  readonly pluginGenerationGc: {
    readonly command: PluginGenerationGcCommand
    /** Task execution owns the live-node fence; the GC command owns catalog reads. */
    readonly executionFence: () => Promise<'clear' | 'busy'>
  }
  readonly integration: IntegrationMaintenanceCommands
  readonly taskRecovery: TaskExecutionMaintenanceCommands['taskRecovery']
  readonly taskArchive: TaskExecutionMaintenanceCommands['taskArchive']
  readonly tokenAudit: Pick<TokenCallAuditParticipant, 'pruneSlice'>
  readonly system: MaintenanceSystemOperations
}

export function composeMaintenanceJobBindings(
  commands: MaintenanceOwnerCommands,
): MaintenanceJobHandlers {
  return Object.freeze({
    ...createIntegrationMaintenanceJobHandlers(commands.integration),
    ...createDevelopmentAutomationMaintenanceJobHandlers(commands.developmentAutomation),
    ...createDigitalEmployeeMaintenanceJobHandlers(commands.digitalEmployee),
    ...createIntentMaintenanceJobHandlers(commands.intent, commands.atomicApply),
    ...createResourceCatalogMaintenanceJobHandlers(
      commands.pluginGenerationGc,
      runPluginGenerationGc,
    ),
    ...createTaskExecutionMaintenanceJobHandlers(
      {
        taskRecovery: commands.taskRecovery,
        taskArchive: commands.taskArchive,
        taskWorkspace: commands.taskWorkspace,
        sourceControlWorkspace: commands.workspace,
        scriptEnvironments: commands.scriptEnvironments,
      },
      { runLifecycleInvariants, runStuckTaskDetector },
    ),
    ...createSystemOperationsMaintenanceJobHandlers(commands.system),
    ...createTokenAuditMaintenanceJobHandlers(commands.tokenAudit),
  })
}
