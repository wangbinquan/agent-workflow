// RFC-633 §14 item 8 (design/RFC-633-observability-complete-live-statistics/design.md; proposal
// AC-1, AC-10) — no limit is left: on a world past every limit the old engine had, every
// breakdown is complete, every list can be paged to its last page, "right now" lists every
// waiting round and every open alert, the summary every resolved alert, and actual spend covers
// every call — on both database engines, and each page equal to the in-memory engine's.
//
// The world (`buildWideWorld`): 230 workflows with one task each — more capabilities than the 200
// rows a breakdown kept before (RFC-630 merged the rest into one row), 57 tasks waiting on a
// review and 115 open alerts (the old "right now" listed 50 of each), 115 resolved alerts (the
// old summary listed the newest 50), 460 calls (ten pages), 230 units (ten pages).
import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  ObservationActualQuerySchema,
  ObservationCallsQuerySchema,
  ObservationLiveQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  OBSERVATION_CALL_PAGE_SIZE,
  OBSERVATION_LIVE_PAGE_SIZE,
  OBSERVATION_UNIT_PAGE_SIZE,
  type ObservationSummary,
} from '@agent-workflow/shared'
import { describeEachProvider } from './helpers/eachProvider'
import { person } from './helpers/processMetricsFakes'
import { DAY, buildWideWorld, differences, oracleOf, without } from './helpers/statisticsOracle'

const BUDGET_MS = 600_000
const NOW = Date.UTC(2026, 10, 20, 15, 30)
const CAPABILITIES = 230
const WORLD = buildWideWorld({ seed: 8, now: NOW, capabilities: CAPABILITIES })
const WINDOW = { from: NOW - 7 * DAY, to: NOW }

const admin = person('root', 'admin')

const unitIds = WORLD.units.map((unit) => unit.taskId).sort()
const waitingIds = WORLD.units
  .filter((unit) => unit.status === 'awaiting_review')
  .map((unit) => unit.taskId)
  .sort()
const openAlerts = (WORLD.facts.alerts ?? [])
  .filter((alert) => alert.resolvedAt === null)
  .map((alert) => alert.id)
  .sort()
const resolvedAlerts = (WORLD.facts.alerts ?? [])
  .filter((alert) => alert.resolvedAt !== null)
  .map((alert) => alert.id)
  .sort()
const callIds = WORLD.calls.map((call) => call.id).sort()

const pagesOf = (total: number, size: number) => Math.max(1, Math.ceil(total / size))

describeEachProvider(
  'RFC-633 statistics oracle: no limit is left',
  (harness) => {
    let sharedEnv: Awaited<ReturnType<typeof oracleOf>> | undefined

    beforeAll(async () => {
      sharedEnv = await oracleOf(harness.db, WORLD, { immutableWorld: true })
    }, BUDGET_MS)

    afterAll(() => {
      sharedEnv = undefined
    })

    const envOf = () => {
      if (sharedEnv === undefined) {
        throw new Error('RFC-633 wide oracle world was not initialized in beforeAll')
      }
      return sharedEnv
    }

    test(
      "every breakdown is complete: 230 capabilities, no rest row, the in-memory engine's rows",
      async () => {
        // The world is past the old limits: 230 capabilities > 200 rows, > 50 rounds and alerts.
        expect(CAPABILITIES).toBeGreaterThan(200)
        expect(waitingIds.length).toBeGreaterThan(OBSERVATION_LIVE_PAGE_SIZE)
        expect(openAlerts.length).toBeGreaterThan(OBSERVATION_LIVE_PAGE_SIZE)
        expect(resolvedAlerts.length).toBeGreaterThan(OBSERVATION_LIVE_PAGE_SIZE)
        const env = envOf()
        for (const type of [undefined, 'workflow'] as const) {
          const query = ObservationSummaryQuerySchema.parse({
            ...(type === undefined ? {} : { type }),
            ...WINDOW,
          })
          const projected = (await env.projected.summary(admin, query)) as ObservationSummary
          const oracle = (await env.oracle.summary(admin, query)) as ObservationSummary
          const capability = projected.breakdowns.capability!
          expect(capability.rows).toHaveLength(CAPABILITIES)
          expect('rest' in capability).toBe(false)
          expect(capability.rows.map((row) => row.key).sort()).toEqual(
            WORLD.units.map((unit) => `workflow:${unit.capability}`).sort(),
          )
          expect(differences(oracle.breakdowns.capability, capability)).toEqual([])
          // The rows add up to the totals: nothing was merged away.
          expect(capability.rows.reduce((sum, row) => sum + row.measures.units, 0)).toBe(
            CAPABILITIES,
          )
          expect(projected.totals.units).toBe(CAPABILITIES)
          expect(
            differences(
              without(oracle, ['coverage', 'candidates', 'identities']),
              without(projected, ['coverage', 'candidates', 'identities']),
            ),
          ).toEqual([])
        }
      },
      BUDGET_MS,
    )

    test(
      'the unit list and the call table page to their last page and hold every unit and every call',
      async () => {
        const env = envOf()
        const seenUnits: string[] = []
        const unitPages = pagesOf(CAPABILITIES, OBSERVATION_UNIT_PAGE_SIZE)
        for (let page = 1; page <= unitPages + 1; page++) {
          const query = ObservationUnitsQuerySchema.parse({
            ...WINDOW,
            page,
            sort: 'cost',
            direction: 'desc',
          })
          const projected = (await env.projected.units(admin, query))!
          const oracle = (await env.oracle.units(admin, query))!
          expect(projected.total).toBe(CAPABILITIES)
          expect(
            differences(without(oracle, ['coverage']), without(projected, ['coverage'])),
          ).toEqual([])
          if (page > unitPages) expect(projected.items).toEqual([])
          seenUnits.push(...projected.items.map((row) => row.unitId))
        }
        expect(seenUnits.sort()).toEqual(unitIds)

        const seenCalls: string[] = []
        const callPages = pagesOf(callIds.length, OBSERVATION_CALL_PAGE_SIZE)
        expect(callPages).toBeGreaterThan(5)
        for (let page = 1; page <= callPages + 1; page++) {
          const query = ObservationCallsQuerySchema.parse({ type: 'workflow', ...WINDOW, page })
          const projected = (await env.projected.calls(admin, query))!
          const oracle = (await env.oracle.calls(admin, query))!
          expect(projected.total).toBe(callIds.length)
          expect(
            differences(without(oracle, ['coverage']), without(projected, ['coverage'])),
          ).toEqual([])
          if (page > callPages) expect(projected.items).toEqual([])
          seenCalls.push(...projected.items.map((row) => row.id))
        }
        expect(seenCalls.sort()).toEqual(callIds)
      },
      BUDGET_MS,
    )

    test(
      '"right now" lists every waiting round and every open alert; the summary every resolved alert',
      async () => {
        const env = envOf()
        const waitingSeen: string[] = []
        const alertsSeen: string[] = []
        const pages = Math.max(
          pagesOf(waitingIds.length, OBSERVATION_LIVE_PAGE_SIZE),
          pagesOf(openAlerts.length, OBSERVATION_LIVE_PAGE_SIZE),
        )
        for (let page = 1; page <= pages + 1; page++) {
          const query = ObservationLiveQuerySchema.parse({ waitingPage: page, alertsPage: page })
          const projected = (await env.projected.live(admin, query))!
          const oracle = (await env.oracle.live(admin, query))!
          expect(projected.waiting.total).toBe(waitingIds.length)
          expect(projected.alerts.total).toBe(openAlerts.length)
          expect(projected.counts.waiting).toBe(waitingIds.length)
          expect(projected.counts.openAlerts).toBe(openAlerts.length)
          expect(
            differences(without(oracle, ['coverage']), without(projected, ['coverage'])),
          ).toEqual([])
          waitingSeen.push(...projected.waiting.items.map((row) => row.unit.id))
          alertsSeen.push(...projected.alerts.items.map((alert) => alert.id))
        }
        expect(waitingSeen.sort()).toEqual(waitingIds)
        expect(alertsSeen.sort()).toEqual(openAlerts)

        const resolvedSeen: string[] = []
        const resolvedPages = pagesOf(resolvedAlerts.length, OBSERVATION_LIVE_PAGE_SIZE)
        for (let resolvedPage = 1; resolvedPage <= resolvedPages + 1; resolvedPage++) {
          const query = ObservationSummaryQuerySchema.parse({ ...WINDOW, resolvedPage })
          const projected = (await env.projected.summary(admin, query)) as ObservationSummary
          const oracle = (await env.oracle.summary(admin, query)) as ObservationSummary
          expect(projected.resolvedAlerts.total).toBe(resolvedAlerts.length)
          expect(differences(oracle.resolvedAlerts, projected.resolvedAlerts)).toEqual([])
          resolvedSeen.push(...projected.resolvedAlerts.items.map((alert) => alert.id))
        }
        expect(resolvedSeen.sort()).toEqual(resolvedAlerts)
      },
      BUDGET_MS,
    )

    test(
      'actual spend covers every call of the window, by every task',
      async () => {
        const env = envOf()
        const query = ObservationActualQuerySchema.parse({ ...WINDOW })
        const projected = (await env.projected.actual(admin, query))!
        const oracle = (await env.oracle.actual(admin, query))!
        expect(projected.totals.calls).toBe(callIds.length)
        const cost = WORLD.calls.reduce(
          (sum, call) =>
            sum + call.models.reduce((total, model) => total + (model.costNano ?? 0), 0),
          0,
        )
        expect(projected.totals.costNano).toBe(cost)
        expect(
          differences(without(oracle, ['coverage']), without(projected, ['coverage'])),
        ).toEqual([])
        expect(env.unplaced).toEqual([])
      },
      BUDGET_MS,
    )
  },
  { resetBetweenTests: false },
)
