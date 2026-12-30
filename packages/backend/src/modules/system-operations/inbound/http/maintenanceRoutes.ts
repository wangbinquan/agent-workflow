import type {
  DatabaseRuntimeTelemetry,
  FailingJob,
  MaintenanceStatus,
} from '@agent-workflow/shared'
import type { Hono } from 'hono'

import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import { registerRoute } from '@/platform/http/routeRegistry'

/** Where more than this keeps failing there is one cause behind it, and the ones failing longest show it. */
const MAX_FAILING_JOBS = 200

export interface MaintenanceRouteDependencies {
  readonly configuration: ApplicationConfigurationQueries
  readonly maintenanceStatus?: () => MaintenanceStatus
  readonly databaseTelemetry?: () => DatabaseRuntimeTelemetry
  /** RFC-747: the background jobs that failed the last time they were tried, the longest failing first. */
  readonly failingJobs?: () => readonly FailingJob[]
}

export function mountMaintenanceRoutes(app: Hono, deps: MaintenanceRouteDependencies): void {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/maintenance/status',
      permissions: ['settings:read'],
      tokenAccess: 'allow',
      summary: 'Read maintenance worker and schedule status',
    },
    async (c) => {
      const fallback = async (): Promise<MaintenanceStatus> => ({
        version: 1,
        worker: {
          state: 'degraded',
          lastHeartbeatAt: null,
          error: 'maintenance-service-not-composed',
        },
        schedule: (await deps.configuration.read()).maintenanceSchedule,
        nextRunAt: null,
        active: null,
        last: null,
        backlog: [],
      })
      const status = deps.maintenanceStatus?.() ?? (await fallback())
      const database = deps.databaseTelemetry?.()
      const failingJobs = deps.failingJobs?.().slice(0, MAX_FAILING_JOBS)
      return c.json({
        ...status,
        ...(database === undefined ? {} : { database }),
        ...(failingJobs === undefined ? {} : { failingJobs }),
      } satisfies MaintenanceStatus)
    },
  )
}
