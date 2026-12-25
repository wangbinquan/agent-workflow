// RFC-739 (design §2.1, §2.3): the two ways a daemon's session tells the statistics that a task has changed. The session
// passes on what it was told; which tasks that is, in which transaction they are marked and who is woken for it is the
// projection's. (How a mark spreads and what is projected from it: `rfc633-projection-pipeline`, `rfc633-projection-jobs`.)
import { expect, test } from 'bun:test'
import { asc } from 'drizzle-orm'
import { PROJECTION_BUDGETS } from '@/modules/run-observability/application/projection/jobs'
import { DAEMON_CADENCE } from '@/platform/background/daemonCadence'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { dropAbortTrigger } from './helpers/faultTrigger'
import { composeObservation } from './helpers/observationSeed'
import { unitState } from './helpers/rfc633ProjectionFixtures'
import { useScopedSpy } from './helpers/scopedSpy'

describeEachProvider('RFC-739 what a session tells the statistics', (harness) => {
  const projectionOf = () => composeObservation(harness.db, Date.now).projection
  async function marked() {
    const units = tablesOf(harness.db).observationUnits
    const rows = await harness.db
      .select({ unitId: units.unitId, reason: units.dirtyReason })
      .from(units)
      .orderBy(asc(units.unitId))
    return rows.map((row) => [row.unitId, row.reason])
  }

  test('every task of an alert change is marked, opened or resolved; a change of no task marks nothing', async () => {
    const projection = projectionOf()
    const { hintMerger } = projection.instanceJobs
    // What was heard is written every 100 ms, and once more when the merger stops.
    const written = async () => {
      hintMerger.start()
      await hintMerger.stop()
      return await marked()
    }

    projection.alertsChanged({ alerts: [], resolvedTaskIds: [] })
    expect(await written()).toEqual([])
    projection.alertsChanged({
      alerts: [{ taskId: 'opened' }, { taskId: 'promoted' }],
      resolvedTaskIds: ['resolved'],
    })
    expect(await written()).toEqual([
      ['opened', 'live'],
      ['promoted', 'live'],
      ['resolved', 'live'],
    ])
  })

  test("the tasks of a durable consumer's event are marked when it is answered, as urgent as it said", async () => {
    const projection = projectionOf()
    await projection.markTasks(['ended'], 'transition')
    await projection.markTasks(['moved'], 'live')
    expect(await marked()).toEqual([
      ['ended', 'transition'],
      ['moved', 'live'],
    ])
  })

  test('a drain loop that has gone idle takes them up without waiting for its next look', async () => {
    // The write wakes the loops before it is committed, and on PostgreSQL a loop that looks then sees nothing. The commit is
    // held back there, so that every loop has looked too early. (On SQLite it waits for the writer instead.)
    const slowCommit = 'rfc739_slow_commit'
    const holdsBack = harness.capabilities.provider === 'postgresql'
    if (holdsBack) {
      await harness.executeFixtureDdl(
        `CREATE FUNCTION ${slowCommit}() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.5); RETURN NULL; END; $$ LANGUAGE plpgsql`,
      )
      await harness.executeFixtureDdl(
        `CREATE CONSTRAINT TRIGGER ${slowCommit} AFTER INSERT ON observation_units DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${slowCommit}()`,
      )
    }
    const drain = projectionOf()
    const job = drain.executionJobs.projection
    const loops = PROJECTION_BUDGETS[harness.capabilities.isolation].concurrency
    // An idle wait never ends by itself here, so only being woken gets the loop to look again.
    const arm = globalThis.setTimeout
    let idle = 0
    useScopedSpy()
      .spy(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms !== DAEMON_CADENCE.observationProjectionIdle) return arm(run, ms, ...rest)
        idle += 1
        return arm(() => undefined, 2 ** 30)
      }) as typeof setTimeout)

    job.start()
    try {
      await eventually(
        async () => idle,
        (count) => count === loops,
        { what: 'every drain loop idle' },
      )
      await drain.markTasks(['gone'], 'transition')
      await eventually(
        () => unitState(harness.db, 'gone'),
        (unit) => unit?.rowState === 'tombstone',
        { what: 'the marked task projected' },
      )
    } finally {
      await job.stop()
      if (holdsBack)
        await dropAbortTrigger(harness, {
          name: slowCommit,
          table: 'observation_units',
          error: 'unused',
        })
    }
  })
})
