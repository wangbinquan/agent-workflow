// RFC-399 B1: owner-owned maintenance bodies; slicing and result projection are unchanged.
import type { PluginGenerationGcCommand, PluginGenerationGcReceipt } from '../public/commands'
import type { MaintenanceJobHandlers } from '@/platform/contracts/maintenanceJob'
import type { MaintenanceWorkerDelta } from '@/platform/background/maintenanceProtocol'
import { parseMaintenanceJobPayload } from '@/platform/background/maintenanceJobPayload'

export type PluginGenerationGcRunner = (input: {
  readonly command: PluginGenerationGcCommand
  readonly executionFence: 'clear' | 'busy'
}) => Promise<PluginGenerationGcReceipt>

const NONE: MaintenanceWorkerDelta = { kind: 'none' }

export function createResourceCatalogMaintenanceJobHandlers(
  pluginGenerationGc: {
    readonly command: PluginGenerationGcCommand
    readonly executionFence: () => Promise<'clear' | 'busy'>
  },
  runPluginGenerationGc: PluginGenerationGcRunner,
): Pick<MaintenanceJobHandlers, 'pluginGenerationGc'> {
  return {
    async pluginGenerationGc(input) {
      parseMaintenanceJobPayload('pluginGenerationGc', input.payload)
      const { removedGenerationPaths, failure } = await runPluginGenerationGc({
        command: pluginGenerationGc.command,
        executionFence: await pluginGenerationGc.executionFence(),
      })
      return { counters: { removed: removedGenerationPaths.length }, delta: NONE, failure }
    },
  }
}
