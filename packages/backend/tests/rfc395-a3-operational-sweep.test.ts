// RFC-395 A-3: the maintained sweep seeds live aggregates and reads current projections.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { scenarioConcurrentTasks, scenarioEvents, scenarioTasksList } from '../scripts/perf-sweep'

describe('live operational performance sweep', () => {
  test('event and task scenarios run on the embedded baseline', async () => {
    await scenarioEvents()
    await scenarioTasksList()
  })
  // The agent node lost its agent when nodes began to name one by id: every task failed at launch, and the sweep still printed a
  // wall time for "10 tasks reach terminal".
  test('the concurrent tasks really run their agent', async () => {
    expect(await scenarioConcurrentTasks(2)).toEqual(['done', 'done'])
  }, 30_000)
  test('concurrent launch uses production launch, live fixtures and the portable stub', () => {
    const source = readFileSync(resolve(import.meta.dir, '../scripts/perf-sweep.ts'), 'utf8')
    expect(source).toContain('launchTestTask as startTask')
    expect(source).toContain('makeVersionedStubOpencode')
    expect(source).toContain('awaitScheduler: true')
    expect(source).not.toContain('MIGRATIONS_DIR')
    expect(source).not.toContain("from '@/db/schema'")
  })
})
