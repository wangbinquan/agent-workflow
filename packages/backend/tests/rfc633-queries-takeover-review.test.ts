// RFC-633 takeover review (2026-12-02) — the SQL adapters of the statistics
// (design/RFC-633-observability-complete-live-statistics/design.md §2.2 #4, §8.1, §9), on both
// engines, with projection rows seeded directly.
//
// Why this test exists: defects found when the first implementation was reviewed after the
// hand-over. Each is in a place the oracle comparison does not reach (a state its seeded world
// never has, or a size it never grows to):
//   - B1-F2: the stage catalogue was completed with the stages of executions, ended calls, gate
//     rounds, wrappers and invoked tasks — not with the stage of a call that is still running,
//     whose only trace in the projection is its `call-place` row. A stage only such calls reach
//     had no row, and the stage rows no longer added up to the total;
//   - B2-F4: an invoked task no call node started is filed under the placeholder stage
//     `unattributed`. Listed among "what ran", that placeholder was taken for a node of the
//     definition that had been removed, and shown as one ("已移除"), ahead of the real stages;
//   - B2-F2: the inline table of a stage map was a chain of UNION ALL, which SQLite caps at 500
//     terms — a workflow with more stage rows than that failed every summary;
//   - E-F9: a job's result of one capability was marked "统计之后有新变化" when a unit of any
//     other capability of the same type was deleted.
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'

import { PROCESS_UNATTRIBUTED_STAGE } from '@agent-workflow/shared'
import type { StatisticsScope } from '@/modules/run-observability/application/statistics/ports'
import { createStatisticJobQueries } from '@/modules/run-observability/infrastructure/statistics/jobQueries'
import { valuesTable } from '@/modules/run-observability/infrastructure/statistics/sqlParts'
import { queryStageReferences } from '@/modules/run-observability/infrastructure/statistics/stageQueries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { DAY_MS, HOUR_MS, T0, seedFactRow, seedUnitRow } from './helpers/rfc633ProjectionFixtures'

const ADMIN = { userId: 'u-admin', canReadAll: true } as const

const scopeOf = (over: Partial<StatisticsScope> = {}): StatisticsScope => ({
  from: T0 - DAY_MS,
  to: T0 + 7 * DAY_MS,
  types: ['workflow'],
  capability: 'wf-1',
  unitId: null,
  attribute: null,
  revision: null,
  viewer: ADMIN,
  ...over,
})

const rowsOf = async (db: PersistenceDb, query: ReturnType<typeof sql>) =>
  (await Promise.resolve(rawRows(db, query))) as Record<string, unknown>[]

describeEachProvider('RFC-633 takeover review — what a scope’s units refer to', (harness) => {
  test('a stage only a call still running reaches is referenced: its `call-place` row is its trace', async () => {
    const db = harness.db
    await seedUnitRow(db, { unitId: 'u1', status: 'active', startedAt: T0 })
    await seedFactRow(db, { unitId: 'u1', kind: 'execution', rowKey: 'design', kStage: 'design' })
    await seedFactRow(db, { unitId: 'u1', kind: 'run', rowKey: 'design#1', kStage: 'design' })
    // System work after the node ended: a call in progress, placed on a stage nothing else names.
    await seedFactRow(db, {
      unitId: 'u1',
      kind: 'call-place',
      rowKey: 'call-running',
      kRef: 'call-running',
      kSourceTask: 'u1',
      kStage: 'system:commit-push',
    })
    const found = await queryStageReferences(db, [scopeOf()])
    expect([...found.referenced].sort()).toEqual(['design', 'system:commit-push'])
    // It did not run a node of the definition: the catalogue is not completed with it as one.
    expect(found.executed).toEqual(['design'])
  })

  test('the placeholder stage of a task no call node started is not "what ran"; a call node’s stage is', async () => {
    const db = harness.db
    await seedUnitRow(db, { unitId: 'u1', startedAt: T0 })
    await seedFactRow(db, { unitId: 'u1', kind: 'execution', rowKey: 'design', kStage: 'design' })
    await seedFactRow(db, { unitId: 'u1', kind: 'run', rowKey: 'design#1', kStage: 'design' })
    await seedFactRow(db, {
      unitId: 'u1',
      kind: 'invoked',
      rowKey: 'child-of-node',
      kRef: 'child-of-node',
      kStage: 'call-node',
    })
    await seedFactRow(db, {
      unitId: 'u1',
      kind: 'invoked',
      rowKey: 'child-of-nothing',
      kRef: 'child-of-nothing',
      kStage: PROCESS_UNATTRIBUTED_STAGE,
    })
    const found = await queryStageReferences(db, [scopeOf()])
    expect([...found.executed].sort()).toEqual(['call-node', 'design'])
    // It is still referenced: its numbers have a row to be shown on.
    expect([...found.referenced].sort()).toEqual([
      'call-node',
      'design',
      PROCESS_UNATTRIBUTED_STAGE,
    ])
  })
})

describeEachProvider('RFC-633 takeover review — an inline table of any size', (harness) => {
  test('more rows than a compound SELECT may have terms', async () => {
    const rows = Array.from({ length: 1_200 }, (_, index) => [
      sql`${`stage-${String(index).padStart(4, '0')}`}`,
      sql.raw(String(index)),
    ])
    const table = valuesTable(['stage_key', 'position'], rows, { position: 'INTEGER' })
    const [found] = await rowsOf(
      harness.db,
      sql`SELECT COUNT(*) AS n, SUM(m.position) AS total, MIN(m.stage_key) AS first_key,
          MAX(m.stage_key) AS last_key FROM ${table} m WHERE m.position >= 0`,
    )
    expect({
      n: Number(found?.n),
      total: Number(found?.total),
      first: found?.first_key,
      last: found?.last_key,
    }).toEqual({ n: 1_200, total: (1_199 * 1_200) / 2, first: 'stage-0000', last: 'stage-1199' })
  })

  test('joined like a table; one row; none (an empty table of the same columns)', async () => {
    const db = harness.db
    await seedUnitRow(db, { unitId: 'u1', startedAt: T0 })
    await seedFactRow(db, { unitId: 'u1', kind: 'run', rowKey: 'a#1', kStage: 'a' })
    await seedFactRow(db, { unitId: 'u1', kind: 'run', rowKey: 'b#1', kStage: 'b' })
    const f = tablesOf(db).observationUnitFacts
    const named = async (rows: (readonly ReturnType<typeof sql>[])[]) =>
      (
        await rowsOf(
          db,
          sql`SELECT m.label AS label FROM ${f} f
            JOIN ${valuesTable(['stage_key', 'label'], rows)} m ON m.stage_key = f.k_stage
            WHERE f.unit_id = 'u1' ORDER BY m.label`,
        )
      ).map((row) => row.label)
    expect(
      await named([
        [sql`${'a'}`, sql`${'Alpha'}`],
        [sql`${'b'}`, sql`${'Beta'}`],
        [sql`${'c'}`, sql`${'Gamma'}`],
      ]),
    ).toEqual(['Alpha', 'Beta'])
    expect(await named([[sql`${'b'}`, sql`${'Beta'}`]])).toEqual(['Beta'])
    expect(await named([])).toEqual([])
  })
})

describeEachProvider(
  'RFC-633 takeover review — whether a job’s result still holds: a deleted unit',
  (harness) => {
    const FINISHED = T0 + 10 * DAY_MS

    test('of the capability the result is of makes it stale; of another capability does not', async () => {
      const db = harness.db
      const queries = createStatisticJobQueries(db)
      await seedUnitRow(db, { unitId: 'kept', startedAt: T0 + HOUR_MS, lastProjectedAt: T0 })
      // A unit of another workflow, deleted after the result was computed. The tombstone keeps
      // the type and the capability its unit was projected with.
      await seedUnitRow(db, {
        unitId: 'other-deleted',
        rowState: 'tombstone',
        subjectId: 'wf-2',
        startedAt: T0 + 2 * HOUR_MS,
        deletedAt: FINISHED + 1,
      })
      const own = scopeOf({ capability: 'wf-1' })
      expect(await queries.changedSince(own, FINISHED)).toBe(false)
      // The whole type, or everything, does hold that unit.
      expect(await queries.changedSince(scopeOf({ capability: null }), FINISHED)).toBe(true)
      expect(await queries.changedSince(scopeOf({ capability: 'wf-2' }), FINISHED)).toBe(true)

      await seedUnitRow(db, {
        unitId: 'own-deleted',
        rowState: 'tombstone',
        startedAt: T0 + 3 * HOUR_MS,
        deletedAt: FINISHED + 2,
      })
      expect(await queries.changedSince(own, FINISHED)).toBe(true)
      // Deleted before the result was computed: it already counted without the unit.
      expect(await queries.changedSince(own, FINISHED + 2)).toBe(false)
    })
  },
)
