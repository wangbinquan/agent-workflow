// RFC-630 §5.6 (design/RFC-630-observability-scope-aspect-navigation) — the trend
// (`domain/process/buckets.ts`).
//
// Locks that units fall into the bucket of the local time they started at (the
// shared bucket functions: an offset east of UTC, weeks starting on Monday, the
// first and last bucket possibly partial), that every bucket of the window is a
// point even when empty (a gap, never a zero rate), that a point's values are the
// shared metric definitions over that bucket's measures, and that platform calls
// fall in the bucket of the time they started.
import { describe, expect, test } from 'bun:test'
import { OBSERVATION_TREND_METRICS } from '@agent-workflow/shared'
import { trendPointsOf } from '@/modules/run-observability/domain/process/buckets'
import { UNIT_MEASURES } from '@/modules/run-observability/domain/process/measures'
import { HOUR, callOf, factsOf, numbersOf, tokens, unitOf } from './helpers/rfc630ProcessBuilders'

const DAY = 24 * HOUR
/** Monday 2026-10-05 00:00 at UTC+8, i.e. Sunday 16:00 UTC. */
const MONDAY_LOCAL = Date.UTC(2026, 9, 4, 16)

const unitAt = (id: string, startedAt: number, cost: number, failed = false) =>
  factsOf({
    unit: unitOf({
      id,
      taskId: id,
      startedAt,
      endedAt: startedAt + HOUR,
      autoMs: HOUR / 2,
      ...(failed ? { status: 'failed' as const, outcome: 'failed' } : {}),
    }),
    usage: [callOf({ tokenClasses: tokens(cost * 10), costNano: cost })],
  })

describe('RFC-630 trend', () => {
  test('units fall into local days at the offset; empty buckets are points without rates', () => {
    const points = trendPointsOf({
      units: numbersOf([
        // Monday 01:00 and 23:30 local: both before midnight UTC+8.
        unitAt('a', MONDAY_LOCAL + HOUR, 10),
        unitAt('b', MONDAY_LOCAL + 23.5 * HOUR, 5, true),
        unitAt('c', MONDAY_LOCAL + 2 * DAY + 10 * HOUR, 7),
      ]),
      spec: UNIT_MEASURES,
      from: MONDAY_LOCAL,
      to: MONDAY_LOCAL + 3 * DAY,
      tzOffset: 480,
      bucket: 'day',
    })
    expect(points.map((point) => [point.start, point.end])).toEqual([
      [MONDAY_LOCAL, MONDAY_LOCAL + DAY],
      [MONDAY_LOCAL + DAY, MONDAY_LOCAL + 2 * DAY],
      [MONDAY_LOCAL + 2 * DAY, MONDAY_LOCAL + 3 * DAY],
    ])
    expect(
      points.map((point) => [point.values.units, point.values.costNano, point.values.successRate]),
    ).toEqual([
      [2, 15, 1 / 2],
      [0, 0, null],
      [1, 7, 1],
    ])
    expect(points[0]!.tokens).toEqual(tokens(150))
    expect(Object.keys(points[1]!.values).sort()).toEqual([...OBSERVATION_TREND_METRICS].sort())
    expect(points[1]!.values.leadP50).toBeNull()
  })

  test('weeks start on Monday; the first bucket may begin before the window', () => {
    const wednesday = Date.UTC(2026, 9, 7)
    const points = trendPointsOf({
      units: numbersOf([
        unitAt('sun', Date.UTC(2026, 9, 11, 10), 3),
        unitAt('mon', Date.UTC(2026, 9, 12), 4),
      ]),
      spec: UNIT_MEASURES,
      from: wednesday,
      to: Date.UTC(2026, 9, 14),
      tzOffset: 0,
      bucket: 'week',
      // A platform call has no unit: it falls in the week it started in, as spend only.
      platform: [
        {
          start: Date.UTC(2026, 9, 12, 5),
          rows: [
            {
              key: 'runtime-probe',
              label: null,
              systemKind: 'runtime-probe',
              calls: 1,
              endedCalls: 1,
              failedCalls: 0,
              incompleteCalls: 0,
              unpricedCalls: 0,
              durationMs: 0,
              tokens: tokens(1),
              costNano: 2,
            },
          ],
        },
      ],
    })
    expect(points.map((point) => point.start)).toEqual([
      Date.UTC(2026, 9, 5),
      Date.UTC(2026, 9, 12),
    ])
    expect(points.map((point) => [point.values.units, point.values.costNano])).toEqual([
      [1, 3],
      [1, 6],
    ])
  })
})
