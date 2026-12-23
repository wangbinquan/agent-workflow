// RFC-387: direct SQLite fusion fixtures configure the daemon bundle's scheduler seam.
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { FusionWorkspaceEffects } from '@/modules/source-control/public/participants'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import { composeDaemonTaskExecutionModules } from '@/bootstrap/daemonModules/taskExecution'
import { taskBundleInput } from './daemonTaskExecutionBundle'
import { trackTestDriverLifecycle } from './driverHeartbeatPorts'

/** RFC-711: the whole task-execution bundle (a case that holds the application's review mutation queue reads it here). */
export function composeTestFusionTaskBundle(input: {
  readonly db: DbClient
  readonly appHome: string
  readonly schedulerDriver: SchedulerDriverPort
  readonly workspaces: FusionWorkspaceEffects
  readonly binaryOverride?: readonly string[]
  readonly defaultRuntime?: string
}) {
  const fixture = taskBundleInput(
    { db: input.db, applicationBinding: { provider: 'sqlite', db: input.db } },
    input.appHome,
  )
  fixture.update({ defaultRuntime: input.defaultRuntime })
  const modules = composeDaemonTaskExecutionModules({
    ...fixture.input,
    selection: { ...fixture.input.selection, fusionWorkspaces: input.workspaces },
    testSeams: {
      schedulerDriver: {
        ...input.schedulerDriver,
        drive: (request) =>
          input.schedulerDriver.drive({
            ...request,
            ...(input.binaryOverride === undefined ? {} : { binaryOverride: input.binaryOverride }),
          }),
      },
    },
  })
  // RFC-711: the bundle's owner heartbeats are its port's; the shared pool's reset stops them (no dispose reaches them).
  trackTestDriverLifecycle(modules.driverLifecycle)
  return modules
}

export function composeTestFusionTasks(input: Parameters<typeof composeTestFusionTaskBundle>[0]) {
  return composeTestFusionTaskBundle(input).fusion
}
