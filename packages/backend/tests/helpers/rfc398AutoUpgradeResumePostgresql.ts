// RFC-398 §7.6 / AC-4 (PostgreSQL): split from `rfc398AutoUpgradeResume.ts` so the pure SQLite
// resume suites have zero transitive PostgreSQL import and stay outside `--pg-workers=3`.
import { expect, test } from 'bun:test'
import { POSTGRESQL_RESUME_POINTS } from './rfc398AutoUpgradeResume'
import { postgresqlAutoUpgradeFixture } from './rfc398AutoUpgradePostgresql'
import { describeRfc398Postgresql } from './rfc398Postgresql'

const victims = ['child', 'parent', 'both'] as const

/** PostgreSQL: the same interruption keeps the session's database allocations. */
export function registerPostgresqlResumePoint(point: string): void {
  if (!POSTGRESQL_RESUME_POINTS.includes(point))
    throw new Error(`unknown RFC-398 PostgreSQL resume point ${point}`)
  describeRfc398Postgresql('PostgreSQL interrupted sessions retain allocations', () => {
    for (const victim of victims)
      test.concurrent(
        `${point}: kill ${victim}; same operation/run never creates another database`,
        async () => {
          const f = await postgresqlAutoUpgradeFixture()
          try {
            if (point === 'acceptance-published') f.flag('negative-health')
            f.barriers([point])
            const parent = f.start()
            const child = await f.reached(point)
            const allocations = f.allocations()
            expect(allocations).toHaveLength(2)
            if (victim !== 'parent') f.kill(child.pid)
            if (victim !== 'child') f.kill(parent.process.pid)
            await parent.exited
            f.flag('negative-health', false)
            f.release(point)
            const next = f.start()
            if (point === 'acceptance-published') {
              expect(await next.exited).toBe(1)
              expect(f.sessions()[0]!.outcome).toBe('failed')
              expect(f.journals()[0]!.payload.status).toBe('rolled-back')
            } else {
              await f.ready()
              expect(f.sessions()[0]!.outcome).toBe('completed')
            }
            expect(f.allocations()).toEqual(allocations)
            expect(f.journals()).toHaveLength(1)
          } finally {
            await f.close()
          }
        },
        300_000,
      )
  })
}
