import type { TaskArchiveCollaborationSectionsPort } from '../application/ports/taskArchiveSections'
import type { TaskRecoveryEventRowsFactory } from '../application/ports/taskRecoveryEvents'
// RFC-370: select archive content at composition; both providers share the original coordinator.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  TaskArchiveContentBinding,
  TaskArchiveContentPort,
} from '../application/ports/taskArchiveContent'
import type { TaskArchiveObservationPort } from '../application/ports/taskStatisticsProjection'
import type { TaskArchiveMaintenanceCommand } from '../application/ports/taskArchiveMaintenanceCommand'
import { createTaskArchiveContentCoordinator } from '../infrastructure/taskArchiveContentCoordinator'
import { createFileTaskArchiveContent } from '../infrastructure/local/fileTaskArchiveContent'

/** RFC-431: the standalone selection's archive content (local files; the caller still chooses the roots). */
export { createFileTaskArchiveContent }

/** RFC-633 §7.2 / §7.3: the ports bootstrap binds run observation's deletion and archive halves to. */
export type {
  TaskArchiveObservationPort,
  TaskDeletionObservationPort,
} from '../application/ports/taskStatisticsProjection'

export function createDrizzleTaskArchiveMaintenanceCommand(
  db: PersistenceDb,
  collaboration: TaskArchiveCollaborationSectionsPort,
  /** RFC-665: system operations' recovery event rows, archived with the task section (required). */
  recoveryEvents: TaskRecoveryEventRowsFactory,
  /** RFC-526: the deployment's archive binding (required; standalone: `{ content: createFileTaskArchiveContent() }`). */
  input: {
    readonly content: TaskArchiveContentPort
    readonly locations?: TaskArchiveContentBinding['locations']
  },
  /**
   * RFC-633 §7.3: the run statistics projection's half of the archive — the daemon's and the
   * maintenance Worker's graphs bind it (absent: archive exactly as before).
   */
  observation?: TaskArchiveObservationPort,
): TaskArchiveMaintenanceCommand {
  const command = createTaskArchiveContentCoordinator(
    db,
    collaboration,
    recoveryEvents,
    input.content,
    observation,
  )
  if (input.locations === undefined) return command
  // Freeze the selected roots once. Request timestamps and archive policy remain caller-owned.
  const locations = Object.freeze({
    archiveDir: input.locations.archiveDir,
    runsDir: input.locations.runsDir,
    logsDir: input.locations.logsDir,
  })
  return Object.freeze<TaskArchiveMaintenanceCommand>({
    runSweep(config, options) {
      return command.runSweep(config, { ...options, ...locations })
    },
    preview(request) {
      return command.preview(request)
    },
    runManual(request, options) {
      return command.runManual(request, { ...options, ...locations })
    },
    recover(options) {
      return command.recover({ ...options, ...locations })
    },
  })
}
