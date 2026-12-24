// RFC-350: how the daemon ends the processes of a run that has been idle too long: by the pid it recorded, within the pid
// reuse window and only while the process still runs the recorded program.
import { killStaleRunProcessTree } from '@/platform/execution/local/process'
import type { TaskIdleTimeoutOperations } from '../application/ports/taskIdleTimeoutPersistence'

export const killIdleRunProcessTree: TaskIdleTimeoutOperations['killRunProcessTree'] = (run) =>
  killStaleRunProcessTree({
    pid: run.pid,
    startedAt: run.startedAt,
    spawnBinaryPath: run.spawnBinaryPath,
    spawnLaunchNonce: run.spawnLaunchNonce,
  })
