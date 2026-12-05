// GET /health — public; no token required.
// Schema per design.md §4.2.2 row 1.

import type { Hono } from 'hono'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { registerRoute } from '@/platform/http/routeRegistry'
import { recoveryCountersSnapshot } from '@/platform/health/recoveryCounters'

/**
 * RFC-587: the one task fact the probes read, as this binding's own port (Task Execution's status-count queries
 * satisfy it; the assembly root passes that object unchanged).
 */
export interface HealthRunningTaskQueries {
  countRunningTasks(): Promise<number>
}

export interface HealthRouteDependencies {
  readonly opencodeVersion: string | null
  readonly dbVersion: number
  readonly databaseIdentity: () => Promise<{
    provider: DatabaseConfig['provider']
    databaseName: string | null
  }>
  /**
   * RFC-633 §12 / T15: the run statistics — how far the live part is behind, what the background
   * part still has to do, units whose statistics failed, dead letters of their two consumers.
   * Bootstrap binds it; absent, the probe reports none.
   */
  readonly statistics?: () => Promise<HealthStatisticsSnapshot>
}

/** This binding's own shape of the run statistics' state (the assembly root fills it). */
export interface HealthStatisticsSnapshot {
  readonly lagMs: number | null
  readonly backlog: { readonly live: number; readonly background: number }
  readonly failedUnits: number
  readonly backfill: {
    readonly complete: boolean
    readonly coveredFrom: number | null
    readonly done: number
    readonly total: number
  }
  /** Dead-lettered deliveries of the statistics' durable consumers, by consumer id. */
  readonly deadLetters: Readonly<Record<string, number>> | null
  /** Where the statistics are read (RFC-633 D6): each reader's state (`ready`, `restarting`, …). */
  readonly readers?: Readonly<Record<string, string>>
}

export interface IdentityAccessHealthDiagnostics {
  snapshot(): {
    readonly accessUpdate: Readonly<{
      success: number
      noOp: number
      conflict: number
      rejected: number
    }>
    readonly authorityReresolution: number
    readonly invalidStoredGrant: number
    readonly wsTargetedRefreshFailure: number
  }
}

export function mountHealthRoutes(
  app: Hono,
  deps: HealthRouteDependencies,
  identityAccess: IdentityAccessHealthDiagnostics,
  database: HealthRunningTaskQueries,
): void {
  // RFC-398 §2.7: the database identity is reported on the existing `/health` probe only.
  // `/api/health` is not a separate route: legacy operation ids strip `/api/`, so mounting
  // both would register the same operation twice.
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/health',
      permissions: [],
      publicReason:
        'liveness probe; mounted before multiAuth and outside /api/* so it can answer before any identity exists',
      tokenAccess: 'allow',
      summary: 'Liveness probe',
    },
    async (c) => {
      let runningTasks = 0
      try {
        runningTasks = await database.countRunningTasks()
      } catch {
        // DB may be locked or in-flight migration; report 0 rather than failing
        // the health probe (which is used by `agent-workflow doctor` too).
      }

      return c.json({
        ok: true,
        opencodeVersion: deps.opencodeVersion,
        dbVersion: deps.dbVersion,
        uptime: Math.round(process.uptime()),
        runningTasks,
        // Only provider and actual database name; never connection URLs or credentials.
        // Liveness remains available if the connection temporarily stops answering.
        database: await deps.databaseIdentity().catch(() => null),
        // RFC-108 T3 (AR-11): since-boot counters of system recovery actions, so a
        // daemon that silently reaps orphans every restart is no longer invisible.
        recovery: recoveryCountersSnapshot(),
        // RFC-305 §9: since-boot access/authority diagnostics. Permission ids,
        // credentials and account profile fields never enter this public gauge.
        identityAccess: identityAccess.snapshot(),
        // RFC-633 §12: the run statistics' delay and backlog; null when unknown right now.
        statistics:
          deps.statistics === undefined ? null : await deps.statistics().catch(() => null),
      })
    },
  )

  // RFC-370 v2 §3.7 — platform probes. `/live` only proves the process answers;
  // `/ready` proves the database (schema verified at boot) answers queries. A
  // hosted standby instance is ready: readiness never waits for execution
  // authority, or a release waiting to take over could never be routed to.
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/live',
      permissions: [],
      publicReason:
        'platform liveness probe; mounted before multiAuth and outside /api/* like /health',
      tokenAccess: 'allow',
      summary: 'Liveness probe for platform orchestration',
    },
    (c) => c.json({ alive: true }),
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/ready',
      permissions: [],
      publicReason:
        'platform readiness probe; mounted before multiAuth and outside /api/* like /health',
      tokenAccess: 'allow',
      summary: 'Readiness probe for platform orchestration',
    },
    async (c) => {
      try {
        await database.countRunningTasks()
        return c.json({ ready: true })
      } catch {
        return c.json({ ready: false, reason: 'database-unavailable' }, 503)
      }
    },
  )
}
