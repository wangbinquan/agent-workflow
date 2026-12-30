import type {
  DatabaseRuntimeTelemetry,
  FailingJob,
  MaintenanceStatus,
} from '@agent-workflow/shared'
import type { Hono } from 'hono'

import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import { registerRoute } from '@/platform/http/routeRegistry'
import { failingJobsAnswer } from '../../application/failingJobsAnswer'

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
      const failingJobs = deps.failingJobs?.()
      return c.json({
        ...status,
        ...(database === undefined ? {} : { database }),
        ...(failingJobs === undefined ? {} : failingJobsAnswer(failingJobs)),
      } satisfies MaintenanceStatus)
    },
  )
}
