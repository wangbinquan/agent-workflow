// RFC-633 §12 / plan T15 (design/RFC-633-observability-complete-live-statistics/design.md) — the
// health probe reports the run statistics: how far the live part is behind and what the
// background part still has to do (apart), units whose statistics failed, and the dead letters of
// the statistics' two durable consumers. The probe never fails because of them: an unknown state
// is `null`, like the database identity.
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import {
  mountHealthRoutes,
  type HealthStatisticsSnapshot,
} from '@/modules/system-operations/inbound/http/healthRoutes'

const identityAccess = {
  snapshot: () => ({
    accessUpdate: { success: 0, noOp: 0, conflict: 0, rejected: 0 },
    authorityReresolution: 0,
    invalidStoredGrant: 0,
    wsTargetedRefreshFailure: 0,
  }),
}

function appWith(statistics?: () => Promise<HealthStatisticsSnapshot>): Hono {
  const app = new Hono()
  mountHealthRoutes(
    app,
    {
      opencodeVersion: null,
      dbVersion: 1,
      databaseIdentity: async () => ({ provider: 'sqlite', databaseName: null }),
      ...(statistics === undefined ? {} : { statistics }),
    },
    identityAccess,
    { countRunningTasks: async () => 0 },
  )
  return app
}

const SNAPSHOT: HealthStatisticsSnapshot = {
  lagMs: 4_200,
  backlog: { live: 3, background: 1_250 },
  failedUnits: 2,
  backfill: { complete: false, coveredFrom: 1_700_000_000_000, done: 40, total: 366 },
  deadLetters: { 'observation-projection-task': 1, 'observation-projection-collaboration': 0 },
}

describe('RFC-633 the health probe reports the run statistics', () => {
  test('the live delay and the background backlog apart, failed units, consumers’ dead letters', async () => {
    const response = await appWith(async () => SNAPSHOT).request('/health')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ok: boolean; statistics: unknown }
    expect(body.ok).toBe(true)
    expect(body.statistics).toEqual(SNAPSHOT)
  })

  test('a statistics state that cannot be read is null; the probe still answers', async () => {
    const failing = await appWith(async () => {
      throw new Error('database is locked')
    }).request('/health')
    expect(failing.status).toBe(200)
    expect(((await failing.json()) as { statistics: unknown }).statistics).toBeNull()
  })

  test('without a statistics binding (tools, tests) the probe reports none', async () => {
    const response = await appWith().request('/health')
    expect(((await response.json()) as { statistics: unknown }).statistics).toBeNull()
  })
})
