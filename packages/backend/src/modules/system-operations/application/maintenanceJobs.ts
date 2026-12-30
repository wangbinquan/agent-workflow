// RFC-399 B1: owner-owned maintenance bodies; slicing and result projection are unchanged.
import type {
  LocalBackupMaintenance,
  MaintenanceSystemOperations,
} from './ports/maintenanceSystemOperations'
import type { MaintenanceJobHandlers } from '@/platform/contracts/maintenanceJob'
import type { MaintenanceWorkerDelta } from '@/platform/background/maintenanceProtocol'
import { parseMaintenanceJobPayload } from '@/platform/background/maintenanceJobPayload'

const NONE: MaintenanceWorkerDelta = { kind: 'none' }

export function createSystemOperationsMaintenanceJobHandlers(
  system: MaintenanceSystemOperations,
  localBackups: LocalBackupMaintenance,
): Pick<
  MaintenanceJobHandlers,
  'eventsArchive' | 'retentionSweep' | 'backupPrune' | 'walCheckpoint' | 'hostedObjectRecovery'
> {
  return {
    async eventsArchive(input) {
      const payload = parseMaintenanceJobPayload('eventsArchive', input.payload)
      return await system.eventsArchive.runSlice({
        thresholds: payload.eventsArchiveThresholds,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      })
    },
    async retentionSweep(input) {
      const payload = parseMaintenanceJobPayload('retentionSweep', input.payload)
      return await system.retention.runSlice({
        eventStreamRetentionDays: payload.eventStreamRetentionDays,
        webhookTriggerFiresRetentionDays: payload.webhookTriggerFiresRetentionDays,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      })
    },
    async backupPrune(input) {
      const payload = parseMaintenanceJobPayload('backupPrune', input.payload)
      if (system.databaseBackups) {
        const result = await system.databaseBackups.prune(payload)
        return { counters: result, delta: NONE }
      }
      const { failure, ...counters } = await localBackups.prune({
        appHome: input.appHome,
        retentionCount: payload.retentionCount,
        retentionDays: payload.retentionDays,
        maxTotalBytes: payload.maxTotalBytes,
        protectedKeepCount: payload.protectedKeepCount,
      })
      return { counters, delta: NONE, failure }
    },
    async walCheckpoint(input) {
      parseMaintenanceJobPayload('walCheckpoint', input.payload)
      return { counters: await system.storage.run(), delta: NONE }
    },
    async hostedObjectRecovery(input) {
      parseMaintenanceJobPayload('hostedObjectRecovery', input.payload)
      if (system.objectPublications === undefined) return { counters: { skipped: 1 }, delta: NONE }
      const { failure, ...counters } = await system.objectPublications.run()
      return { counters, delta: NONE, failure }
    },
  }
}
